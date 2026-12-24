import { describe, expect, it, vi } from "vitest";
import {
  findInstagramAccount,
  pollInbound,
  sendOutbound,
  toInbound,
} from "../src/channel/instagram.js";
import { UnipileError } from "../src/unipile/client.js";
import type { UnipileAccount, UnipileChat, UnipileClient, UnipileMessage } from "../src/index.js";

const ACC = "acc_test";
/** First polls read nothing unless asked to backfill; most tests want history. */
const BACKFILL = { backfillSince: "2026-01-01T00:00:00Z" };

function msg(id: string, timestamp: string, over: Partial<UnipileMessage> = {}): UnipileMessage {
  return {
    object: "Message",
    id,
    chat_id: "chat_1",
    sender_id: "user_a",
    provider: "instagram",
    text: `text ${id}`,
    timestamp,
    is_sender: false,
    is_deleted: false,
    is_seen: false,
    is_delivered: true,
    ...over,
  };
}

function chat(id: string, last?: string): UnipileChat {
  return {
    object: "Chat", id, name: id, provider: "instagram", type: "1to1",
    is_group: false, is_1to1: true, is_channel: false, is_pinned: false, is_readonly: false,
    is_archived: false, unread_count: 0,
    ...(last ? { last_message_timestamp: last } : {}),
  };
}

function account(id: string, status: string, provider = "instagram"): UnipileAccount {
  return { object: "Account", id, provider, status, created_at: "2026-01-01T00:00:00Z", is_locked: false };
}

/** Mock client; listMessages/listChats are vi.fn so tests can inspect calls. */
function mockClient(
  parts: Partial<Record<"listChats" | "listInboxes" | "listInboxChats" | "listMessages" | "listAccounts" | "sendMessage", unknown>>,
) {
  // by default the account has no inbox listing (404), so polls use the default chat list
  const noInboxes = vi.fn(async () => {
    throw new UnipileError("GET /x/inboxes -> 404 Not Found", 404);
  });
  return { listInboxes: noInboxes, ...parts } as unknown as UnipileClient & {
    listChats: ReturnType<typeof vi.fn>;
    listInboxes: ReturnType<typeof vi.fn>;
    listInboxChats: ReturnType<typeof vi.fn>;
    listMessages: ReturnType<typeof vi.fn>;
    listAccounts: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
  };
}

describe("toInbound", () => {
  it("maps fields and isFromMe from is_sender", () => {
    const r = toInbound(ACC, msg("m1", "2026-03-01T10:00:00+00:00", { is_sender: true }));
    expect(r).toEqual({
      externalId: "m1",
      threadId: "chat_1",
      accountId: ACC,
      senderId: "user_a",
      isFromMe: true,
      text: "text m1",
      attachmentsCount: 0,
      sentAt: "2026-03-01T10:00:00.000Z",
    });
  });

  it("omits text for attachment-only messages and counts typed attachments", () => {
    const m = msg("m2", "2026-03-01T10:00:00Z", {
      attachments: [
        { id: "a1", type: "img", mimetype: "image/jpeg", is_inline: false },
        { id: "a2", type: "video", is_unavailable: true },
      ],
    });
    delete (m as { text?: string }).text;
    const r = toInbound(ACC, m)!;
    expect("text" in r).toBe(false);
    expect(r.attachmentsCount).toBe(2);
  });

  it("returns null for deleted messages", () => {
    expect(toInbound(ACC, msg("m3", "2026-03-01T10:00:00Z", { is_deleted: true }))).toBeNull();
  });

  it("returns null for event (reaction) and hidden messages, keeps edited ones", () => {
    expect(toInbound(ACC, msg("e1", "2026-03-01T10:00:00Z", { is_event: true, event_type: "reaction" }))).toBeNull();
    expect(toInbound(ACC, msg("h1", "2026-03-01T10:00:00Z", { is_hidden: true }))).toBeNull();
    expect(toInbound(ACC, msg("ok", "2026-03-01T10:00:00Z", { is_event: false, is_hidden: false, is_edited: true }))).not.toBeNull();
  });
});

