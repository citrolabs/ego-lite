import { createHash, randomBytes } from "node:crypto";
import { createReadStream, lstatSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  assertCurrentRound,
  assertMcpOperation,
  isMcpMode,
  mcpUserInControl,
} from "./mcp-context.js";
import { throwIfAmbientAborted } from "./plugin-hooks.js";

export type RoundFiles = {
  run_id: string;
  upload_dir: string;
  download_dir: string;
  screenshot_dir: string;
  file_limits?: {
    max_artifacts: number;
    max_file_bytes: number;
    max_space_bytes: number;
    max_space_files: number;
    used_bytes: number;
    used_files: number;
  };
};

type Artifact = {
  kind: "screenshot" | "download";
  run_id: string;
  name: string;
  display_name?: string;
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
let submitted: Promise<void> | undefined;
const ended = new Error("This SDK round has ended.");
let writeStop: Error | undefined;
let artifacts: Artifact[] = [];

export function resetRoundFiles(files?: RoundFiles): void {
  current = files;
  saves = Promise.resolve();
  submitted = undefined;
  writeStop = files ? undefined : ended;
  artifacts = [];
  sequence = 0;
}

export function roundFiles(): RoundFiles {
  assertCurrentRound();
  if (!current) throw new Error("No active MCP run.");
  return current;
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

function rejectUploadWrite(): never {
  throw Object.assign(
    new Error(
      "The upload directory is read-only. Use downloadPath(name) to save output.",
    ),
    { code: "UPLOAD_READ_ONLY" },
  );
}

function managedDirectory(files: RoundFiles, path: string): string | undefined {
  if (contains(files.upload_dir, path)) rejectUploadWrite();
  for (const dir of [files.download_dir, files.screenshot_dir]) {
    if (!contains(dir, path)) continue;
    // relative() alone would normalize a symlink followed by ".." before
    // the filesystem can resolve it. Managed saves are direct children only.
    assertFileName(dirname(path) === dir ? basename(path) : undefined);
    return dir;
  }
  // Explicit local output paths are supported too. Do not let an alias of
  // the input directory or a linked file turn a save into an upload overwrite.
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1))
    throw Object.assign(new Error("Cannot overwrite a link or a non-file."), {
      code: "PATH_ESCAPE_BLOCKED",
    });
  let parent = dirname(path);
  while (
    !lstatSync(parent, { throwIfNoEntry: false }) &&
    dirname(parent) !== parent
  )
    parent = dirname(parent);
  const actual = realpathSync.native(parent);
  if (contains(realpathSync.native(files.upload_dir), actual))
    rejectUploadWrite();
  // An external path that resolves into managed storage must not bypass
  // quota accounting or publish a file under an ambiguous name.
  if (
    [files.download_dir, files.screenshot_dir].some((dir) =>
      contains(realpathSync.native(dir), actual),
    )
  )
    throw Object.assign(
      new Error("Use downloadPath(name) to save into managed storage."),
      { code: "PATH_ESCAPE_BLOCKED" },
    );
}

/** Reject an invalid managed saveAs before sending the page's request. */
export function checkDownloadPath(path: string): void {
  if (isMcpMode()) managedDirectory(roundFiles(), path);
}

function checkWrite(): void {
  if (writeStop) throw writeStop;
  assertCurrentRound();
  throwIfAmbientAborted();
  if (mcpUserInControl())
    throw Object.assign(new Error("The user has taken control."), {
      code: "EGO_TASK_SPACE_USER_IN_CONTROL",
    });
}

// Saves are serialized, so only one filesystem write can be outstanding.
// An I/O rejection settles the write and still reaches its original caller.
function submitWrite(write: () => Promise<void>): Promise<void> {
  checkWrite();
  const operation = write();
  submitted = operation.catch(() => {});
  return operation;
}

export function closeRoundWrites(reason?: Error): Promise<void> | undefined {
  // Block queued saves and any second copy, even in a plugin's own abort context.
  writeStop = reason ?? ended;
  return submitted;
}

// Serializing saves also handles concurrent overwrites and the explicit copy
// of a screenshot. A new round starts with fresh on-disk totals from MCP.
function save(files: RoundFiles, action: () => Promise<void>): Promise<void> {
  const pending = saves.then(async () => {
    try {
      checkWrite();
      if (current !== files) throw ended;
      await action();
    } catch (error) {
      // An unawaited save need not reject just because its script has ended.
      // Preserve explicit interruption, ownership and filesystem errors.
      if (error !== ended) throw error;
    }
  });
  saves = pending.catch(() => {});
  return pending;
}

