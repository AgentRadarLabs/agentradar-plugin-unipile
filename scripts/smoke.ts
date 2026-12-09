/**
 * Live smoke test (read-only GETs). Needs UNIPILE_API_KEY; talks to https://api.unipile.com/v2/.
 * The repo is public and CI logs are world-readable: print only counts and statuses,
 * never ids, hosts, message text or names.
 */
import { UnipileClient, UnipileError, configFromEnv } from "../src/unipile/client.js";

let step = "config";

async function main(): Promise<void> {
  const client = new UnipileClient(configFromEnv());

  step = "list accounts";
  const igAccounts = await client.listAccounts({ provider: "instagram", limit: 100 });
  console.log(`instagram accounts: ${igAccounts.data.length}`);
  const ig = igAccounts.data[0];
  if (!ig) {
    const all = await client.listAccounts({ limit: 100 });
    const counts = new Map<string, number>();
    for (const a of all.data) counts.set(a.provider, (counts.get(a.provider) ?? 0) + 1);
    const summary = [...counts, ...(counts.has("instagram") ? [] : [["instagram", 0] as const])]
      .map(([p, n]) => `${p}=${n}`)
      .join(",");
    console.log(`no instagram account (accounts by provider: ${summary}${all.has_more ? ", more pages" : ""})`);
    process.exitCode = 2;
    return;
  }
  console.log(`instagram account: found, status=${ig.status}`);

  step = "list chats";
  const chats = await client.listChats(ig.id, { limit: 5 });
  console.log(`chats: ${chats.data.length}`);
  const first = chats.data[0];
  if (!first) return;
  step = "list messages";
  const msgs = await client.listMessages(ig.id, first.id, { limit: 5 });
  console.log(`messages in first chat: ${msgs.data.length}`);
  console.log(`  of which sent by us: ${msgs.data.filter((m) => m.is_sender).length}`);
}

main().catch((err: unknown) => {
  // Error messages carry request paths with account and chat ids: print only the step and status.
  const status = err instanceof UnipileError ? (err.status ?? "n/a") : "n/a";
  console.error(`smoke failed at ${step} (status ${status})`);
  process.exitCode = 1;
});
