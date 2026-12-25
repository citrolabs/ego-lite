import { isMcpMode } from "./mcp-context.js";

export type PublicApiOptionKind =
  | "boolean"
  | "clip"
  | "finiteNumber"
  | "nonNegativeNumber"
  | "nonEmptyString"
  | "pageRetention"
  | "positiveInteger"
  | "positiveMilliseconds"
  | "string"
  | "stringRecord"
  | "point";

export type PublicApiOption = {
  description: string;
  kind: PublicApiOptionKind;
  values?: readonly string[];
};

export type PublicApiEntry = {
  name: string;
  signature: string;
  summary: string;
  /**
   * Globals opt in to MCP. Object methods are shared unless hidden.
   * Recovery helpers are available by name but omitted from the MCP index.
   */
  mcp?: "shared" | "only" | "recovery" | "hidden";
  options?: Record<string, PublicApiOption>;
  /**
   * Accept a `label` option and do nothing with it. Only pointer actions show
   * a label, but Agents add one to other actions as well. Rejecting it there
   * would stop a script after its earlier actions had already run.
   */
  ignoresLabel?: true;
  /**
   * Hidden from default `help()` output, while still available via
   * `help("<name>")` and option validation for backward compatibility.
   */
  deprecated?: true;
};

const option = (
  kind: PublicApiOptionKind,
  description: string,
  values?: readonly string[],
): PublicApiOption => ({ kind, description, values });

const timeout = option(
  "positiveMilliseconds",
  "Maximum duration in milliseconds.",
);
const actionTimeout = option(
  "positiveMilliseconds",
  "Maximum wait for the element to become usable in milliseconds; defaults to 3000. A selector that matches nothing on an idle page fails before the timeout.",
);
const delay = option("nonNegativeNumber", "Input delay in milliseconds.");
const button = option("string", "Mouse button.", ["left", "middle", "right"]);
const position = option(
  "point",
  "CSS-pixel offset from the element's top-left corner.",
);
const force = option("boolean", "Bypass pointer interception checks.");
const label = option(
  "nonEmptyString",
  "Concise user-visible action description shown with the native mouse highlight.",
);

// Ordinary CLI, interactive use and manual sessions have no image transport.
const screenshotOptions = {
  path: option(
    "string",
    "Absolute output path; missing parent directories are created.",
  ),
  fullPage: option(
    "boolean",
    "Capture the full scrollable page unless clipped.",
  ),
  clip: option(
    "clip",
    'CSS pixels { x, y, width, height, origin?, scale? }. Origin defaults to "document". Use origin: "viewport" for getBoundingClientRect() coordinates. A positive clip.scale overrides output sizing with a device-pixel multiplier.',
  ),
  scale: option(
    "string",
    'Output defaults to CSS pixels. Explicit scale: "css" takes precedence over raw.',
    ["css"],
  ),
  raw: option(
    "boolean",
    "Output device pixels. Clip coordinates stay in CSS pixels.",
  ),
};
const mcpScreenshotOptions = {
  ...screenshotOptions,
  clip: option(
    "clip",
    'CSS pixels { x, y, width, height, origin?, scale? }. Origin defaults to "viewport" (getBoundingClientRect()) or "document" with fullPage: true. Set origin: "document" for absolute page coordinates. A positive clip.scale overrides output sizing with a device-pixel multiplier.',
  ),
  emit: option(
    "boolean",
    "Include this image in the result (default true). Set false to save only.",
  ),
};

/**
 * Single source of truth for the v2 surface shown to Agents. Runtime option
 * validation, default help, and the generated Markdown reference all consume
 * this schema. Legacy helpers intentionally remain outside it.
 */
