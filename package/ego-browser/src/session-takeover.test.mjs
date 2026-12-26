import assert from "node:assert/strict";
import test from "node:test";

import { resolveEgoError } from "../dist/src/ego-errors.js";
import {
  claimTaskSpace,
  createTaskSpace,
  helperContext,
  listTaskSpaces,
  takeOverTaskSpace,
  useTaskSpace,
} from "../dist/src/helpers.js";
import { resetSink } from "../dist/src/output-sink.js";
import { sessionTurn, stopTurn } from "../dist/src/session-turn.js";

function inMcp(taskSpaces, run) {
  resetSink();
  const calls = [];
  globalThis.ego = {
    listTaskSpaces() {
      calls.push(["list"]);
      return { taskSpaces };
    },
    claimTaskSpace(...args) {
      calls.push(["claim", ...args]);
      const { id, name } = taskSpaces.find((space) => space.id === args[0]);
      return { id, name };
    },
    takeOverTaskSpace(...args) {
      calls.push(["resume", ...args]);
    },
    useTaskSpace() {},
    listTabs: () => ({ tabs: [] }),
  };
  const turn = Object.assign(new AbortController(), {
    mcpRequestId: "a".repeat(32),
  });
  return sessionTurn.run(turn, () => run(calls));
}

for (const [ownership, actions] of [
  ["user", [["claim", 7]]],
  ["agentDelegatedToUser", [["resume", 7]]],
  ["agent", []],
]) {
  test(`MCP takeover resolves ${ownership} once and targets its id`, async () => {
    await inMcp([{ id: 7, name: "Form", ownership }], async (calls) => {
      const task = await takeOverTaskSpace("Form");
      assert.equal(task.spaceId, 7);
      assert.equal(task.ownership, "agent");
      assert.equal(typeof task.pages, "function");
      assert.deepEqual(calls, [["list"], ...actions]);
    });
  });
}

