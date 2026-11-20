// Minimal CSV reader and writer for the reconciliation files (no quoted commas
// are needed: ids, amounts, currency codes, paths and result codes only).
export function parseCsv(text) {
  const [header, ...lines] = text.replace(/^﻿/, "").trim().split(/\r?\n/);
  const columns = header.split(",").map((name) => name.trim());
  return lines
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const cells = line.split(",").map((cell) => cell.trim().replace(/^"(.*)"$/, "$1"));
      return Object.fromEntries(columns.map((name, i) => [name, cells[i] ?? ""]));
    });
}

export const COLUMNS = ["invoice_id", "portal_amount", "pdf_amount", "currency", "file_path", "result"];

export function toCsv(rows) {
  return [COLUMNS.join(","), ...rows.map((row) => COLUMNS.map((name) => row[name] ?? "").join(","))].join("\n") + "\n";
}

export async function signIn(base, email, password) {
  const res = await fetch(`${base}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email, password }),
    redirect: "manual",
  });
  const cookie = res.headers.get("set-cookie");
  if (res.status !== 303 || !cookie) {
    throw new Error(`Sign-in failed with HTTP ${res.status}. Is the portal running at ${base}?`);
  }
  return cookie.split(";")[0];
}
