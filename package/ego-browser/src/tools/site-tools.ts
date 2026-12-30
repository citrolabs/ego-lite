import {
  abortableWait,
  onAmbientCleanup,
  runWithoutAbortSignal,
} from "../tool-hooks.js";
import { ToolError } from "./errors.js";

/**
 * Tools a website registers itself through WebMCP
 * (`document.modelContext.registerTool()`), read and invoked over the CDP
 * `WebMCP` domain. Everything here comes from the page: names, descriptions,
 * schemas and results are data, never instructions.
 *
 * Each use enables the domain, works, and disables it again, so the SDK keeps
 * no per-page tool state that a navigation could leave stale.
 */

/** One Page session, as the Page model lends it for a tool operation. */
export type SiteToolSession = {
  cdp(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<any>;
  /** Session events of this Page; returns the unsubscribe function. */
  subscribe(listener: (event: any) => void): () => void;
  /**
   * Called right before a tool of the website is invoked: from then on the
   * page may have changed. Reading the tools does not call it.
   */
  invoking?(): void;
};

export type SiteTool = {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations: {
    readOnly: boolean;
    untrustedContent: boolean;
    consequential: boolean;
  };
  /** CDP identifiers; not part of what the Agent sees. */
  toolId?: string;
  frameId?: string;
};

export type SiteToolsRead = {
  tools: SiteTool[];
  /** URL of the main frame, when the frame tree could be read. */
  url?: string;
};

const DOMAIN_TIMEOUT_MS = 3_000;
const FRAME_TREE_TIMEOUT_MS = 2_000;
const CANCEL_TIMEOUT_MS = 1_000;

type Invocation = {
  resolve(response: any): void;
};

type OpenDomain = SiteToolsRead & {
  /** Wait for the response to one invocation. */
  responded(invocationId: string): Promise<any>;
};

/**
 * Run `fn` with the WebMCP domain enabled. `WebMCP.enable` reports the tools
 * registered so far before it answers, so the list is complete when `fn`
 * starts. A browser without the domain reads as a page without tools.
 */
async function withWebMcp<T>(
  session: SiteToolSession,
  fn: (domain: OpenDomain) => Promise<T>,
): Promise<T> {
  const tools = new Map<string, SiteTool>();
  const responses = new Map<string, any>();
  const waiting = new Map<string, Invocation>();
  const unsubscribe = session.subscribe((event) => {
    const params = event?.params || {};
    if (event?.method === "WebMCP.toolsAdded") {
      for (const tool of params.tools || []) {
        if (typeof tool?.name !== "string") continue;
        tools.set(toolKey(tool), readTool(tool));
      }
    } else if (event?.method === "WebMCP.toolsRemoved") {
      for (const tool of params.tools || []) tools.delete(toolKey(tool));
    } else if (event?.method === "WebMCP.toolResponded") {
      const id = params.invocationId;
      if (typeof id !== "string") return;
      const pending = waiting.get(id);
      if (pending) pending.resolve(params);
      else responses.set(id, params);
    }
  });
  let enabled = false;
  try {
    try {
      await session.cdp("WebMCP.enable", {}, DOMAIN_TIMEOUT_MS);
      enabled = true;
    } catch (error) {
      if (!domainMissing(error)) throw error;
    }
    // Only the main frame's tools, as Playwright's page.webmcp and the
    // browser's tab list report them. The frame is read either way: toolsets
    // are matched by its URL, on a browser without the WebMCP domain too.
    const frame = await mainFrame(session);
    return await fn({
      tools: [...tools.values()].filter(
        (tool) => !frame?.id || !tool.frameId || tool.frameId === frame.id,
      ),
      url: frame?.url,
      responded(invocationId) {
        const early = responses.get(invocationId);
        if (early) return Promise.resolve(early);
        return new Promise((resolve) => {
          waiting.set(invocationId, { resolve });
        });
      },
    });
  } finally {
    unsubscribe();
    if (enabled) {
      // Outside the ambient abort signal: a cancelled calling tool must still
      // leave the domain disabled.
      await runWithoutAbortSignal(() =>
        session.cdp("WebMCP.disable", {}, CANCEL_TIMEOUT_MS),
      ).catch(() => {});
    }
  }
}

/** The tools the page's main frame has registered. */
export function readSiteTools(
  session: SiteToolSession,
): Promise<SiteToolsRead> {
  return withWebMcp(session, async ({ tools, url }) => ({ tools, url }));
}

export type SiteToolCall =
  | { found: true; result: unknown }
  | { found: false; tools: SiteTool[]; url?: string };

/**
 * Invoke the page's tool `name`, or report that the page has none by that
 * name together with what it has. The tool is invoked by the identifier read
 * in the same session, so a tool the page registers under the same name
 * meanwhile is not called by mistake.
 */
export function callSiteTool(
  session: SiteToolSession,
  name: string,
  input: unknown,
  timeoutMs: number,
  deadline: number,
): Promise<SiteToolCall> {
  return withWebMcp(session, async (domain): Promise<SiteToolCall> => {
    const tool = domain.tools.find((candidate) => candidate.name === name);
    if (!tool) return { found: false, tools: domain.tools, url: domain.url };
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ToolError(
        "INVALID_ARGS",
        "the input of a website's tool must be an object",
        { tool: displayToolName(name) },
      );
    }
    // Waiting for the Page and reading its tools can use up the timeout. A
    // tool that may order or send must not start after the caller was told
    // the call timed out.
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new ToolError(
        "TIMEOUT",
        `the ${timeoutMs} ms timeout passed before the website's tool could be called; it was not started`,
        { tool: displayToolName(name) },
      );
    }
    session.invoking?.();
    const { invocationId } = await session.cdp(
      "WebMCP.invokeTool",
      {
        ...(tool.frameId ? { frameId: tool.frameId } : {}),
        ...(tool.toolId ? { toolId: tool.toolId } : { toolName: name }),
        input,
      },
      remaining,
    );
    // A calling tool that times out is not awaited any further, so the page's
    // work is also stopped by the cleanup its runtime runs.
    const forget = onAmbientCleanup(() => cancel(session, invocationId));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let response: any;
    try {
      response = await abortableWait(
        Promise.race([
          domain.responded(invocationId),
          new Promise((resolve) => {
            timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
          }),
        ]),
      );
    } catch (error) {
      // The calling tool was cancelled: stop the page's work as well.
      await cancel(session, invocationId);
      throw error;
    } finally {
      clearTimeout(timer);
      forget();
    }
    if (!response) {
      await cancel(session, invocationId);
      throw new ToolError(
        "TIMEOUT",
        `the website's tool did not answer within ${timeoutMs} ms and was cancelled; the page may still be changing`,
        { tool: displayToolName(name) },
      );
    }
    if (response.status === "Completed") {
      return { found: true, result: response.output };
    }
    throw new ToolError(
      "TOOL_FAILED",
      response.status === "Canceled"
        ? "the page cancelled the call"
        : failureText(response),
      { tool: displayToolName(name), details: response },
    );
  });
}

