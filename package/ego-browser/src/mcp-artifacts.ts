import { createHash, randomBytes } from "node:crypto";
import {
  type BigIntStats,
  createReadStream,
  fstatSync,
  lstatSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import {
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { ambientAbortSignal } from "./plugin-hooks.js";
import { assertDownloadPath } from "./driver/file-path.js";
import {
  type DownloadSource,
  DownloadChanged,
  copyDownload,
  readFlags,
  sameFileVersion,
  withDownloadSource,
} from "./download-source.js";
import {
  assertCurrentRound,
  assertMcpOperation,
  isMcpMode,
} from "./mcp-context.js";

export type RoundFiles = {
  run_id: string;
  upload_dir: string;
  download_dir: string;
  screenshot_dir: string;
  // Ordered as uploads, downloads, screenshots. Decimal strings avoid lossy
  // conversion of the host's device and inode numbers through JSON.
  directory_ids?: [string, string][];
  usageUncertain?: boolean;
  file_limits?: {
    // Live imports from this session only, as [name, byte count, SHA-256].
    upload_versions?: [string, number, string][];
    max_artifacts: number;
    max_file_bytes: number;
    max_space_bytes: number;
    max_space_files: number;
    used_bytes: number;
    used_files: number;
    usage_unavailable?: boolean;
    // Older MCP servers send only the aggregate limits.
    capture_files_left?: number;
    capture_bytes_left?: number;
  };
};

type Artifact = {
  kind: "screenshot" | "download";
  run_id: string;
  name: string;
  source: "downloads" | "screenshots";
  sha256: string;
  size_bytes: number;
  sequence?: number;
  emit?: boolean;
  page?: string;
  mime_type?: string;
  width?: number;
  height?: number;
};

type ActiveFiles = RoundFiles & { directories: Map<string, BigIntStats> };
let current: ActiveFiles | undefined;
let sequence = 0;
let saves = Promise.resolve();
// Record stages independently from script exceptions. A script can catch a
// storage error after a POST, and a screenshot can have two different outcomes.
type FileSave = {
  operation: "fetch" | "download" | "screenshot";
  target: Artifact["source"] | "external" | "rejected";
  stage:
    | "before_request"
    | "request_started"
    | "response_received"
    | "before_capture"
    | "captured"
    | "download_received";
  saved: boolean | null;
  cleanup_failed?: true;
  sha256?: string;
  size_bytes?: number;
  name?: string;
  code?: string;
};
let fileSaves: FileSave[] = [];
const ended = new Error("This SDK round has ended.");
let writeStop: Error | undefined;
let artifacts: Artifact[] = [];
type PrivateCapture = {
  fact: FileSave;
  path: string;
  directory: BigIntStats;
  file: BigIntStats;
  sha256: string;
};
let privateCaptures: PrivateCapture[] = [];

export function resetRoundFiles(files?: RoundFiles): void {
  current = undefined;
  saves = Promise.resolve();
  fileSaves = [];
  writeStop = files ? undefined : ended;
  artifacts = [];
  privateCaptures = [];
  sequence = 0;
  if (!files) return;
  const dirs = [files.upload_dir, files.download_dir, files.screenshot_dir];
  const ids = files.directory_ids;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length !== dirs.length))
    blockedPath();
  const directories = new Map<string, BigIntStats>();
  for (const [index, dir] of dirs.entries()) {
    const info = lstatSync(dir, { bigint: true });
    const id = ids?.[index];
    if (
      !info.isDirectory() ||
      !info.ino ||
      (ids !== undefined &&
        (!Array.isArray(id) ||
          id.length !== 2 ||
          id[0] !== String(info.dev) ||
          id[1] !== String(info.ino)))
    )
      blockedPath();
    directories.set(dir, info);
  }
  current = { ...files, directories };
}

export function roundFiles(): ActiveFiles {
  assertCurrentRound();
  if (!current) throw new Error("No active MCP run.");
  return current;
}

export function roundFileSaves(): FileSave[] {
  return fileSaves;
}

export function roundArtifacts(): Artifact[] {
  return [...artifacts].sort(
    (a, b) => (a.sequence ?? Infinity) - (b.sequence ?? Infinity),
  );
}

