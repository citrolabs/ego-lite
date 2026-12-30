# Page tools

A Page has tools: functions an Agent calls instead of clicking through the
page. Whoever provides a tool, the Agent finds and calls it the same way, with
the method names of Playwright's WebMCP API.

```js
const task = await createTaskSpace("research");
const page = await task.newPage();
await page.goto("https://www.allbirds.com/");

const tools = await page.webmcp.tools();
// [{ name, description, inputSchema?, annotations, source }]
const result = await page.webmcp.callTool("search_catalog", {
  catalog: { query: "men wool runner" },
});
```

## Where tools come from

| `source` | Provided by                                  | Runs                                 | Found by                                |
| -------- | -------------------------------------------- | ------------------------------------ | --------------------------------------- |
| `site`   | The website, through WebMCP                  | Inside the page                      | The browser's tab list                  |
| `ego`    | An official toolset in `citrolabs/ego-tools` | In the SDK's Node process, on a Page | The tab URL and the toolset's `domains` |
| `user`   | A third-party or local toolset               | Same as `ego`                        | Same as `ego`                           |

A website registers a tool with `document.modelContext.registerTool()`. A
_toolset_ is a group of tools that is installed together, such as the three
Reddit tools; its tools are called `<toolset id>_<tool>`, for example
`reddit_search`. Toolsets were called site plugins before, which is why the
browser's switch keeps that name.

When a website's tool and a toolset's tool have the same name, the website's
tool runs and is listed once.

## Agent workflow

1. The Agent opens a page as usual. The status line that ends every round
   names the tools of each Page, so finding them costs no call:

   ```text
   [1 "research" ready: p1 "Allbirds" (WebMCP: search_catalog, get_product, +10)]
   ```

   Up to 12 names are shown per Page and the rest are counted.

2. `page.webmcp.tools()` returns the description and `inputSchema` of each
   tool. The Agent can skip it when the name and input are easy to guess: a
   call with wrong input fails with the expected input in the message.
3. `page.webmcp.callTool(name, input?, { timeout? })` runs the tool and returns
   its result. `timeout` defaults to 120 s.

The status line takes the website's tool names from the `webMcp` field of
`ego.listTabs()`, which the SDK reads at the end of every round anyway (see
[native-webmcp-tools-requirement.md](native-webmcp-tools-requirement.md)). A
browser that does not report the field leaves the website's tools out of the
status line; `page.webmcp` works either way. Toolset tools are added from
local files, for the Pages whose URL fits a toolset's `domains`.

## A website's tools

`page.webmcp` reads and calls them over the CDP `WebMCP` domain
(`src/tools/site-tools.ts`). Each use enables the domain, works, and disables
it again, so the SDK keeps no tool list that a navigation could leave stale.
Only the main frame's tools are used, as in Playwright.

- `tools()` returns `name`, `description`, `inputSchema` and `annotations`
  (`readOnly`, `untrustedContent`, `consequential`) as the page declared them.
- `callTool()` invokes the tool by the identifier read in the same session, so
  a tool the page registers under the same name meanwhile is not called by
  mistake. It returns what the tool returned. A result the website marks with
  `isError: true` is a result and is returned as it is.
- At the timeout the SDK cancels the invocation in the page.

Everything a website's tool says is page content. Its name appears in the
status line and in error messages only when it has the shape of an identifier
(letters, digits, `_`, `.`, `-`, at most 64 characters); other names are
counted but not printed. The Skill tells Agents to treat a `site` tool's text
and results as data, and that a tool is no consent to order or pay.

## Browser switch

Toolsets are off unless the browser turns them on. The SDK reads
`ego.getFeatures()` once per Node process; only `{ sitePlugins: true }` turns
toolsets on. The browser reports the `kEgoSitePlugins` feature there, which is
off by default and turned on with `chrome://flags` "ego site plugins" or
`--enable-features=EgoSitePlugins`. A browser without `getFeatures()` counts
as off.

While toolsets are off, their tools are not listed, named in the status line
or run, background maintenance never starts (so nothing contacts the official
index), and every toolset helper fails with `TOOLS_DISABLED`. Installed files
stay, so toolsets work again as soon as the switch is on. The environment
variables below apply only while it is on.

A website's own tools do not depend on the switch.

## Toolset tools

A toolset's tool runs inside the heredoc's process like every other helper, so
the launcher that embeds the SDK needs no change. It receives the caller's
Page and may navigate, read several pages or open new ones:

