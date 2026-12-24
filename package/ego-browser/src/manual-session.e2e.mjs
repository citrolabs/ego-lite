// macOS opt-in regression. From package/ego-browser, build, then run
// node src/manual-session.e2e.mjs /path/to/ego.app [--suite]
// --suite also runs the real-browser helpers against this isolated instance.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  accessSync,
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

function execute(code, session, expectedExit = 0) {
  assert.equal(browser.exitCode, null);
  const flags = session ? ["--session", session, "--timeout-ms=15000"] : [];
  const result = spawnSync(cli, [...args, ...flags], {
    env,
    cwd,
    input: code,
    encoding: "utf8",
    timeout: 25000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedExit, result.stderr);
  return result.stdout.trim();
}

function checkCliAndSession() {
  // Before creating any task, check the native service is our child.
  assert.equal(
    execute('console.log(process.ppid+" "+process.env.HOME)'),
    browser.pid + " " + home,
  );
  assert.equal(
    execute('console.log(typeof egoRepl);cliLog(await Promise.resolve("CLI"))'),
    "undefined\nCLI",
  );
  const help = execute(
    'const text = help("page.screenshot");console.log("returns:"+typeof text)',
  );
  assert.match(help, /await page.screenshot/);
  assert.match(help, /returns:string/);
  assert.doesNotMatch(help, /emit\?|\[ego-mcp-v1\]/);
  execute('throw new Error("cli-error")', undefined, 1);
  console.log("CLI passed");
  const session = "manual-" + randomUUID();
  const run = (code, exit) => execute(code, session, exit);
  assert.equal(run("const answer = 41; answer"), "41");
  assert.equal(run("await Promise.resolve(answer+1)"), "42");
  assert.equal(
    run('typeof egoRepl + " / " + typeof createTaskSpace'),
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
      transcript.includes("repl> 'value'") &&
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
        "typeof egoRepl",
        'typeof help("page.screenshot")',
        'help("page.screenshot").includes("emit?")',
        'throw new Error("repl-error")',
        "label",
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
  assert.match(transcript, /Uncaught Error: repl-error\s+repl> 'value'/);
  assert.doesNotMatch(transcript, /\[ego-mcp-v1\]/);
  console.log("Interactive REPL passed");
}

function checkMcpDialog() {
  const session = "dialog-" + randomUUID();
  const generation = { version: 1, generation: randomUUID() };
  const dir = (name) => mkdirSync(join(root, name), { recursive: true });
  const control_dir = dir("control");
  const paths = {
    upload_dir: dir("upload"),
    download_dir: dir("download"),
    screenshot_dir: dir("screenshots"),
  };
  const record = (name) =>
    JSON.parse(readFileSync(join(control_dir, name + ".json"), "utf8"));
  const call = (method, args, code = "") =>
    execute(
      "void __egoMcp." + method + "(" + JSON.stringify(args) + ");\n" + code,
      session,
    );
  call("init", { ...generation, control_dir });
  call("probe", generation);
  let task = null;
  let round = record("probe").round_id;
  function run(code) {
    const out = call(
      "begin",
      { ...generation, ...paths, task, run_id: randomUUID() },
      code,
    );
    const result = record(++round + ".ended");
    assert.equal(
      result.execution.status,
      "completed",
      JSON.stringify(result.error),
    );
    assert.match(out, /^\[ego-mcp-v1\]/);
    task = result.task;
    return out;
  }
  run('const task=await egoRepl.task();const page=task.page("p1");');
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
  checkMcpDialog();
  if (process.argv.includes("--suite")) await checkSuite();
} finally {
  if (browser.exitCode === null && !browser.signalCode) browser.kill("SIGTERM");
  const force = setTimeout(() => browser.kill("SIGKILL"), 10000);
  await exited;
  clearTimeout(force);
  rmSync(root, { recursive: true, force: true });
}
