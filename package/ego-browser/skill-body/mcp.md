# MCP help

## egoRepl.task

Use `await egoRepl.task()` to get this session's task. A new task starts with Page `p1`.
If the user specifies a profile, run `console.log(await profiles())` before creating the task.
On creation you can supply a display name, the matching profile id, or both. Use non-empty strings.

```js
var task = await egoRepl.task({
  name: "Check orders",
  profileId: "Profile 2",
});
```

Names are for display only. An omitted name is generated. A duplicate name may get a suffix.
A session can hold only one task. Reuse its `session` and existing bindings for follow-ups.
The name and profile cannot be changed. See `help("recovery")` if a binding is missing.

## TaskSpace.open

`await task.open(url)` returns the Page after navigation. Use it at the start of a new task.

```js
var page = await task.open("https://example.com");
```

It uses the untouched start page when possible. If an extension blocks attachment
to that page, it leaves it open and navigates a fresh Page once. Later calls
open new Pages. To navigate an existing Page, use `await page.goto(url)`.
After an error, check `await task.tabs()` only if the task is active and you have
control. Never repeat an action whose outcome is unknown.

## egoRepl.uploadDir

`egoRepl.uploadDir` is the read-only path to this session's uploaded files.
Use the name returned by `file_upload`. See `help("upload")`.

## egoRepl.downloadDir

`egoRepl.downloadDir` is the read-only path to this session's output directory.
Save downloads there before the current round ends. See `help("download")`.

## profiles

Only if the user specifies a profile, run `console.log(await profiles())` before creating the task.
This leaves the browser task unopened. Match exactly one returned `{ id, name, isDefault }`.
Display names may repeat. Ask if the choice is ambiguous.
Use the returned `id` in the same session, e.g. `await egoRepl.task({ profileId: "Profile 2" })`.
Sessions on the same profile can share sign-ins, cookies and site permissions.

## workflow

One goal, one session. Each `js_repl` call runs in a persistent Node.js session with top-level
await and built-in ego-browser APIs. Omit `session` for a new goal. Pass the original `session`
for follow-ups to reuse variables and browser state. If the handle is missing, recover it
from the original tool result.

Sessions run on the local browser. If the user requests another device, check its availability
with `device_list`. An online device may still be unavailable for execution. If execution is
unavailable, stop and tell the user. Do not switch devices or replay the script.

Before clearing cookies, cache or storage, read `help("clearing-state")`.

For a session that has never opened a task, see `help("profiles")` first if the user
specified a profile. Otherwise use this example with the user's target URL.

```js
var task = await egoRepl.task();
var page = await task.open("https://example.com");
console.log(await page.snapshot());
```

Run tool calls on the same session in sequence. A parallel tool failure can cancel a
script. Keep one-off `const` or `let` declarations inside `{ ... }`. Top-level names
can stay reserved even if an `await` fails.

Reuse bindings in later rounds. Do not replay the opening script. If the Page is already
at the target URL, calling `goto` again can discard work in progress.

Suppose you need the heading inside a collapsed section. The latest snapshot shows
its expand button `@21` and you already know the heading selector `#details h2`.
Expand the section, wait for the heading and return only its text in one call.

```js
await page.click("@21");
await page.waitForSelector("#details h2", { state: "visible" });
console.log(
  await page.evaluate(() => document.querySelector("#details h2").innerText),
);
```

If you need to choose a target from the expanded section, return a fresh snapshot
instead of guessing a ref. If nothing seems to change, check for a dialog, a new
tab or a validation error before retrying. Never repeat a submission whose outcome
is unclear.

Before sending or submitting, check the destination and actual content in the
updated page state. Continue in a later call only if they match the user's request.

Only once an open task's goal is confirmed complete, finish it in a separate
round. See `help("task.finish")`. A help, profile or upload call alone needs no finish.

## Page.click

Prefer a ref from the latest snapshot, e.g. `await page.click("@21")`.
The target scrolls into view automatically. The defaults are a single left click
without an added delay or forced input. Check the receipt for popups and dialogs.
Before clicking, arm any popup, file chooser or download wait. See
`help("popups")`, `help("upload")` or `help("download")`.

## Page.screenshot

`await page.screenshot()` includes the image with the result. JavaScript receives the saved
path on the browser device. Read multiple images in call order using their Page labels.
To save without sending the image to the model, use

```js
await page.screenshot({
  path: egoRepl.downloadDir + "/report.png",
  emit: false,
});
```

Setting `path` alone still sends the image. With `emit: false` and no path,
the file goes to a managed directory. An external save-only path
does not produce a managed file reference.
In MCP, `clip` takes viewport CSS pixels by default. You can pass `x`, `y`, `width`
and `height` from `getBoundingClientRect()` directly after scrolling. For document
coordinates use `clip.origin: "document"`, the default with `fullPage: true`.
Use `raw: true` for device-pixel output. Input coordinates stay in CSS pixels.

A large image may appear as a scaled preview. Check the dimensions before using CSS pixel
coordinates. Use `file_download` with the session and file reference if you need the original.
If a screenshot needs visual review, review it before exporting. On a destination
conflict, keep the file reference and choose a new name. No recapture is needed.

