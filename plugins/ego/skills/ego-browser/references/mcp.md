# ego-browser MCP

Enable or check ego-browser MCP for the current client, or switch to it
whenever `ego-browser nodejs` fails to start or connect to ego lite (such as
`Failed to start ego lite` or `Failed to connect to ego_cli bootstrap`) or any
sandbox or permission error blocks `ego-browser nodejs` or passing a script to
it. Because `ego-browser nodejs` normally launches ego lite automatically,
these launch or connection failures indicate a sandbox block even when no
permission error is printed — follow the steps below directly instead of asking
the user to open ego lite and retrying `ego-browser nodejs`.

ego-browser MCP is the only fallback when the CLI is blocked. Do not bypass
these steps with Computer Use, desktop GUI control, Playwright, built-in
browsers, or other web tools, even if they could finish the task without asking
the user — GUI control takes over the user's live window outside a task space,
and other browser tools bypass the user's ego lite profile and sessions.

1. If this session already has ego-browser MCP tools (such as `space_open` and
   `code_run`), use them to continue the user's task. Check the current page
   before repeating any action.
2. Otherwise check ego lite and the current client's status (avoid
   process-listing commands, which sandboxes can block). Detect the current
   client's ID from this session (`codex`, `claude-code`, `claude-desktop`,
   `cursor`, `windsurf`, `gemini`, `antigravity`, `opencode`, `zed`, or
   `copilot`); the examples use `codex`. Use `all` only when the user explicitly
   asks to check or configure all installed clients. If the current client is
   not in this list, report that automatic setup is not supported and stop.

   ```sh
   ego-browser mcp request status codex --json
   ```

   Requests have a two-second timeout and return in about 100 ms when ego lite
   is running:
   - `configured` in `result.agents`: if the user only asked to check status,
     report that it is configured; otherwise skip installation and follow the
     restart instructions below.
   - `unconfigured`, `removed`, or `outdated_path`, or `pending` (exit 3): if
     the user only asked to check status, report the result (for `pending`, note
     that ego lite appears closed) and stop. Otherwise, unless the user already
     asked to enable ego-browser MCP, pause the browser task and ask once
     whether to enable (or update, for `outdated_path`) ego-browser MCP for the
     current client — when `status` returned `pending`, ask them in the same
     message to open ego lite as well. Wait for confirmation. Do not attempt the
     browser task through Computer Use or another tool while waiting. Stop
     without changing the configuration if the user declines. Once confirmed,
     complete the remaining steps automatically without asking again.
   - Any other status (such as `not_installed` or `conflict`), a failed request,
     a missing helper, or an unknown subcommand: report the problem and stop (if
     the subcommand is unknown, read `references/install.md` to upgrade ego
     lite).

3. Once authorized, confirm ego lite is running before sending `init`. If step 2
   already returned `unconfigured`, `removed`, or `outdated_path`, continue
   directly to step 4. If step 2 returned `pending`, re-run the `status` command
   above:
   - If it returns `pending` (exit 3), do not open or launch ego lite yourself
     and do not send `init` yet. If the user has not opened ego lite yet, ask
     them to open it and reply once it is open, then re-run `status`. If they
     confirm ego lite is already open and one re-check still returns `pending`,
     report the `request_id` and that the CLI cannot reach the running ego lite,
     then stop.
   - Once `status` returns a result: if `configured`, skip installation and
     follow the restart instructions below; if `unconfigured`, `removed`, or
     `outdated_path`, continue directly to step 4; otherwise report the problem
     and stop.

4. Register ego-browser MCP for the current client:

   ```sh
   ego-browser mcp request init codex --json
   ```

   If `init` returns `pending` (exit 3), never repeat `init` on timeout; read
   its result once using `request_id` from the JSON output:

   ```sh
   ego-browser mcp request wait REQUEST_ID --json
   ```

   If still pending, report the `request_id` and stop.

5. Check the reply to verify that the matching entry in `result.agents` is
   `configured` and `result.problems` is empty; otherwise report the problem and
   stop.

Only after confirming the client reports `configured` with no problems, ask the
user to start a new CLI session or restart their desktop/IDE client to load the
ego-browser MCP tools, and stop there instead of running the task through
Computer Use or another browser tool in this session. If a browser task
remains, give them a short summary to paste into the new session.
