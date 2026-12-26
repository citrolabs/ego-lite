// macOS opt-in regression. From package/ego-browser, build, then run
// node src/manual-session.e2e.mjs /path/to/ego.app [--suite]
// --suite also runs the real-browser helpers against this isolated instance.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  accessSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const app = process.argv[2];
if (process.platform !== "darwin" || !app)
  throw new Error("Run on macOS with an explicit ego.app path.");
const binary = resolve(app, "Contents/MacOS/ego");
const cli = resolve(
  app,
  "Contents/Frameworks/ego Framework.framework/Versions/Current/Helpers/ego-browser",
);
const cwd = fileURLToPath(new URL("../", import.meta.url));
const sdk = join(cwd, "dist/out/index.js");
for (const file of [binary, cli, sdk]) accessSync(file);

const root = mkdtempSync(join(tmpdir(), "ego-cli-compat-"));
const home = join(root, "home");
mkdirSync(home);
const name = "--ego-server-name=sdk-compat-" + randomUUID();
const env = {
  ...process.env,
  HOME: home,
  CFFIXED_USER_HOME: home,
  EGO_BROWSER_STATE_DIR: join(root, "state"),
  EGO_BROWSER_PLUGIN_AUTO_UPDATE: "0",
};
const args = [name, "nodejs", "--sdk-path=" + sdk];
const browser = spawn(
  binary,
  [
    name,
    "--user-data-dir=" + join(root, "profile"),
    "--skip-onboarding",
    "--no-first-run",
    "--no-startup-window",
    "--no-default-browser-check",
    "--disable-component-update",
    "--disable-background-networking",
    "--disable-posthog",
    "--disable-sync",
    "--use-mock-keychain",
    "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1",
    "--enable-features=AllowEgoNodeCdpExtensionTargets,EgoSitePlugins",
  ],
  { cwd, env, stdio: "ignore" },
);
const exited = once(browser, "exit");