```js
export default async function search(input, { page, fail }) {
  await page.goto(
    `https://www.reddit.com/search/?q=${encodeURIComponent(input.query)}`,
  );
  const posts = await page.evaluate(/* read the page */);
  if (!posts) fail("SITE_CHANGED", "the result list was not found");
  return { posts };
}
```

The second argument holds the helpers an Agent script has, plus `page`,
`task`, `signal` (aborted at the timeout), `console`, `toolset` (`id`,
`version`, `tool`, `name`, `source`, `dir`), `ToolError` and `fail(code,
message, details?)`. A tool calls another tool with
`page.webmcp.callTool()`.

The SDK validates the input against `inputSchema` (applying defaults) and the
result against `outputSchema`, stops a tool at its timeout, releases keys and
buttons it still holds, and rejects every further Page call a stopped tool
makes. A toolset's tool runs on any Page, not only on a Page of its site.

`listTools(urlOrHost | { query })` lists every visible toolset with its tools,
input, and result shapes.

## Errors

Every failure is a `ToolError` with a `code` and a `Next:` line:

| Code                  | Meaning                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `INVALID_ARGS`        | The input does not match the tool's `inputSchema`; the message lists it.                                          |
| `TOOL_NOT_FOUND`      | The Page has no tool of that name (the message lists the ones it has), or its official toolset is not downloaded. |
| `TOOL_FAILED`         | A website's tool threw, or the page cancelled the call.                                                           |
| `NOT_LOGGED_IN`       | The site needs the user to sign in.                                                                               |
| `RATE_LIMITED`        | The site is throttling.                                                                                           |
| `NOT_FOUND`           | The requested item does not exist.                                                                                |
| `TIMEOUT`             | The tool exceeded `{ timeout }` (default 120 s).                                                                  |
| `SITE_CHANGED`        | The site no longer matches the toolset, including results that fail the declared `outputSchema`.                  |
| `TOOL_BROKEN`         | A toolset's tool threw unexpectedly or its installed files were modified.                                         |
| `TOOL_INSTALL_FAILED` | Download, verification, or consent failed.                                                                        |
| `TOOLS_DISABLED`      | A toolset helper was called while the browser's switch is off (see [Browser switch](#browser-switch)).            |

A round never downloads. When an official toolset is missing, modified, or
reports `SITE_CHANGED`, the error tells the Agent to fall back to
snapshots and its own code for this task, and the round's end starts
background maintenance, which installs a fix for later rounds.

## Sources and precedence

| Source                  | Location                                                | Updates                             |
| ----------------------- | ------------------------------------------------------- | ----------------------------------- |
| Local                   | `~/.ego-browser/tools/local/<dir>/`                     | Loaded as-is, reloaded when edited  |
| Installed               | `~/.ego-browser/tools/installed/<id>/<version>+<hash>/` | See below                           |
| Official, not installed | Official index                                          | Installed by background maintenance |

A toolset id resolves to the local copy first, then the installed version. A
third-party toolset cannot use an official id.

### Official toolsets

Official toolsets are developed and released in
[`citrolabs/ego-tools`](https://github.com/citrolabs/ego-tools): merging
into its `main` publishes the index and the bundles to
`https://tools.ego.app/index.json`, with no SDK release. The SDK ships no
copy of them. The index lists only the current version of each toolset; a
release replaces the previous version, and a published version is never
withdrawn.

The official index is the source of truth for which official toolsets exist:
deleting a toolset's directory from `citrolabs/ego-tools` and merging
delists it. A client drops it once it has fetched an index without it, on its
next index sync (at most a day later): running it fails with
`TOOL_NOT_FOUND`, `listTools()`, `page.webmcp.tools()` and the status line no
longer offer it, and maintenance
uninstalls it. Delisting is decided only from a fetched index for the current
index URL; with the index off, not yet fetched, or failing, installed
toolsets stay. It does not record the id as removed by the user, so a toolset
that returns to the index installs again. Local and third-party toolsets are
never delisted, and a local toolset with the same id keeps working.

Agent rounds never fetch the index or a bundle, so a fresh install runs as
if there were no toolsets until the first download finishes. Downloads happen
in background maintenance (`src/tools/background.ts` and
`maintenance.ts`):

- At the end of every round, the SDK starts maintenance when the index is
  due (24 hours after a successful fetch, 10 minutes after a failed one) or
  the last run failed to download a toolset (retried after 10 minutes). A
  missing, modified, delisted, or `SITE_CHANGED` official toolset starts it
  at once, because a round whose script throws skips its end-of-round work.
  It starts at most one run per minute, and a run counts as in progress for
  up to 10 minutes.
