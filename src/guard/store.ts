/**
 * The guard's memory: one SQLite file, one process. Every call is synchronous,
 * so a decision that reads and then writes can't interleave with another one.
 *
 * ponytail: one process per file is the ceiling. Two guards in front of the same
 * wuzapi would each keep their own queue. Move this to Postgres if that day comes.
 */
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_SETTINGS, isAge, parseSettings } from "./policy.js";
import type { NumberAge, NumberSettings } from "./policy.js";
import { parseObject } from "./events.js";
import { DOWN_REASONS } from "../read-event.js";
import type { DownReason } from "../read-event.js";

/** `failed` never left. `unknown` may have arrived: wuzapi stopped answering halfway. */
export type MessageStatus = "queued" | "sending" | "sent" | "failed" | "unknown" | "canceled";
export const MESSAGE_STATUSES: readonly MessageStatus[] = [
  "queued",
  "sending",
  "sent",
  "failed",
  "unknown",
  "canceled",
];
export const isMessageStatus = (value: unknown): value is MessageStatus =>
  MESSAGE_STATUSES.some((status) => status === value);

/**
 * How a number's connection stands. The first three can come back by themselves,
 * the others wait for a person.
 * - `up`, `down`: it works, or it dropped and the guard is trying to bring it back.
 * - `restricted`: WhatsApp locked it. Reconnecting now makes that worse.
 * - `logged_out`: the phone is not linked anymore.
 * - `stopped`: someone disconnected it on purpose.
 */
export type NumberState = "up" | "down" | "restricted" | "logged_out" | "stopped";
const STATES: readonly NumberState[] = ["up", "down", "restricted", "logged_out", "stopped"];

export interface NumberRow {
  /** The wuzapi user id. */
  id: string;
  /** Its name in wuzapi. */
  name: string;
  token: string | null;
  phone: string | null;
  settings: NumberSettings;
  firstSeenAt: number;
  restrictedAt: number | null;
  /** Who the number wrote to last, when, and when the next person's turn comes. */
  turnPerson: string | null;
  turnAt: number;
  freeAt: number;
  lastEventAt: number | null;
  /** `null` until the guard sees it connected for the first time. */
  state: NumberState | null;
  stateAt: number;
  reason: DownReason | null;
  /** When the owner last heard that it is out. `null` while there is nothing to hear. */
  toldAt: number | null;
  /** Its saved chats were read, so the people in them are not strangers. */
  met: boolean;
  /**
   * Something used it through the guard: its app, the panel, or another number's app through
   * the backup. Until then it is none of the guard's business, even when events mention it.
   */
  used: boolean;
  /** wuzapi gave up on its session. One that is gone without this was closed by somebody. */
  dropped: boolean;
  /** What the owner said about the phone that links next. Today's limit doesn't change with it. */
  nextAge: NumberAge | null;
  /** WhatsApp lets it answer, but not write first to people, until then. */
  lockedUntil: number | null;
}
/** A lock that WhatsApp gave no end. It ends when WhatsApp says so. */
export const NO_END = Number.MAX_SAFE_INTEGER;

export interface MessageRow {
  row: number;
  /** The number that sends it. */
  numberId: string;
  /** The app that asked, by its own wuzapi user. Not the same one when a backup sends. */
  askedBy: string;
  messageId: string;
  person: string;
  recipient: string;
  path: string;
  preview: string;
  status: MessageStatus;
  /** This message is the one that spent a first-message slot today. */
  opened: boolean;
  /** The day that slot counts against. */
  openedOn: string | null;
  error: string | null;
  createdAt: number;
  settledAt: number | null;
  /** When this person last wrote to the number. */
  lastInAt: number | null;
}

/** What the panel shows of a message. */
export type MessageView = Pick<
  MessageRow,
  "numberId" | "askedBy" | "recipient" | "preview" | "status" | "error" | "createdAt" | "settledAt"
> & { id: number; kind: string };

