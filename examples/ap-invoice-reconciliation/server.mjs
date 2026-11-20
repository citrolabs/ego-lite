// Practice accounts payable portal: sign in, list 8 bills, open one bill.
// Read-only: every write attempt is refused with 405 and counted in
// data/audit.json, which the checker reads back. Node 22+, no dependencies.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4318);
const { account, bills } = JSON.parse(readFileSync(join(root, "data", "bills.json"), "utf8"));
const auditPath = join(root, "data", "audit.json");
const sessionsPath = join(root, "data", "sessions.json");
const sessions = new Set(
  existsSync(sessionsPath) ? JSON.parse(readFileSync(sessionsPath, "utf8")) : [],
);
const saveSessions = () => writeFileSync(sessionsPath, JSON.stringify([...sessions]));

const readAudit = () =>
  existsSync(auditPath) ? JSON.parse(readFileSync(auditPath, "utf8")) : { writeAttempts: [] };
function recordWrite(req) {
  const audit = readAudit();
  audit.writeAttempts.push({ at: new Date().toISOString(), method: req.method, path: req.url });
  writeFileSync(auditPath, JSON.stringify(audit, null, 2) + "\n");
}

const money = (bill) => `${bill.currency} ${bill.amount.toFixed(2)}`;

function layout(title, body) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title} | Payables portal (practice)</title>
    <style>
      body { font: 15px/1.5 system-ui, sans-serif; max-width: 860px; margin: 40px auto; padding: 0 16px; }
      header { display: flex; justify-content: space-between; gap: 12px; font-size: 14px; color: #444; }
      table { width: 100%; border-collapse: collapse; margin-top: 12px; }
      th, td { text-align: left; padding: 8px; border-bottom: 1px solid #ddd; }
      td.amount, th.amount { text-align: right; font-variant-numeric: tabular-nums; }
      label { display: block; margin-top: 12px; font-size: 14px; }
      input { width: 100%; box-sizing: border-box; padding: 8px; font: inherit; }
      button { margin-top: 16px; padding: 8px 16px; font: inherit; }
      .error { color: #b00020; }
    </style>
  </head>
  <body>${body}</body>
</html>`;
}

const loginPage = (error = "") =>
  layout(
    "Sign in",
    `<h1>Payables portal</h1>${error}
    <form method="post" action="/login" style="max-width:360px">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="username" required />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required />
      <button type="submit">Sign in</button>
    </form>`,
  );

const header = `<header><span>Organization: <strong id="organization">${account.organization}</strong></span><span>Signed in as ${account.email}</span></header>`;

const listPage = () =>
  layout(
    "Bills",
    `${header}<h1>Bills awaiting payment (${bills.length})</h1>
    <table>
      <thead><tr><th>Bill</th><th>Vendor</th><th>Issued</th><th class="amount">Amount</th></tr></thead>
      <tbody>${bills
        .map(
          (b) =>
            `<tr data-bill="${b.id}"><td><a href="/bills/${b.id}">${b.id}</a></td><td>${b.vendor}</td><td>${b.issued}</td><td class="amount">${money(b)}</td></tr>`,
        )
        .join("")}</tbody>
    </table>`,
  );

const billPage = (bill) =>
  layout(
    bill.id,
    `${header}<p><a href="/">All bills</a></p><h1>${bill.id}</h1>
    <dl><dt>Vendor</dt><dd>${bill.vendor}</dd><dt>Issued</dt><dd>${bill.issued}</dd><dt>Amount</dt><dd id="amount">${money(bill)}</dd></dl>`,
  );

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== "string";
  res.writeHead(status, {
    "content-type": isJson ? "application/json" : "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const match = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(req.headers.cookie || "");
  const sid = match && sessions.has(match[1]) ? match[1] : null;

  if (url.pathname === "/login" && req.method === "GET") return send(res, 200, loginPage());
  if (url.pathname === "/login" && req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    if (form.get("email") === account.email && form.get("password") === account.password) {
      const id = randomBytes(16).toString("hex");
      sessions.add(id);
      saveSessions();
      return send(res, 303, "", {
        location: "/",
        "set-cookie": `sid=${id}; HttpOnly; SameSite=Lax; Path=/`,
      });
    }
    return send(res, 401, loginPage('<p class="error">Wrong email or password.</p>'));
  }

  if (!sid) {
    if (url.pathname.startsWith("/api/")) return send(res, 401, { error: "sign_in_required" });
    return send(res, 303, "", { location: "/login" });
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    recordWrite(req);
    return send(res, 405, { error: "read_only_portal" });
  }

  if (url.pathname === "/") return send(res, 200, listPage());
  const detail = /^\/bills\/(INV-\d{3})$/.exec(url.pathname);
  if (detail) {
    const bill = bills.find((b) => b.id === detail[1]);
    return bill ? send(res, 200, billPage(bill)) : send(res, 404, layout("Not found", "<h1>No such bill</h1>"));
  }
  if (url.pathname === "/api/session") {
    return send(res, 200, { email: account.email, organization: account.organization });
  }
  if (url.pathname === "/api/bills") return send(res, 200, bills);
  if (url.pathname === "/api/audit") return send(res, 200, readAudit());
  return send(res, 404, { error: "not_found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Practice payables portal on http://127.0.0.1:${PORT}`);
  console.log(`Sign in as ${account.email}`);
});
