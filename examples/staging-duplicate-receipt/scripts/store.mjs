// File-backed state for the practice site. The server reads the file on every
// request, so `npm run reset` takes effect while the server is running.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const seedPath = join(root, "data", "seed.json");
export const statePath = join(root, "data", "state.json");
export const logPath = join(root, "data", "submit-log.jsonl");

export function readSeed() {
  return JSON.parse(readFileSync(seedPath, "utf8"));
}

export function resetState() {
  const { expenses, receipts, nextReceiptNumber } = readSeed();
  writeFileSync(
    statePath,
    JSON.stringify({ expenses, receipts, nextReceiptNumber }, null, 2) + "\n",
  );
  writeFileSync(logPath, "");
}

export function readState() {
  if (!existsSync(statePath)) resetState();
  return JSON.parse(readFileSync(statePath, "utf8"));
}

export function writeState(state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
}

export function logSubmitAttempt(entry) {
  appendFileSync(logPath, JSON.stringify(entry) + "\n");
}

export function readSubmitLog() {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
