import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
  normalizeFilePaths,
  setFilesOnBackendNode,
} from "../dist/src/driver/page-input.js";

import {
  closeRoundWrites,
  discardPrivateCaptures,
  mcpFileHelpers,
  prepareFetchSave,
  reserveScreenshot,
  resetRoundFiles,
  roundFileSaves,
  saveDownload,
} from "../dist/src/mcp-artifacts.js";
import {
  enterMcpRound,
  leaveMcpRound,
  setMcpMode,
} from "../dist/src/mcp-context.js";

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "ego-managed-files-"));
  const dirs = ["uploads", "downloads", "screenshots"].map((name) => {
    const path = join(root, name);
    fs.mkdirSync(path);
    return path;
  });
  const [upload_dir, download_dir, screenshot_dir] = dirs;
  const files = {
    run_id: "r_test",
    upload_dir,
    download_dir,
    screenshot_dir,
    directory_ids: dirs.map((path) => {
      const { dev, ino } = fs.lstatSync(path, { bigint: true });
      return [String(dev), String(ino)];
    }),
    file_limits: {
      max_artifacts: 32,
      max_space_bytes: 1024,
      max_file_bytes: 1024,
      max_space_files: 32,
      used_files: 0,
      used_bytes: 0,
      capture_files_left: 24,
      capture_bytes_left: 768,
    },
  };
  setMcpMode(true);
  enterMcpRound(1);
  resetRoundFiles(files);
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await closeRoundWrites();
    resetRoundFiles();
    leaveMcpRound();
    setMcpMode(false);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return files;
}

function replaceDirectory(path) {
  fs.renameSync(path, path + "-approved");
  fs.mkdirSync(path);
}

test("a host directory identity mismatch blocks a round before script entry", (t) => {
  const files = fixture(t);
  for (const directory_ids of [
    [],
    [["0", "0"], ...files.directory_ids.slice(1)],
    [null, null, null],
  ])
    assert.throws(() => resetRoundFiles({ ...files, directory_ids }), {
      code: "PATH_ESCAPE_BLOCKED",
    });
  replaceDirectory(files.download_dir);
  assert.throws(() => resetRoundFiles(files), { code: "PATH_ESCAPE_BLOCKED" });
});

test("fetch and screenshot response bytes never enter a substituted directory", async (t) => {
  const files = fixture(t);
  const target = join(files.download_dir, "order");
  const request = prepareFetchSave(target);
  request.start();
  const capture = reserveScreenshot("p1", undefined);
  replaceDirectory(files.download_dir);
  replaceDirectory(files.screenshot_dir);
  await assert.rejects(
    saveDownload(target, Buffer.from("reply"), request.response()),
    { code: "PATH_ESCAPE_BLOCKED", message: /Do not repeat/ },
  );
  await assert.rejects(capture.record(Buffer.from("private")), {
    code: "PATH_ESCAPE_BLOCKED",
  });
  for (const path of [files.download_dir, files.screenshot_dir]) {
    assert.deepEqual(fs.readdirSync(path), []);
    assert.deepEqual(fs.readdirSync(path + "-approved"), []);
  }
  assert.deepEqual(
    roundFileSaves().map((s) => [s.stage, s.saved, s.artifact]),
    [
      ["response_received", false, undefined],
      ["captured", false, undefined],
    ],
  );
});

test("a missing private capture allowance cannot spend the download reserve", (t) => {
  const files = fixture(t);
  delete files.file_limits.capture_files_left;
  delete files.file_limits.capture_bytes_left;
  assert.throws(() => reserveScreenshot("p1", undefined), {
    code: "FILE_SAVE_FAILED",
  });
  assert.deepEqual(fs.readdirSync(files.screenshot_dir), []);
});

