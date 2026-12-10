// Checks plugin/manifest.json with the toolkit's own validator. The toolkit is found through AR_SDK_DIR only.
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SDK_SPECIFIER, sdkDir } from "./lib-sdk.mjs";

const sdk = sdkDir();
const dir = mkdtempSync(join(tmpdir(), "validate-manifest-"));
try {
  const outfile = join(dir, "check.mjs");
  await build({
    stdin: {
      contents: `import { validateCommunityManifest } from "${SDK_SPECIFIER}";
export const check = (value) => validateCommunityManifest(value);`,
      resolveDir: resolve("."),
      loader: "js",
    },
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    alias: { [SDK_SPECIFIER]: resolve(sdk, "index.ts") },
    nodePaths: [resolve("node_modules")],
    logLevel: "warning",
  });
  const { check } = await import(pathToFileURL(outfile).href);
  const { readFileSync } = await import("node:fs");
  const result = check(JSON.parse(readFileSync(resolve("plugin/manifest.json"), "utf8")));
  if (result.ok) {
    console.log("manifest ok");
  } else {
    console.error("manifest invalid:");
    for (const line of result.errors) console.error(`  - ${line}`);
    process.exitCode = 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
