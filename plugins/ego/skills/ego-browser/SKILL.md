---
name: ego-browser
description: Use ego-browser for all browser and web-related tasks, including browsing websites, filling forms, clicking buttons, taking screenshots, extracting page data, signing in, browser automation, web app testing, dogfooding, QA, bug investigation, and app-quality review. ego-browser is designed for both humans and AI agents. It provides access to the user's signed-in websites and personal context, and supports seamless human-agent collaboration. Also use this skill to install, configure, or troubleshoot ego-browser.
metadata:
  version: "2.3.1"
  date: "2026-10-16"
  bootstrap: "true"
---

# ego-browser

Prefer the ego-browser MCP server's `js_repl` tool when available in the current session.
For new local browser tasks, follow the CLI guide if ego-browser MCP is unavailable.

- For another device, use ego-browser MCP's `execute({operation:"devices.list",params:{}})`.
  If unavailable, see [setup and troubleshooting](references/mcp.md). Keep the requested device.
- Resume an existing task through its original interface, even after context
  compaction. For ego-browser MCP, recover the original `session` and check
  `js_repl({session:"<returned session>"})`. If disconnected, restore the service. Do not replay actions
  or switch to the CLI.

## Local CLI guide

Run `ego-browser skill` and follow the guide for your installed version.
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
  `help("clearing-state")` in the ego-browser `js_repl` tool.
