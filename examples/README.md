# Examples

Practice sites for trying a coding agent with ego-browser on tasks you can check yourself. Each
folder runs on Node.js 22 or later with no dependencies, uses synthetic data, resets to its seed,
and ships a checker that reads the site's stored data instead of trusting what the page or the
agent reports.

| Folder | Task | What the checker reads |
| --- | --- | --- |
| [`staging-duplicate-receipt`](staging-duplicate-receipt/) | Reproduce a duplicate receipt on a signed-in staging page, fix it in code, rerun the same input | Stored receipts per request and the server's submit log |
| [`ap-invoice-reconciliation`](ap-invoice-reconciliation/) | Read 8 bills in a signed-in portal, match 7 local PDFs by the number inside each file, write a CSV | Your CSV row by row against the expected file, and the portal's write count |

Each README lists the practice account, the commands to start and reset the site, a starting
prompt, and the checker output recorded for a correct and a wrong result.
