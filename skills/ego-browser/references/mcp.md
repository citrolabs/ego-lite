# ego-browser MCP

Enable or check ego-browser MCP for the current client. When a sandbox or
permission error blocks `ego-browser nodejs`, switch to ego-browser MCP here
instead of escalating shell permissions.

1. If this session already has ego-browser MCP tools, use them to continue
   the user's task. Check the current page before repeating any action.
2. Otherwise probe ego lite and check the current client's configuration (do
   not use process-listing commands, which sandboxes can block). The examples
   use Codex; substitute the current client's ID (`codex`, `claude-code`,
   `claude-desktop`, `cursor`, `windsurf`, `gemini`, `antigravity`,
   `opencode`, `zed`, or `copilot`). If unsure, ask which client the user is
   using. Never select `all` unless the user explicitly asks to configure all
   installed clients.

   ```sh
   ego-browser mcp request status codex --json
   ```

   This blocks for up to two seconds and returns in about 100 ms when ego lite
   is running:
   - If the matching entry in `result.agents` is `configured`, skip
     installation and follow the restart instructions below.
   - If it is `unconfigured`, `removed`, or `outdated_path`, or if `status`
     returns `pending` (exit 3): unless the user already asked to enable
     ego-browser MCP, ask in the user's language whether to enable
     ego-browser MCP for Codex (when `status` returned `pending`, mention that
     ego lite appears closed and ask them to open it as well). Wait for
     confirmation. Stop without changing the configuration if the user
     declines.

3. Once authorized, confirm ego lite is running before sending `init`. If step
   2 returned `pending`, re-run the `status` command above:
   - While it returns `pending` (exit 3), do not open or launch ego lite
     yourself and do not send `init` yet — tell the user ego lite is still not
     running, ask them to open it and reply “continue”, and re-run `status`
     after they reply.
   - If the new `status` reply already reports `configured`, skip installation
     and follow the restart instructions below.
4. Once `status` confirms ego lite is running, send one blocking `init`
   request (two-second timeout; typically returns synchronously in about
   100 ms):

   ```sh
   ego-browser mcp request init codex --json
   ```

   If `init` unexpectedly returns `pending` (exit 3), never repeat `init` on
   timeout; read its result once with:

   ```sh
   ego-browser mcp request wait REQUEST_ID --json
   ```

   If still pending, report the `request_id` and stop.

5. Check the synchronous reply to verify that the matching entry in
   `result.agents` is `configured` with no problems. For a failed request, a
   missing helper, or an unexpected client status, report the problem and
   stop. Use the CLI for all requests.

Only after confirming the client reports `configured`, ask the user to start a
new session or restart their client to load the configuration. Give them a
short summary of the remaining task to paste into the new session.
