import { createHash, randomBytes } from "node:crypto";
import {
  type BigIntStats,
  createReadStream,
  lstatSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { assertDownloadPath } from "./driver/file-path.js";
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
  usageUncertain?: boolean;
  file_limits?: {
    max_artifacts: number;
    max_file_bytes: number;
    max_space_bytes: number;
    max_space_files: number;
    used_bytes: number;
    used_files: number;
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

let current: RoundFiles | undefined;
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
  name?: string;
  code?: string;
};
let fileSaves: FileSave[] = [];
const ended = new Error("This SDK round has ended.");
let writeStop: Error | undefined;
let artifacts: Artifact[] = [];
type PrivateCapture = {
  path: string;
  directory: BigIntStats;
  file: BigIntStats;
  sha256: string;
};
let privateCaptures: PrivateCapture[] = [];

export function resetRoundFiles(files?: RoundFiles): void {
  current = files;
  saves = Promise.resolve();
  fileSaves = [];
  writeStop = files ? undefined : ended;
  artifacts = [];
  privateCaptures = [];
  sequence = 0;
}

export function roundFiles(): RoundFiles {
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
  return join(roundFiles()[dir], name);
}

export const mcpFileHelpers = Object.freeze({
  uploadPath: (...args: unknown[]) => sessionPath("upload_dir", args),
  downloadPath: (...args: unknown[]) => sessionPath("download_dir", args),
});

function contains(dir: string, path: string): boolean {
  const name = relative(dir, path);
  return !isAbsolute(name) && name !== ".." && !name.startsWith(".." + sep);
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
function destinationType(files: RoundFiles, path: string): FileSave["target"] {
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
    if (!lstatSync(files.download_dir).isDirectory()) blockedPath();
    return "downloads";
  }

  let parent = dirname(path);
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
  const failure =
    error instanceof SaveError
      ? error
      : new SaveError(
          "FILE_SAVE_FAILED",
          'Could not save to this destination. Check write permissions and hard-link support. See help("download").',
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
  files: RoundFiles,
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
  const fact = prepare(roundFiles(), path, "fetch", "before_request");
  return {
    start() {
      checkWrite();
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

function stillOwned({ path, directory, file }: PrivateCapture): boolean {
  const parent = lstatSync(dirname(path), { bigint: true });
  if (
    !parent.isDirectory() ||
    parent.ino === 0n ||
    parent.dev !== directory.dev ||
    parent.ino !== directory.ino
  )
    return false;
  const actual = lstatSync(path, { bigint: true });
  return (
    actual.ino !== 0n &&
    sameFile(actual, file) &&
    actual.nlink === 1n &&
    actual.size === file.size &&
    actual.ctimeNs === file.ctimeNs &&
    actual.mtimeNs === file.mtimeNs &&
    actual.birthtimeNs === file.birthtimeNs
  );
}

async function verifyCapture(
  path: string,
  signal: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal }))
    hash.update(chunk);
  return hash.digest("hex");
}

// Only after closeRoundWrites settled and the entire manifest was withheld.
// An uncertain identity or a slow disk leaves the copy for normal TTL cleanup.
export async function discardPrivateCaptures(deadline: number): Promise<void> {
  const files = current;
  const remaining = deadline - Date.now();
  if (!files || !writeStop || !privateCaptures.length || remaining <= 0) return;
  const signal = AbortSignal.timeout(remaining);
  // Aborting a stream cannot interrupt a read already in the OS.
  const expired = new Promise<void>((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
  for (const capture of privateCaptures) {
    if (files !== current || signal.aborted || Date.now() >= deadline) return;
    try {
      if (!stillOwned(capture)) continue;
      const digest = await Promise.race([
        verifyCapture(capture.path, signal),
        expired,
      ]);
      // Keep the last identity check and unlink in the same JS turn.
      if (
        digest === capture.sha256 &&
        files === current &&
        Date.now() < deadline &&
        stillOwned(capture)
      )
        unlinkSync(capture.path);
    } catch {
      // Never change the outcome or expose a private path on cleanup failure.
    }
  }
}

async function removeOwnedTemp(
  path: string,
  owned?: BigIntStats,
): Promise<boolean> {
  if (!owned) return false;
  try {
    if (!sameFile(await lstat(path, { bigint: true }), owned)) return false;
    await unlink(path);
    return true;
  } catch {
    return false;
  }
}

// Link publishes a closed file without replacing a concurrent winner. Never
// fall back to rename or a direct copy when a volume cannot provide this.
async function writeNew(
  files: RoundFiles,
  path: string,
  source: Buffer | string,
  fact: FileSave,
): Promise<{ size_bytes: number; sha256: string }> {
  const managed = fact.target !== "external";
  const temp = join(dirname(path), ".tmp-" + randomBytes(16).toString("hex"));
  const hash = createHash("sha256");
  let created = false;
  let owned: BigIntStats | undefined;
  let directory: BigIntStats | undefined;
  let size = 0;
  try {
    size =
      typeof source === "string" ? (await stat(source)).size : source.length;
    if (managed) {
      checkQuota(files, size, fact.target);
      directory = await lstat(dirname(path), { bigint: true });
      if (!directory.isDirectory()) blockedPath();
    } else {
      await mkdir(dirname(path), { recursive: true });
      if (destinationType(files, path) !== "external") blockedPath();
    }
    checkWrite();
    const handle = await open(temp, "wx", 0o600);
    created = true;
    try {
      owned = await handle.stat({ bigint: true });
      let written = 0;
      const chunks =
        typeof source === "string" ? createReadStream(source) : [source];
      for await (const chunk of chunks) {
        checkWrite();
        written += chunk.length;
        if (written > size) throw new Error("Source changed during save.");
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
      if (written !== size) throw new Error("Source changed during save.");
    } finally {
      await handle.close();
    }
    const staged = await lstat(temp, { bigint: true });
    if (
      !sameFile(staged, owned) ||
      staged.nlink !== 1n ||
      staged.size !== BigInt(size)
    )
      blockedPath();
    checkWrite();
    try {
      await link(temp, path);
      fact.saved = true;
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
    if (created && !(await removeOwnedTemp(temp, owned))) {
      if (managed) files.usageUncertain = true;
      fact.code = "FILE_SAVE_UNCONFIRMED";
      throw new SaveError(
        fact.code,
        "Could not verify temporary file cleanup. Check the destination before continuing.",
        fact.saved,
      );
    }
    if (managed && fact.saved !== false) {
      files.file_limits.used_files++;
      files.file_limits.used_bytes += size;
      if (
        fact.target === "screenshots" &&
        files.file_limits.capture_files_left !== undefined
      ) {
        files.file_limits.capture_files_left--;
        files.file_limits.capture_bytes_left -= size;
      }
    }
  }
  const result = await lstat(path, { bigint: true }).catch(() => undefined);
  if (
    !result ||
    !sameFile(result, owned) ||
    result.nlink !== 1n ||
    result.size !== BigInt(size)
  ) {
    fact.saved = null;
    fact.code = "FILE_SAVE_UNCONFIRMED";
    throw new SaveError(
      fact.code,
      "The saved file could not be verified. Do not repeat the browser action.",
      null,
    );
  }
  delete fact.code;
  const sha256 = hash.digest("hex");
  // A handoff can stop record() immediately after an in-flight link succeeds.
  if (fact.target === "screenshots" && current === files)
    privateCaptures.push({ path, directory, file: result, sha256 });
  return { size_bytes: size, sha256 };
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
        const result = await writeNew(
          files,
          original === explicit ? path : privatePath,
          bytes,
          original,
        ).catch((error) => {
          if (!external?.saved || !(error instanceof SaveError)) throw error;
          throw new SaveError(
            "FILE_SAVE_FAILED",
            "The external screenshot was saved. The managed copy could not be confirmed. Check the external file.",
            true,
          );
        });
        checkWrite();
        const png =
          bytes.length >= 24 &&
          bytes.toString("ascii", 1, 4) === "PNG" &&
          bytes.toString("ascii", 12, 16) === "IHDR";
        artifacts.push({
          kind: "screenshot",
          source: original === explicit ? "downloads" : "screenshots",
          run_id: files.run_id,
          name: original.name,
          sequence: order,
          page,
          emit,
          mime_type: "image/png",
          width: png ? bytes.readUInt32BE(16) : undefined,
          height: png ? bytes.readUInt32BE(20) : undefined,
          ...result,
        });
      });
    },
  };
}

export async function saveDownload(
  destination: string,
  source: Buffer | string,
  request?: FileSave,
): Promise<void> {
  if (!isMcpMode()) {
    await mkdir(dirname(destination), { recursive: true });
    return typeof source === "string"
      ? copyFile(source, destination)
      : writeFile(destination, source);
  }
  checkWrite();
  const files = roundFiles();
  const fact =
    request ?? prepare(files, destination, "download", "download_received");
  await save(files, async () => {
    const result = await writeNew(files, destination, source, fact);
    if (fact.target !== "downloads") return;
    checkWrite();
    artifacts.push({
      kind: "download",
      source: "downloads",
      run_id: files.run_id,
      name: fact.name,
      ...result,
    });
  });
}
