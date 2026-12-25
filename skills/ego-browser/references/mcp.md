# ego-browser MCP

Use this guide to set up or check ego-browser MCP, check device availability, or
improve browser automation when the user asks. Also use it when a sandbox,
permission or script-input error blocks the CLI, including `Failed to start ego
lite` or `Failed to connect`. Do not bypass a block with Computer Use,
Playwright or another browser. A new local task can use the CLI guide directly
when this session has no usable ego-browser tool.

Keep setup in this conversation. Use the desktop request commands below
to do the work for the user. Preserve the original goal and last confirmed
action. The normal flow needs no manual config edits or separate terminal.

## Check the current session first

1. Discover the **ego-browser** server's `js_repl` tool. Check the server name.
   If available, follow its description. For an existing task, check the
   original session with `js_repl({session:"<returned session>"})` before acting. Never replay earlier actions
   through a new interface. For remote or cloud work keep the requested
   device. A standalone server can list authorized devices without a local
   ego lite. Check `execute({operation:"devices.list",params:{}})`. If execution is unavailable, report the
   limitation and stop.
   If a tool is missing, check client tool permissions and filters. A hidden
   `search` or `execute` alone does not imply the service is missing.
   Registering the server does not grant tool permissions or authorize
   directories for file transfers.
   If the server exposes only older tools such as `space_open` and `code_run`,
   upgrade the server and reconnect. For a bundled server see
   [upgrading ego lite](install.md). Restart an already updated server
   still running the old version. Do not register a second server over a
   user-selected standalone installation.
2. For setup through the installed ego lite, check the current client's
   status (avoid process-listing commands, which sandboxes can block).
   Detect the current client's ID from this session (`codex`, `claude-code`,
   `claude-desktop`, `cursor`, `windsurf`, `gemini`, `antigravity`, `opencode`,
   `zed` or `copilot`). The examples use `codex`. Use `all` only when the user
   explicitly asks to check or configure all installed clients. If the current
   client is not in this list, report that automatic setup is not supported
   and stop.

   ```sh
   ego-browser mcp request status codex --json
   ```

   If the request returns `pending` (exit 3), follow the waiting steps below
   with its `request_id`. Do not send `init` while status is pending.

   For a status-only request, report the result and whether `js_repl` is available.
   Stop without installing or changing anything.

3. For setup, check this client's entry in `result.agents`.

   - `configured` means you can skip installation. Verify the tool below.
   - For `unconfigured`, `removed` or `outdated_path`, ask once for permission
     to enable or update ego-browser MCP for this client unless the user
     already requested it. Wait for confirmation. Do not attempt the
     browser task through Computer Use or another tool while waiting. Stop
     without changing the configuration if the user declines. Once confirmed,
     complete the remaining steps automatically without asking again.
   - For any other status, a configuration conflict, a missing helper or a
     failed request, report the problem and stop. If the subcommand is
     unknown, see [upgrading ego lite](install.md).

4. After authorization and a completed status check, register ego-browser MCP
   for the current client once.

   ```sh
   ego-browser mcp request init codex --json
   ```

   If `init` returns `pending`, use the waiting steps below. Never repeat `init`
   on timeout. Verify the matching entry in `result.agents` is `configured`
   and `result.problems` is empty. Otherwise report the problem and stop.

## Wait for a pending request

For either `status` or `init`, wait using the returned `request_id`.

```sh
ego-browser mcp request wait REQUEST_ID --timeout-ms 15000 --json
```

If it remains pending, ask the user to open ego lite if needed, then check
the same request again. Do not open or launch ego lite yourself. If still
pending, report and preserve the `request_id` and pause. On resumption,
check the same request. If the ticket expired, check status again before
considering another registration.

When the result arrives, continue from the original `status` or `init` step.

## Verify the tool

`configured` means only that the path matches. Discover `js_repl` on **ego-browser**
again. If it is hidden, check the client's tool permissions. If the client
has not loaded the configuration, refresh its tools in this conversation
when possible. Only if required, ask the user to reload the client or open
a new session and check again. Do not repeat registration. Before a reload
or a new session, preserve the goal, last confirmed action, unconfirmed steps,
and known `session`, file references or `request_id` in a short handoff. Verify any
existing session after reconnecting. If the host blocks calls with an approval
error, explain which permission it requires. Preserve the user's approval settings.
Registration and reloading cannot resolve a policy denial.

Once the tool is available, continue the original goal here. If the CLI was
blocked before execution, start with the ego-browser `js_repl` tool. If an action
may have run, verify its outcome first. For an existing ego-browser MCP task,
stop if the original session cannot be verified.
