import test from "node:test";
import assert from "node:assert/strict";

import {
  cdpReplyError,
  describeCdpReplyError,
} from "../dist/src/browser-runtime.js";
import {
  buildEgoError,
  invokeEgo,
  probeAgentControl,
  resolveEgoError,
} from "../dist/src/ego-errors.js";
import {
  enterMcpRound,
  leaveMcpRound,
  setMcpMode,
} from "../dist/src/mcp-context.js";
import {
  bufferOutput,
  flushSink,
  hardStop,
  resetSink,
} from "../dist/src/output-sink.js";
import { installPageContextGuard } from "../dist/src/page-context-guard.js";
import {
  PluginError,
  PLUGIN_ERROR_CODES,
  attributePluginError,
} from "../dist/src/plugins/errors.js";
import { emitUpdateNotice } from "../dist/src/update-notice.js";

function enable(t) {
  setMcpMode(true);
  enterMcpRound(1);
  resetSink();
  t.after(() => {
    resetSink();
    leaveMcpRound();
    setMcpMode(false);
  });
}

test("only the native extension attach denial gets MCP guidance", (t) => {
  const attach = "Target.attachToTarget";
  const message =
    "ego-browser blocks CDP access to all extensions by default. CLI advice";
  const native = { code: -32000, message };
  function untouched(method, reply) {
    const error = cdpReplyError(method, reply);
    assert.equal(error.message, reply.message);
  }
  untouched(attach, native);
  enable(t);
  untouched("Page.navigate", native);
  untouched(attach, { ...native, code: -32602 });
  untouched(attach, { ...native, message: "Not allowed" });
  const error = cdpReplyError(attach, native, "s1");
  for (const { message } of [error, describeCdpReplyError(error)]) {
    assert.match(
      message,
      /If an extension replaced the start page[\s\S]*Do not replay[\s\S]*newPage\(\)/,
    );
    assert.doesNotMatch(message, /egoRepl|task\.open|createTaskSpace/);
  }
  assert.equal(error.code, native.code);
  assert.equal(error.method, attach);
  assert.equal(error.sessionId, "s1");
  assert.doesNotMatch(error.stack, /CLI advice/);
});

test("MCP diagnostics use stable native codes and never list other spaces", (t) => {
  enable(t);
  for (const error_code of [
    "EGO_TASK_SPACE_NAME_IN_USE",
    "EGO_TASK_SPACE_NOT_FOUND",
    "EGO_TASK_SPACE_INACTIVE",
    "EGO_TASK_SPACE_USER_IN_CONTROL",
  ]) {
    const native = { error_code, error: "useTaskSpace('another named task')" };
    const error = buildEgoError(native, "task.tabs", 23);
    assert.equal(error.error_code, error_code);
    assert.equal(error.operation, "task.tabs");
    if (error_code === "EGO_TASK_SPACE_NAME_IN_USE") {
      assert.match(
        error.message,
        /No new task was created.*help\("createTaskSpace"\)/,
      );
    }
    assert.doesNotMatch(
      error.message,
      /another named|23|useTaskSpace|listTask|claimTaskSpace|takeOver|egoRepl/,
    );
  }
  assert.deepEqual(
    resolveEgoError({ error_code: "EGO_FUTURE", error: "offline" }),
    { code: "EGO_FUTURE", message: "offline" },
  );
});

test("MCP preserves thrown and rejected error types, throw sites and causes", async (t) => {
  enable(t);
  for (const reject of [true, false]) {
    const cause = new Error("failed");
    function nativeStep() {
      const error = Object.assign(
        new TypeError("invalid selector", { cause }),
        { error_code: "EGO_INVALID_ARGUMENT" },
      );
      if (reject) return Promise.reject(error);
      throw error;
    }
    await assert.rejects(
      () => invokeEgo("page.click", nativeStep),
      (error) => {
        assert.ok(error instanceof TypeError);
        assert.equal(error.error_code, "EGO_INVALID_ARGUMENT");
        assert.equal(error.operation, "page.click");
        assert.equal(error.cause, cause);
        assert.match(
          error.stack,
          /page.click: invalid selector[\s\S]+nativeStep/,
        );
        return true;
      },
    );
    assert.equal(hardStop(), undefined);
  }
});

test("an expected control probe waits but a caught takeover discards output", async (t) => {
  enable(t);
  const prompt = {
    error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
    error: "camera",
  };
  assert.equal(await probeAgentControl(() => prompt), false);
  assert.equal(hardStop(), undefined);
  bufferOutput("private");
  await assert.rejects(
    () => invokeEgo("page.click", () => prompt),
    /camera access/,
  );
  assert.equal(hardStop().code, prompt.error_code);
  bufferOutput("more");
  let output = "";
  const writer = {
    write: (line) => {
      output += line;
    },
  };
  flushSink(writer, false);
  assert.match(
    output,
    /camera access.*handle the prompt and return control.*Stop browser actions/,
  );
  assert.doesNotMatch(output, /private|more|takeOverTaskSpace|continue/);
});

test("MCP hides CLI update and heredoc hints and gives safe plugin next steps", async (t) => {
  const target = {};
  installPageContextGuard(target);
  const lines = [];
  const probe = emitUpdateNotice(
    {
      getBrowserVersion: async () => ({
        currentVersion: "1",
        updateAvailable: true,
      }),
    },
    (line) => lines.push(line),
  );
  enable(t);
  await probe;
  assert.deepEqual(lines, []);
  assert.throws(
    () => target.document,
    (error) => {
      assert.doesNotMatch(error.message, /heredoc/);
      assert.match(error.message, /help\("evaluate"\)/);
      return true;
    },
  );
  assert.match(new PluginError("TIMEOUT", "timeout").nextStep, /Inspect/);
  assert.match(
    new PluginError("NOT_LOGGED_IN", "sign in").nextStep,
    /Ask the user.*sign in.*return control.*await task\.handOff\(\).*last statement.*help\("handoff"\)/,
  );
});

test("MCP plugin failures never infer that a command had no effects from its code", (t) => {
  const retry = "Run it again.";
  assert.match(
    new PluginError("INVALID_ARGS", "bad").nextStep,
    /call the plugin again/,
  );
  assert.equal(
    new PluginError("TIMEOUT", "late", { nextStep: retry }).nextStep,
    retry,
  );
  enable(t);
  for (const code of PLUGIN_ERROR_CODES) {
    const reported = attributePluginError(
      { code, message: "after changes" },
      "demo/edit",
    );
    const overridden = new PluginError(code, "after changes", {
      nextStep: retry,
    });
    for (const error of [reported, overridden]) {
      assert.equal(error.code, code);
      assert.doesNotMatch(error.nextStep, /retry|again|fall back|did not run/i);
      assert.match(error.nextStep, /already happened|may have taken effect/);
    }
  }
});
