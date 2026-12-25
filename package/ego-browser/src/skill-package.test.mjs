import test from "node:test";
import assert from "node:assert/strict";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  guidePlatforms,
  renderGuide,
  selectPlatform,
} from "../scripts/render-guide.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const outDir = fileURLToPath(new URL("../dist/out/", import.meta.url));
const guideSource = fileURLToPath(
  new URL("../skill-body/SKILL.md", import.meta.url),
);

const codeFences = (markdown) => markdown.match(/^```[^\n]*\n[\s\S]*?^```$/gm);
// The bundled guide drops table column padding, so a separator row's dashes
// compare as one `---` per column.
const words = (markdown) =>
  markdown
    .replace(/^\|[-:| ]+\|$/gm, (row) => row.replace(/-{3,}/g, "---"))
    .split(/\s+/)
    .filter(Boolean);

const platformMarker = /^\s*<!--\s*\/?platform\b.*-->\s*$/gm;

test("the bundled usage guide is the unwrapped source guide between version and end markers", async () => {
  const bundled = await readFile(join(outDir, "ego-browser/SKILL.md"), "utf8");
  const source = await readFile(guideSource, "utf8");
  const version = /^version: "([^"]+)"$/m.exec(source)[1];
  const lines = bundled.trimEnd().split("\n");

  assert.deepEqual((await readdir(join(outDir, "ego-browser"))).sort(), [
    "SKILL.linux.md",
    "SKILL.macos.md",
    "SKILL.md",
    "SKILL.windows.md",
  ]);
  assert.equal(
    lines[0],
    `[ego-browser:skill] ego-browser usage guide v${version}`,
  );
  assert.equal(lines.at(-1), `[ego-browser:skill] end of guide v${version}`);
  const body = source
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(platformMarker, "")
    .trim();
  const bundledBody = lines.slice(2, -2).join("\n");
  assert.deepEqual(words(bundledBody), words(body));
  assert.deepEqual(codeFences(bundledBody), codeFences(body));
  assert.ok(bundledBody.split("\n").length < body.split("\n").length);
  assert.ok(!/^ {2,}\S/m.test(bundledBody.replace(/^```[\s\S]*?^```$/gm, "")));
  assert.ok(!/<!--/.test(bundled));
  assert.ok(bundled.length <= 25_000);
});

test("the guide hands login, verification and manual steps back to the user", async () => {
  const guide = await readFile(join(outDir, "ego-browser/SKILL.md"), "utf8");
  const section = /^### When the user must act$[\s\S]*?(?=^### )/m.exec(
    guide,
  )[0];
  const rule = section
    .split("\n\n")
    .find((paragraph) => paragraph.includes("task.handOff()"));
  for (const trigger of [
    /login/i,
    /CAPTCHA/,
    /human verification/i,
    /two-factor authentication/,
    /manual step/i,
  ]) {
    assert.match(rule, trigger);
  }
  // Credentials the user supplied for the task stay usable.
  assert.match(rule, /without credentials from the user/);
});

