import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { PageLedgerStore } from "../dist/src/page-ledger.js";
import {
  createTaskSpaceHandle,
  initializeTaskSpaceHandle,
} from "../dist/src/page-model.js";
import { formatRoundStatus } from "../dist/src/round-status.js";
import {
  clearMcpFinishedWithKept,
  isMcpFinishedWithKept,
  sessionTurn,
  stopTurn,
} from "../dist/src/session-turn.js";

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
    assert.match(
      help("task.handOff"),
      /do not poll js_repl\(\{ session \}\).*takeOverTaskSpace\(nameOrId\)/,
    );
    const handoffTopic = help("handoff");
    assert.doesNotMatch(
      handoffTopic,
      /I'm done|Repeat while waiting_for_user/i,
    );
    assert.match(
      handoffTopic,
      /end your turn — do not poll js_repl\(\{ session \}\)/,
    );
    assert.match(handoffTopic, /takeOverTaskSpace\(nameOrId\)/);
    assert.match(handoffTopic, /task\.userPage\(\)/);
    const pagesTopic = help("pages");
    assert.match(pagesTopic, /createTaskSpace\(\) already opens Page "p1"/);
    assert.match(pagesTopic, /task\.page\("p1"\)/);
    assert.match(pagesTopic, /at most 8 open Pages/);
    assert.match(pagesTopic, /finish\(\{ keep: \[\] \}\)/);
    assert.doesNotMatch(pagesTopic, /keep: "all"/);
    const recoveryTopic = help("recovery");
    assert.match(
      recoveryTopic,
      /TASK_ENDED invalidates prior authorization.*stop immediately/,
    );
    assert.match(
      recoveryTopic,
      /takeOverTaskSpace\(nameOrId\) instead of opening a duplicate/,
    );
    const fileTopic = help("file");
    assert.match(fileTopic, /EGO_DEVICE_DIR/);
    assert.match(fileTopic, /node:fs\/promises/);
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

function withMcpFinishedSpace(descriptor, tabs, run) {
  const rootDir = mkdtempSync(join(tmpdir(), "ego-mcp-kept-"));
  const ledger = new PageLedgerStore({ rootDir });
  const space = { ...descriptor };
  const currentTabs = tabs.map((tab) => ({ ...tab }));
  const services = {
    ledger,
    gate: {
      withSpace: (_spaceId, work) => work(),
      withPage: (_spaceId, _targetId, work) => work({ sessionId: "s1" }),
    },
    async listTabs() {
      return currentTabs.map((tab) => ({ ...tab }));
    },
    async completeTaskSpace() {
      space.ownership = "user";
    },
    async closeTaskSpace() {
      space.ownership = "closed";
      currentTabs.length = 0;
    },
    async cdp(method, params) {
      if (method === "Target.closeTarget") {
        const index = currentTabs.findIndex(
          (tab) => tab.targetId === params.targetId,
        );
        if (index >= 0) currentTabs.splice(index, 1);
        return { success: true };
      }
      return {};
    },
    invalidateSession() {},
  };
  return Promise.resolve()
    .then(() => run({ space, services, currentTabs }))
    .finally(() => {
      clearMcpFinishedWithKept(descriptor.id);
      rmSync(rootDir, { recursive: true, force: true });
    });
}

