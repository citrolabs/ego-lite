# Site plugins

Site plugins let an Agent read sites with a fixed UI through maintained
scripts instead of writing extraction code on the spot. Plugins run inside the
heredoc like every other helper, so the whole feature lives in this
repository; the launcher that embeds the SDK needs no change.

```js
const task = await taskSpace("research");
const page = await task.newPage();
const { posts } = await page.runPlugin("x/timeline", {
  user: "nasa",
  limit: 20,
});
```

## Browser switch

Site plugins are off unless the browser turns them on. The SDK reads
`ego.getFeatures()` once per Node process; only `{ sitePlugins: true }` turns
plugins on. The browser reports the `kEgoSitePlugins` feature there, which is
off by default and turned on with `chrome://flags` "ego site plugins" or
`--enable-features=EgoSitePlugins`. A browser without `getFeatures()` counts
as off.

While plugins are off, no hint is shown, background maintenance never starts
(so nothing contacts the official index), and `page.runPlugin()` and every
plugin helper fail with `PLUGINS_DISABLED`. Installed files stay, so plugins
work again as soon as the switch is on. The environment variables below
apply only while it is on.

## Agent workflow

1. The Agent opens a page as usual.
2. If a Page used in that round is on a site with a plugin, the round output
   starts with an `[ego-browser:plugins]` hint showing the exact call and
   result shape. Each task space sees the hint for a plugin once. The hint
   comes first because Agent hosts cut long tool output and keep its start:
   placed after a large snapshot, it was dropped before the Agent saw it.
3. The Agent calls `page.runPlugin(...)` in its next round. Discovery
   therefore adds no tool call compared with working without plugins.

`plugins(urlOrHost | { query })` lists every visible plugin, its commands,
arguments, and result shapes. Set `EGO_BROWSER_PLUGIN_HINTS=0` to turn hints
off.

## Errors

Every failure is a `PluginError` with a `code` and a `Next:` line:

| Code                    | Meaning                                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `INVALID_ARGS`          | Arguments do not match the manifest; the message lists them.                                                    |
| `PLUGIN_NOT_FOUND`      | Unknown plugin id or command, an official plugin not downloaded yet, or one the official index no longer lists. |
| `NOT_LOGGED_IN`         | The site needs the user to sign in.                                                                             |
| `RATE_LIMITED`          | The site is throttling.                                                                                         |
| `NOT_FOUND`             | The requested item does not exist.                                                                              |
| `TIMEOUT`               | The command exceeded `{ timeout }` (default 120 s).                                                             |
| `SITE_CHANGED`          | The site no longer matches the plugin, including results that fail the declared `returns` schema.               |
| `PLUGIN_BROKEN`         | The plugin threw unexpectedly or its installed files were modified.                                             |
| `PLUGIN_INSTALL_FAILED` | Download, verification, or consent failed.                                                                      |
| `PLUGINS_DISABLED`      | The browser's site plugins switch is off (see [Browser switch](#browser-switch)).                               |

A round never downloads. When an official plugin is missing, modified, or
reports `SITE_CHANGED`, the error tells the Agent to fall back to
snapshots and its own code for this task, and the round's end starts
background maintenance, which installs a fix for later rounds.

## Sources and precedence

| Source                  | Location                                                  | Updates                             |
| ----------------------- | --------------------------------------------------------- | ----------------------------------- |
| Local                   | `~/.ego-browser/plugins/local/<dir>/`                     | Loaded as-is, reloaded when edited  |
| Installed               | `~/.ego-browser/plugins/installed/<id>/<version>+<hash>/` | See below                           |
| Official, not installed | Official index                                            | Installed by background maintenance |

A plugin id resolves to the local copy first, then the installed version. A
third-party plugin cannot use an official id.

### Official plugins

