# MCP help

## egoRepl.task

Use `await egoRepl.task()` to get this session's task. A new task starts with Page `p1`.
If the user specifies a profile, run `console.log(await profiles())` before creating the task.
On creation you can supply a display name, the matching profile id, or both. Use non-empty strings.

```js
const task = await egoRepl.task({
  name: "Check orders",
  profileId: "Profile 2",
});
```

An omitted name is generated. A duplicate display name may get a suffix.
A session can hold only one task. Resume with the same `session` and reuse existing bindings.
The name and profile cannot be changed. After a JS reset, reacquire the task
only when the original task is confirmed and under your control.
Use `await egoRepl.task()` without arguments, then check `await task.tabs()`.
See `help("recovery")` if a binding is missing.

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

One `js` call is one round in Node.js. Pass the original `session` for this goal, including follow-ups.
If the handle is missing, recover it from the original tool result. Do not guess it from a name.
Omit `session` only for a new goal. For a remote or cloud browser, use `device_list` and
set `device_id` when starting. Keep the same device.
Before clearing cookies, cache or storage, read `help("clearing-state")`.

For a session that has never opened a task, see `help("profiles")` first if the user
specified a profile. Otherwise use this example with the user's target URL.

```js
const task = await egoRepl.task();
const page = task.page("p1");
await page.goto("https://example.com");
console.log(await page.snapshot());
```

Reuse bindings in later rounds. Do not replay the opening script. For example,
with a live `page`, the user's email and a snapshot showing an email field
`@21` and a Sign in button, continue in the same session.

```js
await page.fill("@21", "user@example.com");
await page.click('role:button[name="Sign in"]');
await page.waitForSelector('role:button[name="Sign in"]', { state: "hidden" });
console.log(await page.snapshot());
```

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
A large image may appear as a scaled preview. Check the dimensions before using CSS pixel
coordinates. Use `file_download` with the session and file reference if you need the original.

## mouse

For canvases, maps or editors with little DOM information, use `await page.screenshot()`.
Inspect the returned image before acting. Convert scaled preview coordinates back to
CSS pixels, then perform the action in a later round.

## handoff

Ask the user to return control in the browser when ready. A reply alone does not
restore control. Do not assume automatic resumption. `task.waitForControl()`
only waits for a return of control and can time out. Only after control of the
original task is confirmed, check `console.log(await task.tabs())` in the same session,
identify the active Page and take a fresh snapshot before continuing.

If the user takes over or the browser hands a prompt to the user, stop browser
actions. Do not retry, reclaim control or finish.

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
returned session for the first `js` call. Use the actual file name returned
when ready. For an uploaded file named `report.pdf`, set

```js
const report = egoRepl.uploadDir + "/report.pdf";
```

## download

Use `file_download` with the same `session` and the `file` returned for this saved version.
A transfer confirmation id, browser path or filename cannot identify a saved version.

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

If the user has control, the original task is unavailable or the outcome is unknown,
stop. Follow the original run's status. Do not replay the action or finish the task.

After a JS reset or lost bindings, only when the original task is confirmed and under
your control, check its real tabs in the same session.

```js
console.log(await (await egoRepl.task()).tabs());
```

Check the labels before fetching a Page. The original `p1` may have closed.
Reuse live variables. Even a failed top-level `await` can leave a declared name
occupied. If a binding is unusable, choose a fresh variable name or use the
expression above without a declaration. Never open a task just to recover state.