describe("pollInbound", () => {
  it("returns messages oldest first and advances since", async () => {
    const client = mockClient({
      listChats: vi.fn(async () => ({ data: [chat("c1", "2026-03-01T12:00:00Z"), chat("c2", "2026-03-01T11:00:00Z")] })),
      listMessages: vi.fn(async (_a: string, chatId: string) => ({
        data:
          chatId === "c1"
            ? [msg("m3", "2026-03-01T12:00:00Z", { chat_id: "c1" }), msg("m1", "2026-03-01T10:00:00Z", { chat_id: "c1" })]
            : [msg("m2", "2026-03-01T11:00:00Z", { chat_id: "c2" })],
      })),
    });
    const r = await pollInbound(client, ACC, {}, BACKFILL);
    expect(r.messages.map((m) => m.externalId)).toEqual(["m1", "m2", "m3"]);
    expect(r.nextState.since).toBe("2026-03-01T12:00:00.000Z");
    expect(r.truncated).toBe(false);
  });

  it("skips chats older than since and filters already-seen messages", async () => {
    const client = mockClient({
      listChats: vi.fn(async () => ({
        data: [chat("c1", "2026-03-01T12:00:00Z"), chat("old", "2026-03-01T09:00:00Z"), chat("same", "2026-03-01T10:00:00Z")],
      })),
      listMessages: vi.fn(async () => ({
        data: [msg("m_old", "2026-03-01T10:00:00Z"), msg("m_new", "2026-03-01T12:00:00Z")],
      })),
    });
    const r = await pollInbound(client, ACC, { since: "2026-03-01T10:00:00Z", seenAtSince: ["m_old"] });
    expect(client.listMessages.mock.calls.map((c) => c[1])).toEqual(["c1", "same"]); // "old" is skipped; "same" is at since, so still checked
    expect(r.messages.map((m) => m.externalId)).toEqual(["m_new"]);
  });

  it("keeps since unchanged when nothing is new", async () => {
    const client = mockClient({
      listChats: vi.fn(async () => ({ data: [chat("c1", "2026-03-01T09:00:00Z")] })),
      listMessages: vi.fn(),
    });
    const r = await pollInbound(client, ACC, { since: "2026-03-01T10:00:00Z" });
    expect(r.messages).toEqual([]);
    expect(r.nextState).toEqual({ since: "2026-03-01T10:00:00Z" });
    expect(client.listMessages).not.toHaveBeenCalled();
  });

  it("dedupes by externalId and drops deleted messages", async () => {
    const client = mockClient({
      listChats: vi.fn(async () => ({ data: [chat("c1"), chat("c2")] })),
      listMessages: vi.fn(async () => ({
        data: [msg("dup", "2026-03-01T10:00:00Z"), msg("gone", "2026-03-01T10:30:00Z", { is_deleted: true })],
      })),
    });
    const r = await pollInbound(client, ACC, {}, BACKFILL);
    expect(r.messages.map((m) => m.externalId)).toEqual(["dup"]);
  });

  it("bounds chats and pages, and flags truncation", async () => {
    const client = mockClient({
      listChats: vi.fn(async () => ({ data: [chat("c1"), chat("c2"), chat("c3")], has_more: true, next_cursor: "n" })),
      listMessages: vi.fn(async (_a: string, _c: string, o: { cursor?: string }) => ({
        data: [msg(`m_${o.cursor ?? "first"}`, "2026-03-01T10:00:00Z")],
        next_cursor: "more",
      })),
    });
    const r = await pollInbound(client, ACC, {}, { ...BACKFILL, maxChats: 2, maxPages: 2 });
    expect(client.listChats).toHaveBeenCalledTimes(1);
    expect(client.listMessages).toHaveBeenCalledTimes(4); // 2 chats x 2 pages
    expect(r.truncated).toBe(true);
  });

  it("pages chats by cursor, then by offset when only has_more is given", async () => {
    const listChats = vi
      .fn()
      .mockResolvedValueOnce({ data: [chat("c1")], next_cursor: "cur" })
      .mockResolvedValueOnce({ data: [chat("c2")], has_more: true })
      .mockResolvedValueOnce({ data: [chat("c3")], has_more: false });
    const client = mockClient({ listChats, listMessages: vi.fn(async () => ({ data: [] })) });
    await pollInbound(client, ACC, {}, { ...BACKFILL, maxChats: 10, maxPages: 5, pageSize: 1 });
    expect(listChats.mock.calls.map((c) => c[1])).toEqual([{ limit: 1 }, { limit: 1, cursor: "cur" }, { limit: 1, offset: 2 }]);
    expect(client.listMessages).toHaveBeenCalledTimes(3);
  });

  it("tolerates responses without data", async () => {
    const client = mockClient({ listChats: vi.fn(async () => ({})) });
    const r = await pollInbound(client, ACC, {}, BACKFILL);
    expect(r).toEqual({
      messages: [],
      nextState: { since: "2026-01-01T00:00:00.000Z", seenAtSince: [] },
      truncated: false,
    });
  });
});

