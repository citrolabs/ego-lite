// The bundled SDK exposes synchronous help. Keep workflows here and resolve
// individual signatures, options and return values from the public API schema.
export const HELP_TOPICS = {
  selectors: `Prefer refs from the latest snapshot of this Page. Refresh after navigation or a DOM change. For an iframe, take a subtree snapshot rooted at its iframe ref, then use the refs inside it. Actions prefer a usable top-level match. A subtree root must be unique across frames.
text=save matches substrings ignoring case and normalizing whitespace. Use text="Save" for an exact case-sensitive match on direct text. Try role:button[name="Save"] or [name*="Save"] on a role for a partial accessible name.
Raw CSS, css:, css=, href: and xpath= are available. Keep :has-text("Alice") and :text-is("Alice") outside :not(), :is() and comma lists. Append >> nth=N (zero-based, -1 for last) to CSS, role, text or href only after confirming the order.`,

  waiting: `Wait for a known result. Use waitForURL for a destination, waitForSelector for an element (visible by default), or waitForFunction for a read-only page condition. Hidden includes removal, detached requires no match. Selector and function waits return true. Read the value separately.
goto and reload normally wait for load. A load event alone does not confirm that an app finished updating. Prefer a concrete check over a delay.
Element actions normally wait up to 3 seconds and can fail sooner on an idle page with no match. Explicit condition and event waits default to 10 seconds. Arm popup, download and file chooser waits before the triggering action. A method timeout is in milliseconds and cannot extend the round. Check what happened before trying another action.`,

  mouse: `Use viewport CSS pixels. Convert coordinates from a resized preview or a cropped or full-page screenshot first. For element actions, position is relative to the element's top-left corner.
Use the same Page handle to move or click inside the intended scroll area before wheel. For a drag, move to the start, press down, move in steps, then release the same button in the same round. Prefer page.dragAndDrop when both elements are known.
Use a short label to explain pointer actions. See help("page.mouse") for signatures.`,

  keyboard: `Use page.press for a known field. With page.keyboard, check focus first. Join shortcut keys with +, for example ControlOrMeta+a. Pair down and up in one round.
type sends keystrokes where possible. insertText inserts plain text directly. On macOS and Windows, paste uses the system clipboard and attempts to restore it. For rich text pass { text, html } with a plain-text fallback. Verify one edit before applying more.
See help("page.keyboard") for signatures.`,

  pages: `createTaskSpace() already opens Page "p1" — navigate task.page("p1") instead of calling task.newPage(). Each TaskSpace allows at most 8 open Pages; reuse existing Pages or close finished ones with await page.close().
Start with console.log(await task.tabs()) to check labels, origin and the active tab. Labels are local to a workspace. task.page("p1") creates a handle even for a missing tab. task.pages() gives Page handles.
Treat unknown origin as user-owned. At completion, finish in a separate round with await task.finish({ keep: [] }) by default (closes every Agent page, including earlier ones). Pass keep: [page.label] only when the user explicitly asked to keep it, edited an Agent page, or must keep viewing it.`,

  popups: `A popup is another Page. For an expected popup, arm the wait on its opener before the click.
var pending = page.waitForEvent("popup")
await page.click('a[target="_blank"]')
var popup = await pending
Check the destination before acting. A click receipt can also list immediate popups. Use task.page(receipt.popups[0].label) when present. If the wait timed out, check task.tabs() before clicking again.`,

  dialogs: `A JavaScript alert, confirm or prompt blocks its Page. Inspect receipt.dialog or (await page.info()).dialog. Check what accepting would do. Use page.acceptDialog() or page.dismissDialog() when authorized. Only prompts take text. Both methods return false if no dialog is open. After handling one, refresh the snapshot. Use ordinary selectors for a DOM overlay.
Use help("popups") for new tabs, help("upload") for file choosers and help("handoff") for browser permission prompts.`,

  handoff: `For sign-in, CAPTCHA, human verification or a browser prompt, run only await task.handOff() in a separate round. It ends the round.
On waiting_for_user or USER_CONTROL, tell the user in chat which workspace to use and what to complete, then end your turn — do not poll js_repl({ session }) in a loop before they reply, repeat the handoff or replay the interrupted script. Do not inspect the workspace during user control.
Once the user confirms done in chat, resume with var task = await takeOverTaskSpace(nameOrId) and var page = task.userPage(), then check the current tabs, account and edits (or call js_repl({ session }) if they clicked Return to agent). Questions about progress or results alone do not authorize takeover. If resuming fails, stop. TASK_ENDED requires fresh authorization.`,

  recovery: `If running or a reply was lost, call js_repl({ session }) to check the last operation. For USER_CONTROL or waiting_for_user, see help("handoff"). After wait_timeout, check ownership without taking control.
TURN_TIMEOUT preserves variables and handles. RUNTIME_TIMEOUT loses them. Reuse the same session, listTaskSpaces(), then useTaskSpace(nameOrId) and task.tabs() if the original workspace is still under Agent control.
On outcome_unknown, verify the original operation and site before proceeding. Never replay automatically. TASK_ENDED invalidates prior authorization — stop immediately in this turn. Only if the user later explicitly asks to continue or close those pages, check listTaskSpaces() and reclaim that workspace with takeOverTaskSpace(nameOrId) instead of opening a duplicate.
Reset only an idle runtime when necessary. js_repl_reset({ session }) clears all JS handles across that session and leaves workspaces and control unchanged.`,

  upload: `Choosing a file may upload it immediately. Check the site, account, contents and user approval first. Use absolute paths on the browser device. For an existing input use page.setInputFiles. For a dynamic chooser, start page.waitForFileChooser() before the click and await it afterwards.
Check fileChooser.isMultiple() before supplying an array. Call fileChooser.setFiles once, handle any returned dialog and verify the site received the intended file.
If the file is in another sandbox, use search({ query: "files" }) and pass the imported device_path. Importing alone does not submit a file.`,

  download: `Arm one download wait per Page. Obtain the Download in the same round as the click.
var pending = page.waitForEvent("download")
await page.click("button.download")
var download = await pending
Reuse it across rounds in this JS runtime. await download.failure() gives null on success. await download.path() gives a temporary device path. Before reset or exit, save to an approved absolute path or transfer the file.
saveAs overwrites the destination and returns undefined. Print the path after success if needed. delete removes only the temporary file. For transfer permissions use search({ query: "files" }).`,

  evaluate: `Use page.evaluate to read page state. Pass one JSON-serializable argument to the page function. It cannot see variables from the script. Return serializable data.
console.log(await page.evaluate(selector => document.querySelectorAll(selector).length, "article"))
There is no timeout option. On EGO_PAGE_EVALUATION_TIMED_OUT, check executionStopped, pageResponsive and mayHaveLateEffects. Changes may already have happened or still be pending. Verify before proceeding.`,

  network: `page.fetch uses window.fetch in the current Page. Check the origin and account first. Relative URLs use the page base, and browser credentials, CORS and service workers apply.
Inspect ok, status and the content type. With saveAs, the body goes to the absolute path and savedPath replaces body. A failed HTTP status can still overwrite the file with an error response. Print the path only after checking the result.
page.events() reads and clears buffered events for this Page. A timeout does not prove the server received nothing.`,

  cdp: `Prefer Page methods. Use page.cdp for the current target and task.cdp for allowed Target and Browser commands. Omit sessionId. Never access other tasks, control other windows, change download directories, intercept file choosers or relay commands through another session.
For permissions use only the target page.cdp after help("permissions"). Read help("clearing-state") before deleting data. After raw commands take a fresh snapshot. Do not reuse targetId across rounds.`,

  permissions: `Let the user handle browser prompts, device selection and sign-in. Explain the specific request only when known. For a scripted change, verify the target origin and context on the same Page:
var origin = new URL(await page.url()).origin
var { browserContextId } = (await page.cdp("Target.getTargetInfo")).targetInfo
Stop if either is missing or uncertain. Explain the effect on other tasks sharing the profile. Get explicit approval for the site, permission, setting and scope.
Use the target page.cdp with the verified browserContextId. Never use task.cdp or omit the context. Prefer Browser.setPermission for one origin. Browser.grantPermissions may deny other permissions. Browser.resetPermissions clears overrides for the entire context. Both require approval for their full scope.
Permission resets and normal task cleanup may remove other tasks' temporary permissions in the same profile. Recheck before use. Never reapply automatically.`,

  "clearing-state": `Explain which data will be lost, possible sign-outs and whether recovery is possible. Get approval for the smallest effective scope. Before clearing cookies, report only the affected cookie count and domain count. Never print values.
Use Network.deleteCookies for a specific cookie or Storage.clearDataForOrigin for selected storage types on a verified origin. To bypass cache once, use page.cdp("Page.reload", { ignoreCache: true }).
Network.clearBrowserCookies, Network.clearBrowserCache and Storage.clearCookies without a context can affect the entire profile. Explain the impact on all tabs and tasks and obtain explicit profile-wide authorization first. Never use these for routine cleanup. Refresh the snapshot after raw commands.`,
};
