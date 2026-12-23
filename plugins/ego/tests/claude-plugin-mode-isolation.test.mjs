import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const repoFile = (path) => new URL(`../../../${path}`, import.meta.url);

const standaloneSkillPath = "skills/ego-browser/SKILL.md";
const guidePath = "package/ego-browser/skill-body/SKILL.md";
const claudePluginRoot = "plugins/ego";
const claudeManifestPath = `${claudePluginRoot}/.claude-plugin/plugin.json`;
const claudeSkillPath = `${claudePluginRoot}/skills/ego-browser/SKILL.md`;
const claudeMcpReferencePath = `${claudePluginRoot}/skills/ego-browser/references/mcp.md`;
const claudeCliSupportPaths = [
  `${claudePluginRoot}/skills/ego-browser/references/install.md`,
  `${claudePluginRoot}/skills/ego-browser/references/install-macos.md`,
  `${claudePluginRoot}/skills/ego-browser/references/install-windows.md`,
  `${claudePluginRoot}/skills/ego-browser/references/clearing-state.md`,
  `${claudePluginRoot}/skills/ego-browser/scripts/install.sh`,
  `${claudePluginRoot}/skills/ego-browser/scripts/install.ps1`,
];
const claudeSkillSupportPaths = [
  ...claudeCliSupportPaths,
  claudeMcpReferencePath,
];
const runtimeTerms =
  /\b(?:REPL|MCP|Bun)\b|\brepl_(?:start|eval|read|status|interrupt|stop)\b/i;

function readRequiredFile(path) {
  const url = repoFile(path);
  assert.equal(existsSync(url), true, `${path} must exist`);
  return readFileSync(url, "utf8");
}

function assertMissing(path) {
  assert.equal(existsSync(repoFile(path)), false, `${path} must not exist`);
}

function assertPureSkillText(value, label) {
  assert.doesNotMatch(value, runtimeTerms, `${label} must use the browser CLI`);
}

function assertTaskSpaceSafety(skill, label) {
  // The source guide is hard-wrapped, so compare it with whitespace collapsed.
  const text = skill.replace(/\s+/g, " ");
  assert.match(
    text,
    /\*\*One goal, one space\.\*\*/,
    `${label} must keep one TaskSpace per user goal`,
  );
  assert.match(
    text,
    /For a follow-up action, use `listTaskSpaces\(\)` to verify the space id and check `ownership`.*?`agent`: use `useTaskSpace\(id\)`/,
    `${label} must reuse the verified agent-owned TaskSpace for a follow-up action`,
  );
  assert.match(
    text,
    /only asks about progress or results, answer from what you already know\. Do not run browser commands, reclaim the space, or start another one/,
    `${label} must answer progress questions without resuming browser work`,
  );
  assert.match(
    text,
    /do not reclaim an ended space unless the user has since explicitly asked you to continue or close the task/,
    `${label} must require a new explicit request before reclaiming an ended TaskSpace`,
  );
  assert.match(
    text,
    /another space that belongs to the user or whose task has ended\.\*\* Claim it only when the user explicitly asks/,
    `${label} must not implicitly claim a user-owned TaskSpace`,
  );
  assert.match(
    text,
    /\*\*Stop when the user takes over\.\*\*.*?stop; do not retry or work around it/,
    `${label} must stop when the user takes control`,
  );
  assert.match(
    text,
    /After the user confirms it is done, resume the same space:.*?takeOverTaskSpace\("trip"\)/,
    `${label} must wait for user confirmation before resuming a handoff`,
  );
  assert.match(
    text,
    /task\.finish\(\{ keep: \[\] \}\)/,
    `${label} must document cleanup`,
  );
  assert.match(
    text,
    /Wait for `finish\(\)` to complete before reporting to the user/,
    `${label} must wait for cleanup before reporting completion`,
  );
  assert.match(
    text,
    /When you need to wait for a page change or late-loading content, wait on a condition you know:\s+`waitForURL\(\)` for a URL change/,
    `${label} must tell the agent to wait for the outcome of an action`,
  );
}

test("Claude marketplace routes the plugin to its portable subtree", () => {
  const marketplace = JSON.parse(
    readRequiredFile(".claude-plugin/marketplace.json"),
  );

  assert.equal(marketplace.plugins?.length, 1);
  assert.equal(marketplace.plugins[0].source, `./${claudePluginRoot}`);
});

test("Claude plugin subtree contains its manifest and complete Skill only", () => {
  for (const path of [
    claudeManifestPath,
    claudeSkillPath,
    ...claudeSkillSupportPaths,
  ]) {
    readRequiredFile(path);
  }

  assertMissing(`${claudePluginRoot}/.mcp.json`);
  assertMissing(`${claudePluginRoot}/mcp.json`);
  assertMissing(`${claudePluginRoot}/mcp`);
  assertMissing(`${claudePluginRoot}/commands`);
});

test("Claude plugin versions align without an executable runtime", () => {
  const marketplace = JSON.parse(
    readRequiredFile(".claude-plugin/marketplace.json"),
  );
  const source = readRequiredFile(claudeManifestPath);
  const manifest = JSON.parse(source);
  const skill = readRequiredFile(claudeSkillPath);

  assert.equal(manifest.name, marketplace.plugins[0].name);
  assert.equal(manifest.version, marketplace.plugins[0].version);
  assert.match(skill, new RegExp(`version: ["']${manifest.version}["']`));
  assertPureSkillText(source, "Claude plugin manifest");
});

