import { isAbsolute } from "node:path";
import { isMcpMode } from "../mcp-context.js";

// Paths belong to the target browser, whose cwd can be the app directory.
// Preserve each CLI method's diagnostic and add the relevant MCP alternative.
export function assertDevicePath(
  value: unknown,
  direction: "input" | "output",
  message: string,
): asserts value is string {
  if (typeof value === "string" && isAbsolute(value)) return;
  if (isMcpMode()) {
    message +=
      direction === "input"
        ? ' on the browser device or uploadPath(name) after files.import. See help("upload").'
        : " on the browser device or downloadPath(name). Choose an unused name.";
  }
  throw new TypeError(message);
}

export function assertDownloadPath(path: string): void {
  assertDevicePath(
    path,
    "output",
    "download.saveAs requires an absolute file path",
  );
}