Official plugins are developed and released in
[`citrolabs/ego-plugins`](https://github.com/citrolabs/ego-plugins): merging
into its `main` publishes the index and the bundles to
`https://plugins.ego.app/index.json`, with no SDK release. The SDK ships no
copy of them. The index lists only the current version of each plugin; a
release replaces the previous version, and a published version is never
withdrawn.

The official index is the source of truth for which official plugins exist:
deleting a plugin's directory from `citrolabs/ego-plugins` and merging
delists it. A client drops it once it has fetched an index without it, on its
next index sync (at most a day later): running it fails with
`PLUGIN_NOT_FOUND`, `plugins()` and hints no longer offer it, and maintenance
uninstalls it. Delisting is decided only from a fetched index for the current
index URL; with the index off, not yet fetched, or failing, installed
plugins stay. It does not record the id as removed by the user, so a plugin
that returns to the index installs again. Local and third-party plugins are
never delisted, and a local plugin with the same id keeps working.

Agent rounds never fetch the index or a bundle, so a fresh install runs as
if there were no plugins until the first download finishes. Downloads happen
in background maintenance (`src/plugins/background.ts` and
`maintenance.ts`):

- At the end of every round, the SDK starts maintenance when the index is
  due (24 hours after a successful fetch, 10 minutes after a failed one) or
  the last run failed to download a plugin (retried after 10 minutes). A
  missing, modified, delisted, or `SITE_CHANGED` official plugin starts it
  at once, because a round whose script throws skips its end-of-round work.
  It starts at most one run per minute, and a run counts as in progress for
  up to 10 minutes.
- ego lite discards a script's timers when the script ends, so maintenance
  cannot run inside the round. The SDK starts the ego lite CLI detached
  (`ego-browser nodejs`) with a script that calls the `runPluginMaintenance()`
  helper; ego lite runs it as a separate round with the SDK it resolves for
  any command (normally its bundled one, not a `--sdk-path` the Agent's round
  used). Agents can call the same helper to refresh plugins now. The CLI is
  the one next to the running Node helper, connected to the same browser
  instance; when none is found, nothing starts, since the CLI would otherwise
  launch the browser.
- Maintenance fetches the index, installs every official plugin the user did
  not remove, updates installed ones to the newest version, reinstalls
  modified files, and uninstalls official plugins the index no longer lists. It records its last run
  in `maintenance.json` and its output in `maintenance.log`.

`EGO_BROWSER_PLUGIN_AUTO_UPDATE=0` turns background maintenance off.
`installPlugin` and `updatePlugin` still download synchronously, because the
Agent asked for them.

Installed official plugins always update to the newest published version,
major versions included. The Agent reads a plugin's
current arguments and result shape from its hint or `plugins()`, and a call
that no longer matches fails with `INVALID_ARGS` listing them, so a breaking
change costs at most one corrected call. `updatePlugin(id?)` updates now.
`removePlugin(id)` on an official plugin, installed or not yet downloaded,
records it in `lock.json` `removed`, so maintenance does not install it
again; installing it clears that.

### Third-party plugins

`installPlugin(source, { allowThirdParty: true })` installs from an absolute
directory, a bundle URL, a `.git` URL, or `github:owner/repo[/path][#ref]`.
Without `allowThirdParty` the call fails with an explanation; the Skill tells
Agents to pass it only when the user explicitly asked for that plugin. Users
can also clone a plugin into the local directory and update it with
`git pull`. Third-party plugins never update automatically;
`updatePlugin(id)` re-fetches from the recorded origin.

## Trust model

A plugin has exactly the power of the Agent's own script: it receives the
caller's Page, the TaskSpace, and every helper. There is no sandbox and no
permission prompt. Safety comes from the source:

- Official plugins are reviewed in `citrolabs/ego-plugins` and released after
  a human approval.
- Every installed version records an integrity hash in `lock.json`. The
  runtime re-hashes installed files before each run; a modified plugin
  refuses to run, and background maintenance reinstalls an official one.
- Plugins come straight from GitHub over HTTPS; branch protection and
  required reviews on `citrolabs/ego-plugins` guard releases. A broken
  version is fixed by releasing a newer one.

## Files

```text
~/.ego-browser/plugins/            EGO_BROWSER_PLUGIN_HOME overrides
  package.json                     {"type":"module"} for .js entries
  installed/<id>/<version>+<hash>/ active and previous versions
  local/<dir>/                     local plugins
  lock.json                        active version, source, origin, integrity, removed
  index-cache.json                 last network index and fetch time
  maintenance.json                 last background maintenance run
  maintenance.log                  its output
  maintenance-job.js               the script it runs
  hints-seen.json                  hints already shown per task space
```

`EGO_BROWSER_PLUGIN_INDEX` overrides the network index URL or path (`off`
disables it).

## Manifest

```json
{
  "id": "x",
  "version": "1.0.0",
  "engines": { "egoPluginApi": 1 },
  "domains": ["x.com", "twitter.com"],
  "commands": {
    "timeline": {
      "entry": "timeline.mjs",
      "description": "Recent posts from a profile.",
      "readOnly": true,
      "args": {
        "type": "object",
        "properties": { "user": { "type": "string" } }
      },
      "returns": { "type": "object", "required": ["posts"] }
    }
  }
}
```

`domains` drive hints and `plugins(url)`; they do not restrict what the plugin
can open. A domain matches its subdomains too. A site that lives under a path
of a shared host adds the path: `google.com/maps` matches
`www.google.com/maps/...` but not Google Search. `args` and `returns` use a JSON Schema subset: `type`, `enum`,
`const`, `default`, `properties`, `required`, `additionalProperties`,
`items`, `minItems`, `maxItems`, `minimum`, `maximum`, `minLength`,
`maxLength`, `pattern`, and `anyOf`. See the
[`citrolabs/ego-plugins` README](https://github.com/citrolabs/ego-plugins#readme)
for authoring and release guidance.