/** Fake paged endpoint: newest-first items served `size` at a time via opaque cursors "p1", "p2", ... */
function paged<T>(items: T[], size: number) {
  return vi.fn(async (...args: unknown[]) => {
    const o = (args[args.length - 1] ?? {}) as { cursor?: string };
    const start = o.cursor ? Number(o.cursor.slice(1)) * size : 0;
    const data = items.slice(start, start + size);
    const more = start + size < items.length;
    return { object: "list", data, next_cursor: more ? `p${start / size + 1}` : null };
  });
}

const rateLimited = () => new UnipileError("GET /x -> 429 Too Many Requests", 429);

describe("pollInbound early stop", () => {
  it("stops paging a chat once a page reaches messages older than since (not truncated)", async () => {
    const msgs = [
      msg("m5", "2026-03-01T15:00:00Z"), msg("m4", "2026-03-01T14:00:00Z"),
      msg("m3", "2026-03-01T13:00:00Z"), msg("m2", "2026-03-01T12:00:00Z"),
      msg("m1", "2026-03-01T11:00:00Z"), msg("m0", "2026-03-01T10:00:00Z"),
    ];
    const listMessages = paged(msgs, 2);
    const client = mockClient({ listChats: paged([chat("c1", "2026-03-01T15:00:00Z")], 10), listMessages });
    const r = await pollInbound(client, ACC, { since: "2026-03-01T12:30:00Z" }, { pageSize: 2, maxPages: 10 });
    expect(listMessages).toHaveBeenCalledTimes(2); // page 2 holds m3 (new) and m2 (older): stop
    expect(r.messages.map((m) => m.externalId)).toEqual(["m3", "m4", "m5"]);
    expect(r.truncated).toBe(false);
  });

  it("stops walking chats once a page shows a chat older than since", async () => {
    const chats = [
      chat("c1", "2026-03-01T15:00:00Z"), chat("c2", "2026-03-01T14:00:00Z"),
      chat("c3", "2026-03-01T09:00:00Z"), chat("c4", "2026-03-01T08:00:00Z"),
      chat("c5", "2026-03-01T07:00:00Z"), chat("c6", "2026-03-01T06:00:00Z"),
    ];
    const listChats = paged(chats, 2);
    const listMessages = vi.fn(async (_a: string, id: string) => ({
      data: [msg(`m_${id}`, id === "c1" ? "2026-03-01T15:00:00Z" : "2026-03-01T14:00:00Z", { chat_id: id })],
    }));
    const client = mockClient({ listChats, listMessages });
    const r = await pollInbound(client, ACC, { since: "2026-03-01T10:00:00Z" }, { pageSize: 2, maxChats: 6, maxPages: 5 });
    expect(listChats).toHaveBeenCalledTimes(2); // page 2 holds c3, older than since: no page 3
    expect(listMessages.mock.calls.map((c) => c[1])).toEqual(["c1", "c2"]);
    expect(r.messages.map((m) => m.externalId)).toEqual(["m_c2", "m_c1"]);
    expect(r.truncated).toBe(false);
  });

  it("stays correct when the order assumption breaks (per-message filter still applies)", async () => {
    // an older message sits before a newer one on the page: both are examined, only the newer is returned
    const client = mockClient({
      listChats: paged([chat("c1", "2026-03-01T15:00:00Z")], 10),
      listMessages: paged([msg("old", "2026-03-01T09:00:00Z"), msg("new", "2026-03-01T15:00:00Z")], 10),
    });
    const r = await pollInbound(client, ACC, { since: "2026-03-01T10:00:00Z" });
    expect(r.messages.map((m) => m.externalId)).toEqual(["new"]);
  });
});

