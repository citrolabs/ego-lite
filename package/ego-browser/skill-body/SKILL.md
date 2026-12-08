---
version: "2.3.1"
date: "2026-11-29"
---

# ego-browser usage guide

## Core concepts

- **User goal**: one thing the user wants done, plus the follow-up requests that
  continue it.
- **Task space (TaskSpace)**: holds the tabs for one user goal.
- **Page**: a tab in a task space, referred to by a label such as `p1` or `p2`.
<!-- mode: direct -->

- **Round**: one run of a JavaScript script through `ego-browser nodejs`. The
  script runs in Node.js and can also call the browser APIs in this guide
  directly. It does not run in the shell's working directory, so use absolute
  paths for every file.

<!-- /mode -->

<!-- mode: ego-run -->

- **Round**: one run of a JavaScript script through `ego-run --session <id>`,
  with one session id per user goal (lowercase letters, digits, dashes). The
  script runs in Node.js and can also call the browser APIs in this guide
  directly. It does not run in the shell's working directory, so use absolute
  paths for every file. Scripts of one session share one Node.js context and
  run one at a time. The user starts the daemon once with
  `ego-run daemon start --detach`; on `EGO_RUN_DAEMON_UNAVAILABLE` ask them to,
  never start it yourself.

<!-- /mode -->

## Rules

- **This is not Playwright.** ego-browser has its own small API, and a familiar
  name or option may behave differently. Use only the TaskSpace, Page,
  FileChooser, mouse, and keyboard APIs listed in this guide; do not assume
  `locator()`, `getByRole()`, `context()`, `expect()`, or `route()` exist. For
  anything not listed, use `page.evaluate()` or `page.cdp()`; do not import
  Playwright or start another browser.
- **One goal, one space.** Use more than one only when the user explicitly asks.
  When a page is stuck, blocked, timed out, or misbehaving, recover in the
  current space rather than creating a new one; if you cannot, stop and ask the
  user.
- **Stop when the user takes over.** When the user takes control or ends the
  task, stop; do not retry or work around it. When a step needs the user, hand
  off control (see "When the user must act"); do not guess credentials.
- **Do not close the user's Pages.** A Page marked `(user)` in the last line of
  output (`openedBy: "unknown"`) belongs to the user; you may operate it, but
  close it only when the user asks.
- **Every time a goal is done, call `task.finish({ keep: [] })` in a new
  round.** Do not ask whether to keep Pages, and do not call it when you stopped
  because the user took over or an error occurred. See "Finishing when done".
- **Before clearing cookies, cache, or storage, read
  `references/clearing-state.md`** in the ego-browser Skill directory; some
  clearing operations affect the whole browser profile.

## Quick start

This example carries out the goal "read the example page":

<!-- platform: windows -->

Heredoc exists only in Bash and Zsh, so how you pass the script depends on your
shell.

### Bash, Zsh, Git Bash

<!-- /platform -->

<!-- mode: direct -->

```bash
ego-browser nodejs <<'EOF'
const task = await createTaskSpace("inspect example page");
const page = task.page("p1");
await page.goto("https://example.com");

console.log(await page.snapshot());
EOF
```

<!-- /mode -->

<!-- mode: ego-run -->

```bash
ego-run --session inspect-example <<'EOF'
const task = await createTaskSpace("inspect example page");
const page = task.page("p1");
await page.goto("https://example.com");

console.log(await page.snapshot());
EOF
```

<!-- /mode -->

`createTaskSpace()` creates the space with Page `p1`; navigate that Page instead
of opening another.

<!-- mode: direct -->

When the output shows the goal is done, start a new round, open the space by the
same name, and finish it:

```bash
ego-browser nodejs <<'EOF'
const task = await useTaskSpace("inspect example page");
await task.finish({ keep: [] });
EOF
```

<!-- /mode -->

<!-- mode: ego-run -->

When the output shows the goal is done, start a new round and finish the space;
`task` is still defined:

```bash
ego-run --session inspect-example -e 'await task.finish({ keep: [] })'
```

<!-- /mode -->

<!-- platform: windows -->

### PowerShell

PowerShell has no heredoc. Save the whole script as a UTF-8 `.mjs` file with
your file tool, then run:

<!-- mode: direct -->

```powershell
ego-browser nodejs -e "await import('file:///C:/Users/<name>/ego/task.mjs')"
```

