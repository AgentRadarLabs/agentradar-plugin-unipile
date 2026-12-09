/**
 * Live shape check (read-only GETs) on the linked Instagram account. Needs UNIPILE_API_KEY.
 * Prints only field names, value types and counts: never ids, names, text or timestamps.
 */
import { UnipileClient, UnipileError, configFromEnv } from "../src/unipile/client.js";
import { findInstagramAccount, pollInbound } from "../src/channel/instagram.js";

let step = "config";

function shape(obj: unknown): string {
  if (!obj || typeof obj !== "object") return typeof obj;
  return Object.entries(obj as Record<string, unknown>)
    .map(([k, v]) => `${k}:${Array.isArray(v) ? `array(${v.length})` : v === null ? "null" : typeof v}`)
    .sort()
    .join(" ");
}

function keyUnion(items: unknown[]): string {
  const keys = new Map<string, number>();
  for (const it of items) for (const k of Object.keys(it as object)) keys.set(k, (keys.get(k) ?? 0) + 1);
  return [...keys].sort().map(([k, n]) => `${k}=${n}`).join(" ");
}

async function main(): Promise<void> {
  const client = new UnipileClient(configFromEnv());

  step = "find account";
  const ig = await findInstagramAccount(client);
  if (!ig) {
    console.log("no instagram account");
    process.exitCode = 2;
    return;
  }
  console.log(`account fields: ${shape(ig)}`);

  step = "chats page 1";
  const p1 = await client.listChats(ig.id, { limit: 2 });
  const { data: c1, ...env1 } = p1;
  console.log(`chats envelope: ${shape(env1)} | items: ${c1.length}`);
  if (c1[0]) console.log(`chat fields: ${shape(c1[0])}`);

  step = "chats page 2";
  const p2 = p1.next_cursor
    ? await client.listChats(ig.id, { limit: 2, cursor: p1.next_cursor })
    : await client.listChats(ig.id, { limit: 2, offset: 2 });
  const overlap = p2.data.filter((c) => c1.some((x) => x.id === c.id)).length;
  console.log(`chats page 2 via ${p1.next_cursor ? "cursor" : "offset"}: items ${p2.data.length}, overlap with page 1: ${overlap}`);

  const chat = c1[0];
  if (!chat) return;
  step = "messages";
  const m1 = await client.listMessages(ig.id, chat.id, { limit: 20 });
  const { data: msgs, ...menv } = m1;
  console.log(`messages envelope: ${shape(menv)} | items: ${msgs.length}`);
  console.log(`message keys (count of messages having each): ${keyUnion(msgs)}`);
  const withAtt = msgs.find((m) => Object.entries(m).some(([k, v]) => /attach/i.test(k) && Array.isArray(v) && v.length));
  if (withAtt) {
    const att = Object.entries(withAtt).find(([k]) => /attach/i.test(k))![1] as unknown[];
    console.log(`attachment item fields: ${shape(att[0])}`);
  } else {
    console.log("no message with attachments in this page");
  }
  const order = msgs.length > 1 ? (Date.parse(msgs[0]!.timestamp) >= Date.parse(msgs[msgs.length - 1]!.timestamp) ? "newest first" : "oldest first") : "n/a";
  console.log(`message order: ${order}`);

  step = "messages page 2";
  const m2 = m1.next_cursor
    ? await client.listMessages(ig.id, chat.id, { limit: 20, cursor: m1.next_cursor })
    : await client.listMessages(ig.id, chat.id, { limit: 20, offset: 20 });
  const mOverlap = m2.data.filter((m) => msgs.some((x) => x.id === m.id)).length;
  console.log(`messages page 2 via ${m1.next_cursor ? "cursor" : "offset"}: items ${m2.data.length}, overlap: ${mOverlap}`);

  step = "poll";
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const res = await pollInbound(client, ig.id, { since });
  const fromThem = res.messages.filter((m) => !m.isFromMe).length;
  const withAttachments = res.messages.filter((m) => m.attachmentsCount > 0).length;
  console.log(
    `poll last 7 days: messages ${res.messages.length} (from others ${fromThem}, with attachments ${withAttachments}), ` +
      `threads ${new Set(res.messages.map((m) => m.threadId)).size}, truncated ${res.truncated}, state advanced ${res.nextState.since !== since}`,
  );
}

main().catch((err: unknown) => {
  // Error messages carry request paths with account and chat ids: print only the step and status.
  const status = err instanceof UnipileError ? (err.status ?? "n/a") : "n/a";
  console.error(`shape check failed at ${step} (status ${status})`);
  process.exitCode = 1;
});