describe("pollInbound same-millisecond handling", () => {
  const T = "2026-03-01T12:00:00.000Z";

  it("records the ids at the newest timestamp in seenAtSince", async () => {
    const client = mockClient({
      listChats: paged([chat("c1", T)], 10),
      listMessages: paged([msg("b", T), msg("a", T), msg("z", "2026-03-01T11:00:00Z")], 10),
    });
    const r = await pollInbound(client, ACC, {}, BACKFILL);
    expect(r.nextState).toEqual({ since: T, seenAtSince: ["a", "b"] });
  });

  it("returns an unseen message at since but skips already-seen ones", async () => {
    const client = mockClient({
      listChats: paged([chat("c1", T)], 10),
      listMessages: paged([msg("c", T), msg("b", T), msg("a", T)], 10),
    });
    const r = await pollInbound(client, ACC, { since: T, seenAtSince: ["a", "b"] });
    expect(r.messages.map((m) => m.externalId)).toEqual(["c"]);
    expect(r.nextState).toEqual({ since: T, seenAtSince: ["a", "b", "c"] });
  });

  it("does not skip a chat whose last message is exactly at since", async () => {
    const client = mockClient({
      listChats: paged([chat("c1", T)], 10),
      listMessages: paged([msg("new", T)], 10),
    });
    const r = await pollInbound(client, ACC, { since: T });
    expect(client.listMessages).toHaveBeenCalledTimes(1);
    expect(r.messages.map((m) => m.externalId)).toEqual(["new"]);
  });

  it("is backward compatible: missing seenAtSince means none seen, and old since-only state is kept when idle", async () => {
    const client = mockClient({
      listChats: paged([chat("c1", T)], 10),
      listMessages: paged([msg("x", T)], 10),
    });
    expect((await pollInbound(client, ACC, { since: T })).messages).toHaveLength(1);
    const idle = mockClient({ listChats: paged([chat("c1", "2026-03-01T09:00:00Z")], 10), listMessages: vi.fn() });
    expect((await pollInbound(idle, ACC, { since: T, seenAtSince: ["x"] })).nextState).toEqual({ since: T, seenAtSince: ["x"] });
  });

  it("resets seenAtSince when since moves forward", async () => {
    const client = mockClient({
      listChats: paged([chat("c1", "2026-03-01T13:00:00Z")], 10),
      listMessages: paged([msg("n", "2026-03-01T13:00:00Z")], 10),
    });
    const r = await pollInbound(client, ACC, { since: T, seenAtSince: ["a"] });
    expect(r.nextState).toEqual({ since: "2026-03-01T13:00:00.000Z", seenAtSince: ["n"] });
  });
});

describe("pollInbound truncation", () => {
  const old = { since: "2026-03-01T10:00:00.000Z", seenAtSince: ["s1"] };

  it("keeps the old state but still returns the fetched messages when maxPages cuts a chat", async () => {
    const client = mockClient({
      listChats: paged([chat("c1", "2026-03-01T15:00:00Z")], 10),
      listMessages: paged([msg("m4", "2026-03-01T15:00:00Z"), msg("m3", "2026-03-01T14:00:00Z"), msg("m2", "2026-03-01T13:00:00Z"), msg("m1", "2026-03-01T12:00:00Z")], 1),
    });
    const r = await pollInbound(client, ACC, old, { pageSize: 1, maxPages: 2 });
    expect(r.truncated).toBe(true);
    expect(r.messages.map((m) => m.externalId)).toEqual(["m3", "m4"]);
    expect(r.nextState).toEqual(old);
  });

  it("keeps the old state when maxChats cuts the chat list", async () => {
    const client = mockClient({
      listChats: paged([chat("c1", "2026-03-01T15:00:00Z"), chat("c2", "2026-03-01T14:00:00Z"), chat("c3", "2026-03-01T13:00:00Z")], 10),
      listMessages: vi.fn(async (_a: string, id: string) => ({ data: [msg(`m_${id}`, "2026-03-01T15:00:00Z", { chat_id: id })] })),
    });
    const r = await pollInbound(client, ACC, old, { maxChats: 2 });
    expect(r.truncated).toBe(true);
    expect(r.messages).toHaveLength(2);
    expect(r.nextState).toEqual(old);
  });

  it("returns a truncated result with the old state when a 429 survives the retries mid-poll", async () => {
    const listMessages = vi
      .fn()
      .mockResolvedValueOnce({ data: [msg("m1", "2026-03-01T15:00:00Z", { chat_id: "c1" })] })
      .mockRejectedValueOnce(rateLimited());
    const client = mockClient({
      listChats: paged([chat("c1", "2026-03-01T15:00:00Z"), chat("c2", "2026-03-01T14:00:00Z")], 10),
      listMessages,
    });
    const r = await pollInbound(client, ACC, old);
    expect(r.truncated).toBe(true);
    expect(r.messages.map((m) => m.externalId)).toEqual(["m1"]);
    expect(r.nextState).toEqual(old);
  });

  it("handles a rate limit while listing chats, without throwing", async () => {
    const client = mockClient({ listChats: vi.fn().mockRejectedValue(rateLimited()), listMessages: vi.fn() });
    expect(await pollInbound(client, ACC, old)).toEqual({ messages: [], nextState: old, truncated: true });
  });

  it("still throws other errors", async () => {
    const client = mockClient({ listChats: vi.fn().mockRejectedValue(new UnipileError("GET /x -> 401 Unauthorized", 401)) });
    await expect(pollInbound(client, ACC, old)).rejects.toMatchObject({ status: 401 });
  });
});

