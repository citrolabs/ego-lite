# MCP help

## createTaskSpace

Use `await createTaskSpace("Check orders")` by default. Only if the user specifies
a profile, first call `console.log(await profiles())` and use the matching id.
See `help("profiles")`. For example, if its id is `Profile 2`, run

```js
var task = await createTaskSpace("Check orders", { profileId: "Profile 2" });
var page = await task.newPage();
await page.goto("https://example.com");
```

Names are for display only. On a confirmed name conflict, the SDK may add a suffix.
Reuse the same `session`, task and Page for follow-ups. If a binding is missing,
see `help("recovery")`. Never create a replacement task to resume work.

## profiles

Only if the user specifies a profile, run `console.log(await profiles())` before creating the task.
This leaves the browser task unopened. Match exactly one returned `{ id, name, isDefault }`.
Display names may repeat. Ask if the choice is ambiguous.
Use the returned `id` in the same session, e.g. `await createTaskSpace("Check orders", { profileId: "Profile 2" })`.
Sessions on the same profile can share sign-ins, cookies and site permissions.

## pages

Use `await task.newPage()` for your first navigation and leave the initial tab alone.
Reuse that Page for later URLs. Open additional Pages only for parallel work.

## events

For an expected popup, file chooser or download, create the wait promise first,
await the triggering action, then await the promise in the same script.

## Page.click

Prefer a ref from the latest snapshot, e.g. `await page.click("@21")`.
The target scrolls into view automatically. The defaults are a single left click
without an added delay or forced input. Check the receipt for popups and dialogs.
Before clicking, arm any popup, file chooser or download wait. See
`help("popups")`, `help("upload")` or `help("download")`.

## Page.screenshot

JavaScript receives the saved path. Images arrive in call order with Page labels.
Setting `path` alone still sends the image. To save only, use

```js
await page.screenshot({ path: downloadPath("report.png"), emit: false });
```

Omit `path` for automatic managed storage. An external save-only path has no file reference.
For viewport clips use `getBoundingClientRect()` directly. Check scaled preview dimensions
before using coordinates. Review the image when needed before exporting the original
via `file_download`. On conflict, reuse the file reference with a new name.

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

For sign-in, two-factor authentication, a CAPTCHA or another manual step, first
tell the user what to do and ask them to return control in the browser when ready.
Then make this the last statement of the round.

```js
await task.handOff();
```

MCP waits for control to return. If the result is `waiting_for_user`, use `code_poll`
with the original `run_id`. A `wait_timeout` ends the wait and leaves control with the user.
Never repeat the handoff. A chat reply alone does not restore control.

If the user takes over, stop browser actions. Do not retry, reclaim control or finish.
If a browser prompt is identified, ask the user to handle it and return control.
For site permissions, see `help("permissions")`.

Only after the browser confirms control returned, check `console.log(await task.tabs())`
in the original session. If the result says `executed=false`, the proposed operation did
not run. Identify the active Page and take a fresh snapshot before continuing.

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

Use `file_upload` with the task's session. If you upload before running any script,
pass the returned `session` to `js_repl` when you run your first script.
Use the filename returned when ready. Never write to the upload directory.
For an uploaded file named `report.pdf`, set

```js
var report = uploadPath("report.pdf");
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

If the permission scope is unclear, leave the choice to the user.
For an existing prompt or device chooser, ask the user to handle it and return control.
If you still have control, make `await task.handOff()` the last statement of the round.
See `help("handoff")`.

## clearing-state

Profile-wide clears require explicit user approval. First check whether a narrower command
will work. Explain the impact on all tabs and tasks sharing the profile before asking.
For cookies, report how many cookies and domains are affected without printing their values.
A profile-wide cookie clear can sign the user out of every site. This cannot be undone.

## recovery

After context loss, find the original `session` and last run in the earlier tool results.
Reuse that session. Never replay the opening script or identify the task by name.
If the user has control or the original task is unavailable, stop browser actions.
If a call reports `PREVIOUS_RUN`, the new script did not run. Read the interrupted
result with `code_poll` and inspect the page before deciding what remains.
With `PREVIOUS_RUN_EXPIRED`, the old result is unavailable. Verify the original task
before proceeding. Never replay a script to recover missing output.
An `outcome_unknown` result is final. The action may have taken effect. The session is
frozen. Do not poll again, replay the action, reset the session or finish the task.

After `js_repl_reset` or lost bindings, check tabs only if the original task still exists
and is confirmed under your control. In the same session, run

```js
console.log(await (await useTaskSpace()).tabs());
```

Check the labels before fetching a Page. The original Page may have closed.
Reuse live variables. Even a failed top-level `await` can leave a declared name
occupied. If a binding is unusable, choose a fresh variable name or use the
expression above without a declaration. Never open a task just to recover state.