The file can use the same browser APIs and `console`, so put the whole task in
it. Use forward slashes in the URL, and keep non-ASCII text such as Chinese in
the file, not in `-e`. PowerShell 5.1 strips double quotes from arguments, so
never pass `-e` a multi-line script or one with double quotes. For input and
encoding problems, see "Script input and runtime".

<!-- /mode -->

<!-- mode: ego-run -->

```powershell
ego-run --session <id> --file C:/Users/<name>/ego/task.mjs
```

Put the whole task in the file, and keep non-ASCII text such as Chinese in it,
not in `-e`. PowerShell 5.1 strips double quotes from arguments, so never pass
`-e` a multi-line script or one with double quotes. For input and encoding
problems, see "Script input and runtime".

<!-- /mode -->

### cmd

<!-- mode: direct -->

cmd has no heredoc either, but it can read from a file:

```bat
ego-browser nodejs < C:\Users\<name>\ego\task.mjs
```

<!-- /mode -->

<!-- mode: ego-run -->

cmd has no heredoc either; pass the same file:

```bat
ego-run --session <id> --file C:\Users\<name>\ego\task.mjs
```

<!-- /mode -->

### Script files for later rounds

<!-- mode: direct -->

Write a new complete script for each round, such as `round-01.mjs` and
`round-02.mjs`; editing the previous round's file reruns its old steps.

<!-- /mode -->

<!-- mode: ego-run -->

Write a new file for each round, such as `round-01.mjs` and `round-02.mjs`,
holding only that round's steps; editing the previous round's file reruns its
old steps.

<!-- /mode -->

Keep one
goal's files in a new directory named after the goal and time, such as
`C:/Users/<name>/ego/laptop-prices-20260922-1405/`, and run only files written
in the current conversation.

<!-- /platform -->

## Continuing across rounds

### Later rounds

<!-- mode: direct -->

JavaScript variables are lost between rounds, but the space, its tabs, and Page
labels remain. Later rounds call `useTaskSpace()` with the exact name the space
was created with. This example assumes the space is named `"trip"` and the
previous round's snapshot showed a sign-in form:

<!-- /mode -->

<!-- mode: ego-run -->

Top-level variables, functions, and Page handles stay defined in later rounds of
the session, so a round may use `task` and `page` directly. A round that passes
its deadline (`--timeout-ms`, default 60000, max 180000) rebuilds the session:
`ego-run` prints `[ego-run] session ... was rebuilt`, the variables are gone,
and the space, its tabs, and Page labels remain. Then call `useTaskSpace()` with
the exact name the space was created with. This example assumes the space is
named `"trip"` and the previous round's snapshot showed a sign-in form:

<!-- /mode -->

```js
const task = await useTaskSpace("trip");
const page = task.page("p1");

await page.fill("@21", "user@example.com");
await page.click("loc=role:button[name='Sign in']");
await page.waitForSelector("loc=role:button[name='Sign in']", {
  state: "hidden",
});
console.log(await page.snapshot());
```

In each round, act on what you have observed, wait for the expected result, then
observe the new state:

- When you can already plan several actions on one page, do them in one round;
  observe in between only when the result would change the next action.
- Keep the actions, the wait for their final result, and the snapshot in one
  round, and print the snapshot last; otherwise you spend another browser call
  just to observe.
- Fetch only the page state the next step needs, in the cheapest form. Do not
  screenshot what a snapshot can tell you.
- Once the page clearly shows the requested result, stop and go to "Finishing
  when done"; do not confirm it again in other ways.

### The last line of script output

The last line of each script's output reports every task space the script used,
with its state and open Pages:

```text
[7 "trip" ready: p1 "Flights", p3 "Seat map" (new from p1); 9 "notes" finished: p2 "Sign in" (user)]
```

| State          | Meaning and next step                           |
| -------------- | ----------------------------------------------- |
| `ready`        | Use the listed labels directly                  |
| `finished`     | Claim the space first; the labels stay the same |
| `user_control` | Wait for the user to hand the space back        |
| `closed`       | Nothing is left; create a new space if needed   |

`(user)` marks a Page the user opened. `(new from p1)` marks a Page that your
action on `p1` opened and this script has not used yet; if the result is not on
the original Page, check this one first.

### When the user sends a new message