function inbox(id: string, disabled = false) {
  return { object: "Inbox", id, description: `desc ${id}`, disabled };
}

/** Fake chats-per-inbox endpoint: listInboxChats(acc, inboxId, opts). */
function inboxChats(byInbox: Record<string, UnipileChat[]>) {
  return vi.fn(async (_a: string, inboxId: string) => ({ object: "list", data: byInbox[inboxId] ?? [], next_cursor: null }));
}

const byChat = (perChat: Record<string, UnipileMessage[]>) =>
  vi.fn(async (_a: string, chatId: string) => ({ object: "list", data: perChat[chatId] ?? [] }));

describe("pollInbound inboxes", () => {
  const since = { since: "2026-03-01T10:00:00.000Z", seenAtSince: [] as string[] };

  it("reads every inbox and marks message requests (PENDING) with isRequest", async () => {
    const client = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("INBOX"), inbox("PENDING"), inbox("PARTNERSHIP")] })),
      listInboxChats: inboxChats({
        INBOX: [chat("c_main", "2026-03-01T12:00:00Z")],
        PENDING: [chat("c_req", "2026-03-01T13:00:00Z")],
        PARTNERSHIP: [chat("c_part", "2026-03-01T11:00:00Z")],
      }),
      listChats: vi.fn(),
      listMessages: byChat({
        c_main: [msg("m_main", "2026-03-01T12:00:00Z", { chat_id: "c_main" })],
        c_req: [msg("m_req", "2026-03-01T13:00:00Z", { chat_id: "c_req" })],
        c_part: [msg("m_part", "2026-03-01T11:00:00Z", { chat_id: "c_part" })],
      }),
    });
    const r = await pollInbound(client, ACC, since);
    expect(client.listInboxes).toHaveBeenCalledTimes(1);
    expect(client.listChats).not.toHaveBeenCalled();
    expect(r.messages.map((m) => m.externalId)).toEqual(["m_part", "m_main", "m_req"]);
    expect(r.messages.map((m) => m.isRequest)).toEqual([undefined, undefined, true]);
    expect(r.nextState).toEqual({ since: "2026-03-01T13:00:00.000Z", seenAtSince: ["m_req"] });
    expect(r.truncated).toBe(false);
  });

  it("opens request and partnership chats even when their last_message_timestamp is stale, and only reads", async () => {
    // Live: a request chat's last_message_timestamp did not move when a new message arrived.
    const writes = { sendMessage: vi.fn(), startChat: vi.fn(), deleteMessage: vi.fn() };
    const client = mockClient({
      ...writes,
      listInboxes: vi.fn(async () => ({ data: [inbox("INBOX"), inbox("PENDING"), inbox("PARTNERSHIP")] })),
      listInboxChats: inboxChats({
        INBOX: [chat("c_main", "2026-03-01T09:00:00Z")],
        PENDING: [chat("c_req", "2026-03-01T09:00:00Z")],
        PARTNERSHIP: [chat("c_part", "2026-03-01T09:00:00Z")],
      }),
      listMessages: byChat({
        c_main: [msg("m_main", "2026-03-01T12:00:00Z", { chat_id: "c_main" })],
        c_req: [msg("m_req", "2026-03-01T13:00:00Z", { chat_id: "c_req" })],
        c_part: [msg("m_part", "2026-03-01T11:00:00Z", { chat_id: "c_part" })],
      }),
    });
    const r = await pollInbound(client, ACC, since);
    // The primary inbox still trusts its timestamp (c_main skipped); the other two are opened.
    expect(r.messages.map((m) => m.externalId)).toEqual(["m_part", "m_req"]);
    expect(r.messages.map((m) => m.isRequest)).toEqual([undefined, true]);
    for (const w of Object.values(writes)) expect(w).not.toHaveBeenCalled();
  });

  it("skips disabled inboxes", async () => {
    const client = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("INBOX"), inbox("PENDING", true)] })),
      listInboxChats: inboxChats({ INBOX: [], PENDING: [chat("c_req", "2026-03-01T13:00:00Z")] }),
      listMessages: vi.fn(async () => ({ data: [] })),
    });
    await pollInbound(client, ACC, since);
    expect(client.listInboxChats.mock.calls.map((c) => c[1])).toEqual(["INBOX"]);
  });

  it.each([404, 501])("falls back to the default chat list when /inboxes answers %i", async (status) => {
    const client = mockClient({
      listInboxes: vi.fn().mockRejectedValue(new UnipileError(`GET /x/inboxes -> ${status}`, status)),
      listChats: vi.fn(async () => ({ data: [chat("c1", "2026-03-01T12:00:00Z")] })),
      listInboxChats: vi.fn(),
      listMessages: byChat({ c1: [msg("m1", "2026-03-01T12:00:00Z", { chat_id: "c1" })] }),
    });
    const r = await pollInbound(client, ACC, since);
    expect(client.listInboxChats).not.toHaveBeenCalled();
    expect(r.messages.map((m) => m.externalId)).toEqual(["m1"]);
    expect(r.messages[0]!.isRequest).toBeUndefined();
  });

  it("falls back to the default chat list when no inbox is listed", async () => {
    const client = mockClient({
      listInboxes: vi.fn(async () => ({ data: [] })),
      listChats: vi.fn(async () => ({ data: [] })),
      listInboxChats: vi.fn(),
    });
    await pollInbound(client, ACC, since);
    expect(client.listChats).toHaveBeenCalledTimes(1);
    expect(client.listInboxChats).not.toHaveBeenCalled();
  });

  it("throws other inbox listing errors, and reports a surviving 429 as truncated with the old state", async () => {
    const bad = mockClient({ listInboxes: vi.fn().mockRejectedValue(new UnipileError("GET /x -> 401", 401)) });
    await expect(pollInbound(bad, ACC, since)).rejects.toMatchObject({ status: 401 });
    const limited = mockClient({ listInboxes: vi.fn().mockRejectedValue(rateLimited()), listChats: vi.fn() });
    expect(await pollInbound(limited, ACC, since)).toEqual({ messages: [], nextState: since, truncated: true });
    expect(limited.listChats).not.toHaveBeenCalled();
  });

  it("reads a chat listed in two inboxes once; it counts as a request only when every inbox listing it is PENDING", async () => {
    const both = chat("c_both", "2026-03-01T12:00:00Z");
    const client = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("PENDING"), inbox("INBOX")] })),
      listInboxChats: inboxChats({ PENDING: [both], INBOX: [both] }),
      listMessages: byChat({ c_both: [msg("m1", "2026-03-01T12:00:00Z", { chat_id: "c_both" })] }),
    });
    const r = await pollInbound(client, ACC, since);
    expect(client.listMessages).toHaveBeenCalledTimes(1);
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]!.isRequest).toBeUndefined();
    const onlyPending = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("PENDING"), inbox("PARTNERSHIP")] })),
      listInboxChats: inboxChats({ PENDING: [both], PARTNERSHIP: [both] }),
      listMessages: byChat({ c_both: [msg("m1", "2026-03-01T12:00:00Z", { chat_id: "c_both" })] }),
    });
    expect((await pollInbound(onlyPending, ACC, since)).messages[0]!.isRequest).toBeUndefined();
    const reqOnly = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("PENDING")] })),
      listInboxChats: inboxChats({ PENDING: [both] }),
      listMessages: byChat({ c_both: [msg("m1", "2026-03-01T12:00:00Z", { chat_id: "c_both" })] }),
    });
    expect((await pollInbound(reqOnly, ACC, since)).messages[0]!.isRequest).toBe(true);
  });

  it("applies maxChats per inbox and flags truncation", async () => {
    const t = "2026-03-01T12:00:00Z";
    const client = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("INBOX"), inbox("PENDING")] })),
      listInboxChats: inboxChats({
        INBOX: [chat("a1", t), chat("a2", t), chat("a3", t)],
        PENDING: [chat("b1", t)],
      }),
      listMessages: vi.fn(async (_a: string, id: string) => ({ data: [msg(`m_${id}`, t, { chat_id: id })] })),
    });
    const r = await pollInbound(client, ACC, since, { maxChats: 2 });
    expect(client.listMessages.mock.calls.map((c) => c[1])).toEqual(["a1", "a2", "b1"]); // 2 from INBOX, 1 from PENDING
    expect(r.truncated).toBe(true);
    expect(r.nextState).toEqual(since);
  });

  it("does not flag truncation when only the request or partnership list is longer than maxChats", async () => {
    // Live: the main account had more than 15 request chats; flagging that would freeze the state forever.
    const t = "2026-03-01T12:00:00Z";
    const client = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("INBOX"), inbox("PENDING"), inbox("PARTNERSHIP")] })),
      listInboxChats: inboxChats({
        INBOX: [chat("a1", t)],
        PENDING: [chat("b1", t), chat("b2", t), chat("b3", t)],
        PARTNERSHIP: [chat("p1", t), chat("p2", t), chat("p3", t)],
      }),
      listMessages: vi.fn(async (_a: string, id: string) => ({ data: [msg(`m_${id}`, t, { chat_id: id })] })),
    });
    const r = await pollInbound(client, ACC, since, { maxChats: 2 });
    expect(client.listMessages.mock.calls.map((c) => c[1])).toEqual(["a1", "b1", "b2", "p1", "p2"]);
    expect(r.truncated).toBe(false);
    expect(r.nextState.since).toBe("2026-03-01T12:00:00.000Z");
  });

  it("per-inbox maxChats does not truncate when each inbox fits", async () => {
    const t = "2026-03-01T12:00:00Z";
    const client = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("INBOX"), inbox("PENDING")] })),
      listInboxChats: inboxChats({ INBOX: [chat("a1", t), chat("a2", t)], PENDING: [chat("b1", t), chat("b2", t)] }),
      listMessages: vi.fn(async (_a: string, id: string) => ({ data: [msg(`m_${id}`, t, { chat_id: id })] })),
    });
    const r = await pollInbound(client, ACC, since, { maxChats: 2 });
    expect(r.messages).toHaveLength(4);
    expect(r.truncated).toBe(false);
  });

  it("keeps the old state when one inbox is truncated by a rate limit, even though another finished", async () => {
    const t = "2026-03-01T12:00:00Z";
    const listInboxChats = vi.fn(async (_a: string, inboxId: string) => {
      if (inboxId === "PENDING") throw rateLimited();
      return { data: [chat("a1", t)] };
    });
    const client = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("INBOX"), inbox("PENDING")] })),
      listInboxChats,
      listMessages: byChat({ a1: [msg("m_a1", t, { chat_id: "a1" })] }),
    });
    const r = await pollInbound(client, ACC, since);
    expect(r.truncated).toBe(true);
    expect(r.messages.map((m) => m.externalId)).toEqual(["m_a1"]);
    expect(r.nextState).toEqual(since);
  });

  it("stops walking an inbox on its own once it reaches chats older than since", async () => {
    const client = mockClient({
      listInboxes: vi.fn(async () => ({ data: [inbox("INBOX"), inbox("PENDING")] })),
      listInboxChats: inboxChats({
        INBOX: [chat("old", "2026-03-01T09:00:00Z")],
        PENDING: [chat("new", "2026-03-01T12:00:00Z")],
      }),
      listMessages: byChat({ new: [msg("m_new", "2026-03-01T12:00:00Z", { chat_id: "new" })] }),
    });
    const r = await pollInbound(client, ACC, since);
    expect(client.listMessages.mock.calls.map((c) => c[1])).toEqual(["new"]);
    expect(r.messages[0]!.isRequest).toBe(true);
  });
});