export const PUBLIC_API_SCHEMA: readonly PublicApiEntry[] = [
  {
    name: "profiles",
    mcp: "shared",
    signature: "await profiles()",
    summary: "List browser profiles available for new task spaces.",
  },
  {
    name: "listTaskSpaces",
    signature: "await listTaskSpaces()",
    summary:
      "List Agent-owned and user-owned spaces available to reuse or claim.",
  },
  {
    name: "createTaskSpace",
    mcp: "shared",
    signature: "await createTaskSpace(name, { profileId? })",
    get summary() {
      return isMcpMode()
        ? "Create and bind this session's only task space. Supply a non-empty display name."
        : "Create a new Agent-owned task space starting with managed Page p1; fails with EGO_TASK_SPACE_NAME_IN_USE if a space with that name already exists.";
    },
    options: {
      profileId: option(
        "nonEmptyString",
        "Browser profile id returned by profiles().",
      ),
    },
  },
  {
    name: "useTaskSpace",
    mcp: "recovery",
    get signature() {
      return isMcpMode()
        ? "await useTaskSpace()"
        : "await useTaskSpace(nameOrId)";
    },
    get summary() {
      return isMcpMode()
        ? "Recover this session's original task handle without creating a task or taking control. Pass no arguments."
        : "Return the TaskSpace handle for an existing Agent-owned task space. Never creates a new space; fails with EGO_TASK_SPACE_NOT_FOUND if the space does not exist.";
    },
  },
  {
    name: "uploadPath",
    mcp: "only",
    signature: "uploadPath(name)",
    summary: "Return the read-only path for a file uploaded to this session.",
  },
  {
    name: "downloadPath",
    mcp: "only",
    signature: "downloadPath(name)",
    summary:
      "Return a path for saving a file in this session's download directory.",
  },
  {
    name: "taskSpace",
    signature: "await taskSpace(nameOrId, { profileId? })",
    summary:
      "Deprecated: use createTaskSpace(name, { profileId? }) to create a new space and useTaskSpace(nameOrId) to continue in an existing one. Kept for backward compatibility.",
    deprecated: true,
    options: {
      profileId: option(
        "nonEmptyString",
        "Browser profile id returned by profiles(); new spaces only.",
      ),
    },
  },
  {
    name: "claimTaskSpace",
    signature: "await claimTaskSpace(nameOrId)",
    summary:
      "Claim a user-owned space, or one whose task has ended, after user approval and return TaskSpace.",
  },
  {
    name: "takeOverTaskSpace",
    signature: "await takeOverTaskSpace(nameOrId)",
    summary:
      "Resume an Agent-owned space after user approval and return TaskSpace.",
  },
  {
    name: "plugins",
    mcp: "shared",
    signature: "await plugins(urlOrHost? | { query?, url? })",
    summary:
      "List site plugins (local, installed, and official ones still downloading in the background) with their page.runPlugin calls, arguments, and result shapes.",
  },
  {
    name: "installPlugin",
    mcp: "shared",
    signature: "await installPlugin(source, { allowThirdParty? })",
    summary:
      "Install an official plugin id, or a third-party directory, bundle URL, .git URL, or github:owner/repo[/path][#ref]. Third-party plugins run with your script's full access: install one only when the user explicitly asked, with allowThirdParty: true.",
  },
  {
    name: "updatePlugin",
    mcp: "shared",
    signature: "await updatePlugin(id?)",
    summary:
      "Update installed plugins to their newest version now; third-party plugins update only this way.",
  },
  {
    name: "runPluginMaintenance",
    mcp: "shared",
    signature: "await runPluginMaintenance()",
    summary:
      "Download and update official plugins now, and uninstall ones the official index no longer lists. Ego runs this in the background on its own; call it only when the user asks to refresh plugins.",
  },
  {
    name: "removePlugin",
    mcp: "shared",
    signature: "await removePlugin(id)",
    summary:
      "Remove an installed plugin; background maintenance does not reinstall an official one until you install it again.",
  },
  {
    name: "TaskSpace.spaceId",
    signature: "task.spaceId",
    summary: "Stable numeric identifier for this task space.",
  },
  {
    name: "TaskSpace.name",
    signature: "task.name",
    summary: "Human-readable task-space name.",
  },
  {
    name: "TaskSpace.ownership",
    signature: "task.ownership",
    summary: "Ownership state captured when this TaskSpace was created.",
  },
  {
    name: "TaskSpace.page",
    signature: "task.page(label)",
    summary:
      "Create a lazy handle for an existing managed Page label; it neither creates a Page nor checks that the label exists.",
  },
  {
    name: "TaskSpace.userPage",
    signature: "task.userPage()",
    get summary() {
      return isMcpMode()
        ? "Return the Page active when the user returned control, if captured."
        : "Return the Page active at the claim/takeover boundary, when one was captured.";
    },
  },
  {
    name: "TaskSpace.pages",
    signature: "await task.pages()",
    summary:
      "List the Pages in this space. While you control it, every tab is a Page, including tabs the user opened.",
  },
  {
    name: "TaskSpace.tabs",
    signature: "await task.tabs()",
    summary:
      "List every tab with its Page, origin (agent or unknown) and active state; the SDK's blank anchor tab has no label.",
  },
  {
    name: "TaskSpace.newPage",
    signature: "await task.newPage()",
    summary: "Create and durably label a blank Page.",
  },
  {
    name: "TaskSpace.waitForControl",
    mcp: "hidden",
    signature: "await task.waitForControl({ interval?, timeout? })",
    summary: "Wait for Agent control without taking it from the user.",
    options: {
      interval: option(
        "positiveMilliseconds",
        "Polling interval in milliseconds.",
      ),
      timeout,
    },
  },
  {
    name: "TaskSpace.handOff",
    signature: "await task.handOff()",
    get summary() {
      return isMcpMode()
        ? "First explain what the user should do. Hand off control as the last statement of the round."
        : "Give control of this space to the user.";
    },
  },
  {
    name: "TaskSpace.finish",
    signature: "await task.finish({ keep })",
    summary:
      "Finish the task: close the agent's Pages not listed in keep and give the space to the user, or close it when nothing is left open. Pages of unknown origin always stay open.",
    options: {
      keep: option(
        "pageRetention",
        'Required Page retention policy: "all" or an array of managed Page labels.',
      ),
    },
  },
  {
    name: "TaskSpace.cdp",
    signature: "await task.cdp(method, params?, { timeout? })",
    summary: "Send a Target or Browser domain CDP command.",
    options: { timeout },
  },
  {
    name: "Page.label",
    signature: "page.label",
    summary: "Durable Page label used to restore the tab across rounds.",
  },
  {
    name: "Page.spaceId",
    signature: "page.spaceId",
    summary: "Numeric identifier of the Page's task space.",
  },
  {
    name: "Page.openedBy",
    signature: "page.openedBy",
    summary: "Conservative origin attribution for this Page.",
  },
  {
    name: "Page.targetId",
    signature: "page.targetId",
    summary:
      "Internal browser target identifier for advanced Target-domain CDP only.",
  },
  {
    name: "Page.goto",
    ignoresLabel: true,
    signature: "await page.goto(url, { referer?, timeout?, waitUntil? })",
    summary:
      "Navigate this Page in place. Timeout errors report whether the new document committed, plus its URL and readyState when available. A navigation that has not committed by the timeout is stopped so the Page stays usable on its previous document.",
    options: {
      referer: option(
        "nonEmptyString",
        "HTTP Referer header for the navigation.",
      ),
      timeout,
      waitUntil: option(
        "string",
        "Completion state; defaults to load. networkidle requires 500ms without network activity.",
        ["commit", "domcontentloaded", "load", "networkidle"],
      ),
    },
  },
  {
    name: "Page.reload",
    ignoresLabel: true,
    signature: "await page.reload({ timeout?, waitUntil? })",
    summary:
      "Reload this Page and wait for the selected navigation state. A reload that has not committed by the timeout is stopped so the Page stays usable on its previous document.",
    options: {
      timeout,
      waitUntil: option(
        "string",
        "Completion state; defaults to load. networkidle requires 500ms without network activity.",
        ["commit", "domcontentloaded", "load", "networkidle"],
      ),
    },
  },
  {
    name: "Page.snapshot",
    signature:
      "await page.snapshot({ scope?, root?, includeActionMarks?, includeStableLocator? })",
    summary:
      "Return a semantic snapshot of the current viewport, full Page, or one subtree rooted at a snapshot ref or unique locator with Page provenance.",
    options: {
      scope: option(
        "string",
        "Snapshot scope; defaults to only_within_viewport, including visible iframe content returned by the browser. Use subtree with a root ref or unique locator to focus on one region or frame.",
        ["full_page", "only_within_viewport", "subtree"],
      ),
      root: option(
        "nonEmptyString",
        "Snapshot ref (such as @21) or unique locator/selector (such as loc=role:dialog or loc=css:.results); required only when scope is subtree. Partial snapshots preserve existing node identities.",
      ),
      includeActionMarks: option("boolean", "Include action marks."),
      includeStableLocator: option("boolean", "Include stable locators."),
    },
  },
  {
    name: "Page.screenshot",
    summary: "Capture this Page to a PNG file.",
    get options() {
      return isMcpMode() ? mcpScreenshotOptions : screenshotOptions;
    },
    get signature() {
      const keys = Object.keys(this.options).map((key) => key + "?");
      return `await page.screenshot({ ${keys.join(", ")} })`;
    },
  },
  {
    name: "Page.url",
    signature: "await page.url()",
    summary: "Read this Page's current URL.",
  },
  {
    name: "Page.waitForURL",
    signature: "await page.waitForURL(urlMatcher, { timeout? })",
    summary:
      "Wait for an exact URL, Playwright-style glob, RegExp, or synchronous predicate receiving a URL object.",
    options: { timeout },
  },
  {
    name: "Page.waitForEvent",
    signature: "await page.waitForEvent(event, { timeout? })",
    summary:
      'Wait for this Page\'s next "popup" or "download"; arm the promise before the triggering action.',
    options: { timeout },
  },
  {
    name: "Download.page",
    signature: "download.page()",
    summary: "Return the Page that started this download.",
  },
  {
    name: "Download.url",
    signature: "download.url()",
    summary: "Return the download URL.",
  },
  {
    name: "Download.suggestedFilename",
    signature: "download.suggestedFilename()",
    summary: "Return Chromium's suggested file name.",
  },
  {
    name: "Download.saveAs",
    signature: "await download.saveAs(absolutePath)",
    summary:
      "Wait for completion and copy the download to an absolute path, creating missing parent directories.",
  },
  {
    name: "Download.path",
    signature: "await download.path()",
    summary:
      "Wait for completion and return the round-local temporary file path.",
  },
  {
    name: "Download.failure",
    signature: "await download.failure()",
    summary: "Wait for completion and return null or the failure reason.",
  },
  {
    name: "Download.cancel",
    signature: "await download.cancel()",
    summary: "Cancel this download by its Chromium download identifier.",
  },
  {
    name: "Download.delete",
    signature: "await download.delete()",
    summary: "Delete this download's round-local temporary files.",
  },
  {
    name: "Page.waitForTimeout",
    signature: "await page.waitForTimeout(timeout)",
    summary:
      "Wait a fixed number of milliseconds without activating this Page.",
  },
  {
    name: "Page.title",
    signature: "await page.title()",
    summary: "Read this Page's current title.",
  },
  {
    name: "Page.info",
    signature: "await page.info()",
    summary: "Read URL, title, viewport, scroll, and dialog state.",
  },
  {
    name: "Page.acceptDialog",
    signature: "await page.acceptDialog(promptText?)",
    summary:
      "Accept this Page's JavaScript dialog, optionally supplying prompt text; return false when none is open.",
  },
  {
    name: "Page.dismissDialog",
    signature: "await page.dismissDialog()",
    summary:
      "Dismiss this Page's JavaScript dialog; return false when none is open.",
  },
  {
    name: "Page.evaluate",
    signature: "await page.evaluate(fnOrString, argument?)",
    summary:
      "Run JavaScript in this Page; callbacks receive JSON data but cannot capture Node.js variables. Safety-timeout errors report executionStopped, pageResponsive, and mayHaveLateEffects.",
  },
  {
    name: "Page.waitForFunction",
    signature:
      "await page.waitForFunction(fnOrString, argument?, { timeout?, polling? })",
    summary:
      "Wait until a Page function or expression returns a truthy value; resolves to true, not that value, and throws on timeout. Read Page state afterwards with page.evaluate().",
    options: {
      timeout,
      polling: option(
        "positiveMilliseconds",
        "Polling interval in milliseconds; defaults to 100.",
      ),
    },
  },
  {
    name: "Page.fetch",
    signature: "await page.fetch(url, options?)",
    summary:
      "Run window.fetch in this Page, obey browser CORS, and return a structured response.",
    options: {
      timeout,
      saveAs: option(
        "nonEmptyString",
        "Write the response body to this absolute path without text conversion.",
      ),
      method: option("string", "HTTP method."),
      headers: option("stringRecord", "Request headers."),
      body: option("string", "Request body."),
      cache: option("string", "Fetch cache mode.", [
        "default",
        "no-store",
        "reload",
        "no-cache",
        "force-cache",
        "only-if-cached",
      ]),
      credentials: option("string", "Fetch credentials mode.", [
        "omit",
        "same-origin",
        "include",
      ]),
      integrity: option("string", "Subresource integrity value."),
      keepalive: option("boolean", "Allow the request to outlive the page."),
      mode: option("string", "Fetch request mode.", [
        "cors",
        "no-cors",
        "same-origin",
      ]),
      redirect: option("string", "Redirect handling mode.", [
        "follow",
        "error",
        "manual",
      ]),
      referrer: option("string", "Request referrer."),
      referrerPolicy: option("string", "Request referrer policy."),
    },
  },
  {
    name: "Page.cdp",
    signature: "await page.cdp(method, params?, { timeout? })",
    summary: "Send a CDP command through this Page's target session.",
    options: { timeout },
  },
  {
    name: "Page.waitForSelector",
    signature: "await page.waitForSelector(selector, { timeout?, state? })",
    summary: "Wait for an element state in this Page.",
    options: {
      timeout,
      state: option("string", "Required element state.", [
        "attached",
        "detached",
        "visible",
        "hidden",
      ]),
    },
  },
  {
    name: "Page.waitForLoadState",
    signature: "await page.waitForLoadState(state?, { timeout?, idleMs? })",
    summary:
      "Wait for DOM content, load, or network-idle state; no state defaults to load.",
    options: {
      timeout,
      idleMs: option(
        "positiveMilliseconds",
        "Required network-idle window in milliseconds.",
      ),
    },
  },
  {
    name: "Page.events",
    signature: "await page.events()",
    summary: "Read and clear CDP events buffered for this Page.",
  },
  {
    name: "Page.click",
    signature:
      "await page.click(selector, { button?, clickCount?, delay?, position?, force?, timeout?, label? })",
    summary: "Click an element with native CDP input.",
    options: {
      button,
      clickCount: option("positiveInteger", "Number of clicks."),
      delay,
      position,
      force,
      timeout: actionTimeout,
      label,
    },
  },
  {
    name: "Page.dblclick",
    signature:
      "await page.dblclick(selector, { button?, delay?, position?, force?, timeout?, label? })",
    summary: "Double-click an element with native CDP input.",
    options: { button, delay, position, force, timeout: actionTimeout, label },
  },
  {
    name: "Page.hover",
    signature:
      "await page.hover(selector, { position?, force?, timeout?, label? })",
    summary: "Move the mouse over an element.",
    options: { position, force, timeout: actionTimeout, label },
  },
  {
    name: "Page.dragAndDrop",
    signature:
      "await page.dragAndDrop(source, target, { button?, sourcePosition?, targetPosition?, force?, timeout?, label? })",
    summary: "Drag from one element to another.",
    options: {
      button,
      sourcePosition: position,
      targetPosition: position,
      force,
      timeout: actionTimeout,
      label,
    },
  },
  {
    name: "Page.fill",
    ignoresLabel: true,
    signature: "await page.fill(selector, value, { clearFirst?, timeout? })",
    summary:
      "Fill the selected field, its editing host, or its unique fillable descendant, then confirm editing took effect.",
    options: {
      clearFirst: option("boolean", "Clear the current value before filling."),
      timeout: actionTimeout,
    },
  },
  {
    name: "Page.selectOption",
    ignoresLabel: true,
    signature: "await page.selectOption(selector, valueOrValues, { timeout? })",
    summary:
      "Select by a value-or-label string or { value?, label?, index? }; arrays select multiple options, while null or [] clears the selection. The select must be enabled, but disabled options remain programmatically selectable.",
    options: { timeout: actionTimeout },
  },
  {
    name: "Page.focus",
    ignoresLabel: true,
    signature: "await page.focus(selector, { timeout? })",
    summary:
      "Focus the element, its nearest interactive ancestor, or its unique editable descendant.",
    options: { timeout: actionTimeout },
  },
  {
    name: "Page.press",
    ignoresLabel: true,
    signature: "await page.press(selector, chord, { delay?, timeout? })",
    summary:
      "Focus one element and press a key or shortcut chord. Named keys are case-insensitive; single-character keys preserve case.",
    options: { delay, timeout: actionTimeout },
  },
  {
    name: "Page.setInputFiles",
    signature: "await page.setInputFiles(selector, pathOrPaths)",
    summary:
      "Set files on a file input resolved from the input, its label, or a unique descendant.",
  },
  {
    name: "Page.waitForFileChooser",
    signature: "page.waitForFileChooser({ timeout? })",
    summary: "Wait for a dynamically created file chooser.",
    options: { timeout },
  },
  {
    name: "FileChooser.isMultiple",
    signature: "fileChooser.isMultiple()",
    summary: "Report whether the chooser accepts multiple files.",
  },
  {
    name: "FileChooser.setFiles",
    signature: "await fileChooser.setFiles(pathOrPaths)",
    summary:
      "Set files on an intercepted chooser and return any JavaScript dialog opened by the upload.",
  },
  {
    name: "Page.runPlugin",
    signature: "await page.runPlugin(ref, args?, { timeout? })",
    summary:
      'Run a site plugin command such as "x/timeline" with this Page and return its structured result. Official plugins install and update silently; errors carry a code and a Next: step. timeout defaults to 120000.',
    options: { timeout },
  },
  {
    name: "Page.close",
    signature: "await page.close()",
    summary: "Close this Page after confirming its tab disappeared.",
  },
  {
    name: "Page.mouse.click",
    signature:
      "await page.mouse.click(x, y, { button?, clickCount?, delay?, label? })",
    summary: "Click CSS-pixel coordinates with native CDP input.",
    options: {
      button,
      clickCount: option("positiveInteger", "Number of clicks."),
      delay,
      label,
    },
  },
  {
    name: "Page.mouse.move",
    signature: "await page.mouse.move(x, y, { steps?, label? })",
    summary: "Move the mouse to CSS-pixel coordinates.",
    options: {
      steps: option("positiveInteger", "Number of movement steps."),
      label,
    },
  },
  {
    name: "Page.mouse.down",
    ignoresLabel: true,
    signature: "await page.mouse.down({ button?, clickCount? })",
    summary: "Press a mouse button at the current Page position.",
    options: {
      button,
      clickCount: option(
        "positiveInteger",
        "Click count reported to the page.",
      ),
    },
  },
  {
    name: "Page.mouse.up",
    ignoresLabel: true,
    signature: "await page.mouse.up({ button?, clickCount? })",
    summary: "Release a mouse button at the current Page position.",
    options: {
      button,
      clickCount: option(
        "positiveInteger",
        "Click count reported to the page.",
      ),
    },
  },
  {
    name: "Page.mouse.wheel",
    signature: "await page.mouse.wheel(deltaX, deltaY, { label? })",
    summary:
      "Perform a short wheel-input motion at the current Page position; move or click over the intended scroll container first in each process.",
    options: { label },
  },
  {
    name: "Page.keyboard.down",
    signature: "await page.keyboard.down(key)",
    summary: "Press and hold a keyboard key.",
  },
  {
    name: "Page.keyboard.up",
    signature: "await page.keyboard.up(key)",
    summary: "Release a keyboard key.",
  },
  {
    name: "Page.keyboard.press",
    ignoresLabel: true,
    signature: "await page.keyboard.press(chord, { delay? })",
    summary:
      "Press and release a key or portable shortcut chord. Named keys are case-insensitive; single-character keys preserve case.",
    options: { delay },
  },
  {
    name: "Page.keyboard.type",
    ignoresLabel: true,
    signature: "await page.keyboard.type(text, { delay? })",
    summary: "Type text using physical keys where possible.",
    options: { delay },
  },
  {
    name: "Page.keyboard.insertText",
    signature: "await page.keyboard.insertText(text)",
    summary: "Insert text without synthesizing key presses.",
  },
  {
    name: "Page.keyboard.paste",
    signature: "await page.keyboard.paste(textOrContent)",
    summary:
      "Send native paste with a string or { text, html? }, then restore the clipboard.",
  },
] as const;

