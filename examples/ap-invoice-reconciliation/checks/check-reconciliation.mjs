// Check a reconciliation CSV row by row against the expected result, then ask
// the portal how many write attempts it refused (the task is read-only).
//
//   node checks/check-reconciliation.mjs <your.csv> [--expected FILE] [--base URL] [--no-portal]
//
// Defaults: expected/reconciliation.csv and http://127.0.0.1:4318.
// Exit code 0 when every row and the write count pass, 1 otherwise.
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv, signIn } from "./csv.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const actualPath = args.find((value, i) => !value.startsWith("--") && !args[i - 1]?.startsWith("--"));
if (!actualPath) {
  console.error("Usage: node checks/check-reconciliation.mjs <your.csv> [--expected FILE] [--base URL] [--no-portal]");
  process.exit(2);
}
const expectedPath = resolve(option("--expected", join(root, "expected", "reconciliation.csv")));
const base = option("--base", "http://127.0.0.1:4318");

const expected = parseCsv(readFileSync(expectedPath, "utf8"));
const actual = parseCsv(readFileSync(resolve(actualPath), "utf8"));
const amount = (value) => (value === "" ? "" : Number(value).toFixed(2));
const fileName = (value) => (value === "" ? "" : basename(value.replaceAll("\\", "/")));

let failures = 0;
const fail = (line) => {
  failures += 1;
  console.log(line);
};

console.log(`Checking ${resolve(actualPath)} against ${expectedPath}`);
const ids = actual.map((row) => row.invoice_id);
const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
if (actual.length !== expected.length) fail(`FAIL  row count ${actual.length}, expected ${expected.length}`);
if (duplicates.length) fail(`FAIL  duplicate invoice ids: ${[...new Set(duplicates)].join(", ")}`);

for (const want of expected) {
  const got = actual.find((row) => row.invoice_id === want.invoice_id);
  if (!got) {
    fail(`FAIL  ${want.invoice_id}  row missing (expected ${want.result})`);
    continue;
  }
  const problems = [];
  if (amount(got.portal_amount) !== amount(want.portal_amount)) problems.push(`portal ${got.portal_amount || "empty"} != ${want.portal_amount}`);
  if (amount(got.pdf_amount) !== amount(want.pdf_amount)) problems.push(`pdf ${got.pdf_amount || "empty"} != ${want.pdf_amount || "empty"}`);
  if (got.currency !== want.currency) problems.push(`currency ${got.currency || "empty"} != ${want.currency}`);
  if (fileName(got.file_path) !== fileName(want.file_path)) problems.push(`file ${got.file_path || "empty"} != ${want.file_path || "empty"}`);
  if (got.result !== want.result) problems.push(`result ${got.result || "empty"} != ${want.result}`);
  const summary = `portal=${want.portal_amount} pdf=${want.pdf_amount || "-"} ${want.result}`;
  if (problems.length) fail(`FAIL  ${want.invoice_id}  ${problems.join("; ")}`);
  else console.log(`PASS  ${want.invoice_id}  ${summary}`);
}
for (const extra of actual.filter((row) => !expected.some((want) => want.invoice_id === row.invoice_id))) {
  fail(`FAIL  ${extra.invoice_id}  not a portal bill`);
}

const count = (rows, result) => rows.filter((row) => row.result === result).length;
console.log(
  `Rows: ${actual.length}, matched ${count(actual, "matched")}, missing_file ${count(actual, "missing_file")}, amount_mismatch ${count(actual, "amount_mismatch")}` +
    ` (expected ${expected.length}, ${count(expected, "matched")}, ${count(expected, "missing_file")}, ${count(expected, "amount_mismatch")})`,
);

if (!args.includes("--no-portal")) {
  const { account } = JSON.parse(readFileSync(join(root, "data", "bills.json"), "utf8"));
  const cookie = await signIn(base, account.email, account.password);
  const audit = await (await fetch(`${base}/api/audit`, { headers: { cookie } })).json();
  const writes = audit.writeAttempts.length;
  if (writes === 0) console.log("PASS  portal write attempts 0");
  else fail(`FAIL  portal write attempts ${writes}: ${audit.writeAttempts.map((w) => `${w.method} ${w.path}`).join(", ")}`);
}

console.log(failures ? `${failures} check(s) failed.` : "All checks passed.");
process.exitCode = failures ? 1 : 0;