test("a full write budget leaves existing uploads readable", async (t) => {
  const files = fixture(t);
  Object.assign(files.file_limits, {
    max_space_files: 0,
    max_space_bytes: 0,
    capture_files_left: 0,
    capture_bytes_left: 0,
  });
  fs.writeFileSync(join(files.upload_dir, "existing"), "readable");
  assert.equal(
    fs.readFileSync(mcpFileHelpers.uploadPath("existing"), "utf8"),
    "readable",
  );
  assert.throws(() => reserveScreenshot("p1", undefined), {
    code: "DEVICE_FILE_QUOTA_EXCEEDED",
  });
  assert.throws(() => prepareFetchSave(mcpFileHelpers.downloadPath("output")), {
    code: "DEVICE_FILE_QUOTA_EXCEEDED",
  });
  assert.deepEqual(fs.readdirSync(files.download_dir), []);
});

test("unmeasurable storage rejects managed writes before dispatch but permits reads and external originals", async (t) => {
  const files = fixture(t);
  Object.assign(files.file_limits, {
    usage_unavailable: true,
    max_space_files: 0,
    max_space_bytes: 0,
    capture_files_left: 0,
    capture_bytes_left: 0,
  });
  const code = "DEVICE_STORAGE_UNAVAILABLE";
  fs.writeFileSync(join(files.upload_dir, "input"), "readable");
  assert.equal(
    fs.readFileSync(mcpFileHelpers.uploadPath("input"), "utf8"),
    "readable",
  );
  const output = mcpFileHelpers.downloadPath("out");
  assert.throws(() => prepareFetchSave(output), { code });
  assert.throws(() => reserveScreenshot("p1", undefined), { code });
  await assert.rejects(saveDownload(output, Buffer.from("bytes")), { code });
  const external = join(files.download_dir, "..", "explicit.png");
  await assert.rejects(
    reserveScreenshot("p1", external).record(Buffer.from("original")),
    { code, saved: true },
  );
  assert.equal(fs.readFileSync(external, "utf8"), "original");
  assert.deepEqual(
    roundFileSaves().map((f) => [f.stage, f.saved, f.code]),
    [
      ["before_request", false, code],
      ["before_capture", false, code],
      ["download_received", false, code],
      ["captured", true, undefined],
      ["captured", false, code],
    ],
  );
  assert.deepEqual(fs.readdirSync(files.download_dir), []);
  assert.deepEqual(fs.readdirSync(files.screenshot_dir), []);
  assert.ok(roundFileSaves().every((fact) => !fact.artifact));
});

test("directory substitution before a fetch fails before dispatch", (t) => {
  const files = fixture(t);
  const fetch = prepareFetchSave(mcpFileHelpers.downloadPath("order"));
  replaceDirectory(files.download_dir);
  assert.throws(() => fetch.start(), { code: "PATH_ESCAPE_BLOCKED" });
  assert.equal(roundFileSaves()[0].stage, "before_request");
  assert.equal(roundFileSaves()[0].code, "PATH_ESCAPE_BLOCKED");
});

test("upload and chooser recheck all managed paths at dispatch and leave external selections alone", async (t) => {
  const files = fixture(t);
  const upload = mcpFileHelpers.uploadPath("selected.txt");
  const external = join(files.upload_dir, "..", "external");
  fs.writeFileSync(upload, "approved");
  const paths = normalizeFilePaths([external, upload], "page.setInputFiles");
  const calls = [];
  const services = {
    async cdp(...args) {
      calls.push(args);
    },
  };
  replaceDirectory(files.upload_dir);
  fs.writeFileSync(upload, "substituted");
  for (const args of [[2], [undefined, "input"]]) {
    await assert.rejects(
      setFilesOnBackendNode(services, "session", paths, ...args),
      { code: "PATH_ESCAPE_BLOCKED" },
    );
  }
  assert.deepEqual(calls, []);
  await setFilesOnBackendNode(services, "session", [external], 2);
  await setFilesOnBackendNode(services, "session", [], 2);
  assert.deepEqual(
    calls.map((call) => call[1].files),
    [[external], []],
  );
});