export type NewMessage = Pick<
  MessageRow,
  "numberId" | "askedBy" | "messageId" | "person" | "recipient" | "path" | "preview" | "opened" | "createdAt"
> & {
  status: "queued" | "sending";
  body: string | null;
  /** A reply or a group message: it never waited, so it is in nobody's line. */
  straight?: boolean;
};

type Row = Record<string, unknown>;
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const int = (value: unknown): number | null => (typeof value === "number" ? value : null);

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS numbers (
  id TEXT PRIMARY KEY, token TEXT, phone TEXT, settings TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL, restricted_at INTEGER,
  turn_person TEXT, turn_at INTEGER NOT NULL DEFAULT 0, free_at INTEGER NOT NULL DEFAULT 0,
  last_event_at INTEGER
);
CREATE TABLE IF NOT EXISTS people (
  number_id TEXT NOT NULL, person TEXT NOT NULL, opened_on TEXT, last_in_at INTEGER, address TEXT,
  PRIMARY KEY (number_id, person)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS people_opened ON people (number_id, opened_on);
CREATE TABLE IF NOT EXISTS aliases (
  number_id TEXT NOT NULL, lid TEXT NOT NULL, phone TEXT NOT NULL,
  PRIMARY KEY (number_id, lid)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, number_id TEXT NOT NULL, message_id TEXT NOT NULL,
  person TEXT NOT NULL, recipient TEXT NOT NULL, path TEXT NOT NULL, preview TEXT NOT NULL,
  body TEXT, status TEXT NOT NULL, opened INTEGER NOT NULL, error TEXT,
  created_at INTEGER NOT NULL, settled_at INTEGER,
  UNIQUE (number_id, message_id)
);
CREATE INDEX IF NOT EXISTS messages_status ON messages (status, number_id, id);
`;

/** Columns the first version didn't have. An older file gets them when it opens. */
const ADDED_COLUMNS = [
  ["numbers", "name", "TEXT"],
  ["numbers", "backup", "TEXT"],
  ["numbers", "state", "TEXT"],
  ["numbers", "state_at", "INTEGER"],
  ["numbers", "reason", "TEXT"],
  ["numbers", "told_at", "INTEGER"],
  ["numbers", "met", "INTEGER"],
  ["numbers", "used", "INTEGER"],
  ["numbers", "dropped", "INTEGER"],
  ["numbers", "next_age", "TEXT"],
  ["numbers", "locked_until", "INTEGER"],
  ["numbers", "quiet", "TEXT"],
  ["messages", "asked_by", "TEXT"],
  ["messages", "straight", "INTEGER"],
] as const;
/** Until then a number with a token had its chats read, and every message left from the number that asked. */
const FILL_COLUMNS = `
UPDATE numbers SET met = token IS NOT NULL WHERE met IS NULL;
UPDATE numbers SET used = met WHERE used IS NULL;
UPDATE messages SET asked_by = number_id WHERE asked_by IS NULL;
CREATE INDEX IF NOT EXISTS messages_asked ON messages (asked_by, message_id);
`;

export const SENDER_REMOVED = "The number that would send this was removed";
export const PHONE_CHANGED = "Another phone was paired on this number";
export const STOPPED_HALFWAY =
  "The guard stopped while sending. Check the chat before you send it again.";

const MESSAGE_COLUMNS = `m.id, m.number_id, m.message_id, m.person, m.recipient, m.path, m.preview,
  m.asked_by, m.status, m.opened, m.error, m.created_at, m.settled_at, p.last_in_at, p.opened_on`;
const MESSAGES = `SELECT ${MESSAGE_COLUMNS} FROM messages m
  LEFT JOIN people p ON p.number_id = m.number_id AND p.person = m.person`;

function toNumber(row: Row): NumberRow {
  const saved = parseSettings({
    ...parseObject(text(row.settings) ?? ""),
    quiet: parseObject(text(row.quiet) ?? ""),
  });
  return {
    id: text(row.id) ?? "",
    name: text(row.name) ?? "",
    token: text(row.token),
    phone: text(row.phone),
    settings: {
      ...DEFAULT_SETTINGS,
      ...("settings" in saved ? saved.settings : {}),
      backup: text(row.backup),
    },
    firstSeenAt: int(row.first_seen_at) ?? 0,
    restrictedAt: int(row.restricted_at),
    turnPerson: text(row.turn_person),
    turnAt: int(row.turn_at) ?? 0,
    freeAt: int(row.free_at) ?? 0,
    lastEventAt: int(row.last_event_at),
    state: STATES.find((state) => state === row.state) ?? null,
    stateAt: int(row.state_at) ?? 0,
    reason: DOWN_REASONS.find((reason) => reason === row.reason) ?? null,
    toldAt: int(row.told_at),
    met: row.met === 1,
    used: row.used === 1,
    dropped: row.dropped === 1,
    nextAge: isAge(row.next_age) ? row.next_age : null,
    lockedUntil: int(row.locked_until),
  };
}

function toMessage(row: Row): MessageRow {
  return {
    row: int(row.id) ?? 0,
    numberId: text(row.number_id) ?? "",
    askedBy: text(row.asked_by) ?? "",
    messageId: text(row.message_id) ?? "",
    person: text(row.person) ?? "",
    recipient: text(row.recipient) ?? "",
    path: text(row.path) ?? "",
    preview: text(row.preview) ?? "",
    status: isMessageStatus(row.status) ? row.status : "unknown",
    opened: row.opened === 1,
    openedOn: text(row.opened_on),
    error: text(row.error),
    createdAt: int(row.created_at) ?? 0,
    settledAt: int(row.settled_at),
    lastInAt: int(row.last_in_at),
  };
}

export class GuardStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    // The file holds number tokens and the text of waiting messages: owner only.
    if (path !== ":memory:") closeSync(openSync(path, "a", 0o600));
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    this.together(() => {
      for (const [table, column, type] of ADDED_COLUMNS) {
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
        if (!columns.some(({ name }) => name === column))
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
      this.db.exec(FILL_COLUMNS);
    });
  }

  /** All of it or none of it. */
  private together(work: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /** The secret in the events address. Made once and kept, so a restart doesn't change the address. */
  eventsKey(): string {
    this.db
      .prepare("INSERT OR IGNORE INTO meta (name, value) VALUES ('events_key', ?)")
      .run(randomBytes(24).toString("base64url"));
    const row = this.db.prepare("SELECT value FROM meta WHERE name = 'events_key'").get();
    return text(row?.value) ?? "";
  }

  // Numbers

  number(id: string): NumberRow | null {
    const row = this.db.prepare("SELECT * FROM numbers WHERE id = ?").get(id);
    return row ? toNumber(row) : null;
  }

  numbers(): NumberRow[] {
    return this.db.prepare("SELECT * FROM numbers").all().map(toNumber);
  }

  /** The number an app's token belongs to, for when wuzapi can't say. */
  numberWith(token: string): NumberRow | null {
    const row = this.db.prepare("SELECT * FROM numbers WHERE token = ?").get(token);
    return row ? toNumber(row) : null;
  }

  createNumber(id: string, age: NumberAge, now: number): NumberRow {
    const row: NumberRow = {
      id,
      name: "",
      token: null,
      phone: null,
      settings: { ...DEFAULT_SETTINGS, age },
      firstSeenAt: now,
      restrictedAt: null,
      turnPerson: null,
      turnAt: 0,
      freeAt: 0,
      lastEventAt: null,
      state: null,
      stateAt: now,
      reason: null,
      toldAt: null,
      met: false,
      used: false,
      dropped: false,
      nextAge: null,
      lockedUntil: null,
    };
    this.saveNumber(row);
    return row;
  }

  saveNumber(number: NumberRow): void {
    // These two have columns of their own: an older guard throws away settings it doesn't know.
    const { backup, quiet, ...settings } = number.settings;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO numbers (id, name, token, phone, backup, settings, first_seen_at,
           restricted_at, turn_person, turn_at, free_at, last_event_at, state, state_at, reason,
           told_at, met, used, dropped, next_age, locked_until, quiet)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        number.id,
        number.name,
        number.token,
        number.phone,
        backup,
        JSON.stringify(settings),
        number.firstSeenAt,
        number.restrictedAt,
        number.turnPerson,
        number.turnAt,
        number.freeAt,
        number.lastEventAt,
        number.state,
        number.stateAt,
        number.reason,
        number.toldAt,
        number.met ? 1 : 0,
        number.used ? 1 : 0,
        number.dropped ? 1 : 0,
        number.nextAge,
        number.lockedUntil,
        quiet && JSON.stringify(quiet)
      );
  }

  // People

  person(numberId: string, person: string): { lastInAt: number | null } | null {
    const row = this.db
      .prepare("SELECT last_in_at FROM people WHERE number_id = ? AND person = ?")
      .get(numberId, person);
    return row ? { lastInAt: int(row.last_in_at) } : null;
  }

  /** They wrote. The slot a first message spent stays spent. */
  hear(numberId: string, person: string, at: number): void {
    this.db
      .prepare(
        `INSERT INTO people (number_id, person, last_in_at) VALUES (?, ?, ?)
         ON CONFLICT DO UPDATE SET last_in_at = max(coalesce(last_in_at, 0), excluded.last_in_at)`
      )
      .run(numberId, person, at);
  }

  /** Someone the number already talks to: free, and nothing changes if they are here already. */
  know(numberId: string, people: string[]): void {
    const insert = this.db.prepare("INSERT OR IGNORE INTO people (number_id, person) VALUES (?, ?)");
    this.together(() => {
      for (const person of people) insert.run(numberId, person);
    });
  }

  /** The first message to a stranger spends one of this day's slots. One that waited spends the day it leaves. */
  open(numberId: string, person: string, day: string): void {
    this.db
      .prepare(
        `INSERT INTO people (number_id, person, opened_on) VALUES (?, ?, ?)
         ON CONFLICT DO UPDATE SET opened_on = excluded.opened_on`
      )
      .run(numberId, person, day);
  }

  /** The address WhatsApp itself uses for a person, once it told us. */
  address(numberId: string, person: string): string | null {
    const row = this.db
      .prepare("SELECT address FROM people WHERE number_id = ? AND person = ?")
      .get(numberId, person);
    return text(row?.address);
  }

  saveAddress(numberId: string, person: string, address: string): void {
    this.db
      .prepare("UPDATE people SET address = ? WHERE number_id = ? AND person = ?")
      .run(address, numberId, person);
  }

  openedOn(numberId: string, day: string): number {
    const row = this.db
      .prepare("SELECT count(*) AS total FROM people WHERE number_id = ? AND opened_on = ?")
      .get(numberId, day);
    return int(row?.total) ?? 0;
  }

  /** Gives the slot back, or hands it to the next message waiting for the same person. */
  private giveBack(message: MessageRow): void {
    const row = this.db.prepare("SELECT opened FROM messages WHERE id = ?").get(message.row);
    if (row?.opened !== 1) return;
    const passed = this.db
      .prepare(
        `UPDATE messages SET opened = 1 WHERE id = (SELECT min(id) FROM messages
           WHERE number_id = ? AND person = ? AND status = 'queued')`
      )
      .run(message.numberId, message.person);
    if (passed.changes) return;
    this.db
      .prepare("DELETE FROM people WHERE number_id = ? AND person = ? AND last_in_at IS NULL")
      .run(message.numberId, message.person);
    this.db
      .prepare("UPDATE people SET opened_on = NULL WHERE number_id = ? AND person = ?")
      .run(message.numberId, message.person);
  }

  /** The phone behind a LID, when an event told us. wuzapi also takes a LID as bare digits. */
  resolve(numberId: string, person: string): string {
    const lid = person.endsWith("@lid") ? person : `${person}@lid`;
    const row = this.db
      .prepare("SELECT phone FROM aliases WHERE number_id = ? AND lid = ?")
      .get(numberId, lid);
    return text(row?.phone) ?? person;
  }

  /** Files everything known under a LID under its phone from now on. */
  alias(numberId: string, lid: string, phone: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO aliases (number_id, lid, phone) VALUES (?, ?, ?)")
      .run(numberId, lid, phone);
    const moved = this.db
      .prepare(
        `INSERT INTO people (number_id, person, opened_on, last_in_at)
         SELECT number_id, ?, opened_on, last_in_at FROM people WHERE number_id = ? AND person = ?
         ON CONFLICT DO UPDATE SET
           last_in_at = nullif(max(coalesce(last_in_at, 0), coalesce(excluded.last_in_at, 0)), 0)`
      )
      .run(phone, numberId, lid);
    if (!moved.changes) return;
    this.db.prepare("DELETE FROM people WHERE number_id = ? AND person = ?").run(numberId, lid);
    this.db
      .prepare("UPDATE messages SET person = ? WHERE number_id = ? AND person = ?")
      .run(phone, numberId, lid);
  }

  /**
   * The number is gone from wuzapi, so its token, its people and its queue go too.
   * Returns the messages of other apps that waited on it: they fail, and stay for
   * whoever asked.
   */
  remove(numberId: string, now: number): MessageRow[] {
    const orphans = this.pending(numberId).filter(
      (message) => message.status === "queued" && message.askedBy !== numberId
    );
    for (const message of orphans)
      this.settle(message, "failed", SENDER_REMOVED, now);
    // What it asked of a backup gives its slots back before it goes.
    for (const message of this.askedBy(numberId, "queued"))
      this.settle(message, "canceled", null, now);
    this.db.prepare("DELETE FROM messages WHERE asked_by = ?").run(numberId);
    for (const table of ["people", "aliases"])
      this.db.prepare(`DELETE FROM ${table} WHERE number_id = ?`).run(numberId);
    this.db.prepare("UPDATE numbers SET backup = NULL WHERE backup = ?").run(numberId);
    this.db.prepare("DELETE FROM numbers WHERE id = ?").run(numberId);
    return orphans;
  }

  /**
   * Another phone paired on this user: its people are strangers, and nothing
   * waiting is its own. Returns the messages that will not go out.
   */
  forget(numberId: string, now: number): MessageRow[] {
    const waiting = this.pending(numberId).filter((message) => message.status === "queued");
    this.db.prepare("DELETE FROM people WHERE number_id = ?").run(numberId);
    this.db.prepare("DELETE FROM aliases WHERE number_id = ?").run(numberId);
    this.db
      .prepare(
        `UPDATE messages SET status = 'canceled', body = NULL, settled_at = ?, error = ?
         WHERE number_id = ? AND status = 'queued'`
      )
      .run(now, PHONE_CHANGED, numberId);
    return waiting;
  }

  // Messages

  /** Fails on a duplicate id unless the earlier one never left. */
  addMessage(message: NewMessage): MessageRow {
    this.db
      .prepare(
        `DELETE FROM messages WHERE asked_by = ? AND message_id = ?
           AND status IN ('failed', 'canceled')`
      )
      .run(message.askedBy, message.messageId);
    this.db
      .prepare(
        `INSERT INTO messages (number_id, asked_by, message_id, person, recipient, path, preview,
           body, status, opened, straight, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        message.numberId,
        message.askedBy,
        message.messageId,
        message.person,
        message.recipient,
        message.path,
        message.preview,
        message.body,
        message.status,
        message.opened ? 1 : 0,
        message.straight ? 1 : 0,
        message.createdAt
      );
    const saved = this.message(message.numberId, message.messageId);
    if (!saved) throw new Error("The message was not saved");
    return saved;
  }

  /** Whichever number it left from. A try that never left counts less than one that did. */
  asked(askedBy: string, messageId: string): MessageRow | null {
    const row = this.db
      .prepare(
        `${MESSAGES} WHERE m.asked_by = ? AND m.message_id = ?
           ORDER BY m.status IN ('failed', 'canceled'), m.id DESC LIMIT 1`
      )
      .get(askedBy, messageId);
    return row ? toMessage(row) : null;
  }

  /** What an app asked for in the last days, newest first. */
  askedBy(askedBy: string, status: MessageStatus | null = null, limit = -1): MessageRow[] {
    return this.db
      .prepare(
        `${MESSAGES} WHERE m.asked_by = ? AND m.status = ifnull(?, m.status)
           ORDER BY m.id DESC LIMIT ?`
      )
      .all(askedBy, status, limit)
      .map(toMessage);
  }

  message(numberId: string, messageId: string): MessageRow | null {
    const row = this.db
      .prepare(`${MESSAGES} WHERE m.number_id = ? AND m.message_id = ?`)
      .get(numberId, messageId);
    return row ? toMessage(row) : null;
  }

  messageAt(row: number): MessageRow | null {
    const found = this.db.prepare(`${MESSAGES} WHERE m.id = ?`).get(row);
    return found ? toMessage(found) : null;
  }

  body(row: number): string {
    return text(this.db.prepare("SELECT body FROM messages WHERE id = ?").get(row)?.body) ?? "";
  }

  /** Everything in one number's queue, oldest first. What left outside the queue holds nobody back. */
  pending(numberId: string): MessageRow[] {
    return this.db
      .prepare(`${MESSAGES} WHERE m.status IN ('queued', 'sending') AND m.straight IS NOT 1
           AND m.number_id = ? ORDER BY m.id`)
      .all(numberId)
      .map(toMessage);
  }

  /** Messages that already went out, failed or were canceled, newest first. */
  recent(limit: number): MessageRow[] {
    return this.db
      .prepare(
        `${MESSAGES} WHERE m.status NOT IN ('queued', 'sending') ORDER BY m.settled_at DESC LIMIT ?`
      )
      .all(limit)
      .map(toMessage);
  }

  numbersWaiting(): string[] {
    return this.db
      .prepare("SELECT DISTINCT number_id FROM messages WHERE status = 'queued'")
      .all()
      .flatMap((row) => text(row.number_id) ?? []);
  }

  /** Takes a waiting message to send it. False when someone canceled it first. */
  claim(row: number): boolean {
    return (
      this.db
        .prepare("UPDATE messages SET status = 'sending' WHERE id = ? AND status = 'queued'")
        .run(row).changes === 1
    );
  }

  requeue(row: number): void {
    this.db.prepare("UPDATE messages SET status = 'queued' WHERE id = ?").run(row);
  }

  /**
   * The text goes away the moment the message is no longer waiting. A message
   * WhatsApp refused still reached WhatsApp, so its slot stays spent.
   */
  settle(
    message: MessageRow,
    status: "sent" | "failed" | "unknown" | "canceled",
    error: string | null,
    now: number,
    refused = false
  ): void {
    this.db
      .prepare(
        `UPDATE messages SET status = ?, error = ?, settled_at = ?, body = NULL, preview = ''
         WHERE id = ?`
      )
      .run(status, error, now, message.row);
    if ((status === "failed" && !refused) || status === "canceled") this.giveBack(message);
  }

  /**
   * After a crash: what was on its way may have arrived, so it is never sent again.
   * Returns the ones that had waited, because nobody is there to read their answer.
   */
  recover(now: number): MessageRow[] {
    const waited = this.db
      .prepare(`${MESSAGES} WHERE m.status = 'sending' AND m.body IS NOT NULL ORDER BY m.id`)
      .all()
      .map(toMessage);
    this.db
      .prepare(
        `UPDATE messages SET status = 'unknown', body = NULL, preview = '', settled_at = ?,
           error = ? WHERE status = 'sending'`
      )
      .run(now, STOPPED_HALFWAY);
    return waited;
  }

  prune(before: number): void {
    this.db.prepare("DELETE FROM messages WHERE settled_at < ?").run(before);
  }
}