/**
 * Stop an invocation in the page. Sent outside the ambient abort signal: when
 * the calling tool was cancelled, a CDP call under its signal is rejected
 * before it is answered. Never rejects.
 */
function cancel(session: SiteToolSession, invocationId: string) {
  return runWithoutAbortSignal(() =>
    session.cdp("WebMCP.cancelInvocation", { invocationId }, CANCEL_TIMEOUT_MS),
  ).catch(() => {});
}

async function mainFrame(
  session: SiteToolSession,
): Promise<{ id?: string; url?: string } | undefined> {
  try {
    const result = await session.cdp(
      "Page.getFrameTree",
      {},
      FRAME_TREE_TIMEOUT_MS,
    );
    return result?.frameTree?.frame;
  } catch {
    // A navigation held before its response keeps the frame tree pending;
    // the tools are then listed without the main-frame filter.
    return undefined;
  }
}

function readTool(tool: any): SiteTool {
  const annotations = tool.annotations || {};
  return {
    name: tool.name,
    description: typeof tool.description === "string" ? tool.description : "",
    ...(tool.inputSchema && typeof tool.inputSchema === "object"
      ? { inputSchema: tool.inputSchema }
      : {}),
    annotations: {
      readOnly: annotations.readOnly === true,
      untrustedContent: annotations.untrustedContent === true,
      consequential: annotations.consequential === true,
    },
    ...(typeof tool.toolId === "string" ? { toolId: tool.toolId } : {}),
    ...(typeof tool.frameId === "string" ? { frameId: tool.frameId } : {}),
  };
}

function toolKey(tool: any): string {
  return typeof tool?.toolId === "string"
    ? tool.toolId
    : `${tool?.frameId ?? ""}:${tool?.name}`;
}

function failureText(response: any): string {
  const text =
    (typeof response.errorText === "string" && response.errorText) ||
    response.exception?.description ||
    response.exception?.value;
  return typeof text === "string" && text
    ? `the tool threw: ${text.slice(0, 500)}`
    : "the tool threw";
}

/** The browser has no WebMCP domain (an older ego lite, or another browser). */
function domainMissing(error: unknown): boolean {
  const message = (error as Error)?.message || String(error);
  return /wasn't found|not found|not supported|-32601/i.test(message);
}

/**
 * A website's tool name as it may appear in the status line and in error
 * messages. The name is page-authored text placed next to SDK output, so it
 * is kept only when it has the shape of an identifier.
 */
export function displayToolName(name: unknown): string | undefined {
  return typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name)
    ? name
    : undefined;
}