// Keep in sync with SafeBasename and SessionFiles::portable_name.
function validName(name: string): boolean {
  return (
    !!name &&
    name.isWellFormed() &&
    !/^\p{White_Space}+$/u.test(name) &&
    Buffer.byteLength(name) <= 255 &&
    !name.startsWith(".tmp-") &&
    !/[\p{Cc}\\/:<>"|?*]|[. ]$/u.test(name) &&
    !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]) *(?:\.|$)/i.test(name)
  );
}

function assertFileName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !validName(name))
    throw Object.assign(
      new Error("Use a single portable file name without reserved characters."),
      { code: "INVALID_FILE_NAME" },
    );
}

function sessionPath(
  dir: "upload_dir" | "download_dir",
  args: unknown[],
): string {
  assertMcpOperation();
  const name = args.length === 1 ? args[0] : undefined;
  // Validate the original argument before join() can normalize ../ or a/b.
  assertFileName(name);
  const files = roundFiles();
  verifyDirectory(files[dir], files.directories.get(files[dir]));
  return join(files[dir], name);
}

export const mcpFileHelpers = Object.freeze({
  uploadPath: (...args: unknown[]) => sessionPath("upload_dir", args),
  downloadPath: (...args: unknown[]) => sessionPath("download_dir", args),
});

function contains(dir: string, path: string): boolean {
  const name = relative(dir, path);
  return !isAbsolute(name) && name !== ".." && !name.startsWith(".." + sep);
}

function unavailableInput(): never {
  throw Object.assign(
    new Error(
      "The selected file changed, expired or is unavailable. Check the original file before uploading.",
    ),
    { code: "FILE_VERSION_UNAVAILABLE" },
  );
}

async function digestFile(
  path: string,
  handle: FileHandle,
  signal?: AbortSignal,
) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, {
    fd: handle,
    autoClose: false,
    signal,
  }))
    hash.update(chunk);
  return hash.digest("hex");
}

// A chooser and a direct input both send paths to Chromium. Validate only
// selected imports, then recheck the whole selection after the last await.
export async function withVerifiedFileInputs(
  paths: string[],
  send: () => Promise<void>,
): Promise<void> {
  if (!isMcpMode() || !paths.length) return send();
  assertMcpOperation();
  const files = roundFiles();
  const checked = new Map<string, BigIntStats>();
  for (const path of paths) {
    if (checked.has(path)) continue;
    const dir = [...files.directories.keys()].find((d) => contains(d, path));
    if (!dir) continue;
    verifyDirectory(dir, files.directories.get(dir));
    if (dirname(path) !== dir) blockedPath();
    const identity = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!identity?.isFile() || !identity.ino || identity.nlink !== 1n)
      unavailableInput();
    checked.set(path, identity);
    if (dir !== files.upload_dir) continue;
    const version = files.file_limits?.upload_versions?.find(
      ([name]) => name === basename(path),
    );
    if (!version || identity.size !== BigInt(version[1])) unavailableInput();
    const input = await open(path, readFlags).catch(unavailableInput);
    try {
      assertMcpOperation();
      if (
        !sameFileVersion(await input.stat({ bigint: true }), identity) ||
        (await digestFile(path, input, ambientAbortSignal())) !== version[2]
      )
        unavailableInput();
    } finally {
      await input.close();
    }
  }
  assertMcpOperation();
  // A spelling outside the managed roots may still resolve to a selected
  // import. Reject aliases at dispatch so they cannot skip the version check.
  for (const path of paths) {
    if (checked.has(path)) continue;
    let actual: string;
    try {
      actual = realpathSync.native(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      unavailableInput();
    }
    for (const dir of files.directories.keys()) {
      if (contains(realpathSync.native(dir), actual)) blockedPath();
    }
  }
  for (const [path, identity] of checked) {
    const dir = dirname(path);
    verifyDirectory(dir, files.directories.get(dir));
    if (
      !sameFileVersion(
        lstatSync(path, { bigint: true, throwIfNoEntry: false }),
        identity,
      )
    )
      unavailableInput();
  }
  return send();
}

class SaveError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly saved: boolean | null = false,
  ) {
    super(message);
  }
}