After a new user message, the first script chooses the space. A message
unrelated to any earlier goal is a new goal: call `createTaskSpace()` with a new
name. A message related to an earlier goal, including one that builds on its
result, is a follow-up to that goal: find its space by name and continue there
if it still exists, whatever state it was left in:

```js
const NAME = "trip"; // the earlier goal's space name
const entry = (await listTaskSpaces()).find((s) => s.name === NAME);
const task = !entry
  ? await createTaskSpace(NAME) // the earlier space was closed; create a new one
  : entry.ownership === "user"
    ? await claimTaskSpace(NAME) // you finished it and kept Pages
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(NAME) // the user has control
      : await useTaskSpace(NAME); // still under your control
console.log(await task.tabs());
```

## Observing and operating pages

### Choosing elements from a snapshot

Take a snapshot before acting on an element you have not seen yet. After the
page changes, take a new snapshot and use the refs from it.

Element actions accept these target forms:

| Form                | Use                                |
| ------------------- | ---------------------------------- |
| `@21`, `ref=21`     | Ref from a snapshot                |
| `text=...`          | Page text                          |
| `loc=css:`, raw CSS | CSS selector                       |
| `loc=role:`         | Accessibility role (optional name) |
| `loc=href:`         | Link address                       |
| `xpath=...`         | XPath                              |

Snapshot node names are accessibility roles and work directly in `loc=role:`.
Use a ref for the current action, and `loc=...` to find the element again later.
When the node you need has no ref, build a selector from its role, text, or
context. A selector must match exactly one element; see "Selectors and page
scope" for the matching rules.

`page.snapshot()` covers only the current viewport by default;
`page.snapshot({ scope: "full_page" })` covers the whole page. For an iframe,
take a subtree snapshot rooted at the ref on its `iframe` line:
`console.log(await page.snapshot({ scope: "subtree", root: "@12" }));`

Use the refs from that snapshot to act inside the iframe.

### Waiting for the result

`goto()` already waits for the page's `load` event, so do not wait after it.
When you need to wait for a page change or late-loading content, wait on a
condition you know: `waitForURL()` for a URL change, `waitForSelector()` for an
element appearing or disappearing, or `waitForFunction()` for any other page
state. All time parameters are in milliseconds.

Do not use `waitForTimeout()`, and do not guess selectors or URLs inside
`waitForSelector()` or `waitForURL()`. If the next state is unknown, wait for a
known element to disappear (`state: "hidden"`), use `waitForFunction()`, or
inspect the page with `snapshot()` in the same round.

`waitForFunction()` takes a function, an argument, and options; with no
argument, pass `undefined` before the options. It returns `true`, not the
function's result; read the value with `evaluate()`:
`await page.waitForFunction(() => window.ready, undefined, { timeout: 5000 });`

`click()`, `fill()`, `hover()`, and `dragAndDrop()` scroll the target into view
automatically; do not scroll first.

Select a dropdown option by value, visible label, or zero-based index. A string
matches a value or label; pass an array for multiple selection, and `null` or
`[]` to clear:
`await page.selectOption("select[name=month]", { label: "October" });`

When an action fails, see "An action did not produce the expected result".

### Screenshots, mouse, and keyboard

Canvases, maps, rich text editors, and spreadsheets may expose too little DOM.
In that case, take a screenshot, view it to find the position, and use the mouse
and keyboard:

```js
const path = await page.screenshot({ path: "/absolute/path/before.png" });
console.log({ screenshot: path });
```

Without `path`, the screenshot goes to the system temp directory and its path is
returned. View the screenshot, then use the coordinates from it in a later
round:

```js
await page.mouse.click(420, 260, { label: "open spreadsheet cell" });
await page.mouse.wheel(0, 600, { label: "scroll project board" });
await page.keyboard.paste("hello\tworld");
```

Coordinates are in CSS pixels. Key names and `+`-joined combinations follow
Playwright syntax. For cross-platform shortcuts use `ControlOrMeta`, and verify
the page state afterwards. `mouse.wheel()` scrolls at the current mouse
position; in each round, first move the mouse to the scroll area or click it.

On macOS and Windows, `keyboard.paste()` uses the native paste shortcut and then
restores the user's clipboard. For rich text pass `{ text, html }`, where `text`
is the plain-text fallback; on other platforms use `keyboard.insertText()` for
plain text.

