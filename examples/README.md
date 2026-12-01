# Examples

Local setups for trying ego-browser on tasks you can check yourself. Each folder uses synthetic
data, runs entirely on your machine, and ships a checker that reads the site's stored data instead
of trusting what the page or the agent reports.

| Folder | Task | What the checker reads |
| --- | --- | --- |
| [`staging-duplicate-receipt`](staging-duplicate-receipt/) | Reproduce a duplicate receipt on a signed-in staging page, fix it in code, rerun the same input | Stored receipts per request and the server's submit log |
| [`ap-invoice-reconciliation`](ap-invoice-reconciliation/) | Read 8 bills in a signed-in portal, match 7 local PDFs by the number inside each file, write a CSV | Your CSV row by row against the expected file, and the portal's write count |
| [`spreadsheet-row-recovery`](spreadsheet-row-recovery/) | Replay a four-row spreadsheet update that is killed after the first row is saved, then resume it without submitting a finished row twice | The website's own event log, row by row |

The first two are practice sites for a coding agent. They run on Node.js 22 or later with no
dependencies and reset to their seed. Their READMEs list the practice account, the commands to
start and reset the site, a starting prompt, and the checker output recorded for a correct and a
wrong result.

`spreadsheet-row-recovery` is a fixed script, not an agent prompt. It also needs ego (lite)
running, a Python 3 with openpyxl, and macOS or Linux. Its README lists the requirements, the
replay command, and the results recorded on November 14 and November 21, 2026.
