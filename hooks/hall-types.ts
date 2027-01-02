// hall api v1, from hall/src/types.ts@1723ba36709e
// Clients copy this file in, pinned. Keep the first line: its hash is what /v1/health calls "api".

export type Harness = "claude-code" | "axon";

export type Hold = {
  scope: "project" | "machine";
  resource: string;
  since: string;
  [field: string]: unknown;
};

export type Waiting = {
  resource: string;
  since: string;
  [field: string]: unknown;
};

export type Card = {
  sessionId: string;
  name: string;
  project: string;
  root: string;
  cwd: string;
  configDir: string;
  status: string;
  startedAt: string;
  ready?: "ready" | "wip" | null;
  humanAt?: string | null;
  notes?: string[];
  changed?: string[];
  changedTotal?: number;
  holds?: Hold[];
  waiting?: Waiting[];
  pid?: string | number;
  // Set by hall, ignored in requests.
  person?: string;
  device?: string;
  harness?: Harness;
  address?: string;
  lastSeen?: string;
  online?: boolean;
};

export type SyncRequest = {
  card: Card;
  cursor: string | null;
  ack?: string[];
  scope?: "mine" | "all";
};

export type SyncResponse = {
  cursor: string;
  snapshot: boolean;
  now: string;
  cards: Card[];
  gone: string[];
  messages: Message[];
};

/** A session's open question, "anything for me?". `have`: messages it holds but has not shown yet, not to be sent again. */
export type PollRequest = {
  card: Card;
  ack?: string[];
  have?: string[];
  /** Seconds to hold the request until something arrives, 45 at most; 0 or absent answers at once. */
  wait?: number;
};

export type PollResponse = {
  address: string;
  person: string;
  now: string;
  messages: Message[];
};

export type SendRequest = {
  id: string;
  from: string;
  to: string;
  toSession?: string;
  fallThrough?: boolean;
  thread?: string;
  replyTo?: string;
  kind?: string;
  mirror?: boolean;
  body: string;
};

export type SendResponse = {
  id: string;
  state: "delivered" | "queued" | "mirrored";
  to: string;
  toSession: string | null;
};

export type MessageState = "queued" | "delivered" | "acked" | "expired" | "mirrored";

export type Message = {
  id: string;
  thread: string;
  replyTo: string | null;
  kind: string | null;
  from: { address: string; sessionId: string; person: string; device: string; harness: Harness };
  to: string;
  toSession: string | null;
  fallThrough: boolean;
  body: string;
  state: MessageState;
  sentAt: string;
  deliveredAt: string | null;
  ackedAt: string | null;
};

export type ErrorCode =
  | "bad_request" | "unauthorized" | "forbidden" | "not_found" | "unknown_address"
  | "ambiguous" | "too_large" | "invalid";

export type ErrorBody = { error: ErrorCode; message: string; candidates?: Candidate[] };

export type Candidate = { sessionId: string; harness: Harness; cwd: string; lastSeen: string };

export type Health = { ok: true; version: string; api: string; limits: Limits };

/** hall's own limits, so a client that must cut or batch uses these instead of a copy. */
export type Limits = {
  body: number;          // a message body, UTF-8 bytes
  name: number;          // a card's name and project, characters
  request: number;       // a request body, bytes (the page input route takes more, for images)
  text: number;          // a remote event's or input's text, characters
  diff: number;          // a diff event's text, characters
  images: number;        // images per page message
  imageBytes: number;    // one image, decoded bytes
  batchEvents: number;   // events per batch
};
