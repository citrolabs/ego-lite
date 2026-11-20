// Write the fictional invoice PDFs from data/pdf-invoices.json.
//
//   node scripts/make-pdfs.mjs                      writes ./invoices (the committed set)
//   node scripts/make-pdfs.mjs --out /abs/dir       writes somewhere else
//   node scripts/make-pdfs.mjs --set INV-008=104    overrides one amount (practice variant)
//
// The PDFs use the standard Helvetica font and an uncompressed content stream,
// so any PDF reader or text extractor can read the invoice number and amount.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1];
};

const outDir = resolve(option("--out") || join(root, "invoices"));
const overrides = Object.fromEntries(
  args
    .flatMap((value, i) => (args[i - 1] === "--set" ? [value] : []))
    .map((pair) => pair.split("="))
    .map(([id, amount]) => [id, Number(amount)]),
);

const { bills, account } = JSON.parse(readFileSync(join(root, "data", "bills.json"), "utf8"));
const { invoices } = JSON.parse(readFileSync(join(root, "data", "pdf-invoices.json"), "utf8"));

const escapePdf = (text) => text.replace(/[\\()]/g, (c) => `\\${c}`);

function invoicePdf(lines) {
  const content = [
    "BT",
    "/F1 20 Tf",
    "72 740 Td",
    `(${escapePdf(lines[0])}) Tj`,
    "/F1 12 Tf",
    ...lines.slice(1).flatMap((line) => ["0 -24 Td", `(${escapePdf(line)}) Tj`]),
    "ET",
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

mkdirSync(outDir, { recursive: true });
for (const invoice of invoices) {
  const bill = bills.find((item) => item.id === invoice.id);
  const amount = overrides[invoice.id] ?? invoice.amount;
  const lines = [
    "INVOICE",
    `Invoice number: ${invoice.id}`,
    `Vendor: ${bill.vendor}`,
    `Bill to: ${account.organization}`,
    `Issue date: ${bill.issued}`,
    `Amount due: ${bill.currency} ${amount.toFixed(2)}`,
    "Fictional practice document for ego lite examples. Not a real invoice.",
  ];
  writeFileSync(join(outDir, `${invoice.id}.pdf`), invoicePdf(lines));
  console.log(`${invoice.id}.pdf  ${bill.currency} ${amount.toFixed(2)}`);
}
console.log(`Wrote ${invoices.length} PDFs to ${outDir}`);