test("CLI finishing examples each resume the task and call finish only once", async () => {
  const guide = await readFile(join(outDir, "ego-browser/SKILL.md"), "utf8");
  const section = /^### Finishing when done$[\s\S]*?(?=^## )/m.exec(guide)[0];
  assert.match(section, /Choose one example/);
  assert.deepEqual(
    codeFences(section),
    ["[]", '["p2"]'].map((keep) =>
      [
        "```js",
        'const task = await useTaskSpace("trip");',
        `await task.finish({ keep: ${keep} });`,
        "```",
      ].join("\n"),
    ),
  );
  assert.match(guide, /\(user\)` marks a Page of unknown origin/);
  assert.match(
    guide,
    /unknown ownership as user Pages\. Close them only when the user explicitly asks/,
  );
});

test("the clearing-state reference does not clear a sign-in wall away", async () => {
  const reference = await readFile(
    join(repoRoot, "skills/ego-browser/references/clearing-state.md"),
    "utf8",
  );
  assert.doesNotMatch(reference, /^Sign-in wall or /m);
  assert.match(reference, /sign-in wall[^\n]*task\.handOff\(\)/i);
});

test("each platform guide keeps only its own passages", async () => {
  const source = await readFile(guideSource, "utf8");
  const version = /^version: "([^"]+)"$/m.exec(source)[1];
  const all = await readFile(join(outDir, "ego-browser/SKILL.md"), "utf8");
  const sourceBody = source.replace(/^---\n[\s\S]*?\n---\n/, "");
  const guides = {};
  for (const platform of guidePlatforms) {
    const guide = await readFile(
      join(outDir, `ego-browser/SKILL.${platform}.md`),
      "utf8",
    );
    const lines = guide.trimEnd().split("\n");
    assert.equal(
      lines[0],
      `[ego-browser:skill] ego-browser usage guide v${version} (${platform})`,
    );
    assert.equal(lines.at(-1), `[ego-browser:skill] end of guide v${version}`);
    assert.ok(!/<!--/.test(guide));
    assert.ok(guide.length <= 25_000);
    // The platform guide is the source with the other platforms' blocks removed.
    const expected = selectPlatform(sourceBody, platform).trim();
    const bundledBody = lines.slice(2, -2).join("\n");
    assert.deepEqual(words(bundledBody), words(expected));
    assert.deepEqual(codeFences(bundledBody), codeFences(expected));
    assert.ok(words(bundledBody).length <= words(all).length);
    guides[platform] = guide;
  }
  assert.match(guides.windows, /^### Bash, Zsh, Git Bash$/m);
  assert.match(guides.windows, /^### PowerShell$/m);
  assert.match(guides.windows, /^### cmd$/m);
  assert.match(guides.windows, /forward slashes/);
  assert.match(guides.macos, /^ego-browser nodejs <<'EOF'$/m);
  assert.doesNotMatch(
    guides.macos,
    /PowerShell|### cmd|Get-Content|forward slashes/,
  );
  assert.ok(guides.macos.length < guides.windows.length);
  // Linux runs the same shells as macOS, so only the first line differs.
  assert.match(guides.linux, /^ego-browser nodejs <<'EOF'$/m);
  assert.doesNotMatch(
    guides.linux,
    /PowerShell|### cmd|Get-Content|forward slashes/,
  );
  assert.equal(
    guides.linux.split("\n").slice(1).join("\n"),
    guides.macos.split("\n").slice(1).join("\n"),
  );
});

test("renderGuide drops table column padding outside code fences", () => {
  const table =
    "| Form      | Use  |\n| --------- | ---- |\n| `@21`     | Ref  |";
  const source = [
    "---",
    'version: "9.9.9"',
    "---",
    table,
    "",
    "```text",
    table,
    "```",
    "",
  ].join("\n");
  const body = renderGuide(source).trim().split("\n").slice(2, -2).join("\n");
  assert.equal(
    body,
    `| Form | Use |\n| --- | --- |\n| \`@21\` | Ref |\n\n\`\`\`text\n${table}\n\`\`\``,
  );
});

test("renderGuide selects platform blocks and strips the markers", () => {
  const source = [
    "---",
    'version: "9.9.9"',
    "---",
    "Shared start.",
    "<!-- platform: windows -->",
    "Windows only, same paragraph.",
    "<!-- /platform -->",
    "",
    "<!-- platform: macos -->",
    "## macOS heading",
    "<!-- /platform -->",
    "",
    "<!-- platform: macos, windows -->",
    "Both.",
    "<!-- /platform -->",
    "",
    "<!-- platform: macos, linux -->",
    "Unix.",
    "<!-- /platform -->",
    "",
  ].join("\n");
  const body = (platform) =>
    renderGuide(source, { platform })
      .trim()
      .split("\n")
      .slice(2, -2)
      .join("\n");
  assert.equal(
    body("windows"),
    "Shared start. Windows only, same paragraph.\n\nBoth.",
  );
  assert.equal(
    body("macos"),
    "Shared start.\n\n## macOS heading\n\nBoth.\n\nUnix.",
  );
  assert.equal(body("linux"), "Shared start.\n\nUnix.");
  assert.equal(
    body(null),
    "Shared start. Windows only, same paragraph.\n\n## macOS heading\n\nBoth.\n\nUnix.",
  );
  assert.match(
    renderGuide(source, { platform: "macos" }),
    /^\[ego-browser:skill\] ego-browser usage guide v9\.9\.9 \(macos\)\n/,
  );
  assert.match(
    renderGuide(source),
    /^\[ego-browser:skill\] ego-browser usage guide v9\.9\.9\n/,
  );
  assert.throws(
    () => renderGuide(source, { platform: "freebsd" }),
    /unknown guide platform/,
  );
});

test("selectPlatform rejects malformed platform blocks", () => {
  assert.throws(
    () => selectPlatform("<!-- platform: windows -->\nx", "macos"),
    /never closed/,
  );
  assert.throws(
    () => selectPlatform("x\n<!-- /platform -->", "macos"),
    /closed twice/,
  );
  assert.throws(
    () =>
      selectPlatform(
        "<!-- platform: windows -->\n<!-- platform: macos -->\n<!-- /platform -->\n<!-- /platform -->",
        "macos",
      ),
    /do not nest/,
  );
  assert.throws(
    () =>
      selectPlatform("<!-- platform: freebsd -->\n<!-- /platform -->", "macos"),
    /unknown platform "freebsd"/,
  );
});

test("the bundled entry Skill matches the published entry Skill", async () => {
  const entry = join(outDir, "agent-skills/ego-browser");
  assert.deepEqual((await readdir(entry)).sort(), [
    "SKILL.md",
    "agents",
    "assets",
    "references",
    "scripts",
  ]);
  assert.deepEqual((await readdir(join(entry, "references"))).sort(), [
    "clearing-state.md",
    "install-macos.md",
    "install-windows.md",
    "install.md",
    "mcp.md",
  ]);
  assert.equal(
    await readFile(join(entry, "SKILL.md"), "utf8"),
    await readFile(join(repoRoot, "skills/ego-browser/SKILL.md"), "utf8"),
  );
});

