import { inspect } from "node:util";
import { flushSink, hardStop } from "./output-sink.js";

// The embedded host treats displayPrompt() as evaluation completion. Use
// its Node auxiliary callback for detached failures in the interactive REPL
// only. A timer throwing during an await must not advance queued input.
export function reportDetachedTerminalErrors() {
  const terminal = process.getBuiltinModule("node:repl");
  if (
    !("repl" in terminal) ||
    !(terminal.repl instanceof terminal.REPLServer) ||
    terminal.repl.context !== globalThis ||
    !("addUncaughtExceptionCaptureCallback" in process) ||
    typeof process.addUncaughtExceptionCaptureCallback !== "function"
  )
    return;
  const server = terminal.repl;
  const display = (error: unknown) => {
    if (!hardStop())
      process.stdout.write(
        "Uncaught " + inspect(error, { customInspect: false }) + "\n",
      );
  };
  process.addUncaughtExceptionCaptureCallback((reason: unknown) => {
    // Only surface the owned stop message, once, without redrawing the prompt.
    const stop = hardStop();
    if (stop) {
      // A synchronous error may already have been displayed by the REPL.
      const previous = "lastError" in server ? server.lastError : undefined;
      flushSink(
        process.stdout,
        previous instanceof Error && previous.message === stop.message,
        process.stderr,
      );
      return true;
    }
    if (
      "lastError" in server &&
      "underscoreErrAssigned" in server &&
      !server.underscoreErrAssigned
    )
      Reflect.set(server, "lastError", reason);
    // Invoke the original once wrappers. A listener's own exception or
    // rejected promise is a diagnostic, never a new uncaughtException event.
    if (!process.listenerCount("uncaughtException")) display(reason);
    else
      process.nextTick(() => {
        if (hardStop()) return;
        const listeners = process.rawListeners("uncaughtException");
        if (!listeners.length) display(reason);
        for (const listener of listeners) {
          try {
            Promise.resolve(
              listener.call(process, reason, "uncaughtException"),
            ).catch(display);
          } catch (error) {
            display(error);
            break;
          }
        }
      });
    return true;
  });
}
