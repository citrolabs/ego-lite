import assert from "node:assert/strict";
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
  roundArtifacts,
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
  assert.deepEqual(roundArtifacts(), []);
  assert.deepEqual(
    roundFileSaves().map((s) => [s.stage, s.saved, s.sha256]),
    [
      ["response_received", false, undefined],
      ["captured", false, undefined],
    ],
  );
});

test("an unavailable write budget leaves existing uploads readable", async (t) => {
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
    { code: "FILE_SAVE_UNCONFIRMED" },
  );
  assert.equal(unlink.mock.callCount(), 0);
  assert.equal(fs.readFileSync(replaced, "utf8"), "unrelated");
  assert.equal(fs.readFileSync(replaced + "-moved", "utf8"), "second");
  assert.deepEqual(
    roundArtifacts().map((a) => a.name),
    ["first"],
  );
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
  assert.deepEqual(roundArtifacts(), []);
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
    assert.deepEqual(roundArtifacts(), []);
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
  const manifest = roundArtifacts();
  assert.equal(manifest.length, 2);
  assert.equal(fs.existsSync(pending.path), true);
  await discardPrivateCaptures(Date.now() + 1000, manifest);
  assert.deepEqual(fs.readdirSync(files.screenshot_dir), [
    basename(first.path),
  ]);
  assert.equal(fs.readFileSync(explicit, "utf8"), "explicit");
  assert.equal(fs.readFileSync(external, "utf8"), "external");
  const facts = roundFileSaves();
  assert.equal(facts.length, 3);
  for (const item of manifest) {
    const saved = facts.find((s) => s.name === item.name);
    assert.equal(saved.sha256, item.sha256);
    assert.equal(saved.size_bytes, item.size_bytes);
  }
  assert.equal(facts[2].target, "external");
  assert.equal(facts[2].sha256, undefined);
  assert.equal(facts[2].size_bytes, undefined);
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
  await discardPrivateCaptures(Date.now() + 1000, []);
  assert.equal(fs.readFileSync(capture.path, "utf8"), "private");
  assert.equal(fs.readFileSync(capture.path + ".original", "utf8"), "private");
});