class DirectoryChanged extends SaveError {
  constructor() {
    super(
      "PATH_ESCAPE_BLOCKED",
      "The file directory changed or is unavailable.",
    );
  }
}

function rejectUploadWrite(): never {
  throw new SaveError(
    "UPLOAD_READ_ONLY",
    "The upload directory is read-only. Use downloadPath(name) to save output.",
  );
}

function blockedPath(): never {
  throw new SaveError(
    "PATH_ESCAPE_BLOCKED",
    "Use downloadPath(name) to save into managed storage.",
  );
}

// The private screenshot directory is exclusively for generated originals.
// Explicit managed names must be direct children of the download directory.
function destinationType(files: ActiveFiles, path: string): FileSave["target"] {
  // dirname and basename both discard a trailing separator. Reject it
  // before a fetch can send a request to the website.
  if (
    path.endsWith(sep) ||
    (sep === "\\" && path.endsWith("/")) ||
    [".", "..", ""].includes(basename(path)) ||
    path.includes("\0") ||
    !path.isWellFormed()
  )
    throw new SaveError(
      "INVALID_FILE_NAME",
      "Choose a file path with a final filename.",
    );
  if (contains(files.upload_dir, path)) rejectUploadWrite();
  if (contains(files.screenshot_dir, path)) blockedPath();
  if (contains(files.download_dir, path)) {
    if (dirname(path) !== files.download_dir || !validName(basename(path)))
      throw new SaveError(
        "INVALID_FILE_NAME",
        "Use a single portable filename in downloadPath(name).",
      );
    verifyDirectory(
      files.download_dir,
      files.directories.get(files.download_dir),
    );
    return "downloads";
  }

  let parent = dirname(path);
  for (const [dir, identity] of files.directories)
    verifyDirectory(dir, identity);
  while (
    !lstatSync(parent, { throwIfNoEntry: false }) &&
    dirname(parent) !== parent
  )
    parent = dirname(parent);
  const actual = realpathSync.native(parent);
  if (contains(realpathSync.native(files.upload_dir), actual))
    rejectUploadWrite();
  if (
    [files.download_dir, files.screenshot_dir].some((dir) =>
      contains(realpathSync.native(dir), actual),
    )
  )
    blockedPath();
  return "external";
}

function checkWrite(): void {
  if (writeStop) throw writeStop;
  assertMcpOperation();
}

export function closeRoundWrites(reason?: Error): Promise<void> {
  // Wait through private-name cleanup, including a link already in flight.
  writeStop = reason ?? ended;
  return saves;
}

// Each round starts with a fresh usage snapshot. Serialize all writes, even
// the external + managed pair, so quota changes need no speculative reserve.
function save(files: RoundFiles, action: () => Promise<void>): Promise<void> {
  const pending = saves.then(async () => {
    try {
      checkWrite();
      if (current !== files) throw ended;
      await action();
    } catch (error) {
      if (error !== ended) throw error;
    }
  });
  saves = pending.catch(() => {});
  return pending;
}

function checkQuota(
  files: RoundFiles,
  size: number,
  target: FileSave["target"],
): void {
  if (files.usageUncertain)
    throw new SaveError(
      "FILE_SAVE_FAILED",
      "Managed storage usage is uncertain until the next round. Check saved files before continuing.",
    );
  const limits = files.file_limits;
  if (limits?.usage_unavailable)
    throw new SaveError(
      "DEVICE_STORAGE_UNAVAILABLE",
      "Managed storage usage could not be measured. Check storage before saving.",
    );
  const captureBudget =
    target === "screenshots" &&
    (limits?.capture_files_left !== undefined ||
      limits?.capture_bytes_left !== undefined);
  if (
    !limits ||
    ![
      limits.max_artifacts,
      limits.max_file_bytes,
      limits.max_space_bytes,
      limits.max_space_files,
      limits.used_bytes,
      limits.used_files,
      ...(captureBudget
        ? [limits.capture_files_left, limits.capture_bytes_left]
        : []),
      size,
    ].every((n) => Number.isSafeInteger(n) && n >= 0)
  ) {
    throw new SaveError(
      "FILE_SAVE_FAILED",
      "Managed file limits are unavailable. Update ego-browser MCP.",
    );
  }
  if (artifacts.length >= limits.max_artifacts)
    throw new SaveError(
      "ARTIFACT_LIMIT_EXCEEDED",
      "The artifact count limit for this round was reached.",
    );
  if (size > limits.max_file_bytes)
    throw new SaveError(
      "FILE_TOO_LARGE",
      "The file exceeds the managed file size limit.",
    );
  if (
    captureBudget &&
    (limits.capture_files_left === 0 ||
      limits.capture_bytes_left === 0 ||
      size > limits.capture_bytes_left)
  )
    throw new SaveError(
      "DEVICE_FILE_QUOTA_EXCEEDED",
      "The private screenshot limit was reached. Storage is reserved for downloads.",
    );
  if (
    limits.used_files >= limits.max_space_files ||
    size > limits.max_space_bytes - limits.used_bytes
  )
    throw new SaveError(
      "DEVICE_FILE_QUOTA_EXCEEDED",
      "This save would exceed the managed file count or storage limit.",
    );
}

