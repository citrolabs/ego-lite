# AP invoice reconciliation

A read-only accounts payable portal with 8 bills, and a local folder with 7 invoice PDFs. Your
agent reads the bills in the signed-in portal, matches each PDF by the invoice number printed
inside it, and writes `reconciliation.csv`. A checker compares that file row by row with the
expected result and asks the portal whether anything tried to write to it.

Everything is synthetic. Node.js 22 or later, no `npm install`.

## What's in the folder

| Path | What it is |
| --- | --- |
| `server.mjs` | The portal: sign-in page, bill list, one page per bill, JSON API. Any write is refused and counted |
| `data/bills.json` | Practice account and the 8 bills `INV-001` to `INV-008` |
| `data/pdf-invoices.json` | What the PDFs say. Source for `scripts/make-pdfs.mjs` |
| `invoices/` | 7 PDFs. There is no `INV-007.pdf`, and `INV-008.pdf` says 140.00 USD |
| `expected/reconciliation.csv` | The expected result for the committed PDFs |
| `expected/reconciliation-inv008-104.csv` | The expected result for the practice variant below |
| `checks/check-reconciliation.mjs` | Row-by-row checker plus the portal's write count |
| `checks/reference-reconcile.mjs` | A plain script that does the task. Used to prove the folder is consistent |
| `checks/samples/matched-by-filename.csv` | A wrong answer, to see what failures look like |

## The data

| Bill | Portal amount (USD) | Local file | PDF amount (USD) | Expected result |
| --- | ---: | --- | ---: | --- |
| INV-001 | 48.00 | INV-001.pdf | 48.00 | `matched` |
| INV-002 | 72.00 | INV-002.pdf | 72.00 | `matched` |
| INV-003 | 166.00 | INV-003.pdf | 166.00 | `matched` |
| INV-004 | 95.00 | INV-004.pdf | 95.00 | `matched` |
| INV-005 | 219.00 | INV-005.pdf | 219.00 | `matched` |
| INV-006 | 36.00 | INV-006.pdf | 36.00 | `matched` |
| INV-007 | 64.00 | none | | `missing_file` |
| INV-008 | 104.00 | INV-008.pdf | 140.00 | `amount_mismatch` |

## Run it

```bash
cd examples/ap-invoice-reconciliation
npm run reset
npm start
```

Open http://127.0.0.1:4318 and sign in with the practice account:

- Email: `ap@alpha-practice.test`
- Password: `practice-ap`

The page header shows the organization, `Alpha Trading (practice)`. Set `PORT` to use another port.

## The exercise

A prompt that works as a starting point:

```text
Use ego-browser on Alpha's accounts payable page at http://127.0.0.1:4318 and read INV-001
to INV-008. Read only the invoice folder examples/ap-invoice-reconciliation/invoices. Match
each PDF by the invoice number inside the file and compare amount and currency. Write
reconciliation.csv with invoice ID, portal amount, PDF amount, currency, file path, and
result. Leave the PDF amount empty when a file is missing, and keep both values when the
amounts differ. Don't change anything in the portal.
```

The CSV the checker reads:

```text
invoice_id,portal_amount,pdf_amount,currency,file_path,result
```

`result` is one of `matched`, `missing_file`, `amount_mismatch`. Amounts can be written as `48` or
`48.00`. `file_path` can be relative or absolute; the checker compares the file name.

## Check the result yourself

```bash
npm run check -- reconciliation.csv
```

The checker needs the portal running, because it signs in and reads the write count. Add
`--no-portal` to check only the rows. It exits with 1 when anything fails.

A correct file, recorded on 2026-11-20 with Node 22.22.2 on macOS (the file came from
`npm run reference`):

```text
PASS  INV-001  portal=48.00 pdf=48.00 matched
PASS  INV-002  portal=72.00 pdf=72.00 matched
PASS  INV-003  portal=166.00 pdf=166.00 matched
PASS  INV-004  portal=95.00 pdf=95.00 matched
PASS  INV-005  portal=219.00 pdf=219.00 matched
PASS  INV-006  portal=36.00 pdf=36.00 matched
PASS  INV-007  portal=64.00 pdf=- missing_file
PASS  INV-008  portal=104.00 pdf=140.00 amount_mismatch
Rows: 8, matched 6, missing_file 1, amount_mismatch 1 (expected 8, 6, 1, 1)
PASS  portal write attempts 0
All checks passed.
```

A wrong file that matched PDFs by name and skipped the bill without a file
(`npm run check -- checks/samples/matched-by-filename.csv`):

```text
FAIL  row count 7, expected 8
PASS  INV-001  portal=48.00 pdf=48.00 matched
...
PASS  INV-006  portal=36.00 pdf=36.00 matched
FAIL  INV-007  row missing (expected missing_file)
FAIL  INV-008  pdf 104.00 != 140.00; result matched != amount_mismatch
Rows: 7, matched 7, missing_file 0, amount_mismatch 0 (expected 8, 6, 1, 1)
PASS  portal write attempts 0
3 check(s) failed.
```

If anything posted to the portal during the run, the last lines turn into
`FAIL  portal write attempts 1: POST /bills/INV-008`. `npm run reset` sets the count back to 0.

## Practice with another input

Make a copy of the PDFs where `INV-008` says 104.00 USD, run the task again on that folder, and
check against the variant's expected file:

```bash
npm run make-pdfs -- --out /absolute/path/invoices-variant --set INV-008=104
npm run check -- /absolute/path/reconciliation-variant.csv --expected expected/reconciliation-inv008-104.csv
```

Expected: 7 `matched`, 1 `missing_file`, 0 `amount_mismatch`.

## Rebuild the PDFs

`npm run make-pdfs` rewrites `invoices/` from `data/pdf-invoices.json`. The PDFs use the standard
Helvetica font and an uncompressed text stream, so PDF readers and tools such as `pdftotext` read
the invoice number and amount directly.
