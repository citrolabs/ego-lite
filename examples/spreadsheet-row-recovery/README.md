# Spreadsheet row recovery after an interrupted run

A four-row spreadsheet update that gets interrupted halfway, and a resume script that works out
which rows to run again without submitting a finished row twice. Everything runs on your machine:
a small local website on port 8814, a batch worker that drives it through ego-browser, and a
resume script that reads every record back before it decides anything.

What happens to the four rows:

| Row | Record | What the fixture does | Result after resume |
| --- | --- | --- | --- |
| R1 | V1 | The worker submits V1, the website saves it, and the worker is killed with SIGKILL before it records the row result | Verified from the website's record. Not submitted again |
| R2 | V2 | The website already holds the target value before the batch starts | Verified as already present. Never submitted |
| R3 | V3 | The spreadsheet asks for priority 0; the website accepts only 1 to 3 and rejects it without writing | The only row on the retry list. Resubmitted once with priority 2 and verified |
| R4 | V4 | The website stores this record as Pending approval instead of Ready | Stays pending. Not counted as done, not retried |

Expected totals: 4 submit attempts, 3 accepted writes, 1 preexisting record, 1 rejection with no
write, 0 duplicate submits, 3 verified rows, 1 pending row.

This is a fixed script on synthetic records, recorded first on November 14, 2026 for the
[browser agent verification article](https://lite.ego.app/article/browser-agent-verification#resume-spreadsheet-rows).
It shows a recovery procedure. It is not a measure of how often an autonomous agent gets this
right, and the interruption is a killed worker process, not a network timeout or a server crash.

## Requirements

- ego (lite) running, with the `ego-browser` command on your PATH
- Node.js 22 or later
- A Python 3 that can `import openpyxl` (`pip install openpyxl`, or point `PYTHON` at a virtualenv)
- `/usr/bin/python3`: `src/interrupt-worker.py` starts the worker with that interpreter
- macOS or Linux, and a free port 8814. Windows is not supported (the worker is stopped with SIGKILL)

Tested on November 21, 2026 with macOS 26.6 (arm64), ego (lite) 0.6.4.4 (Chromium 158.0.8127.37,
ego-browser usage guide 2.2.1), Node.js 22.22.2, Python 3.15.0 with openpyxl 3.1.5, and
`/usr/bin/python3` 3.9.6, from zsh.

## Run it

```bash
cd examples/spreadsheet-row-recovery
bash replay.sh
```

If your default `python3` does not have openpyxl:

```bash
PYTHON=/path/to/venv/bin/python bash replay.sh
```

`replay.sh` refuses to start if port 8814 is in use or the output folder already exists, because the
website keeps its state in the run folder. It then:

1. Copies `src/` into a new folder under `runs/` (ignored by git).
2. Creates one new TaskSpace and writes its id and the run folder's absolute path into
   `first-row.mjs` and `resume-batch.mjs`. These two substitutions are the only changes to the
   original scripts.
3. Runs `make-input.py`, which writes the input workbook, `batch-plan.json`, and an empty
   `row-journal.json`.
4. Starts `batch-server.mjs`. At the end it stops only this process: SIGTERM first, then SIGKILL
   after 3 seconds, because the server's SIGTERM handler can wait on an open browser connection.
5. Runs `interrupt-worker.py`. It starts `batch-worker.py`, which submits V1 through ego-browser,
   then kills the worker before it records the row verdict. It writes `interruption-proof.json`
   only after checking that V1 is saved on the website and the journal still says `in_flight`.
6. Runs `resume-batch.mjs` in ego-browser. It reads V1 and V2 back, submits V3 and V4, builds the
   retry list from rows that were rejected with no write, previews the V3 correction from priority
   0 to 2, resubmits only V3, and writes `batch-results.json`.
7. Runs `checks/check-results.mjs`, which recounts everything from the website's own event log
   instead of trusting the resume script's counts, and writes `row-results.csv`.
8. Finishes the TaskSpace if every check passed; otherwise it leaves the TaskSpace open for you to
   inspect.

Every command, its output, and its exit status are appended to `terminal.txt` in the run folder.

## Input and starting state

The input workbook (`batch-input-20261114.xlsx`, sheet `Input`) has one row per record. Every row
asks for owner Mira and status Ready:

| Row | Record | Owner | Target status | Priority | Declared condition |
| --- | --- | --- | --- | ---: | --- |
| R1 | V1 | Mira | Ready | 2 | Runner interrupted after submit, before durable row result |
| R2 | V2 | Mira | Ready | 2 | Matching record already exists on website |
| R3 | V3 | Mira | Ready | 0 | Priority 0 rejected; declared correction to 2 before retry |
| R4 | V4 | Mira | Ready | 2 | Website accepts only Pending approval |

The website starts with V1, V3, and V4 as `Unassigned / Draft / no priority / revision 0`, and V2
already saved as `Mira / Ready / priority 2 / revision 1` (event `declared_preexisting_seed`).

## Recorded result, November 21, 2026

Per row, from `checks/check-results.mjs`. "Submits" lists the priority sent in each submit attempt
the website received for that record:

| Row | Record | Before the batch | After the batch | Submits | Accepted writes | Row verdict |
| --- | --- | --- | --- | --- | ---: | --- |
| R1 | V1 | Unassigned / Draft / none / rev 0 | Mira / Ready / 2 / rev 1 | 2 | 1 | `verified_after_interruption` |
| R2 | V2 | Mira / Ready / 2 / rev 1 | Mira / Ready / 2 / rev 1 | none | 0 | `verified_preexisting` |
| R3 | V3 | Unassigned / Draft / none / rev 0 | Mira / Ready / 2 / rev 1 | 0, then 2 | 1 | `verified_after_correction` |
| R4 | V4 | Unassigned / Draft / none / rev 0 | Mira / Pending approval / 2 / rev 1 | 2 | 1 | `pending_approval` |

The website's event log for the same run, in order:

| Event | Type | Record | Detail |
| ---: | --- | --- | --- |
| 1 | `declared_preexisting_seed` | V2 | Present before the batch |
| 2 | `submit_attempt` | V1 | Priority 2, sent by the worker that is then killed |
| 3 | `accepted_write` | V1 | Saved at revision 1 |
| 4 | `submit_attempt` | V3 | Priority 0 |
| 5 | `validation_rejected` | V3 | "priority must be 1, 2 or 3", no write |
| 6 | `submit_attempt` | V4 | Priority 2 |
| 7 | `accepted_write` | V4 | Saved as Pending approval (HTTP 202) |
| 8 | `submit_attempt` | V3 | Priority 2, after the correction preview |
| 9 | `accepted_write` | V3 | Saved at revision 1 |

Retry list after the interruption (`mixed-journal.json`, `retry_only`): `["V3"]`. After the
correction it is empty. V4 is still Pending approval: an approver has to act on it, and neither a
retry nor the resume script will change that.

The full record of that run is in `recorded/2026-11-21/`: `terminal.txt` with every step's output
and exit status, `first-row-output.txt` and `resume-batch-output.txt` with the complete ego-browser
output including page snapshots, `interruption-proof.json`, `row-journal.json` and
`mixed-journal.json`, `correction-preview.json`, `website-state.json` with the event log,
`batch-results.json`, and `row-results.csv`. Absolute paths are replaced with `<run-folder>`. The
run was made with `replay.sh` from a clean `git archive` export of this folder. Running
`node checks/check-results.mjs recorded/2026-11-21` re-checks it without a browser. The original
November 14 results are in `recorded/2026-11-14/`.

## Check it yourself

Compare the same row keys (V1 to V4) across these files in a run folder:

| File | What to look for |
| --- | --- |
| `interruption-proof.json` | `signal: SIGKILL`, `journal_verdict: in_flight`, and V1 already `Ready` at revision 1 when the worker was killed |
| `row-journal.json` | The resume script's own ledger: one verdict per row |
| `mixed-journal.json` | The ledger before the correction; `retry_only` must be `["V3"]` |
| `website-state.json` | The website's records and its event log; this is the source of truth for submit counts |
| `batch-results.json` | Everything above plus the counts the resume script computed |

The resume script also stops on its own if anything is off: it throws if a page read and the
website's API read of a record disagree, if V3 was not a confirmed no-write rejection, if V4 is not
Pending approval, if the retry list is anything other than V3, or if the final counts differ from
the expected totals.

## Files

| Path | What it is |
| --- | --- |
| `replay.sh` | Fresh-folder replay with checks, as described above |
| `src/make-input.py` | Writes the input workbook, `batch-plan.json`, and `row-journal.json` |
| `src/batch-server.mjs` | The local website on 127.0.0.1:8814, with record pages, a JSON API, and pages for the input, the journal, and the website's own records |
| `src/batch-worker.py`, `src/first-row.mjs` | The worker that submits V1 and stops before recording the result |
| `src/interrupt-worker.py` | Starts the worker, waits until V1 is saved, kills only that worker, writes `interruption-proof.json` |
| `src/resume-batch.mjs` | The resume step, run with `ego-browser nodejs < resume-batch.mjs` |
| `checks/check-results.mjs` | Independent recount from the website's event log |
| `recorded/2026-11-14/` | Row results CSV and result receipt from the original run |
| `recorded/2026-11-21/` | The replay documented above |

The files in `src/` are byte-for-byte the scripts from the published replay package
(`batch-replay-20261114.zip` on the article page), with the TaskSpace id and output folder left as
placeholders.

## Things that differ between runs

- `input_sha256` in `batch-plan.json` changes on every run, because an XLSX file stores its creation
  time. Compare the row values, not the hash. The original run recorded
  `1e20931a4f5a056a3879d1f6d53d65dd7d02b9c18b5e6e5672ef04de1bc4f97c`; the November 21 replay
  produced a different hash from identical rows.
- The screenshots the resume script saves keep `20261114` in their file names.
- Timestamps, process ids, and the TaskSpace id differ every run.
- `recorded/2026-11-14/` holds the row results CSV and the result receipt from the original run.
  They came from a post-processing step that is not part of the package, so a replay produces
  `batch-results.json` and `row-results.csv` instead.

## Using this on a real website

The fixed verifier and the revision numbers belong to this fixture. On a real site, read the record
through whatever the site supports (its API, an export, or a freshly loaded page), and use its own
record identity, permissions, and approval states. When a row's result is unknown, check before you
submit anything again. A row that is waiting for approval is not a failed row and does not belong on
the retry list.

The files contain synthetic data only: no real names beyond the placeholder owner Mira, no
credentials, and no network access beyond 127.0.0.1.