test("MCP distinguishes session-finished-with-kept spaces from user-created and stopped spaces", async () => {
  await withMcpFinishedSpace(
    { id: 7, name: "Form", ownership: "agent", createdBy: "agent" },
    [
      {
        targetId: "t1",
        url: "https://example.test/form",
        title: "Form",
        active: true,
      },
    ],
    async ({ space, services }) => {
      let stalePage;

      // Turn 1: finish keeping p1 -> records keptHint + session kept-space tracking.
      await inMcp([space], async () => {
        const task = createTaskSpaceHandle(space, services);
        await initializeTaskSpaceHandle(task, { created: true });
        stalePage = task.page("p1");
        const receipt = await task.finish({ keep: ["p1"] });
        assert.equal(receipt.closedSpace, false);
        assert.deepEqual(receipt.keptManagedLabels, ["p1"]);
        assert.equal(isMcpFinishedWithKept(7), true);
        assert.equal(
          formatRoundStatus([]).line,
          '[7 "Form" finished: p1 "Form" | kept p1 for the user; when the user is done with it (including implicit closure like deciding, buying offline, or cancelling), call takeOverTaskSpace(7) and finish({ keep: [] })]\n',
        );

        // Immediately reusing the stale Page in the same round must tell the agent
        // to wait for a later round instead of recommending a forbidden same-round claim.
        await assert.rejects(stalePage.url(), (error) => {
          assert.match(
            error.message,
            /Do not use Pages after task\.finish\(\) in the same round; in a later round, re-open the workspace with await takeOverTaskSpace\(7\)/,
          );
          return true;
        });
      });

      // Turn 2: fresh turn -> useTaskSpace(7), createTaskSpace("Form"), and stale page handle
      // all guide the agent to takeOverTaskSpace(7) without scaring it into duplicate spaces.
      await inMcp([space], async () => {
        await assert.rejects(useTaskSpace(7), (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_INACTIVE");
          assert.match(
            error.message,
            /Workspace 7 was finished earlier with kept Pages/,
          );
          assert.match(error.message, /call takeOverTaskSpace\(7\)/);
          assert.match(error.message, /do not open a duplicate workspace/);
          assert.match(
            error.message,
            /Questions about progress or results alone do not need the browser/,
          );
          assert.doesNotMatch(error.message, /belongs to the user/);
          return true;
        });

        await assert.rejects(createTaskSpace("Form"), (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_NAME_IN_USE");
          assert.match(error.message, /was finished earlier with kept Pages/);
          assert.match(error.message, /takeOverTaskSpace\(7\)/);
          assert.match(error.message, /progress or results/);
          return true;
        });

        await assert.rejects(stalePage.url(), (error) => {
          assert.match(
            error.message,
            /This Page belongs to a finished task \(workspace 7\)\. Re-open the workspace with await takeOverTaskSpace\(7\) and get a fresh Page handle \(do not open a duplicate workspace\)\./,
          );
          return true;
        });
      });

      // Turn 3: re-acquiring via takeOverTaskSpace(7) clears kept tracking; using the stale
      // Turn-1 page handle now points to the active task, and a subsequent Stop reverts to
      // strict user/stopped protection on the next turn.
      await inMcp([space], async (calls) => {
        globalThis.ego.claimTaskSpace = (id) => {
          calls.push(["claim", id]);
          space.ownership = "agent";
          return { id, name: space.name };
        };
        const reclaimed = await takeOverTaskSpace(7);
        assert.equal(reclaimed.spaceId, 7);
        assert.equal(isMcpFinishedWithKept(7), false);

        await assert.rejects(stalePage.url(), (error) => {
          assert.match(
            error.message,
            /This Page belongs to a finished task \(workspace 7\)\. Get a fresh Page handle from your active task/,
          );
          assert.match(error.message, /task\.page\("p1"\)/);
          return true;
        });

        // Simulate mid-turn Stop by the user after takeover.
        space.ownership = "user";
        await assert.rejects(useTaskSpace(7), inactiveTask);
        // After Stop aborted the turn, using the stale Page must surface the abort
        // rather than describing the stopped workspace as active.
        await assert.rejects(stalePage.url(), inactiveTask);
      });

      // Turn 4: after Stop, space 7 is no longer treated as finished-with-kept.
      await inMcp([space], async () => {
        await assert.rejects(useTaskSpace(7), (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_INACTIVE");
          assert.match(
            error.message,
            /This workspace belongs to the user \(or was stopped earlier\)/,
          );
          assert.match(error.message, /never open a duplicate workspace/);
          assert.match(
            error.message,
            /After Stop, wait for fresh authorization/,
          );
          return true;
        });
      });
    },
  );
});