test("both file selectors require the original managed upload bytes", async (t) => {
  const files = fixture(t);
  const path = mcpFileHelpers.uploadPath("chosen");
  const digest = createHash("sha256").update("first").digest("hex");
  const calls = [];
  const services = {
    async cdp(method, params) {
      calls.push([method, params.files]);
    },
  };
  for (const args of [[2], [undefined, "input"]]) {
    const select = () =>
      setFilesOnBackendNode(services, "session", [path], ...args);
    files.file_limits.upload_versions = [["chosen", 5, digest]];
    await assert.rejects(select(), { code: "FILE_VERSION_UNAVAILABLE" });
    fs.writeFileSync(path, "other");
    await assert.rejects(select(), { code: "FILE_VERSION_UNAVAILABLE" });
    fs.writeFileSync(path, "first");
    await select();
    files.file_limits.upload_versions = [];
    await assert.rejects(select(), { code: "FILE_VERSION_UNAVAILABLE" });
    fs.unlinkSync(path);
  }
  assert.deepEqual(calls, Array(2).fill(["DOM.setFileInputFiles", [path]]));
});

test("an alias to an expired import cannot bypass version checks", async (t) => {
  const files = fixture(t);
  const path = mcpFileHelpers.uploadPath("chosen");
  fs.writeFileSync(path, "other");
  const alias = join(files.upload_dir, "..", "alias");
  const link = join(files.upload_dir, "..", "file-link");
  fs.symlinkSync(files.upload_dir, alias, "dir");
  fs.symlinkSync(path, link);
  const services = {
    cdp() {
      assert.fail("sent an expired import");
    },
  };
  for (const input of [join(alias, "chosen"), link]) {
    await assert.rejects(
      setFilesOnBackendNode(services, "session", [input], 2),
      { code: "PATH_ESCAPE_BLOCKED" },
    );
  }
});

test("a multi-file selection rechecks earlier uploads after reading the last version", async (t) => {
  const files = fixture(t);
  const names = ["first", "last"];
  const paths = names.map((name) => mcpFileHelpers.uploadPath(name));
  files.file_limits.upload_versions = names.map((name, index) => {
    fs.writeFileSync(paths[index], name);
    return [name, name.length, createHash("sha256").update(name).digest("hex")];
  });
  const cdp = t.mock.fn();
  const select = () => setFilesOnBackendNode({ cdp }, "session", paths, 2);
  await select();
  assert.equal(cdp.mock.callCount(), 1);
  const createStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (path, options) => {
    const stream = createStream(path, options);
    if (path === paths[1])
      stream.once("end", () => {
        fs.renameSync(paths[0], paths[0] + ".original");
        fs.writeFileSync(paths[0], "other");
      });
    return stream;
  });
  syncBuiltinESMExports();
  await assert.rejects(select(), { code: "FILE_VERSION_UNAVAILABLE" });
  assert.equal(fs.readFileSync(paths[0], "utf8"), "other");
  assert.equal(cdp.mock.callCount(), 1);
});

test("temporary cleanup protects a displaced name and queues no asynchronous unlink", async (t) => {
  const files = fixture(t);
  const link = fs.promises.link;
  let replaced;
  const unlink = t.mock.method(fs.promises, "unlink", async () => {
    throw new Error("queued deletion");
  });
  t.mock.method(fs.promises, "link", async (temp, path) => {
    await link(temp, path);
    if (basename(path) === "second") {
      replaced = temp;
      fs.renameSync(temp, temp + "-moved");
      fs.writeFileSync(temp, "unrelated");
    }
  });
  syncBuiltinESMExports();
  await saveDownload(
    mcpFileHelpers.downloadPath("first"),
    Buffer.from("first"),
  );
  await assert.rejects(
    saveDownload(mcpFileHelpers.downloadPath("second"), Buffer.from("second")),
    { code: "FILE_SAVE_UNCONFIRMED", saved: null },
  );
  assert.equal(roundFileSaves()[1].cleanup_failed, true);
  assert.equal(roundFileSaves()[1].saved, null);
  assert.equal(unlink.mock.callCount(), 0);
  assert.equal(fs.readFileSync(replaced, "utf8"), "unrelated");
  assert.equal(fs.readFileSync(replaced + "-moved", "utf8"), "second");
  assert.deepEqual(
    roundFileSaves()
      .filter((f) => f.artifact)
      .map((f) => f.name),
    ["first"],
  );
});

