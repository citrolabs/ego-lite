// The ego-run daemon: a single-instance local server that owns the REPL
// sessions. Started by hand during the POC (`ego-run daemon start`); the thin
// CLI never spawns it on its own, so it does not inherit an agent sandbox.
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { daemonPaths, type DaemonPaths } from "./paths.js";
import {
  DAEMON_IDLE_MS,
  ErrorCodes,
  PROTOCOL_VERSION,
  ProtocolError,
  serializeError,
  type Request,
  type Response,
  isValidRequestId,
  REQUEST_ID_PATTERN,
} from "./protocol.js";
import {
  SessionManager,
  type SessionManagerOptions,
} from "./session-manager.js";

const LOG_ROTATE_BYTES = 10 * 1024 * 1024;
const SWEEP_INTERVAL_MS = 30_000;
const VERSION_CHECK_MS = 60_000;

export type DaemonOptions = {
  paths?: DaemonPaths;
  bin?: string;
  env?: NodeJS.ProcessEnv;
  idleMs?: number;
  sessions?: Partial<SessionManagerOptions>;
  /** Test seam: skip the `ego-browser --version` watch. */
  watchVersion?: boolean;
};

export class Daemon {
  readonly paths: DaemonPaths;
  readonly sessions: SessionManager;
  readonly startedAt = Date.now();
  readonly bin: string;
  #server: Server | null = null;
  #token = "";
  #lastActivity = Date.now();
  #timers: NodeJS.Timeout[] = [];
  #egoBrowserVersion: string | null = null;
  #stopping: Promise<void> | null = null;
  /** Open client connections, dropped by stop() so the server can close. */
  readonly #sockets = new Set<Socket>();
  #lockOwned = false;
  #endpointOwned = false;
  readonly #idleMs: number;
  readonly #watchVersion: boolean;
  #logFd: number | null = null;

  constructor(options: DaemonOptions = {}) {
    this.paths = options.paths ?? daemonPaths();
    this.bin = options.bin ?? process.env.EGO_BROWSER_BIN ?? "ego-browser";
    this.#idleMs = options.idleMs ?? DAEMON_IDLE_MS;
    this.#watchVersion = options.watchVersion ?? true;
    this.sessions = new SessionManager({
      bin: this.bin,
      spillDir: this.paths.spillDir,
      env: options.env,
      log: (line) => this.log(line),
      ...options.sessions,
    });
  }

  get token() {
    return this.#token;
  }

