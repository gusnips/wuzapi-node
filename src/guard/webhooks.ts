/**
 * Tells an app what happens on its number: signed webhooks, in order, sent again
 * until the app takes them.
 *
 * Each number has one address and one line of events. An event leaves the line
 * when the app answers 2xx, when it refuses it for good, or after 24 hours, and
 * the guard erases its text at that moment. Until then the ones behind it wait,
 * so an app gets them in the order they came. Lines don't share anything: a dead
 * address holds back only its own number.
 */
import { createHmac, randomBytes } from "node:crypto";
import {
  APP_EVENTS,
  DOWN_REASONS,
  appEvent,
  parseRawEvent,
  publicAddress,
  readAliases,
  readConnection,
  readMessage,
  readReceipt,
  receiptKey,
} from "../read-event.js";
import { Refused, answering, bodyOf, callerOf, done } from "./codes.js";
import { object, parseObject, text } from "./events.js";
import { phoneForms } from "./policy.js";
import { BadAddress, findTarget, post } from "./post.js";
import { refuse } from "./refuse.js";
import { transaction } from "./transaction.js";
import type {
  AppEvent,
  AppEventType,
  ConnectionSign,
  DownReason,
  NumberRef,
  RawEvent,
} from "../read-event.js";
import type { GuardHost } from "./host.js";
import type { Network, Reply } from "./post.js";

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How long the guard keeps trying to deliver an event, and so the longest it keeps its text. */
export const KEEP_UNDELIVERED_MS = DAY_MS;
/** How long it remembers an event's id, without its text, to skip the copies wuzapi sends. */
const KEEP_IDS_MS = 7 * DAY_MS;
/** The wait after a failed delivery: 30 seconds, then double, up to 5 minutes. */
const FIRST_WAIT_MS = 30 * SECOND_MS;
const LONGEST_WAIT_MS = 5 * MINUTE_MS;
/** An app that says when to come back is believed, up to here. */
const LONGEST_ASKED_WAIT_MS = HOUR_MS;
/** "Not now". Any other 4xx is a decision, and the same event would get the same one. */
const LATER = new Set([408, 425, 429]);
/** This many events lost in a row, and the address is switched off until someone saves it again. */
export const MAX_FAILURES = 10;

/**
 * How long a connection may be gone before the app hears about it. Most drops end
 * by themselves in seconds, and reconnecting takes up to 20 minutes when they don't.
 */
export const PATIENCE_MS = 20 * MINUTE_MS;
/** The end of a pairing sync can get lost. This long without a new piece means it is over. */
const QUIET_SYNC_MS = 10 * MINUTE_MS;

/**
 * `secure_delete` writes zeros over what is erased. Without it the text stays in the
 * database until the space is reused. SQLite's `-wal` file still holds a copy until
 * SQLite folds it into the database, which it does by itself every few megabytes.
 */
const SCHEMA = `
PRAGMA secure_delete = ON;
CREATE TABLE IF NOT EXISTS webhooks (
  number_id TEXT PRIMARY KEY, url TEXT NOT NULL, secret TEXT NOT NULL, events TEXT,
  tries INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, delivered_at INTEGER
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, number_id TEXT NOT NULL, event_id TEXT NOT NULL,
  body TEXT, created_at INTEGER NOT NULL,
  UNIQUE (number_id, event_id)
);
CREATE INDEX IF NOT EXISTS webhook_events_waiting ON webhook_events (number_id, id) WHERE body IS NOT NULL;
CREATE INDEX IF NOT EXISTS webhook_events_created ON webhook_events (created_at);
CREATE TABLE IF NOT EXISTS webhook_numbers (
  number_id TEXT PRIMARY KEY, phone TEXT, state TEXT, reason TEXT, until INTEGER,
  down_since INTEGER, sync_at INTEGER
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS webhook_lids (
  number_id TEXT NOT NULL, lid TEXT NOT NULL, phone TEXT NOT NULL,
  PRIMARY KEY (number_id, lid)
) WITHOUT ROWID;
`;

interface Hook {
  url: string;
  secret: string;
  /** Null means all of them, the ones a later version adds included. */
  events: string[] | null;
  tries: number;
  retryAt: number;
  failures: number;
  stopped: boolean;
  lastError: string | null;
  deliveredAt: number | null;
}

type State = "connected" | "disconnected" | "logged_out" | "restricted";

