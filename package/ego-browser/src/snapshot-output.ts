import { hash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runtimeStateDir } from "./env.js";
import { renderChanges, stampLines, type LineStamp } from "./snapshot-diff.js";

type Capture = { page: string; key: string; full: boolean };
type Baseline = { key: string; rows: LineStamp[] };

const captures = new Map<string, Capture[]>();
const maxAge = 10 * 60_000;
const maxLines = 12_000;
const maxChars = 1024 * 1024;

// Page.snapshot returns a primitive string. Only an exact, unambiguous value
// logged on its own can participate. Never parse the user's other output.
export function rememberSnapshot(
  text: string,
  page: string,
  scope: string,
  full: boolean,
): string {
  const id = hash("sha256", text);
  const key = hash("sha256", JSON.stringify([page, scope]));
  const matches = captures.get(id) ?? [];
  const index = matches.findIndex((item) => item.key === key);
  if (index === -1) matches.push({ page, key, full });
  else if (full) matches[index] = { page, key, full };
  captures.set(id, matches);
  return text;
}

export function resetSnapshots() {
  captures.clear();
}

export function loggedSnapshot(args: unknown[]) {
  if (captures.size && args.length === 1 && typeof args[0] === "string")
    return captures.get(hash("sha256", args[0]))?.slice();
}

// Each round can run in a new process. Use bounded, direct-mapped slots
// outside the Page ledger. Collisions and stale or unreadable slots cost a
// full display, never a comparison with another Page.
function cacheFile(page: string) {
  return join(
    runtimeStateDir(),
    "snapshot-diffs",
    hash("sha256", page).slice(0, 2) + ".json",
  );
}

export function forgetSnapshot(page: string) {
  try {
    rmSync(cacheFile(page), { force: true });
  } catch {
    // An unavailable cache must not affect browser operations.
  }
}

function readRows(path: string, key: string): LineStamp[] | undefined {
  try {
    const { mtimeMs, size } = statSync(path);
    if (Date.now() - mtimeMs > maxAge || size > maxChars) return;
    const data: Baseline = JSON.parse(readFileSync(path, "utf8"));
    if (
      data.key === key &&
      Array.isArray(data.rows) &&
      data.rows.length <= maxLines &&
      data.rows.every(
        ([digest, depth, ref]) =>
          typeof digest === "string" &&
          /^[\w-]{22}$/.test(digest) &&
          Number.isInteger(depth) &&
          depth >= 0 &&
          depth <= 1024 &&
          typeof ref === "string" &&
          /^(?:@\d{1,16})?$/.test(ref),
      )
    )
      return data.rows;
  } catch {
    // A new Page normally has no previous display.
  }
}

function save(path: string, data: Baseline) {
  const tmp = path + "." + process.pid;
  try {
    mkdirSync(join(runtimeStateDir(), "snapshot-diffs"), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // Do not let the next round silently compare against an older display.
    try {
      rmSync(tmp, { force: true });
      rmSync(path, { force: true });
    } catch {}
  }
}

export function printSnapshot(
  chunk: string,
  matches: Capture[],
  write: (text: string) => void,
  thrown: boolean,
) {
  // Equal primitive strings may come from different Pages or scopes.
  // Do not guess which baseline the caller just displayed.
  if (matches.length !== 1) {
    write(chunk);
    for (const { page } of matches) forgetSnapshot(page);
    return;
  }
  const { page, key, full } = matches[0];
  const headerEnd = chunk.indexOf("\n");
  const body = chunk.slice(headerEnd + 1, -1);
  const lines = body.length <= maxChars && body ? body.split("\n") : [];
  if (!lines.length || lines.length > maxLines) {
    write(chunk);
    forgetSnapshot(page);
    return;
  }
  const path = cacheFile(page);
  const rows = stampLines(lines, page);
  const before = full || thrown ? undefined : readRows(path, key);
  let output = chunk;
  if (before) {
    const changes = renderChanges(before, rows, lines);
    const prefix = chunk.slice(0, headerEnd - 1);
    if (changes === "") output = prefix + " unchanged]\n";
    else if (changes && changes.length < body.length * 0.7)
      output = prefix + " diff]\n" + changes + "\n";
  }
  write(output);
  save(path, { key, rows });
}
