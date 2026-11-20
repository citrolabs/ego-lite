// Practice staging site: sign in, submit a reimbursement, read the receipts.
// Node 22+, no dependencies. `npm start` restarts it when app/ changes.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SubmitError, submitExpense } from "./app/receipts.mjs";
import {
  logSubmitAttempt,
  readSeed,
  readState,
  readSubmitLog,
  writeState,
} from "./scripts/store.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4317);
// Staging is slow on purpose: the page's own retry fires before this ends.
const DELAY_MS = Number(process.env.STAGING_DELAY_MS || 1000);
// Sessions live in a file so `npm start` restarting after a code change does
// not sign the browser out.
const sessionsPath = join(root, "data", "sessions.json");
const sessions = new Set(
  existsSync(sessionsPath) ? JSON.parse(readFileSync(sessionsPath, "utf8")) : [],
);
const saveSessions = () => writeFileSync(sessionsPath, JSON.stringify([...sessions]));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = (name) => readFileSync(join(root, "public", name), "utf8");

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== "string";
  res.writeHead(status, {
    "content-type": isJson ? "application/json" : "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

function sessionOf(req) {
  const match = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || "");
  return match && sessions.has(match[1]) ? match[1] : null;
}

async function readBody(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw;
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
}

function receiptsPage(receipts) {
  const rows = receipts
    .map(
      (r) =>
        `<tr><td>${r.receiptId}</td><td>${r.expenseId}</td><td>${r.requestId}</td><td>${escapeHtml(r.note)}</td><td>${r.amount.toFixed(2)} ${r.currency}</td><td>${r.createdAt}</td></tr>`,
    )
    .join("");
  return page("receipts.html")
    .replace("{{COUNT}}", String(receipts.length))
    .replace(
      "{{ROWS}}",
      rows || '<tr><td colspan="6">No receipts yet.</td></tr>',
    );
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { account } = readSeed();
  const sid = sessionOf(req);

  if (url.pathname === "/login" && req.method === "GET") {
    return send(res, 200, page("login.html"));
  }
  if (url.pathname === "/login" && req.method === "POST") {
    const form = new URLSearchParams(await readBody(req));
    if (
      form.get("email") === account.email &&
      form.get("password") === account.password
    ) {
      const id = randomBytes(16).toString("hex");
      sessions.add(id);
      saveSessions();
      return send(res, 303, "", {
        location: "/",
        "set-cookie": `sid=${id}; HttpOnly; SameSite=Lax; Path=/`,
      });
    }
    return send(
      res,
      401,
      page("login.html").replace(
        "<!--ERROR-->",
        '<p class="error">Wrong email or password.</p>',
      ),
    );
  }
  if (url.pathname === "/logout" && req.method === "POST") {
    if (sid) sessions.delete(sid);
    saveSessions();
    return send(res, 303, "", {
      location: "/login",
      "set-cookie": "sid=; Max-Age=0; Path=/",
    });
  }

  if (!sid) {
    if (url.pathname.startsWith("/api/")) {
      return send(res, 401, { error: "sign_in_required" });
    }
    return send(res, 303, "", { location: "/login" });
  }

  if (url.pathname === "/" && req.method === "GET") {
    return send(res, 200, page("index.html"));
  }
  if (url.pathname === "/app.js" && req.method === "GET") {
    return send(res, 200, page("app.js"), {
      "content-type": "text/javascript; charset=utf-8",
    });
  }
  if (url.pathname === "/receipts" && req.method === "GET") {
    return send(res, 200, receiptsPage(readState().receipts));
  }
  if (url.pathname === "/api/session" && req.method === "GET") {
    return send(res, 200, {
      email: account.email,
      displayName: account.displayName,
    });
  }
  if (url.pathname === "/api/expenses" && req.method === "GET") {
    return send(res, 200, readState().expenses);
  }
  if (url.pathname === "/api/receipts" && req.method === "GET") {
    const requestId = url.searchParams.get("requestId");
    const expenseId = url.searchParams.get("expenseId");
    const receipts = readState().receipts.filter(
      (r) =>
        (!requestId || r.requestId === requestId) &&
        (!expenseId || r.expenseId === expenseId),
    );
    return send(res, 200, receipts);
  }
  if (url.pathname === "/api/submit-log" && req.method === "GET") {
    return send(res, 200, readSubmitLog());
  }

  const submit = /^\/api\/expenses\/([A-Z0-9-]+)\/submit$/.exec(url.pathname);
  if (submit && req.method === "POST") {
    let input;
    try {
      input = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return send(res, 400, { error: "invalid_json" });
    }
    const attempt = {
      at: new Date().toISOString(),
      expenseId: submit[1],
      requestId: input.requestId ?? null,
      note: input.note ?? null,
    };
    await sleep(DELAY_MS);
    const state = readState();
    try {
      const result = submitExpense(state, {
        expenseId: submit[1],
        requestId: input.requestId,
        note: input.note,
      });
      writeState(state);
      const status = result.duplicate ? 200 : 201;
      logSubmitAttempt({ ...attempt, status, receiptId: result.receipt.receiptId });
      return send(res, status, result);
    } catch (error) {
      if (!(error instanceof SubmitError)) throw error;
      logSubmitAttempt({ ...attempt, status: 400, error: error.code });
      return send(res, 400, { error: error.code, message: error.message });
    }
  }

  return send(res, 404, { error: "not_found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Practice staging site on http://127.0.0.1:${PORT}`);
  console.log(`Sign in as ${readSeed().account.email}`);
});