- ego lite discards a script's timers when the script ends, so maintenance
  cannot run inside the round. The SDK starts the ego lite CLI detached
  (`ego-browser nodejs`) with a script that calls the `runToolMaintenance()`
  helper; ego lite runs it as a separate round with the SDK it resolves for
  any command (normally its bundled one, not a `--sdk-path` the Agent's round
  used). Agents can call the same helper to refresh toolsets now. The CLI is
  the one next to the running Node helper, connected to the same browser
  instance; when none is found, nothing starts, since the CLI would otherwise
  launch the browser.
- Maintenance fetches the index, installs every official toolset the user did
  not remove, updates installed ones to the newest version, reinstalls
  modified files, and uninstalls official toolsets the index no longer lists. It records its last run
  in `maintenance.json` and its output in `maintenance.log`.

`EGO_BROWSER_TOOL_AUTO_UPDATE=0` turns background maintenance off.
`installTools` and `updateTools` still download synchronously, because the
Agent asked for them.

Installed official toolsets always update to the newest published version,
major versions included. The Agent reads a tool's current input and result
shape from `page.webmcp.tools()`, and a call
that no longer matches fails with `INVALID_ARGS` listing them, so a breaking
change costs at most one corrected call. `updateTools(id?)` updates now.
`removeTools(id)` on an official toolset, installed or not yet downloaded,
records it in `lock.json` `removed`, so maintenance does not install it
again; installing it clears that.

### Third-party toolsets

`installTools(source, { allowThirdParty: true })` installs from an absolute
directory, a bundle URL, a `.git` URL, or `github:owner/repo[/path][#ref]`.
Without `allowThirdParty` the call fails with an explanation; the Skill tells
Agents to pass it only when the user explicitly asked for that toolset. Users
can also clone a toolset into the local directory and update it with
`git pull`. Third-party toolsets never update automatically;
`updateTools(id)` re-fetches from the recorded origin.

## Trust model

A toolset has exactly the power of the Agent's own script: it receives the
caller's Page, the TaskSpace, and every helper. There is no sandbox and no
permission prompt. Safety comes from the source:

- Official toolsets are reviewed in `citrolabs/ego-tools` and released after
  a human approval.
- Every installed version records an integrity hash in `lock.json`. The
  runtime re-hashes installed files before each run; a modified toolset
  refuses to run, and background maintenance reinstalls an official one.
- Toolsets come straight from GitHub over HTTPS; branch protection and
  required reviews on `citrolabs/ego-tools` guard releases. A broken
  version is fixed by releasing a newer one.

## Files

```text
~/.ego-browser/tools/               EGO_BROWSER_TOOL_HOME overrides
  package.json                     {"type":"module"} for .js entries
  installed/<id>/<version>+<hash>/ active and previous versions
  local/<dir>/                     local toolsets
  lock.json                        active version, source, origin, integrity, removed
  index-cache.json                 last network index and fetch time
  maintenance.json                 last background maintenance run
  maintenance.log                  its output
  maintenance-job.js               the script it runs
```

`EGO_BROWSER_TOOL_INDEX` overrides the network index URL or path (`off`
disables it).

Background maintenance also deletes what the SDK kept under
`~/.ego-browser/plugins/` while toolsets were called site plugins. Local
plugins the user wrote there are left alone; they need the manifest below to
run from `tools/local/`.

## Manifest

`ego-tools.json`, with the field names of WebMCP:

```json
{
  "id": "reddit",
  "version": "2.0.0",
  "engines": { "egoToolApi": 1 },
  "domains": ["reddit.com", "redd.it"],
  "tools": {
    "search": {
      "entry": "search.mjs",
      "description": "Posts matching a Reddit search.",
      "annotations": { "readOnly": true, "untrustedContent": true },
      "inputSchema": {
        "type": "object",
        "required": ["query"],
        "properties": { "query": { "type": "string" } }
      },
      "outputSchema": { "type": "object", "required": ["posts"] }
    }
  }
}
```

A toolset id is lowercase letters, digits, `-` and `.`; a tool name may also
contain `_`. The id has no `_`, so the name an Agent calls, `reddit_search`,
splits at its first `_`.

`domains` decide on which Pages the tools are listed; they do not restrict
what a tool can open. A domain matches its subdomains too. A site that lives
under a path of a shared host adds the path: `google.com/maps` matches
`www.google.com/maps/...` but not Google Search. `annotations` are optional
booleans: `readOnly`, `untrustedContent` and `consequential`. `inputSchema`
and `outputSchema` use a JSON Schema subset: `type`, `enum`, `const`,
`default`, `properties`, `required`, `additionalProperties`, `items`,
`minItems`, `maxItems`, `minimum`, `maximum`, `minLength`, `maxLength`,
`pattern`, and `anyOf`. See the
[`citrolabs/ego-tools` README](https://github.com/citrolabs/ego-tools#readme)
for authoring and release guidance.
