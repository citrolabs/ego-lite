import test from "node:test";
import assert from "node:assert/strict";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  guidePlatforms,
  midGuideMarker,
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
const stripMidGuideMarker = (markdown) =>
  markdown.replace(`\n\n${midGuideMarker}\n\n`, "\n\n");

test("the bundled usage guide is the unwrapped source guide between version and end markers", async () => {
  const bundled = await readFile(join(outDir, "ego-browser/SKILL.md"), "utf8");
  const source = await readFile(guideSource, "utf8");
  const version = /^version: "([^"]+)"$/m.exec(source)[1];
  const lines = bundled.trimEnd().split("\n");

  assert.deepEqual((await readdir(join(outDir, "ego-browser"))).sort(), [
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
  assert.deepEqual(words(stripMidGuideMarker(bundledBody)), words(body));
  assert.deepEqual(codeFences(bundledBody), codeFences(body));
  assert.ok(bundledBody.split("\n").length < body.split("\n").length);
  assert.ok(!/^ {2,}\S/m.test(bundledBody.replace(/^```[\s\S]*?^```$/gm, "")));
  assert.ok(!/<!--/.test(bundled));
  assert.ok(bundled.length <= 25_000);
  const midMatches = bundled.match(/^\[ego-browser:skill\] mid-guide$/gm) ?? [];
  assert.equal(midMatches.length, 1);
  const midOffset = bundled.indexOf("[ego-browser:skill] mid-guide");
  assert.ok(
    midOffset >= bundled.length * 0.35 && midOffset <= bundled.length * 0.65,
    `mid-guide marker offset ${midOffset} out of 35%–65% range of ${bundled.length}`,
  );
  assert.ok(
    !(codeFences(bundled) ?? []).some((fence) =>
      fence.includes("[ego-browser:skill] mid-guide"),
    ),
    "mid-guide marker must sit outside code fences",
  );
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
    const midMatches = guide.match(/^\[ego-browser:skill\] mid-guide$/gm) ?? [];
    assert.equal(midMatches.length, 1);
    const midOffset = guide.indexOf("[ego-browser:skill] mid-guide");
    assert.ok(
      midOffset >= guide.length * 0.35 && midOffset <= guide.length * 0.65,
      `${platform} mid-guide marker offset ${midOffset} out of 35%–65% range of ${guide.length}`,
    );
    assert.ok(
      !(codeFences(guide) ?? []).some((fence) =>
        fence.includes("[ego-browser:skill] mid-guide"),
      ),
      `${platform} mid-guide marker must sit outside code fences`,
    );
    // The platform guide is the source with the other platforms' blocks removed.
    const expected = selectPlatform(sourceBody, platform).trim();
    const bundledBody = lines.slice(2, -2).join("\n");
    assert.deepEqual(words(stripMidGuideMarker(bundledBody)), words(expected));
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
  const body = stripMidGuideMarker(
    renderGuide(source).trim().split("\n").slice(2, -2).join("\n"),
  );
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
  ].join("\n");
  const body = (platform) =>
    stripMidGuideMarker(
      renderGuide(source, { platform })
        .trim()
        .split("\n")
        .slice(2, -2)
        .join("\n"),
    );
  assert.equal(
    body("windows"),
    "Shared start. Windows only, same paragraph.\n\nBoth.",
  );
  assert.equal(body("macos"), "Shared start.\n\n## macOS heading\n\nBoth.");
  assert.equal(
    body(null),
    "Shared start. Windows only, same paragraph.\n\n## macOS heading\n\nBoth.",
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
    () => renderGuide(source, { platform: "linux" }),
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
      selectPlatform("<!-- platform: linux -->\n<!-- /platform -->", "macos"),
    /unknown platform "linux"/,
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

test("the entry Skill defers usage to ego-browser skill", async () => {
  const entry = await readFile(
    join(repoRoot, "skills/ego-browser/SKILL.md"),
    "utf8",
  );
  assert.match(entry, /^\s+bootstrap: "true"$/m);
  assert.match(entry, /^ego-browser skill$/m);
  assert.match(entry, /\[ego-browser:skill\] mid-guide/);
  assert.match(entry, /\[ego-browser:skill\] end of guide/);
  assert.match(entry, /truncation notice/i);
  assert.doesNotMatch(entry, /ego-browser skill\s*>/);
  assert.match(entry, /references\/install\.md/);
  assert.match(entry, /references\/install-macos\.md/);
  assert.match(entry, /references\/install-windows\.md/);
  assert.match(entry, /references\/mcp\.md/);
  assert.match(entry, /references\/clearing-state\.md/);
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
