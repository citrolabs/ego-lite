# Repository Guidelines

## Project Overview

`ego-browser` is a Node.js CDP browser-automation harness for AI agents. It drives the ego lite browser through `globalThis.ego` bindings (provided by the closed-source ego lite app), exposes a compact snapshot/ref workflow, and layers reusable site-specific knowledge ("learnings") on top of the browser runtime.

This repo contains the open-source harness and the agent skill package — **not** the browser itself. The ego lite app bundles its own `ego-browser` binary that embeds this runtime. The Skill has two layers: `skills/ego-browser/` is a thin entry Skill that tells agents to run `ego-browser skill`, and `package/ego-browser/skill-body/SKILL.md` is the versioned usage guide that command prints (`ego-browser nodejs <<'EOF' ... EOF`). The repo CLI built here takes the heredoc directly on stdin with no subcommand.

## Architecture & Data Flow

- `package/ego-browser/src/index.ts` is the entrypoint with two startup paths:
  - Executed directly as a CLI → `runMain()` (reads JavaScript from stdin, executes it).
  - Imported as a module (how the app embeds it) → `installEgoSdk(globalThis)`.
- Both paths expose the same helper surface. `public-api-schema.ts` is the
  source of truth for the v2 API shown by `help()`;
  `helpers.ts` combines it with the frozen v1 compatibility surface.