function inactiveTask(error) {
  assert.equal(error.error_code, "EGO_TASK_SPACE_INACTIVE");
  assert.match(
    error.message,
    /This task has ended.*Do not retry.*fresh, explicit user authorization/,
  );
  assert.doesNotMatch(error.message, /(?:takeOver|claim)TaskSpace\(/);
  return true;
}

test("Stop during resume never turns the request into a new claim", async () => {
  const space = { id: 7, name: "Form", ownership: "agentDelegatedToUser" };
  await inMcp([space], async (calls) => {
    globalThis.ego.takeOverTaskSpace = (id) => {
      calls.push(["resume", id]);
      space.ownership = "user";
      return { error: "Stopped", error_code: "EGO_TASK_SPACE_INACTIVE" };
    };
    await assert.rejects(takeOverTaskSpace(7), inactiveTask);
    assert.deepEqual(calls, [["list"], ["resume", 7]]);
    await assert.rejects(takeOverTaskSpace(7), inactiveTask);
    assert.equal(
      calls.some(([op]) => op === "claim"),
      false,
    );
  });
});

test("a Stop observed between listing and takeover requires a fresh turn", async () => {
  const space = { id: 7, name: "Form", ownership: "agentDelegatedToUser" };
  await inMcp([space], async (calls) => {
    await listTaskSpaces();
    space.ownership = "user";
    await assert.rejects(useTaskSpace("Form"), inactiveTask);
    await assert.rejects(takeOverTaskSpace("Form"), inactiveTask);
    assert.deepEqual(calls, [["list"], ["list"]]);
  });
  await inMcp([space], async (calls) => {
    await takeOverTaskSpace("Form");
    assert.deepEqual(calls, [["list"], ["claim", 7]]);
  });
});

test("an interrupted turn cannot take control back even from a late callback", async () => {
  await inMcp([{ id: 7, ownership: "agentDelegatedToUser" }], async (calls) => {
    const late = Promise.resolve().then(() => takeOverTaskSpace(7));
    stopTurn();
    await assert.rejects(late, {
      error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
    });
    assert.deepEqual(calls, []);
  });
});

test("a name collision never recommends reusing an ambiguous name", async () => {
  const spaces = [
    { id: 1, name: "Form", ownership: "agent" },
    { id: 2, name: "Form", ownership: "user" },
  ];
  await inMcp(spaces, async () => {
    await assert.rejects(createTaskSpace("Form"), (error) => {
      assert.equal(error.error_code, "EGO_TASK_SPACE_NAME_IN_USE");
      assert.match(error.message, /listTaskSpaces\(\).*numeric id/);
      assert.doesNotMatch(error.message, /(?:use|takeOver)TaskSpace\(/);
      return true;
    });
  });
});

test("MCP requires an unambiguous target with known ownership", async () => {
  const spaces = [
    { id: 7, name: "Form", ownership: "user" },
    { id: 8, name: "Form", ownership: "agent" },
    { id: 9, name: "Unknown" },
  ];
  await inMcp(spaces, async (calls) => {
    await assert.rejects(takeOverTaskSpace());
    await assert.rejects(takeOverTaskSpace("Unknown"));
    for (const open of [useTaskSpace, takeOverTaskSpace]) {
      await assert.rejects(open("Form"), /numeric id/);
      await assert.rejects(open("Missing"), {
        error_code: "EGO_TASK_SPACE_NOT_FOUND",
      });
    }
    assert.ok(calls.every(([op]) => op === "list"));
    assert.equal((await takeOverTaskSpace("7")).spaceId, 7);
    assert.deepEqual(calls.at(-1), ["claim", 7]);
  });
});

test("MCP help and errors recommend only the authorized takeover entry", async () => {
  let output;
  const { help: runHelp } = helperContext(
    {},
    {
      printHelp(text) {
        output = text;
      },
    },
  );
  const help = (...names) => {
    output = undefined;
    runHelp(...names);
    return output;
  };
  const manual = new AbortController();
  const cli = sessionTurn.run(manual, () => help());
  assert.match(cli, /claimTaskSpace\(nameOrId\)/);
  assert.doesNotMatch(
    sessionTurn.run(manual, () => help("task.handOff")),
    /js_repl|waiting_for_user/,
  );
  await inMcp([{ id: 4, name: "Form", ownership: "user" }], async () => {
    const index = help();
    for (const name of [
      "listTaskSpaces",
      "createTaskSpace",
      "useTaskSpace",
      "takeOverTaskSpace",
    ]) {
      assert.ok(index.includes(name));
    }
    assert.doesNotMatch(index, /claimTaskSpace/);
    assert.match(help("listTaskSpaces"), /USER_CONTROL.*spaceId/);
    assert.match(help("useTaskSpace"), /without changing control/);
    assert.match(help("useTaskSpace"), /no active task/);
    assert.match(help("takeOverTaskSpace"), /explicitly/);
    assert.match(help("task.userPage"), /if captured/);
    assert.match(
      help("task.handOff"),
      /separate round.*waiting_for_user.*js_repl\(\{ session \}\)/,
    );
    assert.match(help("task.waitForControl"), /USER_CONTROL.*js_repl/);
    assert.match(help("claimTaskSpace"), /Compatibility only/);
    for (const open of [createTaskSpace, useTaskSpace]) {
      await assert.rejects(open("Form"), (err) => {
        assert.match(err.message, /takeOverTaskSpace\(/);
        assert.doesNotMatch(err.message, /claimTaskSpace/);
        assert.match(err.message, /progress or results/);
        return true;
      });
    }
  });
  assert.equal(
    sessionTurn.run(manual, () => help()),
    cli,
  );
});

test("a permission prompt alone does not authorize takeover", async () => {
  await inMcp([], () => {
    const { message } = resolveEgoError({
      error: "location",
      error_code: "EGO_TASK_SPACE_USER_IN_CONTROL",
    });
    assert.match(message, /location access/);
    assert.match(message, /Return to agent.*explicitly/);
  });
});

test("MCP use keeps control unchanged and explicit claim still works", async () => {
  const space = { id: 0, name: "", ownership: "user" };
  const named = { id: 3, name: "0", ownership: "agent" };
  await inMcp([space, named], async (calls) => {
    assert.equal((await useTaskSpace("0")).spaceId, 3);
    await assert.rejects(useTaskSpace(0), /takeOverTaskSpace\(0\)/);
    assert.deepEqual(calls, [["list"], ["list"]]);
  });
  await inMcp([space], async (calls) => {
    assert.equal((await claimTaskSpace(0)).spaceId, 0);
    assert.deepEqual(calls, [["list"], ["claim", 0]]);
  });
});