interface Line {
  id: string;
  phone: string | null;
  state: State | null;
  reason: DownReason | null;
  until: number | null;
  /** When the connection went away. Set while `state` still says connected, it is a drop nobody was told about. */
  downSince: number | null;
  /** The last piece of a pairing sync that is still going on. */
  syncAt: number | null;
}

/** A message that waited in the queue, and what became of it. */
export interface QueuedOutcome {
  /** The wuzapi user that asked for the message. Its app gets the event. */
  askedBy: string;
  /** The one it left from. Another one when the message went through the backup number. */
  numberId: string;
  messageId: string;
  /** As the app wrote it. */
  recipient: string;
  status: "sent" | "failed" | "unknown" | "canceled";
  error: string | null;
}

export interface NumberNotice {
  type: "up" | "down" | "restricted" | "logged_out";
  number: { id: string; phone?: string | null };
  /** When it started, in milliseconds. */
  since: number;
  reason?: DownReason | null;
}

export interface WebhooksOptions {
  /** Let apps use addresses on this machine and its private network, over plain http too. */
  allowPrivate?: boolean;
  /** For tests: what DNS answers. */
  resolve?: Network["resolve"];
}

export interface Webhooks {
  /**
   * `PUT|GET|DELETE /guard/webhook` and `GET /guard/phone/:lid`. `path` is what comes after
   * `/guard`. Null when the request is for somebody else.
   */
  handle(request: Request, path: string): Promise<Response | null>;
  /**
   * Give it every event wuzapi posts, before the guard itself reacts to it: the event
   * knows when a restriction ends, and `onNumber` doesn't. It throws when it could not
   * save, so wuzapi can send the event again.
   */
  onRawEvent(userId: string, contentType: string, raw: string): void;
  onOutcome(outcome: QueuedOutcome): void;
  /** What the guard found by asking wuzapi. Some changes come with no event, like a wuzapi that restarted. */
  onNumber(notice: NumberNotice): void;
  /** Sends what is due. Call it every second. */
  tick(): Promise<void>;
  /** The number is gone from wuzapi. */
  forget(userId: string): void;
}

/**
 * `123@lid`, the same with a device (`123:7@lid`), or the digits alone. In a path, `@`
 * and `:` can come encoded.
 */
const LID = /^(\d+)(?:(?::|%3A)\d+)?(?:(?:@|%40)lid)?$/i;

const whole = (value: unknown): number | null => (typeof value === "number" ? value : null);
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** When to try again, or null when trying again is pointless. */
function nextTry(reply: Reply, tries: number, now: number): number | null {
  const { status, retryAfter } = reply;
  if (status !== null && status < 500 && !LATER.has(status)) return null;
  const asked = /^\d+$/.test(retryAfter ?? "")
    ? Number(retryAfter) * SECOND_MS
    : Date.parse(retryAfter ?? "") - now || 0;
  const wait = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(tries, 10));
  return now + Math.max(wait, Math.min(asked, LONGEST_ASKED_WAIT_MS));
}

