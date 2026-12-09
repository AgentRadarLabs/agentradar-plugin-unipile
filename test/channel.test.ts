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
function mockClient(parts: Partial<Record<"listChats" | "listMessages" | "listAccounts" | "sendMessage", unknown>>) {
  return parts as unknown as UnipileClient & {
    listChats: ReturnType<typeof vi.fn>;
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

  it("omits text for attachment-only messages and counts attachments defensively", () => {
    const m = { ...msg("m2", "2026-03-01T10:00:00Z"), attachments: [{}, {}] } as UnipileMessage;
    delete (m as { text?: string }).text;
    const r = toInbound(ACC, m)!;
    expect("text" in r).toBe(false);
    expect(r.attachmentsCount).toBe(2);
  });

  it("returns null for deleted messages", () => {
    expect(toInbound(ACC, msg("m3", "2026-03-01T10:00:00Z", { is_deleted: true }))).toBeNull();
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
    const r = await pollInbound(client, ACC, {});
    expect(r.messages.map((m) => m.externalId)).toEqual(["m1", "m2", "m3"]);
    expect(r.nextState.since).toBe("2026-03-01T12:00:00.000Z");
    expect(r.truncated).toBe(false);
  });

  it("skips chats not newer than since and filters old messages", async () => {
    const client = mockClient({
      listChats: vi.fn(async () => ({
        data: [chat("c1", "2026-03-01T12:00:00Z"), chat("old", "2026-03-01T09:00:00Z"), chat("same", "2026-03-01T10:00:00Z")],
      })),
      listMessages: vi.fn(async () => ({
        data: [msg("m_old", "2026-03-01T10:00:00Z"), msg("m_new", "2026-03-01T12:00:00Z")],
      })),
    });
    const r = await pollInbound(client, ACC, { since: "2026-03-01T10:00:00Z" });
    expect(client.listMessages).toHaveBeenCalledTimes(1);
    expect(client.listMessages.mock.calls[0]![1]).toBe("c1");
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
    const r = await pollInbound(client, ACC, {});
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
    const r = await pollInbound(client, ACC, {}, { maxChats: 2, maxPages: 2 });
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
    await pollInbound(client, ACC, {}, { maxChats: 10, maxPages: 5, pageSize: 1 });
    expect(listChats.mock.calls.map((c) => c[1])).toEqual([{ limit: 1 }, { limit: 1, cursor: "cur" }, { limit: 1, offset: 2 }]);
    expect(client.listMessages).toHaveBeenCalledTimes(3);
  });

  it("tolerates responses without data", async () => {
    const client = mockClient({ listChats: vi.fn(async () => ({})) });
    const r = await pollInbound(client, ACC);
    expect(r).toEqual({ messages: [], nextState: {}, truncated: false });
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
    expect(await sendOutbound(client, out)).toEqual({ id: "out_1", ok: false, error: "POST /x -> 403 Forbidden" });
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
