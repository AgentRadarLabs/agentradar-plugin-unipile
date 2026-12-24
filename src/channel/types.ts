/**
 * Channel-layer message shapes. Deliberately independent of the AgentRadar plugin SDK (not published yet):
 * the future bridge maps these onto inbox.ingest(messages) / inbox.outbox.pull()/ack(ids).
 */

export interface InboundMessage {
  /** Provider message id; the dedupe key. */
  externalId: string;
  /** Provider chat id. */
  threadId: string;
  accountId: string;
  senderId: string;
  /** The sender's name, cleaned (see cleanName). Absent when Unipile gave none. */
  senderName?: string;
  /** True when the connected account itself sent the message. */
  isFromMe: boolean;
  text?: string;
  attachmentsCount: number;
  /** ISO 8601 timestamp. */
  sentAt: string;
  /**
   * True when the message comes from the PENDING inbox ("Message requests": a first DM from someone new).
   * Reading never accepts it; replying does, as in the Instagram app. Absent otherwise.
   */
  isRequest?: boolean;
}

export interface OutboundMessage {
  /** Outbox id, echoed back in the send result so the caller can ack it. */
  id: string;
  /** Provider chat id to send into. */
  threadId: string;
  accountId: string;
  text: string;
}

export interface SendResult {
  id: string;
  ok: boolean;
  providerMessageId?: string;
  error?: string;
}

export interface PollState {
  /** ISO timestamp of the newest message already handed over. */
  since?: string;
  /** externalIds of the handed-over messages whose sentAt equals `since` (so same-millisecond messages are not lost). Missing = none. */
  seenAtSince?: string[];
}

export interface PollOptions {
  /** Max chats examined per poll and per inbox (default 20). */
  maxChats?: number;
  /** Max pages fetched per list call, for chats and for each chat's messages (default 3). */
  maxPages?: number;
  /** Page size for list calls (default 50). */
  pageSize?: number;
  /**
   * ISO timestamp to read history from on the very first poll (state.since undefined). Without it the first
   * poll reads nothing and starts from now. Ignored once state.since is set.
   */
  backfillSince?: string;
  /** Injectable clock, for tests (default: new Date()). */
  now?: () => Date;
}

export interface PollResult {
  /** Oldest first, deduped by externalId. */
  messages: InboundMessage[];
  nextState: PollState;
  /**
   * True when a bound (maxChats / maxPages) or a rate limit cut the poll short, so older items may have been
   * skipped. Then nextState is the OLD state, unchanged; `messages` still holds what was fetched.
   */
  truncated: boolean;
}
