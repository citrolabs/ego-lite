#!/usr/bin/env bash
# Replay the four-row spreadsheet recovery fixture in a fresh folder.
#
#   bash replay.sh                 # writes to runs/<timestamp>/
#   bash replay.sh /some/new/dir   # or to a folder that does not exist yet
#
# Needs: ego (lite) running with `ego-browser` on PATH, Node.js 22+, a Python 3 with openpyxl
# (set PYTHON=/path/to/python if `python3` lacks it), and /usr/bin/python3 (interrupt-worker.py
# starts the worker with that interpreter). macOS or Linux; the worker is stopped with SIGKILL.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
RUN="${1:-$HERE/runs/$(date +%Y%m%d-%H%M%S)}"
PY="${PYTHON:-python3}"
PORT=8814

if (echo > "/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
	echo "Port $PORT is already in use. Stop that server yourself; this script will not." >&2
	exit 1
fi
if [ -e "$RUN" ]; then
	echo "$RUN already exists. The fixture keeps state, so replay in a new folder." >&2
	exit 1
fi
"$PY" -c "import openpyxl" 2>/dev/null || {
	echo "$PY cannot import openpyxl. Install it (pip install openpyxl) or set PYTHON." >&2
	exit 1
}
[ -x /usr/bin/python3 ] || { echo "/usr/bin/python3 not found; interrupt-worker.py needs it." >&2; exit 1; }

mkdir -p "$RUN"
RUN="$(cd "$RUN" && pwd)"
cp "$HERE"/src/* "$RUN"/
LOG="$RUN/terminal.txt"
step() { printf '\n$ %s\n' "$*" | tee -a "$LOG"; }

# One new TaskSpace for the whole replay. ego-browser prints script output on stderr.
step "ego-browser nodejs -e 'taskSpace(...)'"
SPACE_ID="$(ego-browser nodejs -e 'const t = await taskSpace("spreadsheet row recovery replay " + Date.now()); console.log("SPACE_ID=" + t.spaceId);' 2>&1 | sed -n 's/^SPACE_ID=//p')"
[ -n "$SPACE_ID" ] || { echo "Could not create a TaskSpace." | tee -a "$LOG" >&2; exit 1; }
echo "SPACE_ID=$SPACE_ID" | tee -a "$LOG"

# The only edits to the original scripts: the TaskSpace id and the absolute output folder.
for f in first-row.mjs resume-batch.mjs; do
	sed -i.bak \
		-e "s#const SPACE_ID = 0;#const SPACE_ID = $SPACE_ID;#" \
		-e "s#'/REPLACE_WITH_ABSOLUTE_EVIDENCE_DIRECTORY/'#'$RUN/'#" \
		"$RUN/$f"
	rm "$RUN/$f.bak"
done

cd "$RUN"
{
	echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
	echo "os: $(uname -srm)"
	echo "ego-browser: $(ego-browser -v 2>&1 | grep -v notice | tr '\n' ' ')"
	echo "node: $(node --version)"
	echo "python (make-input, interrupt-worker): $("$PY" --version 2>&1), openpyxl $("$PY" -c 'import openpyxl; print(openpyxl.__version__)')"
	echo "python (batch-worker): $(/usr/bin/python3 --version 2>&1)"
} | tee -a "$LOG"

step "$PY make-input.py"
"$PY" make-input.py 2>&1 | tee -a "$LOG"
echo "exit ${PIPESTATUS[0]}" | tee -a "$LOG"

step "node batch-server.mjs &"
node batch-server.mjs > server.txt 2>&1 &
SERVER_PID=$!
# batch-server.mjs answers SIGTERM with server.close(), which can wait indefinitely while the
# browser keeps a connection open. Stop only this process: SIGTERM, then SIGKILL after 3 seconds.
stop_server() {
	kill "$SERVER_PID" 2>/dev/null || return 0
	for _ in $(seq 1 30); do
		kill -0 "$SERVER_PID" 2>/dev/null || return 0
		sleep 0.1
	done
	kill -9 "$SERVER_PID" 2>/dev/null || true
}
trap stop_server EXIT
for _ in $(seq 1 50); do
	(echo > "/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && break
	sleep 0.1
done
cat server.txt | tee -a "$LOG"

step "$PY interrupt-worker.py"
"$PY" interrupt-worker.py 2>&1 | tee -a "$LOG"
echo "exit ${PIPESTATUS[0]}" | tee -a "$LOG"

step "ego-browser nodejs < resume-batch.mjs"
set +e
ego-browser nodejs < resume-batch.mjs > resume-batch.txt 2>&1
RESUME_EXIT=$?
set -e
grep -E "RETRY_MANIFEST|submit_attempts|Error" resume-batch.txt | tee -a "$LOG" || true
echo "exit $RESUME_EXIT (full output in resume-batch.txt)" | tee -a "$LOG"

step "node checks/check-results.mjs $RUN"
set +e
node "$HERE/checks/check-results.mjs" "$RUN" 2>&1 | tee -a "$LOG"
CHECK_EXIT=${PIPESTATUS[0]}
set -e
echo "exit $CHECK_EXIT" | tee -a "$LOG"

if [ "$RESUME_EXIT" -eq 0 ] && [ "$CHECK_EXIT" -eq 0 ]; then
	ego-browser nodejs -e "const t = await taskSpace($SPACE_ID); await t.finish({ keep: [] });" > /dev/null
	echo "TaskSpace $SPACE_ID finished. Results: $RUN" | tee -a "$LOG"
else
	echo "Left TaskSpace $SPACE_ID open for inspection. Results: $RUN" | tee -a "$LOG"
	exit 1
fi
