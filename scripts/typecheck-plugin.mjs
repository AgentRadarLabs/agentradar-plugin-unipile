// Typechecks src/plugin/entry.ts against the toolkit found through AR_SDK_DIR. A gitignored symlink (sdk.local)
// is what tsconfig.plugin.json's paths point at, so no toolkit path or code is ever in git.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, rmSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { sdkDir } from "./lib-sdk.mjs";

const link = resolve("sdk.local");
if (existsSync(link) || (() => { try { lstatSync(link); return true; } catch { return false; } })()) rmSync(link, { recursive: true, force: true });
symlinkSync(sdkDir(), link, "dir");
try {
  execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "-p", "tsconfig.plugin.json"], { stdio: "inherit" });
  console.log("plugin typecheck ok");
} catch {
  process.exitCode = 1;
} finally {
  rmSync(link, { force: true });
}
