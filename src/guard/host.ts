/** What the guard gives the modules that sit on top of it: codes, events and MCP. */
import type { DatabaseSync } from "node:sqlite";
import type { Json } from "./events.js";

export interface GuardHost {
  /** The guard's own SQLite file. Each module creates its own tables in it. */
  db: DatabaseSync;
  now(): number;
  log(line: string): void;
  /** The wuzapi user behind a token. Null when wuzapi doesn't know it. Throws when wuzapi doesn't answer. */
  whoIs(token: string): Promise<{ id: string } | null>;
  /** A send under the guard's rules. `atOnce` skips the queue, never the daily limit. */
  send(token: string, path: string, body: Json, options: { atOnce: boolean }): Promise<Response>;
  /** Any other wuzapi route: a POST when there is a body, a GET when there isn't. */
  call(path: string, token: string, body?: Json): Promise<Response>;
}
