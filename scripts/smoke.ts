/**
 * Live smoke test. Needs UNIPILE_API_KEY and UNIPILE_DSN.
 * The repo is public and CI logs are world-readable: print only counts and statuses,
 * never ids, hosts, message text or names.
 */
import { UnipileClient, UnipileError, configFromEnv } from "../src/unipile/client.js";

async function main(): Promise<void> {
  const client = new UnipileClient(configFromEnv());

  const accounts = await client.listAccounts();
  console.log(`accounts: ${accounts.items.length}`);
  const ig = accounts.items.find((a) => a.type === "INSTAGRAM");
  if (!ig) {
    console.log(`no INSTAGRAM account (types: ${accounts.items.map((a) => a.type).join(",") || "none"})`);
    process.exitCode = 2;
    return;
  }
  console.log(`instagram account: found, status=${ig.sources?.map((s) => s.status).join(",") ?? "?"}`);

  const chats = await client.listChats(ig.id, { limit: 5 });
  console.log(`chats: ${chats.items.length}`);
  const first = chats.items[0];
  if (!first) return;
  const msgs = await client.listMessages(first.id, { limit: 5 });
  console.log(`messages in first chat: ${msgs.items.length}`);
  console.log(`  of which sent by us: ${msgs.items.filter((m) => m.is_sender).length}`);
}

main().catch((err: unknown) => {
  if (err instanceof UnipileError) {
    console.error(`smoke failed: ${err.message} (status ${err.status ?? "n/a"})`);
  } else {
    console.error(`smoke failed: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  process.exitCode = 1;
});
