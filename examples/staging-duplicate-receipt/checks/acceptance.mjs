// Acceptance check that does not trust the page or the agent: it signs in over
// HTTP, resets the data before each case, sends real submit requests to the
// running site, then reads the stored receipts and the server's submit log.
//
//   node checks/acceptance.mjs [base URL]     default http://127.0.0.1:4317
//
// Exit code 0 when every case passes, 1 otherwise.
import { readSeed, resetState } from "../scripts/store.mjs";

const BASE = process.argv[2] || "http://127.0.0.1:4317";
const { account } = readSeed();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function signIn() {
  const res = await fetch(`${BASE}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: account.email, password: account.password }),
    redirect: "manual",
  });
  const cookie = res.headers.get("set-cookie");
  if (res.status !== 303 || !cookie) {
    throw new Error(`Sign-in failed with HTTP ${res.status}. Is the site running at ${BASE}?`);
  }
  return cookie.split(";")[0];
}

function api(cookie) {
  const headers = { cookie, "content-type": "application/json" };
  return {
    submit: (expenseId, requestId, note) =>
      fetch(`${BASE}/api/expenses/${expenseId}/submit`, {
        method: "POST",
        headers,
        body: JSON.stringify({ requestId, note }),
      }).then((res) => res.status),
    receipts: (query = {}) =>
      fetch(`${BASE}/api/receipts?${new URLSearchParams(query)}`, { headers }).then((res) =>
        res.json(),
      ),
    attempts: () => fetch(`${BASE}/api/submit-log`, { headers }).then((res) => res.json()),
  };
}

const cases = [
  {
    name: "same request sent twice",
    // Mirrors the page: a second identical request leaves 300 ms after the first,
    // while the first is still being processed.
    run: async (site) => {
      const first = site.submit("EXP-017", "REQ-ACC-1", "Travel test");
      await sleep(300);
      const second = site.submit("EXP-017", "REQ-ACC-1", "Travel test");
      const statuses = await Promise.all([first, second]);
      const stored = await site.receipts({ requestId: "REQ-ACC-1" });
      return { detail: `EXP-017 REQ-ACC-1 HTTP ${statuses.join(",")}`, counts: [stored.length], expected: [1] };
    },
  },
  {
    name: "one normal submit",
    run: async (site) => {
      const status = await site.submit("EXP-017", "REQ-ACC-2", "Travel test");
      const stored = await site.receipts({ requestId: "REQ-ACC-2" });
      return { detail: `EXP-017 REQ-ACC-2 HTTP ${status}`, counts: [stored.length], expected: [1] };
    },
  },
  {
    name: "empty note",
    run: async (site) => {
      const status = await site.submit("EXP-017", "REQ-ACC-3", "");
      const stored = await site.receipts();
      return {
        detail: `EXP-017 REQ-ACC-3 HTTP ${status} (expected 400)`,
        counts: [stored.length],
        expected: [0],
        ok: status === 400,
      };
    },
  },
  {
    name: "two expenses, one request each",
    run: async (site) => {
      const a = await site.submit("EXP-017", "REQ-ACC-4", "Travel test");
      const b = await site.submit("EXP-018", "REQ-ACC-5", "Team lunch");
      const e17 = await site.receipts({ expenseId: "EXP-017" });
      const e18 = await site.receipts({ expenseId: "EXP-018" });
      return {
        detail: `EXP-017 HTTP ${a}, EXP-018 HTTP ${b}`,
        counts: [e17.length, e18.length],
        expected: [1, 1],
      };
    },
  },
];

const site = api(await signIn());
let failed = 0;
console.log(`Acceptance run against ${BASE} at ${new Date().toISOString()}`);
for (const item of cases) {
  resetState();
  const result = await item.run(site);
  const attempts = (await site.attempts()).length;
  const pass =
    result.counts.every((value, i) => value === result.expected[i]) && result.ok !== false;
  if (!pass) failed += 1;
  console.log(
    `${pass ? "PASS" : "FAIL"}  ${item.name.padEnd(32)} receipts=${result.counts.join("/")} expected=${result.expected.join("/")} submit attempts=${attempts}  ${result.detail}`,
  );
}
resetState();
console.log(`${cases.length - failed} of ${cases.length} cases passed. Data reset to the seed.`);
process.exitCode = failed ? 1 : 0;
