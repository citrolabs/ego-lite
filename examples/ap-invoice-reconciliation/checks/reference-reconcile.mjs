// Reference reconciliation, used to prove the fixture is consistent. It reads
// the 8 bills from the running portal, reads the invoice number and amount
// printed inside each local PDF (not the file name), and writes a CSV.
//
//   node checks/reference-reconcile.mjs [--base URL] [--invoices DIR] [--out FILE]
//
// Defaults: http://127.0.0.1:4318, ./invoices, ./reconciliation.csv
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signIn, toCsv } from "./csv.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const base = option("--base", "http://127.0.0.1:4318");
const invoicesDir = resolve(option("--invoices", join(root, "invoices")));
const outPath = resolve(option("--out", join(root, "reconciliation.csv")));

const { account } = JSON.parse(readFileSync(join(root, "data", "bills.json"), "utf8"));
const cookie = await signIn(base, account.email, account.password);
const session = await (await fetch(`${base}/api/session`, { headers: { cookie } })).json();
if (session.organization !== account.organization) {
  throw new Error(`Portal shows ${session.organization}, expected ${account.organization}. Stopping.`);
}
const bills = await (await fetch(`${base}/api/bills`, { headers: { cookie } })).json();

// Text inside the PDFs is in an uncompressed stream: "(Invoice number: INV-001) Tj".
const pdfs = new Map();
for (const name of readdirSync(invoicesDir).filter((file) => file.endsWith(".pdf"))) {
  const path = join(invoicesDir, name);
  const text = [...readFileSync(path, "latin1").matchAll(/\((.*?)\)\s*Tj/g)].map((m) => m[1]).join("\n");
  const id = /Invoice number: (INV-\d{3})/.exec(text)?.[1];
  const amount = /Amount due: ([A-Z]{3}) ([\d.]+)/.exec(text);
  if (!id || !amount) throw new Error(`Could not read invoice number or amount in ${path}`);
  pdfs.set(id, { path, currency: amount[1], amount: Number(amount[2]) });
}

const rows = bills.map((bill) => {
  const pdf = pdfs.get(bill.id);
  const row = {
    invoice_id: bill.id,
    portal_amount: bill.amount.toFixed(2),
    pdf_amount: pdf ? pdf.amount.toFixed(2) : "",
    currency: bill.currency,
    file_path: pdf ? relative(dirname(invoicesDir), pdf.path) : "",
  };
  if (!pdf) row.result = "missing_file";
  else if (pdf.currency !== bill.currency || pdf.amount !== bill.amount) row.result = "amount_mismatch";
  else row.result = "matched";
  return row;
});

writeFileSync(outPath, toCsv(rows));
console.log(`Read ${bills.length} bills from ${base} (${session.organization}) and ${pdfs.size} PDFs from ${invoicesDir}`);
console.log(`Wrote ${outPath}`);