- `src/run.ts` executes stdin JavaScript inside an async function with the helpers injected as parameters.
- `src/browser-runtime.ts` owns CDP transport over `ego.sendCDPMessage`, session attach/caching (2s TTL, auto re-attach on session loss), the buffered event queue (10k cap), JS dialog tracking, and the frame-discovery cache (`ensureFrameSessions` answers from cache until a Target/Page frame lifecycle event bumps the epoch; `documentEpoch()` counts main-frame navigations per Page). `traceCdp()` / `__egoBrowserTraceCdp` taps every outgoing command for measurements.
- Program scope (`page-model.ts`: `beginProgram()` / `endProgram()`, exposed as `__egoBeginProgram` / `__egoEndProgram`): a program is one agent script. Within it a Page is activated once (and again on every switch between Pages), the file chooser safety interception is armed on the first guarded action and released at the end, and the file-input probe is installed once per document; the read of that probe after an input action is the one renderer round trip that also orders popup events. `run.ts` and `installEgoSdk` begin a program; the `ego-run` daemon wraps every call with both hooks.
- `src/cdp-eval.ts` provides `cdp()` and `js()` (string-expression evaluation; top-level `return` is auto-wrapped in an IIFE).
- `src/element-resolver.ts` resolves all target forms — `@N` refs, `loc=css:` / `loc=role:` / `loc=href:` locators, `xpath=`, raw CSS — and classifies failures as `transient` (retryable) or `permanent`.
- `src/page-ref-registry.ts` + `src/page-ledger.ts`: v2 Page refs (`@21`, not `@e21`) are SDK-assigned ids bound to one frame/document/backend node. Their mappings and invalidation persist across rounds; partial snapshots merge by node identity and full snapshots replace the active set. Missing refs require a fresh snapshot. `src/ref-map.ts` + `src/ref-state.ts` retain the v1 native-ref refresh behavior.
- `src/driver/` — `nav` (tabs, navigation), `pointer` (click/scroll/drag), `keyboard`, `observe` (snapshot/screenshot), `waits`, `files` (upload), `element-ops` (objectId handles), `load`.
- `src/daemon/` — the `ego-run` POC: a hand-started local daemon that keeps one `ego-browser nodejs` REPL per agent-chosen session (node-pty, raw mode), rewrites each program with acorn so top-level declarations persist across calls, and returns the result as one marked stdout line. `src/daemon/cli.ts` is the `ego-run` bin. See `docs/ego-run-daemon.md`.
- `src/learning/` — discovery, validation, and execution of site skills from `skills/ego-browser/learnings/<site>/manifest.json` (`runSiteTool`, `runSiteBrowserTool`, `learnContext`).
- `src/state.ts` is the shared mutable runtime state singleton; `src/env.ts` resolves the agent workspace (`EGO_BROWSER_AGENT_WORKSPACE`, falling back to the entry Skill bundled next to the build output, then the repo's `skills/ego-browser`).
- `src/help-runtime.ts` parses the built bundle's JSDoc with acorn at runtime to power `help()` — JSDoc on exported helpers is therefore user-facing documentation.

Data flow: `stdin JS` → `runMain()` → `helperContext()` helpers → browser runtime/CDP → snapshot or DOM/AX resolution → optional site tools → `cliLog(...)`.

## Task Spaces

Task spaces are isolated browsing contexts with an ownership model (`agent` / `user`):

- New scripts use `taskSpace(nameOrId)` and operate through the returned
  `TaskSpace` and labeled `Page` objects.
- While the agent controls a space, every tab is a labeled Page (no
  `adopt()` step); each Page records `openedBy` (`agent` / `unknown`), and
  `finish()` only closes the agent's own Pages. `task.pages()` returns the
  Pages; `task.tabs()` adds origin, active state and the SDK's blank anchor.
- Control handoff uses `task.handOff()` and `takeOverTaskSpace(spaceId)`.
- Each round's output ends with a status line for the spaces the script
  operated (`src/round-status.ts`): `ready` / `user_control` / `finished` /
  `closed` / `unknown`, with Page labels and titles. It is refreshed after the
  script settles and replaces the old unhandled-Page and `finish()` notices.
- The old global helpers remain available only for v1 script compatibility.

## Key Directories

- `package/ego-browser/src/` — runtime, helpers, resolver, drivers, learning subsystem.
- `package/ego-browser/src/**/*.test.mjs` — tests are colocated with the code (there is no separate `test/` directory).
- `package/ego-browser/scripts/` — `build.mjs` (esbuild per-file → `dist/src`, rollup bundle → `dist/out/index.js`, renders `skill-body/SKILL.md` via `render-guide.mjs` → `dist/out/ego-browser/SKILL.md` plus `SKILL.macos.md` / `SKILL.windows.md`, selecting `<!-- platform: ... -->` blocks and adding version and end markers, copies the entry Skill and its learnings → `dist/out/agent-skills/ego-browser`), `validate-site-skills.ts`, and the real-browser E2E runner.
- `package/ego-browser/skill-body/SKILL.md` — canonical agent-facing usage guide, printed by `ego-browser skill`. `<!-- mode: direct -->` / `<!-- mode: ego-run -->` blocks select the `ego-browser nodejs` passages (what the browser prints, under `dist/out/ego-browser/`) or the `ego-run --session` passages (`dist/out/ego-browser/ego-run/`).
- `skills/ego-browser/` — thin entry Skill published to skill markets and plugins: `SKILL.md`, `references/install.md` (plus `install-macos.md` / `install-windows.md`), `references/clearing-state.md`, `scripts/install.sh`, and the site `learnings/`. See `docs/ego-browser-skill-command.md` for the browser-side contract. `plugins/ego/skills/ego-browser/` is a copy of it for hosts that install the plugin from Git: edit only `skills/ego-browser/`, and the commit hook syncs and stages the copy (without the hook, run `npm --prefix plugins/ego run sync-skills`).
- `skills/ego-browser/learnings/` — reusable per-site experience packs (`manifest.json` + `notes/` + `tools/` + `browser-tools/`).

## Development Commands

Run from `package/ego-browser/`:

- `npm test` — build, typecheck, then `node --test` over `src/**/*.test.mjs`.
- `npm run e2e` — self-contained real-browser E2E suite using the current
  checkout through `--sdk-path`.
- `npm run validate:site-skills` — validate learned site skills.
- `node dist/out/index.js <<'JS' ... JS` — run the built CLI from this checkout (requires an `ego` runtime for real browser work; `-h` is also supported).

## Code Conventions & Common Patterns

- ESM only (`"type": "module"`); Node 22+.
- Public helpers are camelCase, verb-first for async actions (`ensureSession`, `runSiteTool`).
- V2 `TaskSpace` and `Page` time parameters are milliseconds. The v1
  compatibility helpers keep their original units.
- Helpers are injected into the script scope, not imported by agent scripts.
- New v2 APIs go through `public-api-schema.ts`; keep runtime validation,
  `help()`, architecture, and `skill-body/SKILL.md` in sync.
- Snapshot refs (`@N`) are short-lived; re-snapshot after navigation or DOM changes and prefer stable `loc=...` values for reuse.
- Element-resolution failures should use `ElementResolutionError` with an honest `transient`/`permanent` kind — wait loops rely on it.
- The code prefers the small shared state singleton (`src/state.ts`) over threading connection state through call sites.
- Site skills must stay site-shaped and verifiable: stable URLs, durable selectors, no pixel coordinates, no secrets.

## What Belongs in the Browser

Some requirements are a better fit for the ego lite browser than for this SDK. Do not build those in the SDK. Stop, tell the user, and draft the requirement so the user can pass it to the browser (client) team.

A requirement belongs in the browser when the SDK could only meet it by working around the bindings:

- the browser already has the information and the binding does not return it, for example who opened a tab, which document a snapshot ref belongs to, or why control moved to the user;
- the browser can do the work in one place and the SDK would need extra CDP round trips, polling, retries or timeouts to get the same result;
- the SDK would re-check or repair what a binding returns, for example validating or rewriting snapshot output;
- the SDK would keep state on disk, or a placeholder such as a blank tab, only to make up for state the browser does not keep or report.

The reason is cost. A workaround in the SDK runs on every call, has to be kept in step with the browser's own rules, and stays after the browser closes the gap. The SDK once re-validated every snapshot locator over CDP; that took 75–89% of snapshot time on pages with many locators, and it removed nothing once the browser verified locators itself.

The draft for the user states: what the binding returns or does today, with the browser file if you can find it; what the SDK would have to do instead and what that costs per call; the interface you propose; and what SDK code it would remove. The `docs/native-*-requirement.md` files are examples. Check the browser at its latest remote branch, because a local checkout may be out of date.

If the task cannot wait for the browser, say so and let the user decide whether to add a stopgap. Mark a stopgap with a comment that names the missing browser capability, so it can be removed when the browser provides it. Before adding one, also check that the browser has not already closed the gap.

## Writing Skills

These rules apply to every `SKILL.md` in this repo and to the files it points to: the entry Skill (`skills/ego-browser/`), the usage guide (`package/ego-browser/skill-body/SKILL.md`), site learnings, and project Skills under `.claude/skills/`. They follow the Agent Skills standard (agentskills.io) and the Anthropic, OpenAI, and Google authoring guides.

- **Write only what the agent would get wrong without it.** Skip general knowledge. For each sentence ask "would the agent make a mistake without this?"; if not, cut it, and if unsure, test it.
- **Keep the body short and layer the rest.** Stay under 500 lines and about 5,000 tokens; the bundled usage guide also has a hard 25,000-character limit (`maxGuideLength` in `render-guide.mjs`). Move detail into a reference file one level down, and say when to read it ("read X when Y happens"), not only that it exists.
- **One Skill does one job.**
- **The `description` decides whether the Skill gets used.** State what it does and when to use it, in the words users say. Put the main use first. At most 1,024 characters.
- **Explain why instead of shouting.** "Do X, because Y causes Z" works better than `MUST` and `NEVER` in capitals, and lets the agent handle cases the text did not cover.
- **Be exact where a mistake is costly, loose elsewhere.** Give the exact command or script for fragile steps; for the rest, say what to watch for and let the agent choose the steps.
- **Show a working example or a template** for anything with a fixed shape. Agents copy concrete examples more reliably than they follow descriptions.
- **Put gotchas in the body, before the step they affect.** A gotcha is a concrete fact that contradicts a reasonable assumption, such as a limit or an API that only looks familiar. When you correct an agent's mistake, add the correction there.
- **Use one term per thing, and no information that expires.**
- **Judge by evaluation, not by how the text reads.** Test on every model the Skill must support, compare against the current version, and read the traces as well as the pass rates.
- **More rules are not better.** Fix the general cause, not one example. When adding rules stops improving the results, try removing some.
- **What an SDK change can achieve stays out of `SKILL.md`.** Before adding a sentence, check whether the SDK can do the job instead, for example by accepting the input or by making the error message or output say what to do next.

## Testing & QA

- Framework: Node's built-in runner (`node --test`), assertions via `node:assert/strict`.
- Tests run against the build output (`dist/src/...`) — `npm test` builds first.
- Behavior-focused tests inject overrides (`__testing.setOverrides`) or a
  `FakeEgo` double (see `src/helpers.test.mjs` and `src/page-model.test.mjs`).
- Cover session handling, locator resolution, helper behavior, and site-skill validation when changing runtime code; run `npm run validate:site-skills` for learning changes.
- `npm run e2e` is the self-contained real-browser gate, run by the pre-push
  hook (pre-commit runs only the fast checks against one shared build). It
  builds the current checkout, passes the resulting absolute bundle through
  `--sdk-path`, starts a local fixture server, uses a unique temporary task
  space, and cleans it up. Its test settings live in `process.env` of the Node
  process that every `ego-browser nodejs` call on the machine shares, and it
  removes them after the last case; an interrupted run leaves them until ego
  lite restarts. A full pass records a fingerprint of `dist/out`, the
  suite and the CLI under `node_modules/.cache/`; an unchanged rerun skips, and
  `EGO_BROWSER_REAL_E2E_FORCE=1` overrides that.
  Do not link another runtime, reuse a prior E2E space, or manually take control
  while the suite is running.