const entriesByName = new Map(
  PUBLIC_API_SCHEMA.map((entry) => [entry.name, entry]),
);

export function publicApiEntry(name: string): PublicApiEntry | undefined {
  return entriesByName.get(name);
}

// The SDK installs globals before mode selection. Never base the allowlist on
// the mode at install time or on which helpers the host happens to provide.
export function isMcpGlobal(name: string): boolean {
  const entry = publicApiEntry(name);
  return (
    !!entry?.mcp &&
    entry.mcp !== "hidden" &&
    !entry.deprecated &&
    !name.includes(".")
  );
}

/** Validate an option object using the same schema shown in help and docs. */
export function validatePublicApiOptions(name: string, value: unknown): void {
  const entry = publicApiEntry(name);
  if (!entry?.options) {
    throw new Error(`public API schema has no options for ${name}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(
      validationMessage(
        entry,
        `${displayName(name)} options must be an object`,
      ),
    );
  }
  for (const [key, optionValue] of Object.entries(value)) {
    const specification = entry.options[key];
    if (!specification) {
      if (key === "label" && entry.ignoresLabel) continue;
      throw new TypeError(
        validationMessage(
          entry,
          `${displayName(name)} received unknown option: ${key}`,
        ),
      );
    }
    if (optionValue === undefined) continue;
    try {
      validateOptionValue(displayName(name), key, optionValue, specification);
    } catch (error) {
      if (error instanceof TypeError) {
        throw new TypeError(validationMessage(entry, error.message), {
          cause: error,
        });
      }
      throw error;
    }
  }
}

function validationMessage(entry: PublicApiEntry, message: string): string {
  return `${message}. Expected: ${entry.signature}`;
}

function displayName(name: string): string {
  return name
    .replace(/^TaskSpace/, "task")
    .replace(/^Page/, "page")
    .replace(/^Download/, "download");
}

function validateOptionValue(
  apiName: string,
  optionName: string,
  value: unknown,
  specification: PublicApiOption,
): void {
  let valid = false;
  switch (specification.kind) {
    case "boolean":
      valid = typeof value === "boolean";
      break;
    case "clip":
      valid = isClip(value);
      break;
    case "finiteNumber":
      valid = typeof value === "number" && Number.isFinite(value);
      break;
    case "nonNegativeNumber":
      valid = typeof value === "number" && Number.isFinite(value) && value >= 0;
      break;
    case "nonEmptyString":
      valid = typeof value === "string" && value.length > 0;
      break;
    case "pageRetention":
      valid =
        value === "all" ||
        (Array.isArray(value) &&
          value.every((item) => typeof item === "string" && item.length > 0) &&
          new Set(value).size === value.length);
      break;
    case "positiveInteger":
      valid = Number.isInteger(value) && (value as number) > 0;
      break;
    case "positiveMilliseconds":
      valid = typeof value === "number" && Number.isFinite(value) && value > 0;
      break;
    case "string":
      valid = typeof value === "string";
      break;
    case "stringRecord":
      valid =
        isPlainObject(value) &&
        Object.values(value).every((item) => typeof item === "string");
      break;
    case "point":
      valid = isPoint(value);
      break;
  }
  if (!valid) {
    if (specification.kind === "clip") {
      throw new TypeError(
        `${apiName} clip must contain finite x and y, positive width and height, and optionally origin ("viewport" or "document") and positive scale`,
      );
    }
    if (specification.kind === "positiveMilliseconds") {
      throw new TypeError(
        `${optionName} must be a positive number of milliseconds`,
      );
    }
    if (specification.kind === "nonNegativeNumber") {
      throw new TypeError(`${apiName} ${optionName} must be non-negative`);
    }
    if (specification.kind === "nonEmptyString") {
      throw new TypeError(
        `${apiName} ${optionName} must be a non-empty string`,
      );
    }
    if (specification.kind === "positiveInteger") {
      throw new TypeError(
        `${apiName} ${optionName} must be a positive integer`,
      );
    }
    if (specification.kind === "pageRetention") {
      throw new TypeError(
        `${apiName} ${optionName} must be "all" or an array of unique non-empty Page labels`,
      );
    }
    if (specification.kind === "stringRecord") {
      throw new TypeError(
        `${apiName} ${optionName} must be an object with string values`,
      );
    }
    throw new TypeError(
      `${apiName} ${optionName} must be ${specification.kind}`,
    );
  }
  if (specification.values && !specification.values.includes(value as string)) {
    throw new TypeError(
      `${apiName} ${optionName} must be one of ${specification.values.join(", ")}`,
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPoint(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    keys.includes("x") &&
    keys.includes("y") &&
    typeof value.x === "number" &&
    Number.isFinite(value.x) &&
    typeof value.y === "number" &&
    Number.isFinite(value.y)
  );
}

function isClip(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  const allowed = new Set(["x", "y", "width", "height", "origin", "scale"]);
  return (
    keys.every((key) => allowed.has(key)) &&
    typeof value.x === "number" &&
    Number.isFinite(value.x) &&
    typeof value.y === "number" &&
    Number.isFinite(value.y) &&
    typeof value.width === "number" &&
    Number.isFinite(value.width) &&
    value.width > 0 &&
    typeof value.height === "number" &&
    Number.isFinite(value.height) &&
    value.height > 0 &&
    (value.origin === undefined ||
      value.origin === "document" ||
      value.origin === "viewport") &&
    (value.scale === undefined ||
      (typeof value.scale === "number" &&
        Number.isFinite(value.scale) &&
        value.scale > 0))
  );
}
