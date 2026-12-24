/** What the guard gives the modules that sit on top of it: codes, events and MCP. */
import type { DatabaseSync } from "node:sqlite";
import type { Json } from "./events.js";
import type { NumberNotice } from "./index.js";

export interface GuardHost {
  /** The guard's own SQLite file. Each module creates its own tables in it. */
  db: DatabaseSync;
  now(): number;
  log(line: string): void;
  /**
   * The wuzapi user behind a token, also one that never linked a phone. Null when wuzapi
   * doesn't know it. Throws when wuzapi doesn't answer.
   */
  whoIs(token: string): Promise<{ id: string } | null>;
  /** A send under the guard's rules. `atOnce` skips the queue, never the daily limit. */
  send(token: string, path: string, body: Json, options: { atOnce: boolean }): Promise<Response>;
  /**
   * Would a message to someone new leave right now, from this number or its backup? It
   * doesn't look at the daily limit. Throws when wuzapi doesn't answer.
   */
  canSend(token: string): Promise<boolean>;
  /** Any other wuzapi route: a POST when there is a body, a GET when there isn't. */
  call(path: string, token: string, body?: Json): Promise<Response>;
}

/** What became of a message that waited in the queue. */
export interface MessageOutcome {
  /** The wuzapi user whose app asked. */
  askedBy: string;
  /** The wuzapi user that sent it. Another one when a backup did. */
  numberId: string;
  messageId: string;
  /** As the app wrote it. */
  recipient: string;
  /** `failed` never left. `unknown` may have arrived. */
  status: "sent" | "failed" | "unknown";
  error: string | null;
  at: number;
}

/** A module that sits on top of the guard. `guard.use(module)` calls whatever it has of these. */
export interface GuardAddon {
  /** `path` is what comes after `/guard`. Null when the request is for somebody else. */
  handle?(request: Request, path: string): Promise<Response | null>;
  /**
   * Every event wuzapi posts, before the guard reacts to it. When it throws, the guard
   * answers an error and wuzapi sends the event again.
   */
  onRawEvent?(userId: string, contentType: string, raw: string): void;
  onOutcome?(outcome: MessageOutcome): void;
  onNumber?(notice: NumberNotice): void;
  /** Called every second. */
  tick?(): Promise<void>;
  /** The user is gone from wuzapi, so nothing about it may stay. */
  forget?(userId: string): void;
}