  log(line: string) {
    const entry = `${new Date().toISOString()} ${line}\n`;
    try {
      if (this.#logFd === null) {
        this.#logFd = openSync(this.paths.logFile, "a");
      }
      writeSync(this.#logFd, entry);
      if (statSync(this.paths.logFile).size > LOG_ROTATE_BYTES) {
        closeSync(this.#logFd);
        this.#logFd = null;
        renameSync(this.paths.logFile, `${this.paths.logFile}.1`);
      }
    } catch {
      // logging must never take the daemon down
    }
  }

  async start(): Promise<void> {
    // The directories hold the token and the socket, so they are private to
    // this user. mkdir's mode applies only to directories it creates (and is
    // subject to the umask), so an existing or shared directory is tightened
    // explicitly; chmod has no effect on Windows, where the pipe is protected
    // by its own ACL.
    mkdirSync(this.paths.stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.paths.spillDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      chmodSync(this.paths.stateDir, 0o700);
      chmodSync(this.paths.spillDir, 0o700);
    }
    // The lock is created exclusively, so two daemons starting at once cannot
    // both pass the check and overwrite each other's lock; a live socket (the
    // lock can be missing while a daemon still owns the socket) is refused
    // next, and a start that fails after taking the lock gives it back. Only
    // the lock this instance created is ever removed.
    this.#acquireLock();
    try {
      if (process.platform !== "win32" && existsSync(this.paths.endpoint)) {
        if (await endpointAlive(this.paths.endpoint)) {
          throw new ProtocolError(
            ErrorCodes.BAD_REQUEST,
            `an ego-run daemon is already listening on ${this.paths.endpoint}`,
          );
        }
        unlinkSync(this.paths.endpoint); // stale socket from a crashed daemon
      }
      this.#token = this.#loadOrCreateToken();
      this.#server = createServer((socket) => this.#serve(socket));
      await new Promise<void>((resolve, reject) => {
        this.#server!.once("error", reject);
        this.#server!.listen(this.paths.endpoint, () => {
          this.#server!.off("error", reject);
          this.#endpointOwned = true;
          resolve();
        });
      });
    } catch (error) {
      this.#server = null;
      this.#releaseLock();
      throw error;
    }
    if (process.platform !== "win32") {
      try {
        chmodSync(this.paths.endpoint, 0o600);
      } catch {
        // best effort
      }
    }
    this.#timers.push(setInterval(() => this.#tick(), SWEEP_INTERVAL_MS));
    if (this.#watchVersion) {
      this.#egoBrowserVersion = await this.#readEgoBrowserVersion();
      this.#timers.push(
        setInterval(() => void this.#checkVersion(), VERSION_CHECK_MS),
      );
    }
    for (const timer of this.#timers) timer.unref();
    this.log(
      `start pid=${process.pid} endpoint=${this.paths.endpoint} bin=${this.bin} version=${this.#egoBrowserVersion ?? "?"} protocol=${PROTOCOL_VERSION}`,
    );
  }

  async stop(reason = "stopped"): Promise<void> {
    if (this.#stopping) return this.#stopping;
    this.#stopping = (async () => {
      this.log(`stop: ${reason}`);
      for (const timer of this.#timers) clearInterval(timer);
      // Order matters: no program may start once the sessions are gone (a
      // REPL spawned now would outlive the daemon), so the session manager
      // refuses first, then open client connections are dropped so the
      // server can close instead of waiting for clients to hang up.
      this.sessions.shutDown(reason);
      for (const socket of this.#sockets) socket.destroy();
      await new Promise<void>((resolve) =>
        this.#server ? this.#server.close(() => resolve()) : resolve(),
      );
      // Only the socket this instance opened: after a start that was
      // refused, the endpoint belongs to the daemon that is running.
      if (this.#endpointOwned && process.platform !== "win32") {
        try {
          unlinkSync(this.paths.endpoint);
        } catch {
          // already gone
        }
      }
      this.#endpointOwned = false;
      this.#releaseLock();
      if (this.#logFd !== null) {
        closeSync(this.#logFd);
        this.#logFd = null;
      }
    })();
    return this.#stopping;
  }

  /**
   * Take the lock by creating it exclusively. An existing lock is refused
   * when it names a live process other than this one; a stale one (dead
   * process, unreadable) is removed and the creation retried once.
   */
  #acquireLock() {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const fd = openSync(this.paths.lockFile, "wx", 0o600);
        try {
          writeSync(fd, `${process.pid}\n`);
        } finally {
          closeSync(fd);
        }
        this.#lockOwned = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0)
          throw error;
        this.#reclaimStaleLock(this.#checkLock());
      }
    }
  }