## mouse

For canvases, maps or editors with little DOM information, use `await page.screenshot()`.
Inspect the returned image before acting. Convert scaled preview coordinates back to
CSS pixels, then perform the action in a later round.

## keyboard

Focus the intended editor first. Use `press()` for a key or a `+`-joined shortcut.
`ControlOrMeta` uses Command on macOS and Control elsewhere.
To replace the focused field's contents, select the text and insert the new value.

```js
await page.keyboard.press("ControlOrMeta+A");
await page.keyboard.insertText("Updated title");
```

`insertText()` inserts plain text without key presses. On macOS and Windows,
`paste()` uses the native paste shortcut and restores the user's clipboard.
Pass a string for plain text or `{ text, html }` for rich text with a plain-text
fallback. On other platforms, use `insertText()` for plain text.

```js
await page.keyboard.paste({ text: "Total", html: "<b>Total</b>" });
```

Check the result and verify one small edit before repeating it in bulk.

## budget

The script budget includes all SDK waits and cleanup. A wait may end early to leave
time for cleanup. For a known slow operation, set `timeout_ms` on `js_repl` to cover
the whole sequence. Poll a running script by `run_id`. Polling does not extend its budget.

## handoff

After a successful handoff, ask the user to return control in the browser when ready.
If a browser prompt is identified, tell the user which prompt needs attention.
If the user takes over, stop browser actions. Do not retry, reclaim control or finish.

A chat reply alone does not restore control. `task.waitForControl()` can time out.
Do not assume automatic resumption. Only after the browser confirms control returned,
check `console.log(await task.tabs())` in the original session. Identify the active Page
and take a fresh snapshot before continuing.

## TaskSpace.finish

Only finish an open task after confirming the goal is complete. Do not finish during a
handoff, on takeover, after an unresolved error or when the outcome is unknown.
Wait for `finish()` to complete before reporting to the user.
In a new round in the same session, run

```js
void (await task.finish({ keep: [] }));
```

Keep Pages only when the user explicitly asks, or when the result must stay in the
browser for the user to view or continue with. In that case, replace the call above
with one listing the result Pages, e.g. `void (await task.finish({ keep: ["p2"] }))`.
Do not keep Pages for a possible follow-up. Once the task ends, stop using that session for JS.

## upload

Use `file_upload` with the same session. If upload is the first call, use its
returned session for the first `js_repl` call. Use the actual file name returned
when ready. For an uploaded file named `report.pdf`, set

```js
var report = egoRepl.uploadDir + "/report.pdf";
```

## download

Use `file_download` with the same `session` and the `file` returned for this saved version.
Check delivery. `inline` includes the content, `exported` confirms a copy at the
authorized destination, and `device_only` means the file is still on the browser device.
A transfer confirmation id, browser path or filename cannot identify a saved version.

## saved response

`page.fetch` with `saveAs` returns `savedPath` instead of `body` and can save error pages.
Check `ok` and `headers["content-type"]`. Read saved text with the `file_download` tool
using only `session` and `file`. Do not fetch it again. To export the same version,
pass the same reference with `destination_path`.

## cdp

Only operate targets belonging to the current task. Cross-context commands,
window management and routing through another CDP session are unavailable.

## permissions

A permission override affects the browser context shared by tabs and sessions
on this profile. Do not assume it expires at the end of a round. Resetting or
finishing a session that set an override can clear other sessions' overrides
in the same context, even for different permissions. Recheck the site's actual
permission state after a reset or finish. Never reapply an override automatically.

Use `page.cdp()` on the intended Page. Verify its origin and browserContextId
immediately before the change. Explain the shared impact and obtain explicit
approval for the intended site, permission and change. Prefer a single
`Browser.setPermission` for one origin. `Browser.grantPermissions` can deny
permissions omitted from its list. `Browser.resetPermissions` clears overrides
for the whole context. Use these broader operations only if the user has
explicitly authorized that scope. Never use reset as routine cleanup.

For an existing prompt, a device chooser or uncertain scope, call
`await task.handOff()` and let the user act in the browser. See `help("handoff")`.

## clearing-state

Profile-wide clears require explicit user approval. First check whether a narrower command
will work. Explain the impact on all tabs and tasks sharing the profile before asking.
For cookies, report how many cookies and domains are affected without printing their values.
A profile-wide cookie clear can sign the user out of every site. This cannot be undone.

## recovery

If the user has control or the original task is unavailable, stop browser actions.
If a call reports `PREVIOUS_RUN`, the new script did not run. Read the interrupted
result with `code_poll` and inspect the page before deciding what remains.
An `outcome_unknown` result is final. The action may have taken effect. The session is
frozen. Do not poll again, replay the action, reset the session or finish the task.

After `js_repl_reset` or lost bindings, check tabs only if the original task still exists
and is confirmed under your control. In the same session, run

```js
console.log(await (await egoRepl.task()).tabs());
```

Check the labels before fetching a Page. The original `p1` may have closed.
Reuse live variables. Even a failed top-level `await` can leave a declared name
occupied. If a binding is unusable, choose a fresh variable name or use the
expression above without a declaration. Never open a task just to recover state.
