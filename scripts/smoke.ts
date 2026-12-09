/**
 * Live smoke test. Needs UNIPILE_API_KEY and UNIPILE_DSN.
 * The repo is public and CI logs are world-readable: print only counts and statuses,
 * never ids, hosts, message text or names.
 */
import { UnipileClient, UnipileError, configFromEnv } from "../src/unipile/client.js";

let step = "config";

async function main(): Promise<void> {
  const client = new UnipileClient(configFromEnv());

  step = "list accounts";
  const accounts = await client.listAccounts();
  console.log(`accounts: ${accounts.items.length}`);
  const ig = accounts.items.find((a) => a.type === "INSTAGRAM");
  if (!ig) {
    console.log(`no INSTAGRAM account (types: ${accounts.items.map((a) => a.type).join(",") || "none"})`);
    process.exitCode = 2;
    return;
  }
  console.log(`instagram account: found, status=${ig.sources?.map((s) => s.status).join(",") ?? "?"}`);

  step = "list chats";
  const chats = await client.listChats(ig.id, { limit: 5 });
  console.log(`chats: ${chats.items.length}`);
  const first = chats.items[0];
  if (!first) return;
  step = "list messages";
  const msgs = await client.listMessages(first.id, { limit: 5 });
  console.log(`messages in first chat: ${msgs.items.length}`);
  console.log(`  of which sent by us: ${msgs.items.filter((m) => m.is_sender).length}`);
}

main().catch((err: unknown) => {
  // Error messages carry request paths with account and chat ids: print only the step and status.
  const status = err instanceof UnipileError ? (err.status ?? "n/a") : "n/a";
  console.error(`smoke failed at ${step} (status ${status})`);
  process.exitCode = 1;
});