  /**
   * Take a stale lock out of the way. The file is moved, not unlinked at its
   * path: when several starters race past the liveness check, each rename
   * moves one specific file, so a starter that moved a lock another starter
   * created in the meantime sees a live pid in it, puts it back and refuses,
   * instead of unlinking the live lock and starting a second daemon.
   */
  #reclaimStaleLock(stalePid: number | null) {
    const moved = `${this.paths.lockFile}.stale-${process.pid}`;
    try {
      renameSync(this.paths.lockFile, moved);
    } catch {
      return; // already reclaimed by another starter; the retry decides
    }
    const pid = readLockPid(moved);
    if (pid !== null && pid !== stalePid && lockHolderAlive(pid)) {
      try {
        renameSync(moved, this.paths.lockFile);
      } catch {
        // the other daemon rewrites its lock on its own next start
      }
      throw new ProtocolError(
        ErrorCodes.BAD_REQUEST,
        `an ego-run daemon is already running (pid ${pid})`,
      );
    }
    try {
      unlinkSync(moved);
    } catch {
      // gone already
    }
  }

  /** Remove the lock only when this instance created it. */
  #releaseLock() {
    if (!this.#lockOwned) return;
    this.#lockOwned = false;
    try {
      unlinkSync(this.paths.lockFile);
    } catch {
      // already gone
    }
  }

  /** Throw when the lock file names a live process other than this one. */
  /** Refuse when the lock names a live daemon; otherwise return the stale pid. */
  #checkLock(): number | null {
    const pid = readLockPid(this.paths.lockFile);
    if (pid !== null && lockHolderAlive(pid)) {
      throw new ProtocolError(
        ErrorCodes.BAD_REQUEST,
        `an ego-run daemon is already running (pid ${pid})`,
      );
    }
    return pid;
  }

  // The token file must be readable by this user only. An existing token is
  // reused only when its mode has no group or other bits; one another local
  // user could have read is replaced rather than merely re-protected, since
  // it may already be known. On Windows the mode carries no such bits and the
  // state directory under %LOCALAPPDATA% is private by ACL.
  #loadOrCreateToken(): string {
    const posix = process.platform !== "win32";
    try {
      const exposed =
        posix && (statSync(this.paths.tokenFile).mode & 0o077) !== 0;
      if (!exposed) {
        const token = readFileSync(this.paths.tokenFile, "utf8").trim();
        if (token.length >= 32) return token;
      }
    } catch {
      // create below
    }
    const token = randomBytes(24).toString("hex");
    // `mode` applies only when the file is created; an existing file keeps its
    // mode until the explicit chmod.
    writeFileSync(this.paths.tokenFile, `${token}\n`, { mode: 0o600 });
    if (posix) chmodSync(this.paths.tokenFile, 0o600);
    return token;
  }

  #serve(socket: Socket) {
    this.#sockets.add(socket);
    socket.once("close", () => this.#sockets.delete(socket));
    let buffer = "";
    // Aborted when the client goes away, so a program still waiting in its
    // session queue is skipped instead of running unseen.
    const gone = new AbortController();
    socket.once("close", () => gone.abort());
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      buffer = "";
      socket.removeAllListeners("data");
      void this.#handleLine(line, gone.signal).then((response) => {
        if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
      });
    });
    socket.on("error", () => {
      // client went away; nothing to do
    });
  }

  async #handleLine(line: string, signal?: AbortSignal): Promise<Response> {
    let request: Request;
    try {
      request = JSON.parse(line);
    } catch (error) {
      return failure(
        "?",
        new ProtocolError(
          ErrorCodes.BAD_REQUEST,
          `unreadable request: ${(error as Error).message}`,
        ),
      );
    }
    // The id becomes a result-marker and a spill-file basename, so a client
    // may not pick arbitrary text for it (`../x` would escape the spill dir).
    if (request?.id !== undefined && !isValidRequestId(request.id)) {
      return failure(
        "?",
        new ProtocolError(
          ErrorCodes.BAD_REQUEST,
          `request id must match ${REQUEST_ID_PATTERN}`,
        ),
      );
    }
    const id = typeof request?.id === "string" ? request.id : "?";
    if (!request || typeof request !== "object") {
      return failure(
        id,
        new ProtocolError(
          ErrorCodes.BAD_REQUEST,
          "request must be a JSON object",
        ),
      );
    }
    // `shutdown` is exempt: it is how a client with another protocol version
    // replaces this daemon, and it is still checked against the token below.
    if (request.v !== PROTOCOL_VERSION && request.cmd !== "shutdown") {
      return failure(
        id,
        new ProtocolError(
          ErrorCodes.VERSION_MISMATCH,
          `daemon speaks protocol ${PROTOCOL_VERSION}, client sent ${request.v}; run "ego-run daemon stop" then "ego-run daemon start"`,
        ),
      );
    }
    if (request.token !== this.#token) {
      return failure(
        id,
        new ProtocolError(ErrorCodes.UNAUTHORIZED, "bad token"),
      );
    }
    this.#lastActivity = Date.now();
    try {
      return await this.#dispatch(request, id, signal);
    } catch (error) {
      return failure(id, error);
    }
  }

  async #dispatch(
    request: Request,
    id: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (this.#stopping) {
      throw new ProtocolError(
        ErrorCodes.DAEMON_UNAVAILABLE,
        "the daemon is shutting down",
      );
    }
    switch (request.cmd) {
      case "exec":
        return this.sessions.exec(request, id, { signal });
      case "session.new":
        return { id, ok: true, session: this.sessions.newId(request.prefix) };
      case "session.list":
        return { id, ok: true, sessions: this.sessions.list() };
      case "session.close": {
        if (request.all)
          return { id, ok: true, closed: this.sessions.closeAll() };
        if (!request.session)
          throw new ProtocolError(
            ErrorCodes.BAD_REQUEST,
            "session.close needs a session id or all=true",
          );
        return {
          id,
          ok: true,
          closed: this.sessions.close(request.session) ? 1 : 0,
        };
      }
      case "session.reset":
        return { id, ok: true, reset: this.sessions.reset(request.session) };
      case "status":
        return {
          id,
          ok: true,
          pid: process.pid,
          protocol: PROTOCOL_VERSION,
          startedAt: new Date(this.startedAt).toISOString(),
          uptimeMs: Date.now() - this.startedAt,
          bin: this.bin,
          egoBrowserVersion: this.#egoBrowserVersion,
          endpoint: this.paths.endpoint,
          logFile: this.paths.logFile,
          sessions: this.sessions.list(),
        };
      case "shutdown":
        setTimeout(
          () =>
            void this.stop("shutdown requested").then(() => process.exit(0)),
          10,
        );
        return { id, ok: true, stopping: true };
      default:
        throw new ProtocolError(
          ErrorCodes.BAD_REQUEST,
          `unknown command ${JSON.stringify((request as { cmd?: unknown }).cmd)}`,
        );
    }
  }

  #tick() {
    this.sessions.sweep();
    if (
      this.sessions.size === 0 &&
      Date.now() - this.#lastActivity > this.#idleMs
    ) {
      void this.stop("idle").then(() => process.exit(0));
    }
  }

  async #readEgoBrowserVersion(): Promise<string | null> {
    try {
      // The CLI prints its version on stderr.
      const { stdout, stderr } = await promisify(execFile)(
        this.bin,
        ["--version"],
        { timeout: 10_000 },
      );
      return (
        `${stdout}\n${stderr}`
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) || null
      );
    } catch (error) {
      this.log(`version check failed: ${(error as Error).message}`);
      return null;
    }
  }

  async #checkVersion() {
    const version = await this.#readEgoBrowserVersion();
    if (
      version &&
      this.#egoBrowserVersion &&
      version !== this.#egoBrowserVersion
    ) {
      this.log(
        `ego-browser changed ${this.#egoBrowserVersion} -> ${version}; closing all sessions`,
      );
      this.sessions.closeAll("ego lite was updated");
    }
    if (version) this.#egoBrowserVersion = version;
  }
}

function failure(id: string, error: unknown): Response {
  return { id, ok: false, error: serializeError(error) };
}

/**
 * True when something accepts connections on the endpoint. A refused or
 * missing socket is stale; a connection that neither succeeds nor fails
 * within the timeout is treated as alive so a live daemon is never unlinked.
 */
function endpointAlive(endpoint: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(endpoint);
    const done = (alive: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => done(true), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function readLockPid(path: string): number | null {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null; // no lock, or an unreadable one
  }
}

/** A lock written by this very process (a second Daemon in it) is live too. */
function lockHolderAlive(pid: number): boolean {
  return pid === process.pid || processAlive(pid);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Run the daemon in the foreground of this process until it stops. */
export async function runDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const daemon = new Daemon(options);
  await daemon.start();
  const shutdown = (signal: string) => {
    void daemon.stop(`signal ${signal}`).then(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  return daemon;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  runDaemon().catch((error) => {
    console.error(error?.message || error);
    process.exit(1);
  });
}
