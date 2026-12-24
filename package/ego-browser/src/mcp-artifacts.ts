import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertCurrentRound,
  isMcpMode,
  mcpUserInControl,
} from "./mcp-context.js";
import { throwIfAmbientAborted } from "./plugin-hooks.js";

export type RoundFiles = {
  run_id: string;
  upload_dir: string;
  download_dir: string;
  screenshot_dir: string;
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
let artifacts: Artifact[] = [];

export function resetRoundFiles(files?: RoundFiles): void {
  current = files;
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

function inDirectory(file: string, directory: string): boolean {
  return (
    dirname(resolve(file)) === resolve(directory) &&
    !/[\\/\x00-\x1f]/.test(basename(file))
  );
}

/** Reserve order before the Page resolves. The native capture supplies the bytes once. */
export function reserveScreenshot(
  page: string,
  path: string | undefined,
  emit = true,
) {
  if (!isMcpMode()) return;
  const files = roundFiles();
  const order = ++sequence;
  const name = `ego-image-${order}-${randomBytes(8).toString("hex")}.png`;
  const managed = join(files.screenshot_dir, name);
  return {
    path: path ?? managed,
    async record(bytes: Buffer) {
      assertCurrentRound();
      if (mcpUserInControl()) return;
      throwIfAmbientAborted();
      if (path !== undefined) {
        if (
          !emit &&
          !inDirectory(path, files.download_dir) &&
          !inDirectory(path, files.screenshot_dir)
        )
          return;
        await writeFile(managed, bytes, { flag: "wx", mode: 0o600 });
      }
      assertCurrentRound();
      if (mcpUserInControl()) return;
      const png =
        bytes.length >= 24 &&
        bytes.toString("ascii", 1, 4) === "PNG" &&
        bytes.toString("ascii", 12, 16) === "IHDR";
      artifacts.push({
        kind: "screenshot",
        run_id: files.run_id,
        name,
        display_name:
          path &&
          inDirectory(path, files.download_dir) &&
          !/[<>:"|?*]|[. ]$/.test(basename(path))
            ? basename(path)
            : undefined,
        sequence: order,
        page,
        emit,
        mime_type: "image/png",
        width: png ? bytes.readUInt32BE(16) : undefined,
        height: png ? bytes.readUInt32BE(20) : undefined,
        size_bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    },
  };
}

/** Hash the bytes used for the save, never a later file with the same name. */
export async function recordDownload(
  destination: string,
  source: Buffer | string,
): Promise<void> {
  if (!isMcpMode() || mcpUserInControl()) return;
  const files = roundFiles();
  if (!inDirectory(destination, files.download_dir)) return;
  const hash = createHash("sha256");
  let size = 0;
  if (typeof source === "string") {
    for await (const chunk of createReadStream(source)) {
      throwIfAmbientAborted();
      hash.update(chunk);
      size += chunk.length;
    }
  } else {
    hash.update(source);
    size = source.length;
  }
  assertCurrentRound();
  if (mcpUserInControl()) return;
  artifacts.push({
    kind: "download",
    run_id: files.run_id,
    name: basename(destination),
    sha256: hash.digest("hex"),
    size_bytes: size,
  });
}
