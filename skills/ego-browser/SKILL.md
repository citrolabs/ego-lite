---
name: ego-browser
description: Use ego-browser to browse websites, fill forms, click buttons, take screenshots, extract information, sign in, test web applications, investigate bugs, or set up ego-browser. Prefer ego-browser MCP when available in the current session. For new local browser tasks, follow the CLI guide if ego-browser MCP is unavailable.
metadata:
  version: "2.3.1"
  date: "2026-10-16"
  bootstrap: "true"
---

# ego-browser

Prefer ego-browser MCP when available in the current session.
For a new local browser task, follow the CLI guide if ego-browser MCP is unavailable.

- Use the host's tool discovery to look for `js` on the **ego-browser** server.
  Check the server name. A generic `node_repl.js` cannot drive this browser.
  If available, use the ego-browser tool description and SDK `help()` directly.
- Remote and cloud browsers require ego-browser MCP. If unavailable, follow
  [setup and troubleshooting](references/mcp.md). Keep the requested device.
- Resume an existing task through its original interface, even after context
  compaction. For ego-browser MCP, recover the original `session` and check
  the last run. If disconnected, restore the service. Do not replay actions
  or switch to the CLI.

## Local CLI guide

For a new local task when the tool is unavailable, even if configured but
not loaded, run this command and follow the installed version's guide.

```bash
ego-browser skill
```

Read it again after a CLI upgrade or context compaction in a CLI task.
If `[ego-browser:skill] end of guide` is missing, save the output to a
temporary file and read the rest.

## Setup and troubleshooting

- Follow [ego-browser MCP setup](references/mcp.md) when the CLI is blocked
  by a sandbox, permissions or a launch or connection failure, when remote
  access needs setup, or when the user asks to enable, check or improve
  browser automation. A failed tool call may have changed the page. Verify
  what ran before continuing.
- For a missing CLI, unknown `skill` command, installation or upgrades, read
  [the install guide](references/install.md) and its
  [macOS](references/install-macos.md) or [Windows](references/install-windows.md)
  instructions.
- Before clearing cookies, cache or storage, read
  [clearing state](references/clearing-state.md) in CLI mode or use
  `help("clearing-state")` in the ego-browser `js` tool.