For rich text and editable tables, verify one small edit before repeating it in
bulk.

Give pointer actions a `label` of 3–6 words that says what the action does; it
is shown next to the Agent cursor.

## Managing Pages and control

### Using several Pages

The last line of output lists the open Pages. **When moving to another URL,
reuse one of your own Pages that you have already read or used with `goto()`
instead of opening a new one**; extra open tabs consume memory. Open extra Pages
with `await task.newPage()` only for parallel work across multiple URLs (such as
with `Promise.all`). Keep at most five Pages open at once, and close extra Pages
with `await page.close()` as soon as you are done.

`await task.pages()` returns the Pages in the space; `await task.tabs()` lists
every tab as `{ label?, page, targetId, title, url, active, openedBy }`.

### When the user must act

Set site permissions in advance as in "Browser permission requests"; the user
handles permission prompts that are already showing, device choosers, and other
prompts the browser itself shows.

For a login without credentials from the user, a CAPTCHA, human verification,
two-factor authentication, or another manual step, call `await task.handOff()`,
end the round, and tell the user what to do.

After the user confirms it is done, resume the same space:

```js
const task = await takeOverTaskSpace("trip");
const userPage = task.userPage();
```

`userPage` is the Page the user was just viewing; operate it directly. Use
`waitForControl()` only when the current script must itself wait for control to
come back. To claim other spaces, see "Space names and resuming".

### Finishing when done

Wait for `finish()` to complete before reporting to the user:

```js
const task = await useTaskSpace("trip");
// Default: close your Pages, including ones kept earlier.
await task.finish({ keep: [] });

// Exception (replaces the default above): keep only the result Page for the user.
await task.finish({ keep: ["p2"] });
```

Keep Pages only when the user explicitly asks, or when the result must stay in
the browser for the user to view or continue with: list those labels in `keep`
instead of closing the other Pages one by one. Do not keep Pages for a possible
follow-up; if the user continues after the space is closed, create a new space.

After `finish()`, do not work in this space again before reporting to the user,
even if you find you finished too early.

When the space still holds the user's Pages, `finish({ keep: [] })` closes only
your Pages and gives the space to the user instead of closing it. This is
expected; do not close the user's Pages to close the space.

## Popups and files

New Pages, file choosers, and downloads can appear right after a click, so start
waiting before the action that triggers them.

### Popups and dialogs

```js
const popupPromise = page.waitForEvent("popup");
await page.click('a[target="_blank"]');
const popupPage = await popupPromise;
await popupPage.waitForLoadState();
```

Actions such as `click()` also return a receipt, and `receipt.popups` lists the
popups that opened immediately as `{ label, targetId }` entries. Get the Page
with `task.page(receipt.popups[0].label)` and continue there; when the
destination matters, also wait for the URL.

Synchronous JavaScript dialogs appear in `receipt.dialog`. Accept or dismiss the
dialog before running further commands on that Page:

```js
await page.acceptDialog("prompt response");
// Or: await page.dismissDialog();
```

### Uploading files

When a file input already exists, set the file directly:
`await page.setInputFiles("input[type=file]", ["/absolute/path/report.pdf"]);`

When the file input is created only after a click, wait for the file chooser
first:

```js
const chooserPromise = page.waitForFileChooser({ timeout: 10_000 });
await page.click("button.upload");
const chooser = await chooserPromise;
const result = await chooser.setFiles("/absolute/path/report.pdf");
```

A JavaScript dialog triggered by the upload may come back in `result.dialog`;
handle it with the dialog methods above.

### Downloading files

```js
const downloadPromise = page.waitForEvent("download", { timeout: 30_000 });
await page.click("button.download");
const download = await downloadPromise;
console.log({
  url: download.url(),
  suggestedFilename: download.suggestedFilename(),
});
await download.saveAs("/absolute/path/report.pdf");
```

`download.saveAs()` must be called before the current script ends. The temporary
file from `download.path()` is deleted when the round ends. `failure()`,
`cancel()`, and `delete()` report a failure, cancel the download, or delete its
temporary file. The runtime manages the download directory; do not set another
through raw CDP.

## Page code and requests

### JavaScript in the page

The script runs in Node.js; `window`, `document`, `location`, and DOM APIs exist
only in the web page. For bulk extraction or complex in-page work, put the code
in `page.evaluate()`:

```js
const rows = await page.evaluate(
  ({ selector, limit }) =>
    [...document.querySelectorAll(selector)].slice(0, limit).map((node) => ({
      text: node.textContent?.trim(),
      href: node.querySelector("a")?.href,
    })),
  { selector: "article", limit: 20 },
);
```

The callback runs only in the web page and cannot read outer script variables or
Node.js modules. Pass the inputs as one value in the second argument, and define
in-page helpers inside the callback; inputs and return values should be
JSON-serializable. `evaluate()` has no timeout option, so split long work into
small pieces with a clear end condition.

### Network requests

`page.fetch()` runs `window.fetch()` in the web page, so relative URLs resolve
against the page, and the request uses its cookies and Service Worker. It
returns `{ ok, status, statusText, url, headers, body }`:

```js
const response = await page.fetch("/api/items", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ limit: 20 }),
  timeout: 10_000,
});
```

Save a binary response straight to a file instead of converting it to text:
`await page.fetch("/image.png", { saveAs: "/absolute/path/image.png" });`

For requests that do not need the page's cookies or Service Worker, use
Node.js's own `fetch()`.

### Using CDP

Use the Page methods first. When none covers what you need, or one is unreliable
on the current page, use the Chrome DevTools Protocol (CDP). `page.cdp()` is for
Page, Runtime, DOM, Network, Input, and similar commands; `task.cdp()` is for
Target and Browser commands. Permission settings are the exception: use
`page.cdp()` as in "Browser permission requests". Raw CDP operations invalidate
refs, so take a new snapshot afterwards; do not save `page.targetId` across
rounds. For parameters and debugging notes, see "CDP parameters and console
events".

## API reference

For exact signatures and less common options, call `help()` or
`help("page.click")` in a script; it prints its own output, so do not wrap it in
`console.log`.

### TaskSpace

| Category                  | API                                                         |
| ------------------------- | ----------------------------------------------------------- |
| State and Page references | `spaceId`, `name`, `ownership`, `page(label)`, `userPage()` |
| Page management           | `await task.pages()`, `await task.tabs()`, `newPage()`      |
| Control and finishing     | `waitForControl(options)`, `handOff()`, `finish({ keep })`  |
| Protocol                  | `cdp(method, params, options)`                              |

### Page

| Category               | API                                                                                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| State and observation  | `label`, `spaceId`, `openedBy`, `targetId`, `url()`, `title()`, `info()`, `snapshot()`, `screenshot()`                                                      |
| Navigation and waiting | `goto()`, `reload()`, `waitForURL()`, `waitForEvent()`, `waitForSelector()`, `waitForLoadState()`, `waitForFunction()`, `waitForTimeout()`                  |
| Element actions        | `click()`, `dblclick()`, `hover()`, `dragAndDrop()`, `fill()`, `selectOption()`, `focus()`, `press()`, `setInputFiles()`, `waitForFileChooser()`, `close()` |
| Dialogs                | `acceptDialog(promptText?)`, `dismissDialog()`                                                                                                              |
| Mouse                  | `mouse.click()`, `mouse.move()`, `mouse.down()`, `mouse.up()`, `mouse.wheel()`                                                                              |
| Keyboard               | `keyboard.down()`, `keyboard.up()`, `keyboard.press()`, `keyboard.type()`, `keyboard.insertText()`, `keyboard.paste()`                                      |
| Page code and protocol | `evaluate(fnOrString, argument)`, `fetch(url, options)`, `cdp(method, params, options)`, `events()`                                                         |

## Troubleshooting and special cases

### Script input and runtime

When the user explicitly asks you to use ego-browser, run a real browser command
first; look into installation or CLI problems only after it fails. For
installation or connection problems, read `references/install.md` in the
ego-browser Skill directory and follow the instructions for your operating
system.

<!-- mode: direct -->

- **The sandbox rejects heredoc.** Use `ego-browser nodejs -e '<code>'` instead.
  Wrap the code in single quotes and use double quotes for JavaScript strings;
  if the code itself contains single quotes, escape them the way your shell
  requires.

<!-- /mode -->

<!-- mode: ego-run -->

- **The sandbox rejects heredoc.** Use `ego-run --session <id> -e '<code>'` or
  `--file <absolute path>` instead. Wrap the code in single quotes and use
  double quotes for JavaScript strings; if the code itself contains single
  quotes, escape them the way your shell requires.