function collision(fact: FileSave): SaveError {
  const next =
    fact.operation === "download"
      ? "Only if caught in this round, reuse this Download with another authorized name. Do not repeat the click."
      : fact.stage === "response_received"
        ? "The page received a response. Do not repeat the request."
        : "Choose an unused name before saving.";
  return new SaveError(
    "FILE_ALREADY_EXISTS",
    "The destination already exists. " + next,
  );
}

function failed(fact: FileSave, error: unknown): never {
  if (
    error instanceof DirectoryChanged &&
    (fact.stage === "response_received" || fact.stage === "download_received")
  )
    error.message +=
      " A browser action may have taken effect. Do not repeat the request to retrieve the file.";
  const failure =
    error instanceof SaveError
      ? error
      : new SaveError(
          "FILE_SAVE_FAILED",
          error instanceof DownloadChanged
            ? error.message
            : 'Could not save to this destination. Check write permissions and hard-link support. See help("download").',
          fact.saved,
        );
  fact.code = failure.code;
  if (
    error === ended ||
    error === writeStop ||
    (error as Error)?.name === "AbortError"
  )
    throw error;
  checkWrite();
  throw failure;
}

function prepare(
  files: ActiveFiles,
  path: string,
  operation: FileSave["operation"],
  stage: FileSave["stage"],
  privateCapture?: "only" | "after_external",
): FileSave {
  checkWrite();
  if (fileSaves.length >= 256)
    throw new SaveError(
      "ARTIFACT_LIMIT_EXCEEDED",
      "The save limit for this round was reached.",
    );
  const fact: FileSave = {
    operation,
    target: "rejected",
    stage,
    saved: false,
    code: "INVALID_FILE_NAME",
  };
  // A completed download is a fact even if destination validation throws.
  // Never include a rejected path or an arbitrary exception in the receipt.
  fileSaves.push(fact);
  if (operation === "download") assertDownloadPath(path);
  try {
    if (privateCapture)
      verifyDirectory(
        files.screenshot_dir,
        files.directories.get(files.screenshot_dir),
      );
    const target = privateCapture
      ? "screenshots"
      : destinationType(files, path);
    fact.target = target;
    if (target !== "external") fact.name = basename(path);
    if (lstatSync(path, { throwIfNoEntry: false })) throw collision(fact);
    // Always save an explicit external original before checking its optional copy.
    if (target !== "external" && privateCapture !== "after_external")
      checkQuota(files, 0, target);
    fact.code =
      stage === "before_capture" ? "CAPTURE_FAILED" : "FILE_SAVE_FAILED";
    return fact;
  } catch (error) {
    failed(fact, error);
  }
}

// Only mark a request as started immediately before its page evaluation.
// Resolution and activation can fail before the page has seen any request.
export function prepareFetchSave(path: string) {
  if (!isMcpMode()) return;
  const files = roundFiles();
  const fact = prepare(files, path, "fetch", "before_request");
  return {
    start() {
      checkWrite();
      if (fact.target === "downloads") {
        try {
          verifyDirectory(
            files.download_dir,
            files.directories.get(files.download_dir),
          );
        } catch (error) {
          failed(fact, error);
        }
      }
      fact.stage = "request_started";
      fact.code = "REQUEST_UNCONFIRMED";
    },
    response() {
      fact.stage = "response_received";
      fact.code = "FILE_SAVE_FAILED";
      return fact;
    },
  };
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && a.dev === b.dev && a.ino === b.ino;
}

