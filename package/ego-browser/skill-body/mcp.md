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
Reuse the same `session` and task for all its tabs and follow-ups. A second workspace
needs a separate session. Keep both handles. If a binding is missing,
see `help("recovery")`. Never create a replacement task to resume work.

## profiles

Only if the user specifies a profile, run `console.log(await profiles())` before creating the task.
This leaves the browser task unopened. Match exactly one returned `{ id, name, isDefault }`.
Display names may repeat. Ask if the choice is ambiguous.
Use the returned `id` in the same session, e.g. `await createTaskSpace("Check orders", { profileId: "Profile 2" })`.
Sessions on the same profile can share sign-ins, cookies and site permissions.
For work across profiles, keep a separate `session` for each workspace. Reuse the profile
lookup's session for the first task and omit `session` to start the second. Keep both handles.
Verify the account in each tab before moving data. See `help("download", "upload")` for files.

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

Omit `path` for a managed original even with `emit: false`. A new `downloadPath(name)`
saves one managed original. With an authorized external absolute path, the default
also saves a managed original, while `emit: false` writes only the external file.
Choose an unused name. For viewport clips use `getBoundingClientRect()` directly.
Check scaled preview dimensions before using coordinates. If the image was omitted,
use `files.read` with the returned file reference. A preview does not deliver the
original. See `help("download")` for transfer options.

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
the whole sequence. For a running script, wait with `js_repl({session:"<returned session>"})`.
Waiting does not extend its budget.

## handoff

For sign-in, two-factor authentication, a CAPTCHA or another manual step, first
tell the user what to do and ask them to return control in the browser when ready.
Then make this the last statement of the round.

```js
await task.handOff();
```

MCP waits for control to return. If the result is `waiting_for_user`, wait with
`js_repl({session:"<returned session>"})`. Never repeat the handoff. A chat reply alone
does not restore control. A `wait_timeout` or `killed` ends this wait. Checking the session
again cannot restart it or confirm a late return.

## check handback

If the user takes over, stop browser actions. Do not retry, reclaim control or finish.
If a browser prompt is identified, ask the user to handle it and return control.

Checking with `js_repl({session:"<returned session>"})` first delivers any unread result.
A `cursor` only reads more of that output. If `stopped` confirms user control and the user
says they returned it, check again with just the same `session`. Stay paused if they still
have control. For other stops, follow the specific reason in the result.

Only after the browser confirms control returned, check `console.log(await task.tabs())`
in the original session. A `control_returned executed=false` check ran no user code.
Identify the intended Page, take a fresh snapshot and verify the account before continuing.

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

Confirm the user authorized this file for this site. Selection can start the upload.
For a file the browser can read, use its absolute path on the browser device,
e.g. `await page.setInputFiles("input[type=file]", ["/absolute/path/report.pdf"])`.
Verify the filename, size and the site's response. A successful selection alone
cannot prove the site accepted the upload.

Otherwise check `search({query:"files.import"})` for allowed inputs. Call the operation
through `execute` with the task's session if known. If you import before any script,
pass the returned `session` to `js_repl` when you run your first script.
Use the filename returned when ready. Never write to the upload directory.
For an imported file named `report.pdf`, set

```js
var report = uploadPath("report.pdf");
```

## download

Use a new absolute path on the browser device for a shared destination, or
`downloadPath("report.pdf")` for a managed copy. External saves have no file reference.
Check that the recipient can read the output before reporting delivery.
Prefer a download event for large files.
After a timeout, check whether the download started before clicking again.
If the default location could not be restored, ask the user to check where the next download lands.

Choose a new name before the click. If `download.saveAs()` throws
`error.code === "FILE_ALREADY_EXISTS"` and `error.saved === false`, you may reuse
the same Download under another authorized name in this round. For any uncertain
save, verify what was written. Never repeat the click to recover a file.

Use the same `session` and the `file` returned for this saved version, e.g.
`execute({operation:"files.read",params:{session:"<session>",file:"<file>"}})`.
Check delivery. `inline` may be a preview. `exported` confirms a copy at the authorized
destination. `device_only` leaves the original on the browser device.
Check `search({query:"files.export"})` for availability. If enabled, export the
same file with an authorized relative `destination_path`. On conflict, choose a new
destination for that reference. A path or filename cannot identify a saved version.

To move an authorized file between workspaces on this device, save to a new shared
absolute path and select that path in the destination session. For extracted data,
Node can write a new file there with `{ flag: "wx" }`. Check the contents and target account
before uploading. For a managed copy, if both operations share an approved directory,
use `files.export` in the source session and `files.import` with `source_path` in the
destination session. Use the destination's `uploadPath(name)`. File references belong
to their original session.

## saved response

`page.fetch` with `saveAs` returns `savedPath` instead of `body` and can save error pages.
Check `ok` and `headers["content-type"]`. To keep a managed copy use
`await page.fetch(url, { saveAs: downloadPath("image.png") })`.
Read the same version with `files.read`. Do not fetch it again. A failed save,
including a name conflict after a response, does not undo the website request.
Check the request stage and save result separately.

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

After context loss, find the original `session` in earlier tool results.
Use `js_repl({session:"<returned session>"})` to check the latest operation.
Never replay the opening script or identify the task by name.
If the user has control or the original task is unavailable, stop browser actions.

For `PREVIOUS_RUN`, the new script did not run. Read the previous result with
the session alone. With `output_expired=true`, the summary identifies the operation and
its status, but the original output is gone. An old success cannot confirm an interrupted
submission. If the session is lost or you get `PREVIOUS_RUN_EXPIRED`, stop and ask the user
to check the original task in ego lite and take control or stop it if needed.
Never replay a script to recover missing output.

For `SESSION_RESET`, check `executed`. If true, the script ran and its output was
withheld. Use `js_repl_reset({session})` to check the original task, then verify
what took effect before deciding how to continue.

An `outcome_unknown` result is final. The action may have taken effect. The session is
frozen. Do not wait again, replay the action, reset the session or finish the task.

After `js_repl_reset` or lost bindings, check tabs only if the original task still exists
and is confirmed under your control. In the same session, run

```js
console.log(await (await useTaskSpace()).tabs());
```

Check the labels before fetching a Page. The original Page may have closed.
Reuse live variables. Even a failed top-level `await` can leave a declared name
occupied. If a binding is unusable, choose a fresh variable name or use the
expression above without a declaration. Never open a task just to recover state.
