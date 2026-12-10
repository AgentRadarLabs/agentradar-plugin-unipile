// Shared by the plugin build scripts: where the host toolkit lives on THIS machine, taken only from AR_SDK_DIR.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export function sdkDir() {
  const dir = process.env.AR_SDK_DIR;
  if (!dir) {
    console.error("AR_SDK_DIR is not set: point it at the folder that holds the community toolkit's index.ts.");
    process.exit(2);
  }
  const abs = resolve(dir);
  if (!existsSync(resolve(abs, "index.ts"))) {
    console.error("AR_SDK_DIR does not contain an index.ts.");
    process.exit(2);
  }
  return abs;
}

export const SDK_SPECIFIER = "@agentradar/community-sdk";
