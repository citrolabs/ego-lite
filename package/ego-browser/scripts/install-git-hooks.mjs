// The `prepare` script: installs the lefthook git hooks into the repository.
// It is a Node script, not shell, because npm runs scripts with cmd on Windows.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.env.CI !== "true") {
  // npm puts node_modules/.bin on PATH; the shell resolves lefthook's .cmd
  // shim on Windows.
  const result = spawnSync("lefthook install", {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    shell: true,
    stdio: "inherit",
  });
  process.exitCode = result.status ?? 1;
}
