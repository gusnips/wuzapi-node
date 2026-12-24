/**
 * Hands an app the file of a message, by the message's id.
 *
 * The file stays on WhatsApp's servers. The guard keeps only where it is and the
 * keys that open it, for 30 days, and fetches it when somebody asks. Those keys
 * never leave the guard.
 */
import { MEDIA_TTL_MS, filesInSync, parseRawEvent, readMessage } from "../read-event.js";
import { Refused, answering, callerOf, done } from "./codes.js";
import { object, parseObject, text } from "./events.js";
import { refuse } from "./refuse.js";
import { transaction } from "./transaction.js";
import type { MediaRef } from "../read-event.js";
import type { GuardHost } from "./host.js";
import type { Json } from "./events.js";

/** wuzapi and the guard each hold the whole file while it passes. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
/** The same file inside wuzapi's JSON: base64 is a third longer, plus a little for what is around it. */
const MAX_ANSWER_BYTES = Math.ceil((MAX_MEDIA_BYTES * 4) / 3) + 4096;
const HOUR_MS = 3_600_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS media (
  number_id TEXT NOT NULL, message_id TEXT NOT NULL, at INTEGER NOT NULL, ref TEXT NOT NULL,
  PRIMARY KEY (number_id, message_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS media_at ON media (at);
`;

export interface Media {
  /** `GET /guard/media/:messageId`. `path` is what comes after `/guard`. Null when the request is for somebody else. */
  handle(request: Request, path: string): Promise<Response | null>;
  /** Give it every event wuzapi posts. It throws when it could not save, so wuzapi can send the event again. */
  onRawEvent(userId: string, contentType: string, raw: string): void;
  /** The number is gone from wuzapi. */
  forget(userId: string): void;
}

/** The sender chose this value, and wuzapi crashes on one without exactly one slash. */
const mimeOf = (value: unknown): string =>
  /^[^/]+\/[^/]+$/.test(text(value)) ? text(value) : "application/octet-stream";

/** The body as text, or null when it is longer than it may be. A sender can lie about a file's size. */
async function readUpTo(response: Response, limit: number): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
    total += read.value.byteLength;
    if (total > limit) {
      await reader?.cancel().catch(() => {});
      return null;
    }
    chunks.push(read.value);
  }
  return Buffer.concat(chunks).toString();
}

export function createMedia(host: GuardHost): Media {
  const { db } = host;
  db.exec(SCHEMA);
  let prunedAt = 0;

  const save = (userId: string, id: string, at: number, ref: MediaRef): void => {
    db.prepare(
      "INSERT OR IGNORE INTO media (number_id, message_id, at, ref) VALUES (?, ?, ?, ?)"
    ).run(userId, id, at, JSON.stringify(ref));
  };

  const find = (userId: string, id: string): Json | null => {
    const row = db
      .prepare("SELECT ref FROM media WHERE number_id = ? AND message_id = ? AND at > ?")
      .get(userId, id, host.now() - MEDIA_TTL_MS);
    return row ? parseObject(text(row.ref)) : null;
  };

  const tooLarge = (): Response =>
    refuse(
      "too_large",
      `The file is over ${MAX_MEDIA_BYTES / 1024 / 1024} MB, the most the guard fetches.`
    );

  /** wuzapi's answer, or null when it is longer than a file may be. */
  async function download(token: string, file: Json): Promise<string | null> {
    try {
      const response = await host.call(`/chat/download${text(file.kind)}`, token, {
        // WhatsApp's address for the file is the path. wuzapi never reads the full URL.
        Url: "",
        DirectPath: file.directPath,
        MediaKey: file.mediaKey,
        Mimetype: file.mimeType,
        FileEncSHA256: file.fileEncSha256,
        FileSHA256: file.fileSha256,
        FileLength: file.bytes ?? 0,
      });
      // wuzapi has no 502 of its own. This is the guard's answer for a wuzapi it can't reach.
      if (response.status !== 502) return await readUpTo(response, MAX_ANSWER_BYTES);
    } catch (error) {
      host.log(`The file of ${text(file.id)} did not come: ${String(error)}`);
    }
    throw new Refused(
      "unavailable",
      "wuzapi did not answer. Check that it is running, then try again."
    );
  }

  /** Answers what wuzapi's own download routes answer, and the file's name when it has one. */
  async function fetchFile(request: Request, id: string): Promise<Response> {
    const caller = await callerOf(host, request);
    const ref = find(caller.id, id);
    if (!ref)
      throw new Refused(
        "not_found",
        "The guard knows no file for this message. It can fetch files for 30 days after they arrive."
      );
    if (Number(ref.bytes ?? 0) > MAX_MEDIA_BYTES) return tooLarge();
    const Mimetype = mimeOf(ref.mimeType);
    const raw = await download(caller.token, { ...ref, id, mimeType: Mimetype });
    if (raw === null) return tooLarge();

    const envelope = parseObject(raw);
    const error = text(envelope?.error);
    // WhatsApp's servers answer these three once they no longer have the file, so another try never helps.
    if (/download failed with status code (403|404|410)\b/.test(error))
      return refuse("gone", "WhatsApp no longer has this file.");
    if (/no session|websocket not connected|not logged in/i.test(error))
      throw new Refused(
        "unavailable",
        "The number is not connected to WhatsApp, so the file can't be fetched. Try again once it is back."
      );
    const { Data } = object(envelope?.data);
    const [head = "", base64 = ""] = text(Data).split(";base64,", 2);
    if (!head.startsWith("data:") || !base64) {
      host.log(`wuzapi gave no file for ${id}: ${error || "there was none in its answer"}`);
      return refuse("not_fetched", "wuzapi did not hand over the file. Try again in a minute.");
    }
    if (Buffer.byteLength(base64, "base64") > MAX_MEDIA_BYTES) return tooLarge();
    const FileName = text(ref.fileName);
    return done({ Data, Mimetype, ...(FileName && { FileName }) });
  }

  return {
    async handle(request, path) {
      const [, id] = /^\/media\/([^/]+)$/.exec(path) ?? [];
      if (!id) return null;
      if (request.method !== "GET") return refuse("bad_method", "Use GET.");
      return answering(() => fetchFile(request, id));
    },

    onRawEvent(userId, _contentType, raw) {
      const now = host.now();
      const parsed = parseRawEvent(raw);
      if (parsed?.type === "Message") {
        const read = readMessage(parsed.event, now);
        if (read?.ref) save(userId, read.message.id, Date.parse(read.message.timestamp), read.ref);
      }
      if (parsed?.type === "HistorySync")
        transaction(db, () => {
          for (const { id, at, ref } of filesInSync(parsed.event, now)) save(userId, id, at, ref);
        });
      if (now - prunedAt < HOUR_MS) return;
      prunedAt = now;
      db.prepare("DELETE FROM media WHERE at <= ?").run(now - MEDIA_TTL_MS);
    },

    forget(userId) {
      db.prepare("DELETE FROM media WHERE number_id = ?").run(userId);
    },
  };
}