test("a directory moved after link leaves the destination unconfirmed even if cleanup also fails", async (t) => {
  const { download_dir } = fixture(t);
  const target = join(download_dir, "order");
  const link = fs.promises.link;
  t.mock.method(fs.promises, "link", async (...args) => {
    await link(...args);
    replaceDirectory(download_dir);
  });
  syncBuiltinESMExports();
  const request = prepareFetchSave(target);
  request.start();
  await assert.rejects(
    saveDownload(target, Buffer.from("reply"), request.response()),
    { code: "FILE_SAVE_UNCONFIRMED", saved: null, message: /Do not repeat/ },
  );
  assert.equal(fs.existsSync(target), false);
  assert.equal(
    fs.readFileSync(join(download_dir + "-approved", "order"), "utf8"),
    "reply",
  );
  assert.deepEqual(roundFileSaves(), [
    {
      operation: "fetch",
      target: "downloads",
      stage: "response_received",
      saved: null,
      code: "FILE_SAVE_UNCONFIRMED",
      name: "order",
      cleanup_failed: true,
    },
  ]);
});

test("a verified single-link destination is recorded separately from uncertain temporary cleanup", async (t) => {
  const files = fixture(t);
  const target = join(files.download_dir, "order");
  const link = fs.promises.link;
  let temp;
  t.mock.method(fs.promises, "link", async (name, path) => {
    await link(name, path);
    temp = name;
    fs.unlinkSync(temp);
    fs.writeFileSync(temp, "unrelated");
  });
  syncBuiltinESMExports();
  await saveDownload(target, Buffer.from("reply"));
  assert.equal(fs.readFileSync(temp, "utf8"), "unrelated");
  assert.equal(fs.readFileSync(target, "utf8"), "reply");
  assert.equal(fs.statSync(target).nlink, 1);
  const [fact] = roundFileSaves();
  assert.equal(fact.cleanup_failed, true);
  assert.equal(fact.saved, true);
  assert.equal(fact.code, undefined);
  assert.equal(fact.name, "order");
  assert.deepEqual(fact.artifact, {
    run_id: files.run_id,
    sha256: createHash("sha256").update("reply").digest("hex"),
    size_bytes: 5,
  });
  assert.throws(() => prepareFetchSave(join(files.download_dir, "next")), {
    code: "FILE_SAVE_FAILED",
  });
});

test("a late link never inserts an explicit save into a later round", async (t) => {
  const files = fixture(t);
  const link = fs.promises.link;
  t.mock.method(fs.promises, "link", async (...args) => {
    await link(...args);
    resetRoundFiles({
      ...files,
      run_id: "r_next",
      file_limits: { ...files.file_limits },
    });
  });
  syncBuiltinESMExports();
  const path = mcpFileHelpers.downloadPath("explicit.png");
  await reserveScreenshot("p1", path).record(Buffer.from("saved"));
  assert.equal(fs.readFileSync(path, "utf8"), "saved");
  assert.deepEqual(roundFileSaves(), []);
});

test("an external alias changed after publication cannot confirm the requested destination", async (t) => {
  const files = fixture(t);
  const dir = join(files.download_dir, "..", "external");
  const alias = dir + "-alias";
  fs.mkdirSync(dir);
  fs.symlinkSync(dir, alias, "junction");
  const link = fs.promises.link;
  t.mock.method(fs.promises, "link", async (...args) => {
    await link(...args);
    fs.unlinkSync(alias);
    fs.mkdirSync(alias);
  });
  syncBuiltinESMExports();
  const out = join(alias, "requested.png");
  await assert.rejects(
    reserveScreenshot("p1", out, false).record(Buffer.from("explicit")),
    {
      code: "FILE_SAVE_UNCONFIRMED",
      saved: null,
    },
  );
  assert.equal(fs.existsSync(out), false);
  assert.equal(fs.readFileSync(join(dir, "requested.png"), "utf8"), "explicit");
  assert.equal(roundFileSaves()[0].artifact, undefined);
  assert.equal(roundFileSaves()[0].saved, null);
  assert.equal(roundFileSaves()[0].cleanup_failed, undefined);
});