test("the entry Skill prefers the active ego-browser server and keeps the local CLI fallback", async () => {
  const entry = await readFile(
    join(repoRoot, "skills/ego-browser/SKILL.md"),
    "utf8",
  );
  assert.match(entry, /^\s+bootstrap: "true"$/m);
  const body = entry.replace(/\s+/g, " ");
  // OpenCode and DeepSeek Harness both read a single plain description line.
  const description = /^description: (.+)$/m.exec(entry)[1];
  assert.ok(description.length <= 1024);
  assert.match(
    description,
    /^Use ego-browser for all browser and web-related tasks,/,
  );
  assert.match(
    description,
    /dogfooding, QA, bug investigation, and app-quality review\./,
  );
  assert.match(
    description,
    /both humans and AI agents.*signed-in websites and personal context.*human-agent collaboration/,
  );
  assert.match(
    description,
    /Also use this skill to install, configure, or troubleshoot ego-browser\.$/,
  );
  assert.match(
    body,
    /Prefer the ego-browser MCP server's `js_repl` tool when available in the current session\. For new local browser tasks, follow the CLI guide if ego-browser MCP is unavailable\./,
  );
  assert.doesNotMatch(body, /node_repl\.js|configured but not loaded/);
  assert.match(body, /another device.*ego-browser MCP.*execute.*devices\.list/);
  assert.match(
    body,
    /original interface.*original `session`.*Do not replay actions/,
  );
  assert.match(
    entry,
    /Run `ego-browser skill` and follow the guide for your installed version/,
  );
  assert.match(entry, /\[ego-browser:skill\] end of guide/);
  assert.match(entry, /references\/install\.md/);
  assert.match(entry, /references\/install-macos\.md/);
  assert.match(entry, /references\/install-windows\.md/);
  assert.match(entry, /references\/mcp\.md/);
  assert.match(entry, /references\/clearing-state\.md/);
});

test("MCP setup verifies the tool separately from the configuration path", async () => {
  const setup = await readFile(
    join(outDir, "agent-skills/ego-browser/references/mcp.md"),
    "utf8",
  );
  const text = setup.replace(/\s+/g, " ");
  assert.match(text, /configured` means only that the path matches/);
  assert.match(text, /Discover `js_repl` on .*ego-browser/);
  assert.match(text, /older tools.*upgrade the server and reconnect/i);
  assert.match(text, /hidden.*tool permissions.*reload.*new session/);
  assert.match(text, /never repeat `init` on timeout/i);
  assert.match(
    text,
    /status-only request.*without installing or changing anything/,
  );
  assert.match(text, /either `status` or `init`.*returned `request_id`/);
  assert.match(
    text,
    /remains pending.*open ego lite if needed.*same request again/,
  );
  assert.doesNotMatch(text, /appears closed|100 ms|two-second/);
  assert.match(text, /in this conversation.*desktop request/i);
  assert.match(text, /continue the original goal.*verify its outcome first/i);
  const cli = await readFile(join(outDir, "ego-browser/SKILL.md"), "utf8");
  assert.match(cli, /ego-browser MCP `js_repl` tool/);
  assert.match(
    cli,
    /sandbox.*references\/mcp\.md.*desktop request commands.*resuming the original task/s,
  );
});

test("the shared install guide routes to a file per operating system", async () => {
  const references = join(repoRoot, "skills/ego-browser/references");
  const shared = await readFile(join(references, "install.md"), "utf8");
  assert.match(shared, /\(install-macos\.md\)/);
  assert.match(shared, /\(install-windows\.md\)/);
  assert.doesNotMatch(shared, /PowerShell|install\.sh|SmartScreen|Gatekeeper/);
  const macos = await readFile(join(references, "install-macos.md"), "utf8");
  assert.match(macos, /scripts\/install\.sh/);
  assert.doesNotMatch(macos, /PowerShell|SmartScreen/);
  const windows = await readFile(
    join(references, "install-windows.md"),
    "utf8",
  );
  assert.match(windows, /PowerShell/);
  assert.match(windows, /scripts\/install\.ps1/);
  assert.doesNotMatch(windows, /install\.sh|Gatekeeper/);
});

test("project Agent and Codex entries share the canonical Skill", async () => {
  for (const directory of [".agents", ".codex"]) {
    const entry = join(repoRoot, directory, "skills/ego-browser");
    // Windows reports the target with backslashes. A Windows checkout without
    // core.symlinks has a text file holding the target in place of the link.
    const target = (await lstat(entry)).isSymbolicLink()
      ? (await readlink(entry)).replaceAll("\\", "/")
      : await readFile(entry, "utf8");
    assert.equal(target, "../../skills/ego-browser", directory);
  }
});