test("MCP never treats user-created or closed spaces as finished-with-kept", async () => {
  // User-created space finished with kept page keeps strict user-owned guidance.
  await withMcpFinishedSpace(
    { id: 11, name: "UserWork", ownership: "agent", createdBy: "user" },
    [
      {
        targetId: "t11",
        url: "https://example.test/user",
        title: "User",
        active: true,
      },
    ],
    async ({ space, services }) => {
      let stalePage;
      await inMcp([space], async () => {
        const task = createTaskSpaceHandle(space, services);
        await initializeTaskSpaceHandle(task, { created: true });
        stalePage = task.page("p1");
        await task.finish({ keep: ["p1"] });
        assert.equal(isMcpFinishedWithKept(11), false);
        assert.equal(
          formatRoundStatus([]).line,
          '[11 "UserWork" finished: p1 "User"]\n',
        );
      });

      await inMcp([space], async () => {
        await assert.rejects(useTaskSpace(11), (error) => {
          assert.equal(error.error_code, "EGO_TASK_SPACE_INACTIVE");
          assert.match(
            error.message,
            /This workspace belongs to the user \(or was stopped earlier\)/,
          );
          return true;
        });
        await assert.rejects(stalePage.url(), (error) => {
          assert.match(
            error.message,
            /This Page belongs to a finished task \(workspace 11\)\. Only if the user explicitly asks to continue here, re-open the workspace with await takeOverTaskSpace\(11\)/,
          );
          return true;
        });
      });
    },
  );

  // Closed space (finish({ keep: [] })) never suggests takeOverTaskSpace.
  await withMcpFinishedSpace(
    { id: 12, name: "ClosedWork", ownership: "agent", createdBy: "agent" },
    [
      {
        targetId: "t12",
        url: "https://example.test/closed",
        title: "Closed",
        active: true,
      },
    ],
    async ({ space, services }) => {
      let stalePage;
      await inMcp([space], async () => {
        const task = createTaskSpaceHandle(space, services);
        await initializeTaskSpaceHandle(task, { created: true });
        stalePage = task.page("p1");
        const receipt = await task.finish({ keep: [] });
        assert.equal(receipt.closedSpace, true);
        assert.equal(isMcpFinishedWithKept(12), false);
      });

      await inMcp([], async () => {
        await assert.rejects(stalePage.url(), (error) => {
          assert.equal(
            error.message,
            "This Page belongs to a finished task. Get fresh authorization before starting a new task.",
          );
          return true;
        });
      });
    },
  );

  // External closure observed via listTaskSpaces prunes finished-with-kept state.
  await withMcpFinishedSpace(
    { id: 13, name: "PrunedWork", ownership: "agent", createdBy: "agent" },
    [
      {
        targetId: "t13",
        url: "https://example.test/pruned",
        title: "Pruned",
        active: true,
      },
    ],
    async ({ space, services }) => {
      await inMcp([space], async () => {
        const task = createTaskSpaceHandle(space, services);
        await initializeTaskSpaceHandle(task, { created: true });
        await task.finish({ keep: ["p1"] });
        assert.equal(isMcpFinishedWithKept(13), true);
      });

      await inMcp([], async () => {
        await listTaskSpaces();
        assert.equal(isMcpFinishedWithKept(13), false);
      });
    },
  );
});

test("listTaskSpaces exposes a non-enumerable spaceId alias without changing serialization", async () => {
  const frozenSpace = Object.freeze({
    id: 26,
    name: "Vault",
    ownership: "agent",
  });
  const zeroSpace = Object.freeze({
    id: 0,
    name: "",
    ownership: "user",
  });
  const customSpace = Object.freeze({
    id: 9,
    name: "Custom",
    ownership: "agent",
    spaceId: 99,
  });

  await inMcp([frozenSpace, zeroSpace, customSpace], async () => {
    const spaces = await listTaskSpaces();
    assert.equal(spaces.length, 3);
    assert.equal(spaces[0].spaceId, spaces[0].id);
    assert.equal(spaces[0].spaceId, 26);
    assert.equal(spaces.find((s) => s.spaceId === 26)?.name, "Vault");
    assert.equal(Object.keys(spaces[0]).includes("spaceId"), false);
    assert.equal(
      JSON.stringify(spaces[0]),
      JSON.stringify({
        id: 26,
        name: "Vault",
        ownership: "agent",
        taskId: "Vault",
      }),
    );
    assert.deepEqual(spaces[0], {
      id: 26,
      name: "Vault",
      ownership: "agent",
      taskId: "Vault",
    });

    assert.equal(spaces[1].spaceId, 0);
    assert.equal(Object.keys(spaces[1]).includes("spaceId"), false);

    // Pre-existing spaceId property on the source entry is preserved.
    assert.equal(spaces[2].spaceId, 99);
    assert.equal(Object.keys(spaces[2]).includes("spaceId"), true);
  });
});

test("MCP EGO_TASK_SPACE_NOT_FOUND distinguishes mid-turn loss from a closed prior-turn workspace", async () => {
  await inMcp([{ id: 9, name: "Other", ownership: "agent" }], async () => {
    for (const open of [useTaskSpace, takeOverTaskSpace]) {
      await assert.rejects(open(7), (error) => {
        assert.equal(error.error_code, "EGO_TASK_SPACE_NOT_FOUND");
        assert.match(error.message, /Open Agent task spaces: "Other"/);
        assert.match(
          error.message,
          /If the space disappeared mid-turn while you were actively operating it or its identity is uncertain, stop and ask the user\./,
        );
        assert.match(
          error.message,
          /Check listTaskSpaces\(\) first\. If a workspace from an earlier turn was already closed \(not in listTaskSpaces\(\)\), there is nothing left to close — for a new follow-up request, call createTaskSpace\(name\); otherwise do not switch to an unrelated existing workspace automatically\./,
        );
        assert.doesNotMatch(
          error.message,
          /Do not switch targets or create another workspace automatically/,
        );
        return true;
      });
    }
  });
});
