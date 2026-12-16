# Contributing to ego-browser

This repository contains the **JavaScript SDK and agent Skill** used by ego lite.
The browser application and its native bindings are provided separately by the
installed ego lite app.

> [!IMPORTANT]
> This repository is **issues-only** for external contributors. We do not
> accept pull requests from outside the ego lite team. To report a bug, request
> a feature, or propose a change,
> [open a GitHub issue](https://github.com/citrolabs/ego-lite/issues/new). For
> questions and longer discussions, use
> [GitHub Discussions](https://github.com/citrolabs/ego-lite/discussions).

The rest of this guide describes how to build, run, and verify the SDK locally.
You are welcome to use it to build on top of the project or to reproduce an
issue before reporting it. The pull-request workflow is for the internal team.

![ego lite architecture: AI agents, the Skill, the Node.js runtime, and isolated task spaces](docs/assets/ego-lite-architecture.png)

For the product overview, see [README.md](README.md). For the agent-facing API,
read the [usage guide](package/ego-browser/skill-body/SKILL.md) and `help()`.
Repository conventions live
in [AGENTS.md](AGENTS.md).

## Set up and build

Install Node.js **22 or later** and npm. Real-browser development also requires
ego lite with onboarding complete and its `ego-browser` CLI available on `PATH`.

From the repository root:

```bash
cd package/ego-browser
npm ci
npm run build
```

Unless stated otherwise, the commands below run from `package/ego-browser/`.
Local dependency installation also installs the Git hooks configured in
[lefthook.yml](lefthook.yml).

## Understand the build output

`npm run build` regenerates `package/ego-browser/dist/`:

| Output                   | Purpose                                                                                                                    |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `dist/out/index.js`      | The single-file ESM SDK loaded by the ego lite CLI or embedded host. Use this file for browser debugging and distribution. |
| `dist/out/ego-browser/`  | The matching usage guide `SKILL.md`, printed by `ego-browser skill`.                                                       |
| `dist/out/agent-skills/` | The entry Skill the browser installs into `~/.agents/skills/ego-browser`.                                                  |
| `dist/src/`              | Compiled runtime modules used by the repository's unit tests.                                                              |
| `dist/scripts/`          | Compiled TypeScript maintenance scripts.                                                                                   |

The release payload is the contents of `dist/out/`: `index.js`, the adjacent
`ego-browser/` guide, and `agent-skills/` with the entry Skill. Keep them together when
copying a standalone payload so `ego-browser skill` prints the guide that matches
the SDK. See [the `ego-browser skill` contract](docs/ego-browser-skill-command.md). `dist/src/index.js` is not the
single-file release entry point.

Edit source files under `src/`, `scripts/`, `skill-body/`, or `skills/ego-browser/`, then rebuild.
Build output is generated and must not be committed. The build replaces `dist/`
and uses `.build.lock` to prevent concurrent builds.

## Run the SDK in ego lite

### Load a build for one command

Pass the absolute bundle path to the installed CLI:

```bash
ego-browser nodejs --sdk-path "$PWD/dist/out/index.js" <<'EOF'
help();
EOF
```

Use the same invocation for a browser script written against the current
TaskSpace/Page API. The installed CLI supplies the native `globalThis.ego`
bindings; the repository supplies the SDK. `--sdk-path` applies to that command,
so repeat it for each invocation that should use this build.

For inspecting the SDK without connecting to the browser, the repository's
standalone CLI reads JavaScript directly from stdin:

```bash
node dist/out/index.js <<'EOF'
help();
EOF
```

Browser actions still require the native environment provided by ego lite. The
standalone repository CLI does not take the installed CLI's `nodejs` subcommand.

### Try a checkout with an agent (macOS)

To have agents use this checkout's SDK, usage guide and entry Skill, run from
the checkout:

```bash
package/ego-browser/scripts/ego-skill-dev.sh install   # build and install
package/ego-browser/scripts/ego-skill-dev.sh status    # what ego lite and the agents load now
package/ego-browser/scripts/ego-skill-dev.sh restore   # back to what the app ships
```

`install` builds, copies `dist/out/` into the debug SDK path described below
(moving aside a debug SDK it did not install), and points the `ego-browser`
entry Skill links under `~/.claude/skills`, `~/.agents/skills` and
`~/.codex/skills` at this build. It then prints the first lines of
`ego-browser skill` from the running ego lite to confirm the version. Run it
again after every change, and start a new agent conversation: a running one
keeps the Skill it already read.

### Use the macOS debug SDK path

For repeated local debugging, ego lite can load the SDK from:

```text
~/Library/Application Support/Citro Labs/debug/index.js
```

Link this path to the build output. Preserve any existing debug file or symlink
before setting up a different checkout. For a new debug entry:

```bash
ego_debug_dir="$HOME/Library/Application Support/Citro Labs/debug"
mkdir -p "$ego_debug_dir"
ln -s "$PWD/dist/out/index.js" "$ego_debug_dir/index.js"
```

Use the absolute source path and quote the destination because it contains
spaces. The link lets a new CLI invocation use the latest build without copying
the SDK after every edit:

```bash
npm run build
ego-browser nodejs <<'EOF'
help();
EOF
```

Start a new invocation after rebuilding; an already running Node context does
not reload its imported SDK. Keep the checkout at the linked location. To inspect
the selected link or explicitly load the debug entry:

```bash
readlink "$HOME/Library/Application Support/Citro Labs/debug/index.js"
ego-browser nodejs \
  --sdk-path "$HOME/Library/Application Support/Citro Labs/debug/index.js" <<'EOF'
help();
EOF
```

If you prefer a copy instead of a symlink, copy the contents of `dist/out/`,
including `ego-browser/`, into the debug directory. Refresh that copy after every
build. Have your agent read the Skill from the same checkout or build as the SDK;
copying or linking JavaScript does not update the Skill already loaded in an
agent conversation.

When finished, remove the symlink you created to stop using this checkout:

```bash
rm "$HOME/Library/Application Support/Citro Labs/debug/index.js"
```

Restore a previous debug entry if you backed one up. Removing the symlink leaves
the build output intact. The debug override affects normal CLI invocations, so
use `--sdk-path` when a command needs to select a particular bundle explicitly.

For additional CLI setup and troubleshooting, see
[local runtime development](docs/local-runtime-development.md).

## Verify a change

| Command               | What it checks                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `npm test`            | Builds the SDK, checks any local Skill translation, typechecks, then runs `src/**/*.test.mjs` with Node's test runner. |
| `npm run style:check` | Checks formatting of runtime source, build scripts, and package documentation.                                         |
| `npm run e2e`         | Builds the current checkout and runs the complete real-browser suite with its SDK. See the skip rule below.            |

Tests live next to the runtime source and use `node:assert/strict`, injected
service overrides, or fake native bindings. Add a regression that demonstrates a
bug before changing its implementation, and verify the behavior after the fix.

Run the real-browser suite for changes to browser behavior, sessions, targeting,
or task-space lifecycle. It starts a local fixture server, creates a unique
temporary task space, loads the current build through `--sdk-path`, and cleans up.
It does not depend on the debug override above. Do not manually switch its task
space, take control, or change the SDK while it is running. On macOS it selects
the ego lite app's CLI; use `EGO_BROWSER_REAL_E2E_CLI` to select another installed
ego lite CLI explicitly.

After a full pass the suite records a fingerprint of its inputs (`dist/out`,
the suite under `scripts/real-browser-e2e/`, and the selected CLI's size and
mtime) in `node_modules/.cache/ego-browser-real-e2e/`. A later `npm run e2e`
with the same fingerprint reports that it is skipping and exits successfully.
Set `EGO_BROWSER_REAL_E2E_FORCE=1` to run the suite anyway; a run limited with
`EGO_BROWSER_REAL_E2E_ONLY` neither skips nor records a pass.

Three of its cases wait out the runtime's response timeout on purpose (a
blocked `page.evaluate`, a navigation that never commits). They shorten it for
their own process with `EGO_BROWSER_RESPONSE_TIMEOUT_MS`, which the SDK reads
per call; it is a test aid, and agents keep the 15 s default.

Every build-first command starts with `npm run build`. Set
`EGO_BROWSER_REUSE_BUILD=1` to keep the existing `dist/` instead, which is how
the pre-commit hooks build once and run the checks in parallel. Leave it unset
when running commands by hand so they test the current source.

## Find the code to change

| Location                                                                                | Responsibility                                                     |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `package/ego-browser/src/index.ts`, `run.ts`, `helpers.ts`                              | SDK installation, script execution, and injected helpers.          |
| `package/ego-browser/src/page-model.ts`                                                 | TaskSpace/Page lifecycle and the agent-facing operations.          |
| `package/ego-browser/src/public-api-schema.ts`                                          | Public API validation and help definitions.                        |
| `package/ego-browser/src/browser-runtime.ts`                                            | Native CDP transport, sessions, events, and dialogs.               |
| `package/ego-browser/src/element-resolver.ts`, `page-ref-registry.ts`, `page-ledger.ts` | Element resolution and durable Page/ref identity.                  |
| `package/ego-browser/src/driver/`                                                       | Browser action, input, observation, and wait implementations.      |
| `package/ego-browser/scripts/real-browser-e2e/`                                         | Real-browser fixtures and regression cases.                        |
| `package/ego-browser/skill-body/`                                                       | The canonical usage guide printed by `ego-browser skill`.          |
| `skills/ego-browser/`                                                                   | The thin entry Skill, installation guide, and installation script. |

Keep changes focused and match the surrounding style. Runtime code uses ESM,
TypeScript, and `.js` import extensions. Classify element-resolution failures
honestly as transient or permanent because retry behavior depends on them.

When changing a public API, update its schema, implementation, regression tests,
and the usage guide together.

## Submit a pull request (internal team)

This section applies to ego lite team members only. External contributors
should [open an issue](https://github.com/citrolabs/ego-lite/issues/new)
instead; see the note at the top of this guide.

Start from the latest `dev`, which pull requests target. Feature and fix
branches should use a descriptive name such as `fix/page-ref-lifetime` or
`docs/local-sdk-setup`.

Use a focused commit message such as `fix(ego-browser): preserve refs across
input actions`. In the PR, explain the problem, the resulting behavior, and how
you verified it. Call out public API or Skill changes, and add an appropriate
release-note label such as `fix`, `feat`, `docs`, or `ci`.

The pre-commit hooks select checks based on the staged files: after the
branch-freshness check and one SDK build, the style check, `npm test`,
site-skill validation and plugin tests run in parallel against that build. The
freshness check requires the latest `origin/dev` to be an ancestor of your
branch.

The real-browser E2E suite is a pre-push hook rather than a pre-commit one: it
runs when the commits being pushed touch `package/ego-browser/` or
`skills/ego-browser/`, apart from Markdown files and the unit tests in
`src/**/*.test.mjs`, and it skips itself when nothing it tests changed since
the last full pass (see "Verify a change"). Run `npm run e2e` yourself before
pushing browser-behavior changes if you want the result earlier.

## CI and releases

[CI](.github/workflows/ci.yml) runs on pull requests, pushes to `dev` and `main`,
and version tags. It installs dependencies, checks formatting and runtime
dependency vulnerabilities (`npm audit --omit=dev` runs only here, not in the
Git hooks; dev dependencies are not audited), and runs `npm test`. The real-browser E2E suite is a local
pre-push gate and is not run by this GitHub-hosted workflow.

The current release behavior is:

| Trigger                                       | Result                                                                                              |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Push a `vX.Y.Z-beta.N` tag                    | Creates a beta prerelease **Draft**.                                                                |
| Push a `vX.Y.Z` tag                           | Publishes a stable release and marks it as Latest. The tagged commit must be reachable from `main`. |
| Push to `dev` or `main` without a version tag | Runs CI without creating a release.                                                                 |

Pull requests into `main` must come from `dev` or from a `release/*` branch whose
head commit is already on `dev`. To release a specific dev commit, cut a release
branch from it, merge that branch into `main` with a merge commit, then tag the
merge commit:

```bash
git switch -c release/vX.Y.Z <dev-commit>
git push -u origin release/vX.Y.Z
gh pr create --base main --head release/vX.Y.Z --title "release: vX.Y.Z"
# after merging with a merge commit
git fetch origin && git tag -a vX.Y.Z origin/main -m "Release vX.Y.Z"
git push origin vX.Y.Z
```

Release jobs reuse the tested build and package `dist/out/` into
`ego-browser-<tag>.zip`. Notes are generated from merged PRs using
[release categories](.github/release.yml). The workflow publishes the SDK and
Skill payload, not the ego lite browser application or its installer.