function verifyDirectory(path: string, expected: BigIntStats): void {
  let actual: BigIntStats;
  try {
    actual = lstatSync(path, { bigint: true });
  } catch {
    // Never include the managed path in a diagnostic.
  }
  if (
    !expected ||
    !actual?.isDirectory() ||
    !actual.ino ||
    actual.dev !== expected.dev ||
    actual.ino !== expected.ino ||
    actual.birthtimeNs !== expected.birthtimeNs
  )
    throw new DirectoryChanged();
}

async function discardCapture(
  files: ActiveFiles,
  capture: PrivateCapture,
  signal: AbortSignal,
  deadline: number,
): Promise<void> {
  const { path, directory, file, sha256, fact } = capture;
  verifyDirectory(dirname(path), directory);
  if (!sameFileVersion(lstatSync(path, { bigint: true }), file)) return;
  const handle = await open(path, readFlags);
  try {
    if (!sameFileVersion(fstatSync(handle.fd, { bigint: true }), file)) return;
    if (
      (await digestFile(path, handle, signal)) !== sha256 ||
      signal.aborted ||
      files !== current ||
      Date.now() >= deadline
    )
      return;
    // Keep the verified descriptor open through the final same-turn checks.
    if (
      sameFileVersion(fstatSync(handle.fd, { bigint: true }), file) &&
      unlinkOwned(path, directory, (actual) => sameFileVersion(actual, file))
    )
      fileSaves = fileSaves.filter((save) => save !== fact);
  } finally {
    await handle.close();
  }
}

