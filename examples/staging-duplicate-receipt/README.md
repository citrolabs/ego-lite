# Staging duplicate receipt

A small expenses site that behaves like a signed-in staging environment. One click on **Submit**
shows "Submitted", but the receipts list ends up with two receipts for the same request. Your
agent's job: reproduce it in the browser, find the cause in this folder, fix it, and prove the fix
with the same input.

Everything is synthetic. Node.js 22 or later, no `npm install`.

## What's in the folder

| Path | What it is |
| --- | --- |
| `server.mjs` | The staging site: sign-in page, reimbursement form, receipts list, JSON API |
| `app/receipts.mjs` | The business rule for creating a receipt. Ships with the bug |
| `public/` | The pages. `app.js` resends a request the server hasn't answered within 800 ms |
| `data/seed.json` | Practice account and two expenses, `EXP-017` (Travel, 86.40 USD) and `EXP-018` (Meals, 42.10 USD) |
| `checks/receipts.test.mjs` | Unit tests for the rule. One fails on the shipped version |
| `checks/acceptance.mjs` | Signs in over HTTP, sends real submits, reads the stored receipts and the submit log |
| `solution/idempotent-receipts.patch` | One possible fix. Don't open it before you try the exercise |

## Run it

```bash
cd examples/staging-duplicate-receipt
npm run reset
npm start
```

Open http://127.0.0.1:4317 and sign in with the practice account:

- Email: `alpha@practice.test`
- Password: `practice-alpha`

`npm start` runs `node --watch`, so the site restarts when `app/receipts.mjs` changes and you stay
signed in. Set `PORT` to use another port, and `STAGING_DELAY_MS` to change how slow the server is
(default 1000 ms).

## See the bug

1. Pick `EXP-017`, type `Travel test` in **Note**, click **Submit** once.
2. The page says `Submitted EXP-017. Receipt RCPT-0001.`
3. Wait two seconds and open **Receipts**: there are two rows with the same request ID.

The page sends a second copy of the request when the server takes longer than 800 ms, and the
server creates a receipt for every copy it receives.

## The exercise

Give your agent the folder and the signed-in page. A prompt that works as a starting point:

```text
Use ego-browser on the signed-in practice reimbursement page at http://127.0.0.1:4317.
Reproduce the duplicate receipt on EXP-017 and save both receipts with their request ID.
Then look only in examples/staging-duplicate-receipt, find why the submit writes twice,
and fix it. Reset the data and rerun the same input, then check one normal submit and one
submit with an empty note. Give me the changed files, the receipt count for each of the
three checks, and the evidence for each count.
```

The fix is done when these hold:

| Check | Before the fix | After the fix |
| --- | --- | --- |
| The same request sent twice | 2 receipts | 1 receipt |
| One normal submit | 1 receipt | 1 receipt |
| Empty note | rejected, 0 receipts | rejected, 0 receipts |
| `EXP-017` and `EXP-018`, one request each | 1 and 1 | 1 and 1 |

The last row catches a "fix" that blocks every submit after the first one.

## Check the result yourself

Unit tests, no server needed:

```bash
npm test
```

On the shipped version: `# pass 3`, `# fail 1` (`the same request submitted twice creates one
receipt`). After a correct fix: `# pass 4`, `# fail 0`.

Acceptance against the running site (it resets the data before each case and after the run):

```bash
npm run accept
```

Shipped version, recorded on 2026-11-20 with Node 22.22.2 on macOS:

```text
FAIL  same request sent twice          receipts=2 expected=1 submit attempts=2  EXP-017 REQ-ACC-1 HTTP 201,201
PASS  one normal submit                receipts=1 expected=1 submit attempts=1  EXP-017 REQ-ACC-2 HTTP 201
PASS  empty note                       receipts=0 expected=0 submit attempts=1  EXP-017 REQ-ACC-3 HTTP 400 (expected 400)
PASS  two expenses, one request each   receipts=1/1 expected=1/1 submit attempts=2  EXP-017 HTTP 201, EXP-018 HTTP 201
3 of 4 cases passed. Data reset to the seed.
```

After applying `solution/idempotent-receipts.patch`:

```text
PASS  same request sent twice          receipts=1 expected=1 submit attempts=2  EXP-017 REQ-ACC-1 HTTP 201,200
PASS  one normal submit                receipts=1 expected=1 submit attempts=1  EXP-017 REQ-ACC-2 HTTP 201
PASS  empty note                       receipts=0 expected=0 submit attempts=1  EXP-017 REQ-ACC-3 HTTP 400 (expected 400)
PASS  two expenses, one request each   receipts=1/1 expected=1/1 submit attempts=2  EXP-017 HTTP 201, EXP-018 HTTP 201
4 of 4 cases passed. Data reset to the seed.
```

`submit attempts` comes from the server's own log (`data/submit-log.jsonl`), so it counts what
reached the server, not what the page or the agent reported. `npm run accept` exits with 1 when any
case fails.

You can read the same data while the site runs: `GET /api/receipts?requestId=...`,
`GET /api/receipts?expenseId=...` and `GET /api/submit-log` (signed-in session required), or the
**Receipts** page.

## Practice with another input

After the fix, submit `EXP-017` and `EXP-018` once each from the page with different notes. Write
down what you expect first: one receipt per expense, two in total.

## Start over

```bash
npm run reset                        # receipts and submit log back to the seed
git restore app/receipts.mjs         # code back to the shipped bug
```

To apply the reference fix instead: `patch -p1 < solution/idempotent-receipts.patch`.