describe("pollInbound first poll", () => {
  const now = () => new Date("2026-06-01T08:00:00.000Z");

  it("reads nothing and starts from now", async () => {
    const client = mockClient({ listInboxes: vi.fn(), listChats: vi.fn(), listInboxChats: vi.fn(), listMessages: vi.fn() });
    const r = await pollInbound(client, ACC, {}, { now });
    expect(r).toEqual({ messages: [], nextState: { since: "2026-06-01T08:00:00.000Z", seenAtSince: [] }, truncated: false });
    for (const fn of [client.listInboxes, client.listChats, client.listInboxChats, client.listMessages]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it("uses the real clock by default", async () => {
    const before = Date.now();
    const r = await pollInbound(mockClient({}), ACC);
    expect(Date.parse(r.nextState.since!)).toBeGreaterThanOrEqual(before);
    expect(r.nextState.seenAtSince).toEqual([]);
  });

  it("returns a normal state: the next poll only reads what is newer", async () => {
    const client = mockClient({
      listChats: vi.fn(async () => ({ data: [chat("c1", "2026-06-01T09:00:00Z"), chat("old", "2026-05-01T09:00:00Z")] })),
      listMessages: vi.fn(async () => ({ data: [msg("m_new", "2026-06-01T09:00:00Z"), msg("m_old", "2026-05-01T09:00:00Z")] })),
    });
    const first = await pollInbound(client, ACC, {}, { now });
    const second = await pollInbound(client, ACC, first.nextState, { now });
    expect(second.messages.map((m) => m.externalId)).toEqual(["m_new"]);
  });

  it("reads history from backfillSince when given", async () => {
    const client = mockClient({
      listChats: vi.fn(async () => ({ data: [chat("c1", "2026-03-01T12:00:00Z")] })),
      listMessages: vi.fn(async () => ({
        data: [msg("m_new", "2026-03-01T12:00:00Z"), msg("m_mid", "2026-03-01T10:30:00Z"), msg("m_old", "2026-03-01T09:00:00Z")],
      })),
    });
    const r = await pollInbound(client, ACC, {}, { backfillSince: "2026-03-01T10:00:00Z", now });
    expect(r.messages.map((m) => m.externalId)).toEqual(["m_mid", "m_new"]);
    expect(r.nextState).toEqual({ since: "2026-03-01T12:00:00.000Z", seenAtSince: ["m_new"] });
  });

  it("keeps the backfill point as the state when nothing is found or the poll is truncated", async () => {
    const idle = mockClient({ listChats: vi.fn(async () => ({ data: [] })) });
    const r = await pollInbound(idle, ACC, {}, { backfillSince: "2026-03-01T10:00:00+00:00" });
    expect(r.nextState).toEqual({ since: "2026-03-01T10:00:00.000Z", seenAtSince: [] });
    const limited = mockClient({ listChats: vi.fn().mockRejectedValue(rateLimited()) });
    const t = await pollInbound(limited, ACC, {}, { backfillSince: "2026-03-01T10:00:00Z" });
    expect(t).toEqual({ messages: [], nextState: { since: "2026-03-01T10:00:00.000Z", seenAtSince: [] }, truncated: true });
  });

  it("ignores backfillSince once state.since is set, and rejects an invalid one", async () => {
    const client = mockClient({ listChats: vi.fn(async () => ({ data: [] })) });
    const r = await pollInbound(client, ACC, { since: "2026-03-05T00:00:00.000Z" }, { backfillSince: "2020-01-01T00:00:00Z" });
    expect(r.nextState).toEqual({ since: "2026-03-05T00:00:00.000Z" });
    await expect(pollInbound(client, ACC, {}, { backfillSince: "not a date" })).rejects.toThrow(TypeError);
  });
});

describe("sendOutbound", () => {
  const out = { id: "out_1", threadId: "chat_1", accountId: ACC, text: "hello" };

  it("sends and returns the provider message id", async () => {
    const client = mockClient({ sendMessage: vi.fn(async () => ({ object: "MessageSent", message_id: "pm_1" })) });
    expect(await sendOutbound(client, out)).toEqual({ id: "out_1", ok: true, providerMessageId: "pm_1" });
    expect(client.sendMessage).toHaveBeenCalledWith(ACC, "chat_1", "hello");
  });

  it("uses the first id when several come back, and none for null", async () => {
    const many = mockClient({ sendMessage: vi.fn(async () => ({ object: "MessageSent", message_id: ["a", "b"] })) });
    expect((await sendOutbound(many, out)).providerMessageId).toBe("a");
    const none = mockClient({ sendMessage: vi.fn(async () => ({ object: "MessageSent", message_id: null })) });
    expect(await sendOutbound(none, out)).toEqual({ id: "out_1", ok: true });
  });

  it("returns ok:false instead of throwing on failure", async () => {
    const client = mockClient({
      sendMessage: vi.fn(async () => {
        throw new UnipileError("POST /x -> 403 Forbidden", 403);
      }),
    });
    expect(await sendOutbound(client, out)).toEqual({ id: "out_1", ok: false, error: "Unipile answered 403 Forbidden" });
  });

  it("rejects empty text without calling the API", async () => {
    const client = mockClient({ sendMessage: vi.fn() });
    const r = await sendOutbound(client, { ...out, text: "" });
    expect(r.ok).toBe(false);
    expect(client.sendMessage).not.toHaveBeenCalled();
  });
});

describe("findInstagramAccount", () => {
  it("prefers a running Instagram account", async () => {
    const client = mockClient({
      listAccounts: vi.fn(async () => ({
        data: [account("a1", "errored"), account("a2", "running", "linkedin"), account("a3", "running")],
      })),
    });
    expect((await findInstagramAccount(client))?.id).toBe("a3");
    expect(client.listAccounts.mock.calls[0]![0]).toMatchObject({ provider: "instagram" });
  });

  it("falls back to the first Instagram account, or undefined", async () => {
    const some = mockClient({ listAccounts: vi.fn(async () => ({ data: [account("a1", "errored")] })) });
    expect((await findInstagramAccount(some))?.id).toBe("a1");
    const none = mockClient({ listAccounts: vi.fn(async () => ({ data: [account("a2", "running", "linkedin")] })) });
    expect(await findInstagramAccount(none)).toBeUndefined();
  });
});
