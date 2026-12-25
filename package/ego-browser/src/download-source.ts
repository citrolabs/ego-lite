import {
  type BigIntStats,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { type FileHandle, copyFile, open } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

export type DownloadSource = { path: string; identity: BigIntStats };

export class DownloadChanged extends Error {
  constructor() {
    super(
      "The temporary download file changed or is no longer available. Do not repeat the browser action.",
    );
  }
}

export function sameFileVersion(
  actual: BigIntStats,
  expected: BigIntStats,
): boolean {
  return (
    !!actual?.isFile() &&
    actual.ino !== 0n &&
    actual.ino === expected.ino &&
    actual.dev === expected.dev &&
    actual.nlink === 1n &&
    actual.birthtimeNs === expected.birthtimeNs &&
    actual.size === expected.size &&
    actual.ctimeNs === expected.ctimeNs &&
    actual.mtimeNs === expected.mtimeNs
  );
}

// O_NONBLOCK also avoids waiting forever if a FIFO replaces a download.
export const readFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Hold the descriptor from verification through publication. A path check
// alone misses a queued replacement. A descriptor alone misses renames.
export async function withDownloadSource<T>(
  source: DownloadSource,
  use: (handle: FileHandle, verify: () => void) => Promise<T>,
): Promise<T> {
  const { path, identity } = source;
  const handle = await open(path, readFlags).catch(() => {
    throw new DownloadChanged();
  });
  const verify = () => {
    try {
      if (
        sameFileVersion(fstatSync(handle.fd, { bigint: true }), identity) &&
        sameFileVersion(lstatSync(path, { bigint: true }), identity)
      )
        return;
    } catch {
      // A vanished or inaccessible source is equally unusable.
    }
    throw new DownloadChanged();
  };
  try {
    verify();
    return await use(handle, verify);
  } finally {
    await handle.close();
  }
}

// Stage beside the browser's temporary download, so existing targets need
// only be writable. copyFile preserves CLI permissions, follows symlinks and
// updates the original inode when other names link to it.
export async function copyDownload(
  source: DownloadSource,
  destination: string,
): Promise<void> {
  await withDownloadSource(source, async (input, verify) => {
    // Staging would turn copyFile(source, source) into an overwrite. Follow
    // aliases just as copyFile does, but only after verifying the open source.
    const sameDestination = () =>
      sameFileVersion(
        statSync(destination, { bigint: true, throwIfNoEntry: false }),
        source.identity,
      );
    if (sameDestination()) return;
    const temp = join(
      dirname(source.path),
      ".tmp-" + randomBytes(16).toString("hex"),
    );
    const output = await open(temp, "wx+", 0o600);
    try {
      for await (const chunk of input.createReadStream({ autoClose: false }))
        await output.writeFile(chunk);
      await output.chmod(Number(source.identity.mode & 0o777n));
      const staged = fstatSync(output.fd, { bigint: true });
      if (
        !sameFileVersion(lstatSync(temp, { bigint: true }), staged) ||
        staged.size !== source.identity.size
      )
        throw new Error("The staged download changed.");
      verify();
      if (sameDestination()) return;
      // Keep using the verified descriptor when the OS exposes one as a
      // file path. Else keep the path check and copy in the same JS turn.
      if (process.platform === "darwin")
        await copyFile("/dev/fd/" + output.fd, destination);
      else if (process.platform === "linux")
        await copyFile("/proc/self/fd/" + output.fd, destination);
      else copyFileSync(temp, destination);
    } finally {
      try {
        if (
          sameFileVersion(
            lstatSync(temp, { bigint: true, throwIfNoEntry: false }),
            fstatSync(output.fd, { bigint: true }),
          )
        )
          unlinkSync(temp);
      } finally {
        await output.close();
      }
    }
  });
}
