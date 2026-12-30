/**
 * Structured tool failures. Every code carries the next step an Agent should
 * take, so a failed tool call never leaves the Agent guessing whether to
 * retry, ask the user, or fall back to hand-written page code.
 */
export const TOOL_ERROR_CODES = [
  "INVALID_ARGS",
  "TOOL_NOT_FOUND",
  "TOOL_INSTALL_FAILED",
  "TOOL_BROKEN",
  "TOOL_FAILED",
  "SITE_CHANGED",
  "NOT_LOGGED_IN",
  "RATE_LIMITED",
  "NOT_FOUND",
  "TIMEOUT",
  "TOOLS_DISABLED",
] as const;

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

const FALLBACK =
  "Fall back to page.snapshot() and hand-written page code for this task.";

const NEXT_STEPS: Record<ToolErrorCode, string> = {
  INVALID_ARGS: "Fix the arguments and call the tool again.",
  TOOL_NOT_FOUND: `Run listTools(await page.url()) to list the toolsets for this site, or ${lowerFirst(FALLBACK)}`,
  TOOL_INSTALL_FAILED: `Retry later. ${FALLBACK}`,
  TOOL_BROKEN: `Do not retry. ${FALLBACK}`,
  TOOL_FAILED: `The website's own tool failed. Check the input against its inputSchema (await page.webmcp.tools()) and call it again, or ${lowerFirst(FALLBACK)}`,
  SITE_CHANGED: `The site no longer matches this tool and no fixed version is available yet. ${FALLBACK}`,
  NOT_LOGGED_IN:
    "Ask the user to sign in to the site in this task space (hand off with task.handOff()), then call the tool again.",
  RATE_LIMITED:
    "The site is throttling requests. Wait a few minutes or reduce the limit, then retry.",
  NOT_FOUND:
    "The requested item does not exist on the site. Check the input with the user.",
  TOOLS_DISABLED: `Do not retry. ${FALLBACK}`,
  TIMEOUT: `Retry once with a smaller limit or a larger { timeout }. If it times out again, ${lowerFirst(FALLBACK)}`,
};

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly tool?: string;
  readonly nextStep: string;
  readonly details?: unknown;

  constructor(
    code: ToolErrorCode,
    message: string,
    options: {
      tool?: string;
      nextStep?: string;
      details?: unknown;
      cause?: unknown;
    } = {},
  ) {
    const nextStep = options.nextStep || NEXT_STEPS[code] || FALLBACK;
    const prefix = options.tool ? `[${options.tool}] ` : "";
    super(`${prefix}${code}: ${message}\nNext: ${nextStep}`, {
      cause: options.cause,
    });
    this.name = "ToolError";
    this.code = code;
    this.tool = options.tool;
    this.nextStep = nextStep;
    this.details = options.details;
  }
}

/** Re-label an error a tool threw with the command that threw it. */
const HARD_STOP_CODES = new Set([
  "EGO_TASK_SPACE_USER_IN_CONTROL",
  "EGO_TASK_SPACE_INACTIVE",
]);

function isHardStopError(error: unknown): boolean {
  const code = (error as { error_code?: unknown })?.error_code;
  return typeof code === "string" && HARD_STOP_CODES.has(code);
}

export function attributeToolError(error: unknown, tool: string): Error {
  // The user took control of the space, or it is no longer the Agent's: that
  // stops the whole task, not just the tool. Keep the original error, whose
  // message tells the Agent to wait for the user.
  if (isHardStopError(error)) return error as Error;
  if (error instanceof ToolError) {
    if (error.tool === tool) return error;
    return new ToolError(error.code, stripDecorations(error.message), {
      tool,
      nextStep: error.nextStep,
      details: error.details,
      cause: error.cause,
    });
  }
  // Tools may throw plain errors carrying a known code, so they do not
  // need to import anything from the SDK.
  const code = (error as { code?: unknown })?.code;
  if (
    typeof code === "string" &&
    (TOOL_ERROR_CODES as readonly string[]).includes(code)
  ) {
    return new ToolError(
      code as ToolErrorCode,
      (error as Error).message || code,
      { tool, cause: error },
    );
  }
  return new ToolError(
    "TOOL_BROKEN",
    `the tool threw ${(error as Error)?.stack || String(error)}`,
    { tool, cause: error },
  );
}

function stripDecorations(message: string): string {
  return message
    .replace(/^\[[^\]]+\] /, "")
    .replace(/^[A-Z_]+: /, "")
    .replace(/\nNext: [\s\S]*$/, "");
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
