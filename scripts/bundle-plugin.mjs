// Bundles index.mjs (which re-exports src/plugin/entry.ts) into dist-plugin/index.mjs (+ manifest.json) the way the AgentRadar builder will:
// one ESM file, node22, no node_modules at runtime. The toolkit is found through AR_SDK_DIR only.
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { SDK_SPECIFIER, sdkDir } from "./lib-sdk.mjs";

const FORBIDDEN = ["node:net", "node:http", "node:https", "net", "http", "https", "child_process", "node:child_process"];

/** Names of forbidden modules that a bundle imports (static, dynamic or require). */
export function forbiddenImports(code) {
  const found = new Set();
  for (const name of FORBIDDEN) {
    const q = `["']${name.replace(":", "\\:")}["']`;
    const patterns = [new RegExp(`\\bfrom\\s*${q}`), new RegExp(`\\bimport\\s*${q}`), new RegExp(`\\bimport\\s*\\(\\s*${q}`), new RegExp(`require\\s*\\(\\s*${q}`)];
    if (patterns.some((p) => p.test(code))) found.add(name);
  }
  return [...found];
}

async function main() {
  const sdk = sdkDir();
  const out = resolve("dist-plugin");
  mkdirSync(out, { recursive: true });
  await build({
    entryPoints: [resolve("index.mjs")],
    outfile: resolve(out, "index.mjs"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    alias: { [SDK_SPECIFIER]: resolve(sdk, "index.ts") },
    nodePaths: [resolve("node_modules")],
    logLevel: "warning",
  });
  copyFileSync(resolve("plugin/manifest.json"), resolve(out, "manifest.json"));

  const code = readFileSync(resolve(out, "index.mjs"), "utf8");
  const bad = forbiddenImports(code);
  if (bad.length > 0) {
    console.error(`bundle imports forbidden modules: ${bad.join(", ")}`);
    process.exit(1);
  }
  console.log(`bundle ok: dist-plugin/index.mjs ${statSync(resolve(out, "index.mjs")).size} bytes, no forbidden imports`);
}

import { fileURLToPath } from "node:url";
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
