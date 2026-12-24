# ego-browser MCP

Use this guide to set up or check ego-browser MCP, enable remote access, or
improve browser automation when the user asks. Also use it when a sandbox,
permission or script-input error blocks the CLI, including `Failed to start ego
lite` or `Failed to connect`. Do not bypass a block with Computer Use,
Playwright or another browser. A new local task can use the CLI guide directly
when this session has no usable ego-browser tool.

Keep setup in this conversation. Use the desktop request commands below
to do the work for the user. Preserve the original goal and last confirmed
action. The normal flow needs no manual config edits or separate terminal.

## Check the current session first

1. Discover the **ego-browser** server's `js` tool. Check the server name.
   If available, follow its description. For an existing task, check the
   original session and run before acting. Never replay earlier actions
   through a new interface. For remote or cloud work keep the requested
   device. A standalone server can connect to it without a local ego lite.
   If the tool is missing, check client tool permissions and filters.
   If the server exposes only older tools such as `space_open` and `code_run`,
   upgrade the server and reconnect. For a bundled server see
   [upgrading ego lite](install.md). Restart an already updated server
   still running the old version. Do not register a second server over a
   user-selected standalone installation.
2. For setup through the installed ego lite, check the current client's
   status (avoid process-listing commands, which sandboxes can block).
   Detect the current client's ID from this session (`codex`, `claude-code`, `claude-desktop`,
   `cursor`, `windsurf`, `gemini`, `antigravity`, `opencode`, `zed`, or
   `copilot`); the examples use `codex`. Use `all` only when the user explicitly
   asks to check or configure all installed clients. If the current client is
   not in this list, report that automatic setup is not supported and stop.

   ```sh
   ego-browser mcp request status codex --json
   ```

   Requests have a two-second default timeout and usually return in about
   100 ms when ego lite is running. For a pending status check, use the
   returned `request_id` with the wait command in step 4 before asking the
   user to open the app. A slow reply alone does not mean it is closed.
   - `configured` in `result.agents`: if the user only asked to check status,
     report that the configured path matches and whether `js` is available.
     Otherwise skip installation and follow the tool check below.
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
   directly to step 4. If the status check is still pending after the user
   opens ego lite, wait on the original status ticket again. Request a fresh
   status only if that ticket expired.
   - If it returns `pending` (exit 3), do not open or launch ego lite yourself
     and do not send `init` yet. If the user has not opened ego lite yet, ask
     them to open it and reply once it is open, then wait on that ticket. If they
     confirm ego lite is already open and one re-check still returns `pending`,
     report the `request_id` and that the CLI cannot reach the running ego lite,
     then stop.
   - Once `status` returns a result: if `configured`, skip installation and
     follow the tool check below; if `unconfigured`, `removed`, or
     `outdated_path`, continue directly to step 4; otherwise report the problem
     and stop.

4. Register ego-browser MCP for the current client:

   ```sh
   ego-browser mcp request init codex --json
   ```

   If `init` returns `pending` (exit 3), never repeat `init` on timeout.
   Wait for the same request using its `request_id` from the JSON output:

   ```sh
   ego-browser mcp request wait REQUEST_ID --timeout-ms 15000 --json
   ```

   If this registration is still pending, preserve the ticket, report the
   delay and pause. On resumption, check the same ticket before taking any
   further action. If it expired, check status before proposing a new request.

5. Check the reply to verify that the matching entry in `result.agents` is
   `configured` and `result.problems` is empty; otherwise report the problem and
   stop.

## Verify the tool

`configured` means only that the path matches. Discover `js` on **ego-browser**
again. If it is hidden, check the client's tool permissions. If the client
has not loaded the configuration, refresh its tools in this conversation
when possible. Only if required, ask the user to reload the client or open
a new session and check again. Do not repeat registration. Before a reload
or a new session, preserve the goal, last confirmed action, unconfirmed steps,
and known `session`, `run_id` or `request_id` in a short handoff. Verify any
existing session after reconnecting. If the host blocks calls with an approval error, explain
which permission it requires. Preserve the user's approval settings.
Registration and reloading cannot resolve a policy denial.

Once the tool is available, continue the original goal here. If the CLI was
blocked before execution, start with the ego-browser `js` tool. If an action
may have run, verify its outcome first. For an existing ego-browser MCP task,
stop if the original session cannot be verified.