function execute(
  code,
  session,
  expectedExit = 0,
  checkError,
  source = "stdin",
) {
  assert.equal(browser.exitCode, null);
  const flags = session ? ["--session", session, "--timeout-ms=15000"] : [];
  if (source === "-e") flags.push("-e", code);
  const result = spawnSync(cli, [...args, ...flags], {
    env,
    cwd,
    input: source === "-e" ? undefined : code,
    encoding: "utf8",
    timeout: 25000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedExit, result.stderr);
  checkError?.(result.stderr);
  return result.stdout.trim();
}

function checkLocatorHint(stderr) {
  assert.match(stderr, /TypeError: page\.locator is not a function\n    at /);
  assert.equal(stderr.match(/page\.locator\(\) is unavailable/g)?.length, 1);
  assert.match(stderr, /page\.snapshot\(\).*page\.click\(ref\)/);
}

function checkCliAndSession() {
  // Before creating any task, check the native service is our child.
  assert.equal(
    execute('console.log(process.ppid+" "+process.env.HOME)'),
    browser.pid + " " + home,
  );
  assert.equal(
    execute(
      'console.log(typeof uploadPath, typeof downloadPath);cliLog(await Promise.resolve("CLI"))',
    ),
    "undefined undefined\nCLI",
  );
  const help = execute(
    'const text = help("page.screenshot");console.log("returns:"+typeof text)',
  );
  assert.match(help, /await page.screenshot/);
  assert.match(help, /returns:string/);
  assert.doesNotMatch(help, /emit\?|\[ego-mcp-v2\]/);
  execute('throw new Error("cli-error")', undefined, 1);
  execute(
    'const task=await createTaskSpace("CLI hint");const page=task.page("p1");await page.locator("button")',
    undefined,
    1,
    checkLocatorHint,
  );
  // Detached rejections in ordinary -e scripts still reach the fatal handler.
  execute(
    'const task=await useTaskSpace("CLI hint");const page=task.page("p1");void Promise.resolve().then(()=>page.locator("button"))',
    undefined,
    1,
    checkLocatorHint,
    "-e",
  );
  execute(
    'const task=await useTaskSpace("CLI hint");await task.finish({keep:[]})',
  );
  for (const source of ["stdin", "-e"]) {
    const output = execute(
      `const task = await createTaskSpace("CLI stop ${source}");
       console.log("private output");
       await task.handOff();
       try { await task.tabs() } catch { throw new Error("private error") }`,
      undefined,
      1,
      (stderr) => {
        assert.equal(
          stderr.match(/takeOverTaskSpace\(name\)/g)?.length,
          1,
          stderr,
        );
        assert.doesNotMatch(stderr, /private/);
      },
      source,
    );
    assert.equal(output, "");
  }
  console.log("CLI passed");
  const session = "manual-" + randomUUID();
  const run = (code, exit) => execute(code, session, exit);
  assert.equal(run("const answer = 41; answer"), "41");
  assert.equal(run("await Promise.resolve(answer+1)"), "42");
  assert.equal(
    run('typeof uploadPath + " / " + typeof createTaskSpace'),
    "undefined / function",
  );
  assert.equal(run('typeof help("page.screenshot")'), "string");
  assert.equal(run('console.log("buffered-log"); "last-value"'), "last-value");
  run('throw new Error("session-error")', 1);
  assert.equal(run("answer + 2"), "43");
  assert.equal(
    run(
      'const task=await createTaskSpace("CLI compatibility");const page=task.page("p1"); (await task.tabs())[0].label',
    ),
    "p1",
  );
  execute('await page.locator("button")', session, 1, checkLocatorHint);
  assert.equal(
    run(
      'await page.goto("data:text/html,%3Ctitle%3Efixture-page%3C/title%3E");await page.title()',
    ),
    "fixture-page",
  );
  const path = join(root, "shot.png");
  assert.equal(
    run(`await page.screenshot({path:${JSON.stringify(path)}})`),
    path,
  );
  assert.equal(readFileSync(path).readUInt32BE(), 0x89504e47);
  assert.equal(run("void (await task.finish({keep:[]}))"), "");
  assert.match(run("process.exit(0)"), /buffered-log/);
  console.log("Manual Session passed");
}

async function checkRepl() {
  // A pipe selects the ordinary stdin path. BSD script gives the CLI a PTY.
  // Node's child stdin is a socket on macOS. BSD script needs a pipe for
  // its own stdin, so feed it through cat and close after the final prompt.
  const terminal = spawn(
    "/bin/sh",
    [
      "-c",
      '/bin/cat | /usr/bin/script -q /dev/null "$@"',
      "ego-repl",
      // Keep the echo of pasted commands out of the actual evaluation output.
      "/bin/sh",
      "-c",
      'stty -echo && exec "$@"',
      "ego-tty",
      cli,
      ...args,
    ],
    {
      cwd,
      env,
      timeout: 20000,
    },
  );
  let transcript = "",
    sent = false;
  terminal.stderr.pipe(process.stderr);
  terminal.stdout.setEncoding("utf8");
  terminal.stdout.on("data", (chunk) => {
    transcript += chunk;
    if (
      sent &&
      transcript.includes("repl> 'checked-stop'") &&
      !terminal.stdin.writableEnded
    )
      terminal.stdin.end();
    if (sent || !transcript.includes("repl> ")) return;
    sent = true;
    terminal.stdin.write(
      [
        "const n=41",
        "n+1",
        ".cell",
        'const label=await Promise.resolve("value")',
        'label+"-"+n',
        ".end",
        ".cell",
        "const skipped=true",
        ".cancel",
        "typeof skipped",
        "typeof downloadPath",
        'typeof help("page.screenshot")',
        'help("page.screenshot").includes("emit?")',
        'const task=await createTaskSpace("REPL fixture")',
        'const page=task.page("p1")',
        // Yield between failures so Node can report each detached rejection.
        'Promise.reject(new Error("x"))',
        "await new Promise(resolve => setImmediate(resolve))",
        'label+"-"+(n+2)',
        'void page.goto("")',
        "await new Promise(resolve => setImmediate(resolve))",
        'label+"-"+(n+3)',
        'await Promise.reject(new Error("repl-await"))',
        'label+"-"+(n+4)',
        'await Promise.reject(new Error("caught")).catch(error => error.message)',
        "void (await task.finish({keep:[]}))",
        // A detached failure may refresh the prompt during a different await.
        // Queue input immediately. A later expression must observe the write.
        "let proof=0",
        'void new Promise((_,reject)=>setTimeout(()=>reject(new Error("same")),20)); await new Promise(resolve=>setTimeout(()=>resolve(proof=731),120))',
        "proof+1000",
        'void new Promise((_,reject)=>setTimeout(()=>reject(new Error("prior")),50))',
        "await new Promise(resolve=>setTimeout(()=>resolve(proof=732),160))",
        "proof+1000",
        ".cell",
        'void new Promise((_,reject)=>setTimeout(()=>reject(new Error("cell")),20))',
        "await new Promise(resolve=>setTimeout(()=>resolve(proof=733),120))",
        ".end",
        "proof+1000",
        'void setTimeout(()=>{throw new Error("timer")},20); await new Promise(resolve=>setTimeout(()=>resolve(proof=734),120))',
        "proof+1000",
        "_error.message",
        'throw new Error("repl-error")',
        "label",
        "const seen=[]",
        'void process.once("uncaughtException",e=>seen.push(e.message))',
        'void setTimeout(()=>{ throw Error("routed") },10); await new Promise(resolve=>setTimeout(resolve,80))',
        'seen.join(",")',
        'const broken = e=>{seen.push(e.message); if(seen.length<5) throw new Error("listener-threw")}',
        'void process.on("uncaughtException",broken)',
        'void setTimeout(()=>{ throw Error("sync") },10); await new Promise(resolve=>setTimeout(resolve,80))',
        'void process.off("uncaughtException",broken)',
        'const rejected = async e=>{seen.push(e.message); if(seen.length<5) throw new Error("listener-rejected")}',
        'void process.on("uncaughtException",rejected)',
        'void setTimeout(()=>{ throw Error("async") },10); await new Promise(resolve=>setTimeout(resolve,80))',
        'void process.off("uncaughtException",rejected)',
        'seen.join(",")',
        "egoBrowser.snapshot",
        "await new Promise(resolve=>setImmediate(resolve))",
        'void Promise.reject(Error("private-after-stop"))',
        "await new Promise(resolve=>setImmediate(resolve))",
        '"checked-stop"',
        ".exit",
        "",
      ].join("\n"),
    );
  });
  const [status] = await once(terminal, "close");
  assert.equal(status, 0, transcript);
  assert.match(transcript, /repl> 42\s+repl> 'value-41'/);
  assert.match(
    transcript,
    /repl> 'undefined'\s+repl> 'undefined'\s+repl> 'string'\s+repl> false/,
  );
  // The REPL also inspects the rejected Promise as a value. Count only
  // uncaught diagnostics, and check that subsequent inputs still run.
  const diagnostics = transcript.match(/Uncaught [^\r\n]+/g);
  assert.deepEqual(
    diagnostics.filter((line) => !line.includes("skill-stale")),
    [
      "Uncaught Error: x",
      "Uncaught TypeError: page URL must be a non-empty string",
      "Uncaught Error: repl-await",
      "Uncaught Error: same",
      "Uncaught Error: prior",
      "Uncaught Error: cell",
      "Uncaught Error: timer",
      "Uncaught Error: repl-error",
      "Uncaught Error: listener-threw",
      "Uncaught Error: listener-rejected",
    ],
  );
  assert.match(
    transcript,
    /'value-43'[\s\S]*'value-44'[\s\S]*'value-45'\s+repl> 'caught'/,
  );
  assert.match(
    transcript,
    /731\s+repl> 1731[\s\S]*732\s+repl> 1732[\s\S]*733\s+repl> 1733[\s\S]*734\s+repl> 1734\s+repl> 'timer'/,
  );
  assert.match(transcript, /Uncaught Error: repl-error\s+repl> 'value'/);
  assert.doesNotMatch(transcript, /\[ego-mcp-v2\]/);
  assert.match(
    transcript,
    /repl> 'routed'[\s\S]*'routed,sync,async'[\s\S]*skill-stale[\s\S]*'checked-stop'/,
  );
  assert.equal(transcript.match(/\[ego-browser:skill-stale\]/g)?.length, 1);
  assert.doesNotMatch(transcript, /private-after-stop/);
  console.log("Interactive REPL passed");
}

async function checkMcpDialog() {
  const session = "dialog-" + randomUUID();
  const generation = { version: 2, generation: randomUUID() };
  const dir = (name) => mkdirSync(join(root, name), { recursive: true });
  const control_dir = dir("control");
  const paths = {
    upload_dir: dir("upload"),
    download_dir: dir("download"),
    screenshot_dir: dir("screenshots"),
  };
  const record = (name) =>
    JSON.parse(readFileSync(join(control_dir, name + ".json"), "utf8"));
  const call = (
    method,
    args,
    code = "",
    checkError,
    expectedExit = checkError ? 1 : 0,
  ) =>
    execute(
      "void __egoMcp." + method + "(" + JSON.stringify(args) + ");\n" + code,
      session,
      expectedExit,
      checkError,
    );
  call("init", { ...generation, control_dir });
  call("probe", generation);
  let task = null;
  const file_limits = {
    max_artifacts: 128,
    capture_files_left: 384,
    capture_bytes_left: 1024 ** 3,
    max_file_bytes: 1024 ** 3,
    max_space_bytes: 1024 ** 3,
    max_space_files: 512,
    used_bytes: 0,
    used_files: 0,
  };
  const directory_ids = Object.values(paths).map((path) => {
    const { dev, ino } = lstatSync(path, { bigint: true });
    return [String(dev), String(ino)];
  });
  const begin = (verification = false) => ({
    ...generation,
    ...paths,
    task,
    run_id: randomUUID(),
    ...(verification ? {} : { directory_ids, file_limits }),
  });
  let round = record("probe").round_id;
  function run(
    code,
    status = "completed",
    control,
    checkStderr,
    verification = false,
  ) {
    const out = call("begin", begin(verification), code, checkStderr, 0);
    const result = record(++round + ".ended");
    assert.equal(result.execution.status, status, JSON.stringify(result.error));
    assert.deepEqual(result.control, control);
    if (result.task?.state === "user_control") {
      assert.equal(out, "[ego-mcp-v2]");
      assert.deepEqual(result.pages, []);
      assert.deepEqual(result.file_saves, []);
      if (status === "completed") assert.equal(result.error, null);
    }
    assert.match(out, /^\[ego-mcp-v2\]/);
    task = result.task;
    return out;
  }
  const stale = { ...begin(), directory_ids: [] };
  call("begin", stale, 'throw Error("should not run")', (stderr) =>
    assert.match(stderr, /managed directories could not be verified/),
  );
  const refused = record(++round + ".ended");
  assert.equal(refused.run_id, stale.run_id);
  assert.equal(refused.execution.entered, false);
  assert.equal(refused.error.code, "EGO_MCP_FILE_UNAVAILABLE");

  const verifyReturn = (ms) =>
    run(
      `void (await globalThis.__egoMcp.verifyTask(${ms}))`,
      "completed",
      { kind: "returned" },
      undefined,
      true,
    );
  run(
    'const task=await createTaskSpace("MCP dialogs");const page=await task.newPage();',
  );
  assert.match(
    run(
      'console.log(typeof uploadPath("in.txt"), typeof downloadPath("out.png"))',
    ),
    /string string/,
  );
  call("begin", begin(), 'await page.locator("button")', checkLocatorHint);
  const failed = record(++round + ".ended");
  assert.equal(failed.execution.status, "failed");
  assert.equal(failed.error.message, "page.locator is not a function");
  task = failed.task;
  for (const [event, action, expected] of [
    ["click", "acceptDialog", "yes"],
    ["mousedown", "dismissDialog", "no"],
  ]) {
    const html = `<button style="position:fixed;inset:0" on${event}="document.title=confirm('Proceed?')?'yes':'no'">Test</button>`;
    const url = "data:text/html," + encodeURIComponent(html);
    run(`await page.goto(${JSON.stringify(url)});`);
    assert.match(
      run("console.log(JSON.stringify(await page.mouse.click(20,20)))"),
      /Proceed/,
    );
    assert.match(
      run(`await page.${action}();console.log(await page.title())`),
      new RegExp(expected),
    );
  }
  run(
    'await page.screenshot(); console.log("private"); await task.handOff();',
    "completed",
    { kind: "handed_off" },
  );
  assert.equal(task.state, "user_control");
  run('try { await task.tabs() } catch {} console.log("private")', "stopped", {
    kind: "user_control",
  });
  // An independent CLI fixture drives the isolated test window's ownership.
  // The SDK session can only observe this transition, never request it.
  execute(`await ego.takeOverTaskSpace(${task.id})`);
  verifyReturn(0);
  assert.equal(task.state, "active");
  execute(`await ego.handOffTaskSpace(${task.id})`);
  run('console.log("private")', "stopped", { kind: "user_control" });
  execute(`await ego.takeOverTaskSpace(${task.id})`);
  verifyReturn(0);
  assert.equal(task.state, "active");
  // A second isolated CLI acts as the user while the original call waits.
  const fixture = spawn(
    cli,
    [
      ...args,
      "-e",
      `
    const deadline = Date.now() + 8000;
    while (true) {
      const { taskSpaces } = await ego.listTaskSpaces();
      if (taskSpaces.some(s => s.id === ${task.id} && s.ownership === "agentDelegatedToUser")) break;
      if (Date.now() >= deadline) throw new Error("No handoff to return");
      await new Promise(r => setTimeout(r,25));
    }
    await ego.takeOverTaskSpace(${task.id});
  `,
    ],
    { cwd, env, stdio: "ignore", timeout: 12000 },
  );
  const fixtureExit = once(fixture, "exit");
  const output = run(
    `
    process.stdout.write("before ");
    process.stderr.write("before ");
    console.log("before-sdk");
    await task.handOff();
    process.stdout.write("private");
    process.stderr.write("private");
    console.log("private");
    try { await task.waitForControl({timeout:10000,interval:25}) } catch {}
    try { await page.title() } catch {}
    process.stdout.write("after ");
    process.stderr.write("after");
    console.log("after-sdk");
  `,
    "completed",
    { kind: "handed_off" },
    (stderr) => assert.equal(stderr.trim(), ""),
  );
  assert.equal(output, "[ego-mcp-v2]");
  verifyReturn(10000);
  assert.equal((await fixtureExit)[0], 0);
  assert.match(
    run("console.log((await useTaskSpace()) === task, await page.title())"),
    /true no/,
  );
  console.log("MCP handoff and return passed");
  run("await task.finish({keep:[]})");
  assert.equal(task.state, "finished");
  console.log("MCP dialog recovery passed");
}

async function checkSuite() {
  const wrapper = join(root, "sdk-cli");
  writeFileSync(
    wrapper,
    '#!/bin/sh\nexec "$TEST_EGO_CLI" "$TEST_EGO_NAME" "$@"\n',
    { mode: 0o700 },
  );
  const child = spawn("npm", ["run", "e2e"], {
    cwd,
    stdio: "inherit",
    env: {
      ...env,
      TEST_EGO_CLI: cli,
      TEST_EGO_NAME: name,
      EGO_BROWSER_REUSE_BUILD: "1",
      EGO_BROWSER_REAL_E2E_FORCE: "1",
      EGO_BROWSER_REAL_E2E_CLI: wrapper,
    },
  });
  const [status] = await once(child, "exit");
  assert.equal(status, 0);
}

try {
  await delay(1000);
  checkCliAndSession();
  await checkRepl();
  await checkMcpDialog();
  if (process.argv.includes("--suite")) await checkSuite();
} finally {
  if (browser.exitCode === null && !browser.signalCode) browser.kill("SIGTERM");
  const force = setTimeout(() => browser.kill("SIGKILL"), 10000);
  await exited;
  clearTimeout(force);
  rmSync(root, { recursive: true, force: true });
}
