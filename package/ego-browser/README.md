# ego-browser (Node helper runtime)

The Node.js helper layer that runs inside the `ego-browser` Chromium browser. The browser exposes an `ego` runtime (tabs, CDP, snapshots, task spaces); this package bundles the agent-facing helpers that script that runtime.

```text
ego-browser (Chromium) → globalThis.ego → helper functions → agent heredoc
```

## Build and run

```bash
npm ci
npm run build     # bundle to dist/out/index.js
npm test          # build + tsc --noEmit + node --test
```

The build emits a single ESM file `dist/out/index.js`. The browser runs the bundle in both the local CLI and ego-browser MCP sessions. In a CLI script, the v2 `TaskSpace` and `Page` APIs are preloaded. Existing CLI scripts can still use the v1 global helpers.

```bash
ego-browser nodejs <<'EOF'
const task = await createTaskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot())
EOF
```

Local invocation without the browser (for debugging the helper bundle itself) reads stdin:

```bash
node dist/out/index.js <<'JS'
help()
JS
```

Use `-h` or `--help` to print the local CLI usage.

## MCP sessions

Call `js_repl({})` before writing your first script to read the browser API
guide. This static lookup does not start a session or open a browser.
For a new goal, pass your script as `code` without a session handle.
If the user specified a
browser profile, call `profiles()` first and pass its matching id as the
`profileId` option to `createTaskSpace`. Otherwise use the default profile.

```js
var task = await createTaskSpace("Inspect example page");
var page = await task.newPage();
await page.goto("https://example.com");
console.log(await page.snapshot());
```

Reuse the returned `session` and live JavaScript bindings for follow-ups.
Each session can create one task. Its name is for display and may receive a
suffix on a confirmed conflict. If bindings are lost and the original task
is still available, recover it with `var task = await useTaskSpace()` and
inspect `await task.tabs()`. MCP accepts no task selector. Run `help()` for
the available methods and topics.

Wait for a running script or handoff by calling `js_repl` with the session alone.
After an interruption, check the last operation before continuing. Read more output
with the returned cursor. A prior success cannot confirm a later submission.

For a shared file, use an authorized absolute path on the browser device.
For managed files, use `search({query:"files"})` to check available transfers and
`execute` to run one. After `files.import`, reuse the returned session and pass
the returned name to `uploadPath(name)`. The upload directory is read-only.
Save downloads before the round ends. Use `downloadPath(name)` for a managed
original and its returned file reference for `files.read` or, if enabled,
`files.export`. Both path helpers return synchronously and take one filename.

The MCP SDK requires an unused destination for downloads, fetch saves and
screenshots. It uses an exclusive temporary file and a same-directory hard
link. Unsupported destinations fail without overwriting existing files. A
failed save cannot undo a website request. Check its stage before proceeding.
The server requires the matching SDK capability `managed_files_v2`.

End the round with `await task.handOff()` when the user needs to act. Once
the browser confirms the return of control, inspect the tabs and page state
before continuing. Treat pages of unknown ownership as user pages. Close them
only on explicit request.

The SDK shares the script budget across waits and cleanup. After a verified
timeout, inspect the page before continuing. Stop on `outcome_unknown` to
avoid repeating actions that may already have taken effect.

## Skill workspace

The build renders `skill-body/SKILL.md` for the CLI. Shared passages and `skill-body/mcp.md` supply both the SDK's built-in topic help and the `skill-body/js-repl.md` template for the server's first-use guide. The entry Skill prefers the current session's ego-browser MCP `js_repl` tool. If unavailable, new local tasks use the guide printed by `ego-browser skill`. See [Skill distribution](../../docs/ego-browser-skill-command.md) for the release layout.

The build copies the entry Skill at `../../skills/ego-browser/` to `dist/out/agent-skills/ego-browser`. By default the runtime uses that bundled entry Skill as the agent workspace:

```text
dist/out/agent-skills/ego-browser
```

Override with `EGO_BROWSER_AGENT_WORKSPACE`.

## Source layout

```
src/
  run.ts                 CLI entry; reads stdin, injects helpers, executes
  helpers.ts             public helper surface (re-exports + glue)
  mcp-session.ts         persistent session lifecycle
  mcp-task.ts            session-bound TaskSpace
  mcp-guide.ts           MCP help index and method lookup
  page-model.ts          TaskSpace/Page lifecycle and operations
  public-api-schema.ts   v2 validation, help, and reference source
  browser-runtime.ts     bridge to globalThis.ego (CDP, sessions, events)
  element-resolver.ts    resolves @N / CSS / XPath / ARIA targets
  driver/
    pointer.ts           click, hover, drag, scroll, scrollBy
    observe.ts           snapshot, captureScreenshot, elementCenter
    keyboard.ts          typeText, pressKey, fillInput, dispatchKey
    nav.ts               tabs, gotoUrl, openOrReuseTab, closeTab
    load.ts              waitForLoad and load orchestration
    waits.ts             waitForElement, waitForNetworkIdle, wait
    files.ts             uploadFile
  http.ts                serverFetch, browserFetch
  cdp-eval.ts            cdp() and js() raw eval
scripts/
  build.mjs              esbuild compilation and Rollup bundling
  render-mcp-guide.mjs   shared guide sections and MCP topics
```

See `skill-body/SKILL.md` for the CLI workflow and `help()` for the API
reference in the current mode.

## Design constraints

- The browser runtime owns tabs, task spaces, CDP transport, snapshots, and event delivery. This package keeps only agent-facing ergonomics.
- Snapshot helpers use the browser runtime contract: `ego.snapshot({ scope, root, includeActionMarks, includeStableLocator })`; the Page API resolves a subtree `root` from a Page-scoped snapshot ref before invoking it.
- V2 Page refs are SDK-assigned ids bound to a frame, document, and backend node. Input actions preserve refs to unchanged nodes, allowing consecutive ref actions. Partial snapshots retain omitted refs; full-page snapshots replace the active set. The Page ledger persists mappings and invalidation across Agent rounds. Missing, stale, or unresolvable refs require a fresh snapshot rather than native renumbering or role/name fallback.
- Page selectors search the top document first. Input actions search frames
  when the top document has no match usable for that action, then require one
  usable frame match.
- The selector parser supports the documented Ego forms plus a narrow
  Playwright-compatible subset: `css=`, `:has-text()` and `:text-is()` on any
  compound of a CSS selector (not inside `:not()` / `:is()`, not in a selector
  list), `>> nth=N` after CSS/text/href selectors (`N >= 0` or `-1`), and role
  `name*=` matching.
- Clicks require an enabled element and a real hit target. Hover and drag keep
  the hit-target requirement but may address disabled elements. DOM-backed
  actions such as `selectOption()` require a rendered, enabled control but may
  operate on an opacity-zero native control used by a custom widget. Like
  Playwright, `selectOption()` can programmatically choose a disabled option.
- Network-idle waits use continuous per-Page and OOPIF request state; they do
  not consume the CDP events returned by `page.events()` or include other Pages.
- `fill()` verifies that editing took effect, not that application formatting
  preserved the requested string byte-for-byte. Business postconditions remain
  explicit Page reads or waits.
- New public APIs must be added to `public-api-schema.ts`; runtime validation,
  default `help()`, and the usage guide must remain aligned.
- Embedded hosts should await the exported `disposeEgoSdk()` hook before
  discarding a Node context; see `../../docs/native-sdk-lifecycle-requirement.md`.

## License

MIT