test("Claude plugin publishes under the ego install and slash namespace", () => {
  const marketplace = JSON.parse(
    readRequiredFile(".claude-plugin/marketplace.json"),
  );
  const manifest = JSON.parse(readRequiredFile(claudeManifestPath));
  const pluginReadme = readRequiredFile(`${claudePluginRoot}/README.md`);

  assert.equal(marketplace.plugins[0].name, "ego");
  assert.equal(manifest.name, "ego");
  assert.match(pluginReadme, /claude --plugin-dir/);
  assert.match(pluginReadme, /ego@ego-agent-skills/);
  assert.match(pluginReadme, /\/ego:ego-browser/);
  assert.doesNotMatch(pluginReadme, /ego-skills|browser-skills/);
});

function stripMcpPointer(value) {
  return value.replaceAll(
    /ego-browser\s+MCP|references\/mcp\.md/g,
    "ego-browser",
  );
}

test("standalone Skill defers usage to the versioned guide", () => {
  const skill = readRequiredFile(standaloneSkillPath);

  assert.match(skill, /^ego-browser skill$/m);
  assert.match(skill, /references\/mcp\.md/);
  assertPureSkillText(stripMcpPointer(skill), "standalone Skill");
});

test("versioned guide keeps the heredoc execution contract", () => {
  const guide = readRequiredFile(guidePath);

  assert.match(guide, /ego-browser nodejs <<'EOF'/);
  assert.match(guide, /references\/mcp\.md/);
  assertPureSkillText(stripMcpPointer(guide), "versioned guide");
});

test("dedicated MCP reference guides client setup through the browser CLI", () => {
  const install = readRequiredFile(
    `${claudePluginRoot}/skills/ego-browser/references/install.md`,
  );
  const mcpGuide = readRequiredFile(claudeMcpReferencePath);
  assertPureSkillText(install, "install guide");
  assert.doesNotMatch(install, /## Start ego lite|built-in app launcher/);
  assert.doesNotMatch(mcpGuide, /EGO_BROWSER_MCP_REQUEST_DIR|\.requests\b/);
  assert.deepEqual(mcpGuide.match(/ego-browser mcp .*$/gm), [
    "ego-browser mcp request status codex --json",
    "ego-browser mcp request init codex --json",
    "ego-browser mcp request wait REQUEST_ID --json",
  ]);
  const collapsed = mcpGuide.replace(/\s+/g, " ");
  assert.match(
    collapsed,
    /Wait for confirmation\. .*confirm ego lite is running before sending `init`.*request init/,
  );
  assert.match(collapsed, /do not open or launch ego lite yourself/);
  assert.match(collapsed, /do not send `init` yet/);
  assert.match(collapsed, /Computer Use/);
  assert.match(collapsed, /100 ms/);
  assert.match(collapsed, /two[- ]second/);
  assert.match(collapsed, /never repeat `init` on timeout/);
  // Only the installed browser's MCP interface and CLI transport are documented here.
  assertPureSkillText(
    mcpGuide.replaceAll(/ego-browser\s+(?:MCP|mcp request)\b/g, "ego-browser"),
    "MCP reference",
  );
});

test("portable Skill and support files use the same heredoc contract", () => {
  const standalone = readRequiredFile(standaloneSkillPath);
  const portable = readRequiredFile(claudeSkillPath);
  const support = claudeCliSupportPaths.map(readRequiredFile).join("\n");

  assert.equal(portable, standalone);
  assert.match(portable, /^ego-browser skill$/m);
  assert.match(support, /ego-browser nodejs <<'EOF'/);
  assertPureSkillText(
    `${stripMcpPointer(portable)}\n${support}`,
    "portable Skill package",
  );
});

test("versioned guide restores v2 Pages across script rounds", () => {
  const skill = readRequiredFile(guidePath);

  assert.match(
    skill.replace(/\s+/g, " "),
    /JavaScript variables are lost between rounds, but the space, its tabs, and Page labels remain/,
  );
  assert.match(
    skill,
    /await useTaskSpace\("trip"\);\s+const page = task\.page\("p1"\);/,
  );
  assert.doesNotMatch(skill, /task\.adopt\(|task\.release\(/);
  assert.match(
    skill.replace(/\s+/g, " "),
    /After the page changes, take a new snapshot/,
  );
  assert.doesNotMatch(
    skill,
    /switchTaskSpace|completeTaskSpace|closeTaskSpace/,
  );
});

test("source plugin carries an exact copy of the canonical Skill", () => {
  const canonicalRoot = "skills/ego-browser";
  const copyRoot = `${claudePluginRoot}/skills/ego-browser`;
  // Hosts that install the plugin straight from Git drop links that leave
  // the plugin root, so the copy must be real files. Compare the Git index,
  // which is what a commit ships, so untracked drafts do not count.
  const entries = (root) =>
    execFileSync("git", ["ls-files", "--stage", "--", root], {
      cwd: repoFile(""),
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((line) => {
        const [meta, path] = line.split("\t");
        const [mode, blob] = meta.split(" ");
        return `${mode} ${blob} ${path.slice(root.length + 1)}`;
      });
  assert.deepEqual(
    entries(copyRoot),
    entries(canonicalRoot),
    `${copyRoot} differs from the canonical Skill: run \`npm --prefix plugins/ego run sync-skills\``,
  );
});

test("versioned guide preserves TaskSpace safety policy", () => {
  assertTaskSpaceSafety(readRequiredFile(guidePath), "versioned guide");
});