async function checkQuota(
  files: RoundFiles,
  targets: string[],
  size: number,
  publish: boolean,
): Promise<void> {
  if (!targets.length) return;
  const limits = files.file_limits;
  if (
    !limits ||
    ![
      limits.max_artifacts,
      limits.max_file_bytes,
      limits.max_space_bytes,
      limits.max_space_files,
      limits.used_bytes,
      limits.used_files,
      size,
    ].every((n) => Number.isSafeInteger(n) && n >= 0)
  ) {
    throw new Error(
      "Managed file limits are unavailable. Update ego-browser MCP.",
    );
  }
  if (publish && artifacts.length >= limits.max_artifacts) {
    throw Object.assign(
      new Error("The artifact count limit for this round was reached."),
      { code: "ARTIFACT_LIMIT_EXCEEDED" },
    );
  }
  if (size > limits.max_file_bytes) {
    throw Object.assign(
      new Error("The file exceeds the managed file size limit."),
      { code: "FILE_TOO_LARGE" },
    );
  }
  let bytes = limits.used_bytes;
  let count = limits.used_files;
  for (const target of targets) {
    if (!(await lstat(dirname(target))).isDirectory())
      throw new Error("Invalid managed file directory.");
    let old;
    try {
      old = await lstat(target);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (old && (!old.isFile() || old.nlink !== 1)) {
      throw Object.assign(new Error("Cannot overwrite a link or a non-file."), {
        code: "PATH_ESCAPE_BLOCKED",
      });
    }
    if (!old) count++;
    bytes = Math.max(0, bytes - (old?.size ?? 0)) + size;
  }
  if (count > limits.max_space_files || bytes > limits.max_space_bytes) {
    throw Object.assign(
      new Error(
        "This save would exceed the managed file count or storage limit.",
      ),
      { code: "DEVICE_FILE_QUOTA_EXCEEDED" },
    );
  }
  checkWrite();
  // Reserve before the first write. On I/O failure a partial file may remain,
  // so keep its budget until MCP measures the directories again.
  limits.used_files = count;
  limits.used_bytes = bytes;
}

/** Reserve order before the Page resolves. The native capture supplies the bytes once. */
export function reserveScreenshot(
  page: string,
  path: string | undefined,
  emit = true,
) {
  if (!isMcpMode()) return;
  const files = roundFiles();
  const dir = path && managedDirectory(files, path);
  const publish =
    emit || !path || dir === files.download_dir || dir === files.screenshot_dir;
  // A published screenshot always needs a fresh private copy. The serialized
  // save checks again after capture, once the exact byte count is known.
  if (
    publish &&
    files.file_limits &&
    files.file_limits.used_files >= files.file_limits.max_space_files
  ) {
    throw Object.assign(
      new Error("The managed file count limit was reached."),
      { code: "DEVICE_FILE_QUOTA_EXCEEDED" },
    );
  }
  const order = ++sequence;
  const name = `ego-image-${order}-${randomBytes(8).toString("hex")}.png`;
  const managed = join(files.screenshot_dir, name);
  return {
    path: path ?? managed,
    record: (bytes: Buffer) =>
      save(files, async () => {
        const targets = publish ? [managed] : [];
        if (path && dir) targets.push(path);
        await checkQuota(files, targets, bytes.length, publish);
        if (path) {
          if (!dir) await mkdir(dirname(path), { recursive: true });
          await submitWrite(() => writeFile(path, bytes));
        }
        if (!publish) return;
        await submitWrite(() =>
          writeFile(managed, bytes, { flag: "wx", mode: 0o600 }),
        );
        checkWrite();
        const png =
          bytes.length >= 24 &&
          bytes.toString("ascii", 1, 4) === "PNG" &&
          bytes.toString("ascii", 12, 16) === "IHDR";
        artifacts.push({
          kind: "screenshot",
          run_id: files.run_id,
          name,
          display_name: dir === files.download_dir ? basename(path) : undefined,
          sequence: order,
          page,
          emit,
          mime_type: "image/png",
          width: png ? bytes.readUInt32BE(16) : undefined,
          height: png ? bytes.readUInt32BE(20) : undefined,
          size_bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
      }),
  };
}

/** Check managed targets before copying. Hash the source of this save only. */
export async function saveDownload(
  destination: string,
  source: Buffer | string,
): Promise<void> {
  const write = () =>
    typeof source === "string"
      ? copyFile(source, destination)
      : writeFile(destination, source);
  if (!isMcpMode()) {
    await mkdir(dirname(destination), { recursive: true });
    return write();
  }
  checkWrite();
  const files = roundFiles();
  const dir = managedDirectory(files, destination);
  await save(files, async () => {
    if (!dir) {
      await mkdir(dirname(destination), { recursive: true });
      return submitWrite(write);
    }
    const publish = dir === files.download_dir;
    const size =
      typeof source === "string" ? (await stat(source)).size : source.length;
    await checkQuota(files, [destination], size, publish);
    await submitWrite(write);
    if (!publish) return;
    checkWrite();
    const hash = createHash("sha256");
    if (typeof source === "string") {
      for await (const chunk of createReadStream(source)) {
        checkWrite();
        hash.update(chunk);
      }
    } else {
      hash.update(source);
    }
    checkWrite();
    artifacts.push({
      kind: "download",
      run_id: files.run_id,
      name: basename(destination),
      sha256: hash.digest("hex"),
      size_bytes: size,
    });
  });
}