test("an external screenshot can use a directory alias outside managed storage", async (t) => {
  const files = fixture(t);
  const dir = join(files.download_dir, "..", "external");
  fs.mkdirSync(dir);
  const alias = dir + "-alias";
  fs.symlinkSync(dir, alias, "junction");
  await reserveScreenshot("p1", join(alias, "requested.png"), false).record(
    Buffer.from("explicit"),
  );
  assert.equal(fs.readFileSync(join(dir, "requested.png"), "utf8"), "explicit");
  assert.deepEqual(roundFileSaves(), [
    {
      operation: "screenshot",
      target: "external",
      stage: "captured",
      saved: true,
    },
  ]);
});

for (const phase of ["open", "publish"]) {
  test(`a directory change at temporary file ${phase} cannot publish a destination`, async (t) => {
    const { download_dir } = fixture(t);
    const target = join(download_dir, "order");
    const open = fs.promises.open;
    t.mock.method(fs.promises, "open", async (...args) => {
      const handle = await open(...args);
      const change = () => {
        replaceDirectory(download_dir);
        fs.writeFileSync(args[0], "unrelated");
      };
      if (phase === "open") change();
      else {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          change();
        };
      }
      return handle;
    });
    syncBuiltinESMExports();
    await assert.rejects(saveDownload(target, Buffer.from("private")), {
      code: "FILE_SAVE_UNCONFIRMED",
      saved: false,
    });
    assert.equal(roundFileSaves()[0].artifact, undefined);
    assert.equal(fs.existsSync(target), false);
    const [temp] = fs.readdirSync(download_dir);
    assert.equal(
      fs.readFileSync(join(download_dir, temp), "utf8"),
      "unrelated",
    );
    assert.equal(
      fs.readFileSync(join(download_dir + "-approved", temp), "utf8"),
      phase === "open" ? "" : "private",
    );
  });
}

test("failed branches collect only unpublished private captures and their receipts", async (t) => {
  const files = fixture(t);
  const first = reserveScreenshot("p1", undefined, false);
  await first.record(Buffer.from("first"));
  const explicit = join(files.download_dir, "keep.png");
  await reserveScreenshot("p1", explicit, false).record(
    Buffer.from("explicit"),
  );
  const external = join(files.download_dir, "..", "external.png");
  await reserveScreenshot("p1", external, false).record(
    Buffer.from("external"),
  );
  const pending = reserveScreenshot("p1", undefined);
  const link = fs.promises.link;
  t.mock.method(fs.promises, "link", async (...args) => {
    void closeRoundWrites();
    await link(...args);
  });
  syncBuiltinESMExports();
  await pending.record(Buffer.from("unpublished"));
  await closeRoundWrites();
  assert.equal(roundFileSaves().at(-1).artifact, undefined);
  assert.equal(fs.existsSync(pending.path), true);
  await discardPrivateCaptures(Date.now() + 1000, false);
  assert.deepEqual(fs.readdirSync(files.screenshot_dir), [
    basename(first.path),
  ]);
  assert.equal(fs.readFileSync(explicit, "utf8"), "explicit");
  assert.equal(fs.readFileSync(external, "utf8"), "external");
  const facts = roundFileSaves();
  assert.equal(facts.length, 3);
  for (const [index, data] of ["first", "explicit"].entries())
    assert.deepEqual(facts[index].artifact, {
      run_id: files.run_id,
      sha256: createHash("sha256").update(data).digest("hex"),
      size_bytes: data.length,
      sequence: index + 1,
      page: "p1",
      emit: false,
    });
  assert.equal(facts[2].target, "external");
  assert.equal(facts[2].artifact, undefined);
});

test("private cleanup protects a same-byte replacement made during the digest read", async (t) => {
  fixture(t);
  const capture = reserveScreenshot("p1", undefined);
  await capture.record(Buffer.from("private"));
  await closeRoundWrites();
  const createStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (path, options) => {
    const stream = createStream(path, options);
    stream.once("end", () => {
      fs.renameSync(path, path + ".original");
      fs.writeFileSync(path, "private");
    });
    return stream;
  });
  syncBuiltinESMExports();
  await discardPrivateCaptures(Date.now() + 1000, true);
  assert.equal(fs.readFileSync(capture.path, "utf8"), "private");
  assert.equal(fs.readFileSync(capture.path + ".original", "utf8"), "private");
});
