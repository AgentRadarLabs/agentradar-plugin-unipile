/**
 * Live smoke test. Needs UNIPILE_API_KEY and UNIPILE_DSN.
 * Prints only counts, account type and ids/timestamps — no message text, no names.
 */
import { UnipileClient, UnipileError, configFromEnv } from "../src/unipile/client.js";

async function main(): Promise<void> {
  const client = new UnipileClient(configFromEnv());
  console.log(`host: ${client.host}`);

  const accounts = await client.listAccounts();
  console.log(`accounts: ${accounts.items.length}`);
  const ig = accounts.items.find((a) => a.type === "INSTAGRAM");
  if (!ig) {
    console.log(`no INSTAGRAM account (types: ${accounts.items.map((a) => a.type).join(",") || "none"})`);
    process.exitCode = 2;
    return;
  }
  console.log(`instagram account: id=${ig.id} type=${ig.type} status=${ig.sources?.map((s) => s.status).join(",") ?? "?"}`);

  const chats = await client.listChats(ig.id, { limit: 5 });
  console.log(`chats: ${chats.items.length}`);
  for (const c of chats.items) {
    console.log(`  chat id=${c.id} timestamp=${c.timestamp ?? "null"} unread=${c.unread_count}`);
  }
  const first = chats.items[0];
  if (!first) return;
  const msgs = await client.listMessages(first.id, { limit: 5 });
  console.log(`messages in first chat: ${msgs.items.length}`);
  for (const m of msgs.items) {
    console.log(`  message id=${m.id} timestamp=${m.timestamp} is_sender=${m.is_sender}`);
  }
}

main().catch((err: unknown) => {
  if (err instanceof UnipileError) {
    console.error(`smoke failed: ${err.message} (status ${err.status ?? "n/a"})`);
  } else {
    console.error(`smoke failed: ${err instanceof Error ? err.message : "unknown error"}`);
  }
  process.exitCode = 1;
});
