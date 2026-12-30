// Builds an official-style toolset index from toolset directories, for the unit
// tests and the real-browser E2E suite. The official index itself is built and
// published by citrolabs/ego-tools (scripts/build-index.mjs); this builder
// writes the same layout but takes the file selection and the integrity hash
// from the SDK runtime, so the fixtures always match what the runtime checks.
// Import it after `npm run build`.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  bundleIntegrity,
  compareVersions,
} from "../dist/src/tools/manifest.js";
import { bundleFromDirectory } from "../dist/src/tools/store.js";

/**
 * Add every toolset directory under `sourceDir` to the index in `outDir`.
 * Bundles already in `outDir/bundles` stay listed, so a test can publish
 * several versions of one toolset.
 */
export function buildToolIndex({ sourceDir, outDir }) {
  const bundlesDir = join(outDir, "bundles");
  mkdirSync(bundlesDir, { recursive: true });
  for (const name of readdirSync(sourceDir).sort()) {
    const dir = join(sourceDir, name);
    if (!statSync(dir).isDirectory()) continue;
    const bundle = bundleFromDirectory(dir);
    const { id, version } = bundle.manifest;
    const file = join(bundlesDir, `${id}-${version}.json`);
    if (existsSync(file)) {
      const published = JSON.parse(readFileSync(file, "utf8"));
      if (bundleIntegrity(published) !== bundleIntegrity(bundle)) {
        throw new Error(
          `${id}@${version} was already published with different content`,
        );
      }
      continue;
    }
    writeFileSync(file, `${JSON.stringify(bundle)}\n`);
  }

  const toolsets = new Map();
  for (const name of readdirSync(bundlesDir).sort()) {
    if (!name.endsWith(".json")) continue;
    const bundle = JSON.parse(readFileSync(join(bundlesDir, name), "utf8"));
    const { manifest } = bundle;
    const entry = toolsets.get(manifest.id) || {
      id: manifest.id,
      versions: [],
    };
    entry.versions.push({
      version: manifest.version,
      integrity: bundleIntegrity(bundle),
      bundle: `bundles/${name}`,
      manifest,
    });
    toolsets.set(manifest.id, entry);
  }
  const index = {
    format: 2,
    toolsets: [...toolsets.values()].map((toolset) => {
      toolset.versions.sort((a, b) => compareVersions(b.version, a.version));
      const latest = toolset.versions[0].manifest;
      return {
        id: toolset.id,
        name: latest.name,
        description: latest.description,
        domains: latest.domains,
        versions: toolset.versions,
      };
    }),
  };
  writeFileSync(
    join(outDir, "index.json"),
    `${JSON.stringify(index, null, 2)}\n`,
  );
  return index;
}