<!-- /mode -->

- **The script cannot read environment variables.** It does not inherit the
  shell's environment variables; write each input into the script instead of
  reading `process.env`. The script is an ES module; load built-in modules with
  a dynamic import such as `await import("node:fs/promises")`.

<!-- platform: windows -->

- **The script is truncated or Chinese text is corrupted in PowerShell.** Use
  the `.mjs` file method above and create the UTF-8 script with your file tool.
  In PowerShell 5.1, a `Get-Content` pipe corrupts the text, `<` redirection is
  unavailable, and `Set-Content`, `Out-File`, and `>` do not write UTF-8.
- **`SyntaxError: await is only valid in async functions and the top level bodies of modules`.**
  The shell almost certainly corrupted the script; the runtime itself supports
  top-level `await`. Switch to a `.mjs` file; do not wrap the code in an async
  IIFE, open another space, or resend the same command.
- **Characters in a Windows path are misread.** Backslash is an escape character
  in JavaScript; use an absolute path with forward slashes, such as
  `C:/Users/<name>/ego-shots/before.png`.

<!-- /platform -->

### Easily confused APIs and options

- **A Page label cannot be found.** The handle from `task.page(label)` is always
  truthy, so neither `task.page("p2") || await task.newPage()` nor `if (!page)`
  tests whether the Page exists.

### Browser permission requests

Browser permissions that CDP supports can be set before the site asks; the
setting lasts only for the current round. Set the permission type in
`permission`; use `denied` for requests unrelated to the task, and `granted`
only after the user explicitly allows it. This example uses geolocation:

```js
const { targetInfo } = await page.cdp("Target.getTargetInfo");
await page.cdp("Browser.setPermission", {
  permission: { name: "geolocation" },
  setting: "denied",
  origin: new URL(await page.url()).origin,
  browserContextId: targetInfo.browserContextId,
});
```

### Space names and resuming

- **The name is already in use.** When `createTaskSpace(name)` fails with
  `EGO_TASK_SPACE_NAME_IN_USE`: if you finished that space earlier for the
  current goal and kept Pages in it, claim it as in "When the user sends a new
  message"; otherwise follow the error.
- **You need to enter another space that belongs to the user or whose task has
  ended.** Claim it only when the user explicitly asks. Find it with
  `listTaskSpaces()`, then claim it by name. If the user's space has no name or
  shares one with another space, use the entry's `id` field instead.

```js
const spaces = await listTaskSpaces();
console.log(spaces.filter((space) => space.ownership === "user"));

// Next round: use the name confirmed from the list.
const task = await claimTaskSpace("weekly report");
const userPage = task.userPage();
```

- **The user names a browser profile.** Only then inspect or choose a profile;
  `help("profiles")` gives the steps. `profileId` takes effect only when the
  space is created.

### Selectors and page scope

- **Text matching differs from what you expect.** Unquoted `text=...` normalizes
  whitespace, ignores case, and matches substrings; `text="Save changes"` is
  case-sensitive and exact.
- **Only part of Playwright's selector syntax works.** Supported: `css=...`; a
  trailing `:has-text("...")` or `:text-is("...")`; `>> nth=N` after a role,
  CSS, text, or href selector (`N` is `-1` or a non-negative integer); and
  `loc=role:<role>` (with optional `[name="..."]` or `[name*="..."]`, which
  matches part of the accessible name). No other Playwright selector syntax is
  supported.
- **A selector matches both a top-level element and one inside an iframe.** It
  picks the top-level one; use refs from a subtree snapshot to act inside the
  iframe.

### An action did not produce the expected result

Inspect the current page before deciding whether to retry; do not repeat blindly
or switch to coordinates or raw CDP right away. Check whether the target is
right, whether the app is still processing, and whether a JavaScript dialog or a
new Page has appeared.

### CDP parameters and console events

- **A `sessionId` in the request is rejected.** Do not pass `sessionId` in
  params: `page.cdp()` is already bound to its Page, and `task.cdp()` does not
  accept it either.
- **`Runtime.consoleAPICalled` never arrives.** A Page session hides page
  console messages from CDP by default, so sites cannot detect automation. When
  debugging really needs these events, call
  `await page.cdp("egoAutomated.disable")` first, then
  `page.cdp("Runtime.enable")`.