// Only after closeRoundWrites settles. A sibling can fail between publication
// on disk and recording the artifact. Never collect an explicit save or a
// private capture in the outgoing manifest, even on a failed script.
export async function discardPrivateCaptures(
  deadline: number,
  published: Artifact[],
): Promise<void> {
  const files = current;
  const remaining = deadline - Date.now();
  if (!files || !writeStop || !privateCaptures.length || remaining <= 0) return;
  const keep = new Set(
    published
      .filter((a) => a.source === "screenshots" && a.run_id === files.run_id)
      .map((a) => a.name),
  );
  const pending = privateCaptures.filter((c) => !keep.has(c.fact.name));
  if (!pending.length) return;
  const signal = AbortSignal.timeout(remaining);
  // Aborting a stream cannot interrupt a read already in the OS.
  const expired = new Promise<void>((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
  for (const capture of pending) {
    if (files !== current || signal.aborted || Date.now() >= deadline) return;
    try {
      await Promise.race([
        discardCapture(files, capture, signal, deadline),
        expired,
      ]);
    } catch {
      // An uncertain identity or slow disk leaves the copy for TTL cleanup.
    }
  }
}

// Avoid queuing a second filesystem job between validation and removal.
// An external process may still rename an entry at the system-call boundary.
function unlinkOwned(
  path: string,
  directory: BigIntStats,
  matches: (actual: BigIntStats) => boolean,
): boolean {
  try {
    verifyDirectory(dirname(path), directory);
    if (!matches(lstatSync(path, { bigint: true }))) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

// Link publishes a closed file without replacing a concurrent winner. Never
// fall back to rename or a direct copy when a volume cannot provide this.
async function writeNew(
  files: ActiveFiles,
  path: string,
  source: Buffer | { handle: FileHandle; verify: () => void; size: number },
  fact: FileSave,
  screenshot?: Pick<
    Artifact,
    "sequence" | "page" | "emit" | "mime_type" | "width" | "height"
  >,
): Promise<void> {
  const target = fact.target;
  if (target === "rejected") blockedPath();
  const managed = target !== "external";
  const requestedPath = path;
  let temp: string;
  const hash = createHash("sha256");
  let created = false;
  let owned: BigIntStats | undefined;
  let directory: BigIntStats | undefined;
  let size = 0;
  try {
    size = Buffer.isBuffer(source) ? source.length : source.size;
    if (managed) {
      checkQuota(files, size, target);
      directory = files.directories.get(dirname(path));
    } else {
      await mkdir(dirname(path), { recursive: true });
      // External paths such as /tmp on macOS can have a symlink parent.
      // Pin the existing destination directory before staging and publication.
      path = join(realpathSync.native(dirname(path)), basename(path));
      if (destinationType(files, path) !== "external") blockedPath();
      directory = lstatSync(dirname(path), { bigint: true });
    }
    temp = join(dirname(path), ".tmp-" + randomBytes(16).toString("hex"));
    checkWrite();
    verifyDirectory(dirname(path), directory);
    const handle = await open(temp, "wx", 0o600);
    created = true;
    try {
      owned = await handle.stat({ bigint: true });
      verifyDirectory(dirname(path), directory);
      if (!sameFileVersion(lstatSync(temp, { bigint: true }), owned))
        blockedPath();
      let written = 0;
      const chunks = Buffer.isBuffer(source)
        ? [source]
        : source.handle.createReadStream({ autoClose: false });
      for await (const chunk of chunks) {
        checkWrite();
        if (!written) verifyDirectory(dirname(path), directory);
        written += chunk.length;
        if (written > size) throw new DownloadChanged();
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
      if (written !== size) throw new DownloadChanged();
      owned = await handle.stat({ bigint: true });
    } finally {
      await handle.close();
    }
    checkWrite();
    if (!Buffer.isBuffer(source)) source.verify();
    verifyDirectory(dirname(path), directory);
    const staged = lstatSync(temp, { bigint: true });
    if (!sameFileVersion(staged, owned) || staged.size !== BigInt(size))
      blockedPath();
    try {
      await link(temp, path);
      // The directory can move before link returns. Confirm the final name
      // and its version after dropping the temporary name.
      fact.saved = null;
    } catch (error) {
      // A failed link on a remote volume can still leave a destination.
      // Only a proven conflict can advise reusing the same Download.
      const existing = await lstat(path, { bigint: true }).catch((cause) =>
        cause.code === "ENOENT" ? undefined : null,
      );
      if (existing === null || (existing && sameFile(existing, owned))) {
        fact.saved = null;
        throw new SaveError(
          "FILE_SAVE_UNCONFIRMED",
          "Could not confirm the destination. Do not repeat the browser action.",
          null,
        );
      }
      if (error.code === "EEXIST" && existing) throw collision(fact);
      throw error;
    }
  } catch (error) {
    failed(fact, error);
  } finally {
    // The server counts directory entries, including both names after link().
    // If even the first fstat failed, never delete by name or guess usage.
    if (
      created &&
      (!owned ||
        !unlinkOwned(
          temp,
          directory,
          (actual) =>
            sameFile(actual, owned) &&
            actual.birthtimeNs === owned.birthtimeNs &&
            actual.nlink <= 2n,
        ))
    ) {
      if (managed) files.usageUncertain = true;
      fact.cleanup_failed = true;
      if (fact.saved === false) {
        fact.code = "FILE_SAVE_UNCONFIRMED";
        throw new SaveError(
          fact.code,
          "Could not verify temporary file cleanup. Check the destination and do not repeat the browser action.",
          false,
        );
      }
    }
    if (managed && fact.saved !== false) {
      files.file_limits.used_files++;
      files.file_limits.used_bytes += size;
      if (
        target === "screenshots" &&
        files.file_limits.capture_files_left !== undefined
      ) {
        files.file_limits.capture_files_left--;
        files.file_limits.capture_bytes_left -= size;
      }
    }
  }
  let result: BigIntStats;
  try {
    verifyDirectory(dirname(path), directory);
    // An external alias can move independently of its pinned directory.
    result = lstatSync(requestedPath, { bigint: true });
  } catch {
    // A link may already have succeeded in a directory we can no longer verify.
  }
  if (
    !result ||
    !sameFile(result, owned) ||
    result.nlink !== 1n ||
    result.birthtimeNs !== owned.birthtimeNs ||
    result.size !== BigInt(size) ||
    result.mtimeNs !== owned.mtimeNs
  ) {
    fact.saved = null;
    fact.code = "FILE_SAVE_UNCONFIRMED";
    throw new SaveError(
      fact.code,
      "The saved file could not be verified. Do not repeat the browser action.",
      null,
    );
  }
  fact.saved = true;
  delete fact.code;
  if (!managed || current !== files) return;
  const sha256 = hash.digest("hex");
  fact.sha256 = sha256;
  fact.size_bytes = size;
  // Record explicit saves in the same turn as verification, even if shutdown
  // began during link(). The session still withholds all output on takeover.
  // In-flight private copies instead remain eligible for round-end cleanup.
  if (target === "screenshots") {
    privateCaptures.push({ path, directory, file: result, sha256, fact });
    checkWrite();
  }
  artifacts.push({
    kind: screenshot ? "screenshot" : "download",
    source: target,
    run_id: files.run_id,
    name: fact.name,
    sha256,
    size_bytes: size,
    ...screenshot,
  });
}

/** Reserve order before the Page resolves. Capture the bytes exactly once. */
export function reserveScreenshot(
  page: string,
  path: string | undefined,
  emit = true,
) {
  if (!isMcpMode()) return;
  const files = roundFiles();
  const explicit = path && prepare(files, path, "screenshot", "before_capture");
  const order = ++sequence;
  const privatePath = join(
    files.screenshot_dir,
    `ego-image-${order}-${randomBytes(8).toString("hex")}.png`,
  );
  const external = explicit?.target === "external" ? explicit : undefined;
  const original =
    explicit && !external
      ? explicit
      : !path || emit
        ? prepare(
            files,
            privatePath,
            "screenshot",
            "before_capture",
            external ? "after_external" : "only",
          )
        : undefined;
  return {
    path: path ?? privatePath,
    record: (bytes: Buffer) => {
      for (const fact of [external, original]) {
        if (!fact) continue;
        fact.stage = "captured";
        fact.code = "FILE_SAVE_FAILED";
      }
      return save(files, async () => {
        if (external) await writeNew(files, path, bytes, external);
        if (!original) return;
        checkWrite();
        const png =
          bytes.length >= 24 &&
          bytes.toString("ascii", 1, 4) === "PNG" &&
          bytes.toString("ascii", 12, 16) === "IHDR";
        await writeNew(
          files,
          original === explicit ? path : privatePath,
          bytes,
          original,
          {
            sequence: order,
            page,
            emit,
            mime_type: "image/png",
            width: png ? bytes.readUInt32BE(16) : undefined,
            height: png ? bytes.readUInt32BE(20) : undefined,
          },
        ).catch((error) => {
          if (!external?.saved || !(error instanceof SaveError)) throw error;
          throw new SaveError(
            error.code === "DEVICE_STORAGE_UNAVAILABLE"
              ? error.code
              : "FILE_SAVE_FAILED",
            "The external screenshot was saved. The managed copy could not be confirmed. Check the external file.",
            true,
          );
        });
        checkWrite();
      });
    },
  };
}

export async function saveDownload(
  destination: string,
  source: Buffer | DownloadSource | string,
  request?: FileSave,
): Promise<void> {
  // A Download carries the identity captured at completion. Internal callers
  // with a path must also pin its version before joining the write queue.
  const input =
    typeof source === "string"
      ? { path: source, identity: lstatSync(source, { bigint: true }) }
      : source;
  if (!isMcpMode()) {
    await mkdir(dirname(destination), { recursive: true });
    return Buffer.isBuffer(input)
      ? writeFile(destination, input)
      : copyDownload(input, destination);
  }
  checkWrite();
  const files = roundFiles();
  const fact =
    request ?? prepare(files, destination, "download", "download_received");
  await save(files, async () => {
    if (Buffer.isBuffer(input)) await writeNew(files, destination, input, fact);
    else
      await withDownloadSource(input, (handle, verify) =>
        writeNew(
          files,
          destination,
          { handle, verify, size: Number(input.identity.size) },
          fact,
        ),
      ).catch((error) => {
        // writeNew already records and formats failures after opening.
        if (error instanceof DownloadChanged) failed(fact, error);
        throw error;
      });
    if (fact.target === "downloads") checkWrite();
  });
}