export function createWebhooks(host: GuardHost, options: WebhooksOptions = {}): Webhooks {
  const { db } = host;
  const network: Network = {
    allowPrivate: options.allowPrivate ?? false,
    ...(options.resolve && { resolve: options.resolve }),
  };
  const busy = new Set<string>();
  let sweptAt = 0;
  db.exec(SCHEMA);

  // What is saved

  function hookOf(id: string): Hook | null {
    const row = db.prepare("SELECT * FROM webhooks WHERE number_id = ?").get(id);
    if (!row) return null;
    return {
      url: text(row.url),
      secret: text(row.secret),
      events: text(row.events) ? text(row.events).split(",") : null,
      tries: whole(row.tries) ?? 0,
      retryAt: whole(row.retry_at) ?? 0,
      failures: whole(row.failures) ?? 0,
      stopped: row.stopped === 1,
      lastError: text(row.last_error) || null,
      deliveredAt: whole(row.delivered_at),
    };
  }

  function lineOf(id: string): Line {
    const row = db.prepare("SELECT * FROM webhook_numbers WHERE number_id = ?").get(id);
    const states: readonly State[] = ["connected", "disconnected", "logged_out", "restricted"];
    return {
      id,
      phone: text(row?.phone) || null,
      state: states.find((state) => state === row?.state) ?? null,
      reason: DOWN_REASONS.find((reason) => reason === row?.reason) ?? null,
      until: whole(row?.until),
      downSince: whole(row?.down_since),
      syncAt: whole(row?.sync_at),
    };
  }

  function saveLine(line: Line): void {
    db.prepare(
      `INSERT OR REPLACE INTO webhook_numbers (number_id, phone, state, reason, until, down_since, sync_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(line.id, line.phone, line.state, line.reason, line.until, line.downSince, line.syncAt);
  }

  const refOf = (id: string): NumberRef => ({ id, phone: lineOf(id).phone });

  /** The phone behind a LID, when an earlier event said which one it is. */
  function phoneBehind(id: string, lid: string): string | null {
    const row = db
      .prepare("SELECT phone FROM webhook_lids WHERE number_id = ? AND lid = ?")
      .get(id, lid);
    return text(row?.phone) || null;
  }

  const known = (id: string, address: string): string => phoneBehind(id, address) ?? address;

  // The line of events

  /** Puts an event in its number's line, unless nobody listens or it was there before. */
  function emit(event: AppEvent): void {
    const { id } = event.number;
    const hook = hookOf(id);
    if (!hook || hook.stopped || (hook.events && !hook.events.includes(event.type))) return;
    db.prepare(
      "INSERT OR IGNORE INTO webhook_events (number_id, event_id, body, created_at) VALUES (?, ?, ?, ?)"
    ).run(id, event.id, JSON.stringify(event), host.now());
  }

  /** Saves what happened on a number in one piece, then sends it. */
  function record(id: string, happened: () => void): void {
    transaction(db, happened);
    void drain(id);
  }

  /** An event the app will never get. Enough of them in a row switch the address off. */
  function lose(id: string, events: number, error: string): void {
    db.prepare(
      "UPDATE webhooks SET failures = failures + ?, last_error = ? WHERE number_id = ?"
    ).run(events, error, id);
    const hook = hookOf(id);
    if (!hook || hook.stopped || hook.failures < MAX_FAILURES) return;
    db.prepare("UPDATE webhooks SET stopped = 1 WHERE number_id = ?").run(id);
    db.prepare("UPDATE webhook_events SET body = NULL WHERE number_id = ?").run(id);
    host.log(
      `The webhook of ${lineOf(id).phone ?? id} is off: ${hook.failures} events in a row did not get through. ` +
        `The last error: ${error}. PUT /guard/webhook turns it on again.`
    );
  }

  const settle = (row: number): void =>
    void db.prepare("UPDATE webhook_events SET body = NULL WHERE id = ?").run(row);

  /** Sends one number's events, oldest first, until the line is empty or the app needs a pause. */
  async function drain(id: string): Promise<void> {
    if (busy.has(id)) return;
    busy.add(id);
    try {
      for (;;) {
        const hook = hookOf(id);
        if (!hook || hook.stopped || hook.retryAt > host.now()) break;
        const next = db
          .prepare(
            "SELECT id, body FROM webhook_events WHERE number_id = ? AND body IS NOT NULL ORDER BY id LIMIT 1"
          )
          .get(id);
        if (!next) break;
        await deliver(id, hook, Number(next.id), text(next.body));
      }
    } catch (error) {
      host.log(`The webhook of ${id}: ${String(error)}`);
    } finally {
      busy.delete(id);
    }
  }

  async function deliver(id: string, hook: Hook, row: number, body: string): Promise<void> {
    // Signed on every try, or a late one would arrive with a signature that is already too old.
    const signedAt = Math.floor(host.now() / 1000);
    const signature = createHmac("sha256", hook.secret).update(`${signedAt}.${body}`).digest("hex");
    const headers = {
      "content-type": "application/json",
      "user-agent": "wuzapi-guard",
      "x-guard-signature": `t=${signedAt},v1=${signature}`,
    };
    const reply = await post(hook.url, headers, body, network);
    const now = host.now();
    if (reply.error === null) {
      settle(row);
      db.prepare(
        `UPDATE webhooks SET tries = 0, retry_at = 0, failures = 0, last_error = NULL, delivered_at = ?
           WHERE number_id = ?`
      ).run(now, id);
      return;
    }
    // Somebody fixed the address meanwhile, so this answer says nothing about the new one.
    const current = hookOf(id);
    if (current?.url !== hook.url || current.secret !== hook.secret) return;
    const retryAt = nextTry(reply, hook.tries, now);
    if (retryAt !== null) {
      db.prepare(
        "UPDATE webhooks SET tries = tries + 1, retry_at = ?, last_error = ? WHERE number_id = ?"
      ).run(retryAt, reply.error, id);
      return;
    }
    settle(row);
    lose(id, 1, reply.error);
  }

  // The number's connection

  /** The state changed, so the app hears about it. */
  function turn(line: Line, state: State, reason: DownReason | null, until: number | null): void {
    const now = host.now();
    const back = state === "connected";
    const downSince = back ? line.downSince : (line.downSince ?? now);
    saveLine({ ...line, state, reason, until, downSince: back ? null : downSince });
    emit(
      appEvent(`number.${state}`, { id: line.id, phone: line.phone }, String(now), now, {
        downSince: iso(downSince),
        reason,
        until: iso(until),
      })
    );
  }

  function observe(id: string, sign: ConnectionSign): void {
    const now = host.now();
    const line = lineOf(id);
    const { state } = line;
    // This one restricts a number that stays connected, so connecting proves nothing about it.
    const locked = state === "restricted" && line.reason === "reachout_timelock";
    switch (sign.state) {
      case "connected":
        if (locked && line.until !== null && line.until > now) return;
        if (state !== "connected") return turn(line, "connected", null, null);
        if (line.downSince !== null) saveLine({ ...line, downSince: null, reason: null });
        return;
      case "unlocked":
        if (locked) turn(line, "connected", null, null);
        return;
      // Only a connected number can drop: the end of a QR code looks the same.
      case "disconnected":
        if (state === "connected" && line.downSince === null)
          saveLine({ ...line, downSince: now, reason: sign.reason });
        return;
      // A restriction can bring a logout with it. The restriction is the news.
      case "logged_out":
        if (state !== "logged_out" && (state !== "restricted" || locked))
          turn(line, "logged_out", sign.reason, null);
        return;
      case "restricted":
        if (state !== "restricted" || (locked && sign.reason !== line.reason))
          turn(line, "restricted", sign.reason, sign.until);
    }
  }

  function endSync(line: Line): void {
    const now = host.now();
    saveLine({ ...line, syncAt: null });
    emit(
      appEvent("number.history_synced", { id: line.id, phone: line.phone }, String(now), now, {})
    );
  }

  /** What time alone changes. Once a minute is enough. */
  function sweep(now: number): void {
    const expired = db
      .prepare(
        `SELECT number_id, count(*) AS total FROM webhook_events
           WHERE created_at <= ? AND body IS NOT NULL GROUP BY number_id`
      )
      .all(now - KEEP_UNDELIVERED_MS);
    db.prepare(
      "UPDATE webhook_events SET body = NULL WHERE created_at <= ? AND body IS NOT NULL"
    ).run(now - KEEP_UNDELIVERED_MS);
    for (const row of expired) {
      const id = text(row.number_id);
      lose(id, Number(row.total), hookOf(id)?.lastError ?? "The app did not answer for 24 hours");
    }
    db.prepare("DELETE FROM webhook_events WHERE created_at <= ?").run(now - KEEP_IDS_MS);

    const connected = "SELECT number_id FROM webhook_numbers WHERE state = 'connected'";
    for (const row of db.prepare(`${connected} AND down_since <= ?`).all(now - PATIENCE_MS)) {
      const line = lineOf(text(row.number_id));
      turn(line, "disconnected", line.reason, null);
    }
    for (const row of db.prepare(`${connected} AND sync_at <= ?`).all(now - QUIET_SYNC_MS))
      endSync(lineOf(text(row.number_id)));
  }

  function learn(id: string, raw: RawEvent): void {
    const now = host.now();
    for (const { lid, phone } of readAliases(raw))
      db.prepare(
        `INSERT INTO webhook_lids (number_id, lid, phone) VALUES (?, ?, ?)
           ON CONFLICT DO UPDATE SET phone = excluded.phone WHERE phone <> excluded.phone`
      ).run(id, lid, phone);
    const sync = lineOf(id).syncAt !== null;
    switch (raw.type) {
      // A new link: whatever stopped the old one is over, and the phone sends its old chats next.
      case "PairSuccess": {
        const line = lineOf(id);
        const phone = publicAddress(text(raw.event.ID)) || line.phone;
        const state = line.state === "connected" ? line.state : null;
        return saveLine({ ...line, phone, state, until: null, syncAt: now });
      }
      // Every later question about old chats is answered with one of these too. Those are not a new sync.
      case "HistorySync":
        if (sync) saveLine({ ...lineOf(id), syncAt: now });
        return;
      case "OfflineSyncCompleted":
        if (sync) endSync(lineOf(id));
    }
  }

  function read(id: string, raw: RawEvent): void {
    const now = host.now();
    learn(id, raw);
    const sign = readConnection(raw, now);
    if (sign) return observe(id, sign);

    const message = raw.type === "Message" && readMessage(raw.event, now)?.message;
    if (message) {
      const data = { ...message, chat: known(id, message.chat), from: known(id, message.from) };
      const at = Date.parse(message.timestamp);
      return emit(appEvent("message.received", refOf(id), message.id, at, data));
    }
    const receipt = readReceipt(raw);
    if (receipt) {
      const data = { ...receipt, chat: known(id, receipt.chat) };
      const at = Date.parse(text(raw.event.Timestamp)) || now;
      emit(appEvent("message.status", refOf(id), receiptKey(receipt), at, data));
    }
  }

  // The app's routes

  /**
   * wuzapi files the messages of a pairing sync under the LID alone, so an app that reads
   * them asks here whose they are.
   */
  async function showPhone(request: Request, address: string): Promise<Response> {
    const { id } = await callerOf(host, request);
    const [, digits] = LID.exec(address) ?? [];
    if (!digits)
      throw new Refused("bad_request", "Use a LID, like 123456789@lid, or only its digits.");
    const lid = `${digits}@lid`;
    return done({ Lid: lid, Phone: phoneBehind(id, lid) ?? dialedPhone(id, lid) });
  }

  /**
   * Core also learns pairs by asking wuzapi. It keeps a short form of the phone, so this
   * gives the one people dial.
   */
  function dialedPhone(id: string, lid: string): string | null {
    const row = db
      .prepare("SELECT phone FROM aliases WHERE number_id = ? AND lid = ?")
      .get(id, lid);
    return phoneForms(text(row?.phone)).at(-1) ?? null;
  }

  const view = (id: string, hook: Hook): Record<string, unknown> => ({
    Url: hook.url,
    Events: hook.events ?? APP_EVENTS,
    Enabled: !hook.stopped,
    Waiting: db
      .prepare(
        "SELECT count(*) AS total FROM webhook_events WHERE number_id = ? AND body IS NOT NULL"
      )
      .get(id)?.total,
    LastError: hook.lastError,
    LastDeliveredAt: hook.deliveredAt === null ? null : Math.floor(hook.deliveredAt / 1000),
  });

  /** How the number is right now, when it paired before the guard was here to see it. */
  async function meet(id: string, token: string): Promise<void> {
    try {
      const response = await host.call("/session/status", token);
      const status = object(parseObject(await response.text())?.data);
      const line = lineOf(id);
      const phone = publicAddress(text(status.jid)) || line.phone;
      const online = status.connected === true && status.loggedIn === true;
      saveLine({ ...line, phone, state: line.state ?? (online ? "connected" : null) });
    } catch (error) {
      host.log(`Could not read the status of ${id}: ${String(error)}`);
    }
  }

  async function save(request: Request): Promise<Response> {
    const { id, token } = await callerOf(host, request);
    const {
      Url,
      Events,
      RotateSecret = false,
    } = await bodyOf(request, ["Url", "Events", "RotateSecret"]);
    if (typeof Url !== "string")
      throw new Refused(
        "bad_request",
        "Url is missing. Use one like https://example.com/whatsapp."
      );
    if (typeof RotateSecret !== "boolean")
      throw new Refused("bad_request", "RotateSecret must be true or false.");
    const names: readonly string[] = APP_EVENTS;
    const valid = (name: unknown): name is AppEventType =>
      typeof name === "string" && names.includes(name);
    if (
      Events !== undefined &&
      !(Array.isArray(Events) && Events.length > 0 && Events.every(valid))
    )
      throw new Refused(
        "bad_request",
        `Events must be a list with any of these: ${names.join(", ")}. Leave it out for all.`
      );

    let url: string;
    try {
      url = (await findTarget(Url, network)).url.toString();
    } catch (error) {
      if (error instanceof BadAddress) return refuse("bad_address", error.message);
      throw error;
    }
    const { phone, state } = lineOf(id);
    if (phone === null || state === null) await meet(id, token);

    // No `await` from here on, so two first saves can't both hand out a secret.
    const earlier = hookOf(id);
    const fresh = !earlier || RotateSecret ? `whsec_${randomBytes(32).toString("hex")}` : null;
    db.prepare(
      `INSERT INTO webhooks (number_id, url, secret, events) VALUES (?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET url = excluded.url, secret = excluded.secret, events = excluded.events,
           tries = 0, retry_at = 0, failures = 0, stopped = 0, last_error = NULL`
    ).run(id, url, fresh ?? earlier?.secret ?? "", Events ? Events.join(",") : null);
    void drain(id);
    const hook = hookOf(id);
    return done({ ...(hook && view(id, hook)), ...(fresh && { Secret: fresh }) });
  }

  async function show(request: Request): Promise<Response> {
    const { id } = await callerOf(host, request);
    const hook = hookOf(id);
    return done(hook && view(id, hook));
  }

  async function remove(request: Request): Promise<Response> {
    const { id } = await callerOf(host, request);
    const { changes } = db.prepare("DELETE FROM webhooks WHERE number_id = ?").run(id);
    db.prepare("DELETE FROM webhook_events WHERE number_id = ?").run(id);
    return done({ Deleted: Number(changes) > 0 });
  }

  const routes: Record<string, (request: Request) => Promise<Response>> = {
    PUT: save,
    GET: show,
    DELETE: remove,
  };

  return {
    async handle(request, path) {
      const [, address] = /^\/phone\/([^/]+)$/.exec(path) ?? [];
      if (address) {
        if (request.method !== "GET") return refuse("bad_method", "Use GET.");
        return answering(() => showPhone(request, address));
      }
      if (path !== "/webhook") return null;
      const route = routes[request.method];
      return route
        ? answering(() => route(request))
        : refuse("bad_method", "Use PUT, GET or DELETE.");
    },

    onRawEvent(userId, _contentType, raw) {
      const parsed = parseRawEvent(raw);
      if (parsed) record(userId, () => read(userId, parsed));
    },

    onOutcome({ askedBy, numberId, messageId, recipient, status, error }) {
      const now = host.now();
      const number = refOf(askedBy);
      const message = { messageId, to: recipient, sentFrom: refOf(numberId) };
      // An id that failed can be used again, so the time is part of what makes this outcome this one.
      const key = `${messageId}:${now}`;
      record(askedBy, () =>
        emit(
          status === "sent"
            ? appEvent("message.sent", number, key, now, message)
            : appEvent("message.failed", number, key, now, { ...message, status, error })
        )
      );
    },

    onNumber({ type, number: { id, phone }, since, reason = null }) {
      record(id, () => {
        const line = lineOf(id);
        if (phone && line.phone === null) {
          line.phone = phone;
          saveLine(line);
        }
        if (type === "up") {
          // The guard asked wuzapi, so a restriction with time left on it is over too.
          observe(id, { state: "unlocked" });
          return observe(id, { state: "connected" });
        }
        if (type === "logged_out")
          return observe(id, { state: "logged_out", reason: reason ?? "session_ended" });
        if (type === "restricted") {
          if (line.state !== "restricted") turn(line, "restricted", reason, null);
          return;
        }
        // The guard already waited and tried, so this one is told at once.
        if (line.state !== null && line.state !== "connected") return;
        const downSince = line.downSince ?? since;
        turn({ ...line, downSince }, "disconnected", reason ?? "connection_lost", null);
      });
    },

    async tick() {
      const now = host.now();
      if (now - sweptAt >= MINUTE_MS) {
        sweptAt = now;
        transaction(db, () => sweep(now));
      }
      const due = db
        .prepare(
          `SELECT number_id FROM webhooks w WHERE stopped = 0 AND retry_at <= ? AND EXISTS
             (SELECT 1 FROM webhook_events e WHERE e.number_id = w.number_id AND e.body IS NOT NULL)`
        )
        .all(now);
      await Promise.all(due.map((row) => drain(text(row.number_id))));
    },

    forget(userId) {
      for (const table of ["webhooks", "webhook_events", "webhook_numbers", "webhook_lids"])
        db.prepare(`DELETE FROM ${table} WHERE number_id = ?`).run(userId);
    },
  };
}
