/**
 * One-time codes: the guard makes a code, sends it over WhatsApp and checks what
 * the person typed. The app keeps nothing.
 *
 * Someone is standing at a login form, so a code never waits in the queue. It
 * still spends one of the day's first messages when the person is new.
 */
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { list, object, parseObject, text } from "./events.js";
import { NOT_ON_WHATSAPP, readOutcome } from "./outcome.js";
import { personKey, phoneForms } from "./policy.js";
import type { Json } from "./events.js";
import type { GuardHost } from "./host.js";

const CODE_TTL_MS = 5 * 60_000;
/** A loop that asks for codes must not become a way to buzz a stranger's phone. */
const RESEND_WAIT_MS = 60_000;
/** Wrong guesses before a code is dead. Without this, a script walks six digits in minutes. */
const MAX_ATTEMPTS = 5;
const DEFAULT_LENGTH = 6;
const TEMPLATE_MAX_LENGTH = 1000;
const DEFAULT_TEMPLATE = "{code} is your verification code. It expires in {minutes} minutes.";

/** Why a request was refused, and its HTTP status. Apps branch on these names, so they never change. */
const STATUS = {
  bad_request: 400,
  bad_phone: 400,
  not_on_whatsapp: 400,
  unauthorized: 401,
  not_found: 404,
  code_just_sent: 409,
  wrong_code: 422,
  daily_limit: 429,
  not_sent: 502,
  unavailable: 503,
  may_have_arrived: 504,
} as const;
export type RefusalCode = keyof typeof STATUS;

export class Refused extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string,
    /** Seconds until it is worth trying again, when somebody knows. */
    readonly retryAfter?: number
  ) {
    super(message);
  }

  /**
   * wuzapi's error envelope, with the name in `data.Code`. It isn't beside `code`
   * because Go and C# read JSON names without looking at case, and would take one for the other.
   */
  answer(): Response {
    const code = STATUS[this.code];
    const wait = this.retryAfter;
    const data = { Code: this.code, ...(wait !== undefined && { RetryAfter: wait }) };
    return Response.json(
      { code, error: this.message, data, success: false },
      { status: code, ...(wait !== undefined && { headers: { "retry-after": String(wait) } }) }
    );
  }
}

export const done = (data: unknown): Response => Response.json({ code: 200, data, success: true });

/** Runs a route, and turns what it refused into an answer. */
export async function answering(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refused) return error.answer();
    throw error;
  }
}

/** The number behind the request's `token` header. */
export async function callerOf(
  host: GuardHost,
  request: Request
): Promise<{ id: string; token: string }> {
  const token = request.headers.get("token") ?? "";
  let who: { id: string } | null;
  try {
    who = token ? await host.whoIs(token) : null;
  } catch {
    throw new Refused("unavailable", "The guard can't reach wuzapi. Check that it is running.");
  }
  if (!who)
    throw new Refused("unauthorized", "Send the number's wuzapi token in the `token` header.");
  return { id: who.id, token };
}

/** The request's JSON. A field nobody reads is refused, so a typo in one is not silence. */
export async function bodyOf(request: Request, fields: readonly string[]): Promise<Json> {
  const raw = await request.text();
  const body = raw.trim() === "" ? {} : parseObject(raw);
  if (!body) throw new Refused("bad_request", "The body must be a JSON object.");
  const unknown = Object.keys(body).find((name) => !fields.includes(name));
  if (unknown !== undefined)
    throw new Refused("bad_request", `Unknown field: ${unknown}. Use ${fields.join(", ")}.`);
  return body;
}

/** The digits as they were written, and the person they belong to in any form. */
export function phoneOf(value: unknown): { phone: string; person: string } {
  const [phone = ""] = phoneForms(text(value));
  const person = personKey(phone);
  if (!person || !/^[1-9]\d{7,14}$/.test(phone))
    throw new Refused(
      "bad_phone",
      "Phone must be a phone number with its country code, for example 14155550100."
    );
  return { phone, person };
}

export function templateOf(value: unknown): string {
  const template = text(value).trim();
  if (!template.includes("{code}"))
    throw new Refused("bad_request", "Template must have {code} where the code goes.");
  if (template.length > TEMPLATE_MAX_LENGTH)
    throw new Refused("bad_request", `Template can have up to ${TEMPLATE_MAX_LENGTH} characters.`);
  return template;
}

/** `from` is the backup number that sent it, when it wasn't the app's own. */
export interface Sent {
  id: string;
  from: string | null;
}

/**
 * Sends one code message at once. Throws `Refused` when it didn't leave, and
 * with `may_have_arrived` when nobody can say.
 */
export async function deliver(
  host: GuardHost,
  token: string,
  phone: string,
  body: string
): Promise<Sent> {
  const message = { Phone: phone, Body: body };
  const response = await host.send(token, "/chat/send/text", message, { atOnce: true });
  const raw = await response.text();
  const { status, error, offline } = readOutcome(response.status, raw);
  // 504 is the guard's own answer for a wuzapi that went silent halfway.
  if (status === "unknown" || response.status === 504)
    throw new Refused(
      "may_have_arrived",
      "WhatsApp didn't confirm the code in time. It probably arrived, so let the person type it."
    );
  if (status === "sent") {
    const { Id } = object(parseObject(raw)?.data);
    return { id: text(Id), from: response.headers.get("x-guard-from") };
  }
  const reason = error ?? "";
  const retryAfter = Number(response.headers.get("retry-after")) || undefined;
  if (response.status === 429) throw new Refused("daily_limit", reason, retryAfter);
  if (response.status === 401) throw new Refused("unauthorized", reason);
  // The guard's own answers: 502 when it can't reach wuzapi, and 503 while WhatsApp
  // lets the number write only to people who wrote to it.
  if (offline || response.status === 502 || response.status === 503)
    throw new Refused(
      "unavailable",
      "No WhatsApp number can send right now. Check it at /guard.",
      retryAfter
    );
  if (NOT_ON_WHATSAPP.test(reason))
    throw new Refused("not_on_whatsapp", "This phone number is not on WhatsApp.");
  throw new Refused("not_sent", `The code was not sent: ${reason}`);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, number_id TEXT NOT NULL, person TEXT NOT NULL,
  phone TEXT NOT NULL, hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS codes_person ON codes (number_id, person, id);
`;

/** Every code has the same chance, and `000123` keeps its zeros. */
const newCode = (length: number): string =>
  String(randomInt(0, 10 ** length)).padStart(length, "0");

/** Salted with the number and the person: a bare hash of six digits is a table of a million lines. */
const hashOf = (numberId: string, person: string, code: string): string =>
  createHash("sha256").update(`${numberId}:${person}:${code}`).digest("hex");

const sameHash = (a: string, b: string): boolean => {
  const [left, right] = [Buffer.from(a, "hex"), Buffer.from(b, "hex")];
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * `POST /guard/codes` and `POST /guard/codes/check`. `path` is what comes after
 * `/guard`. Null when the request is for somebody else.
 */
export function createCodes(host: GuardHost): {
  handle(request: Request, path: string): Promise<Response | null>;
  /** The user is gone from wuzapi, and so are its codes. */
  forget(userId: string): void;
} {
  const { db } = host;
  db.exec(SCHEMA);

  /**
   * The phone as WhatsApp files it. Brazil, Mexico and Argentina have two forms,
   * and only one of them has an account. As it was written, when WhatsApp can't say.
   */
  async function confirmed(phone: string, token: string): Promise<string> {
    const forms = phoneForms(phone);
    if (forms.length < 2 || !token) return phone;
    try {
      const response = await host.call("/user/check", token, { Phone: forms });
      const user = list(object(parseObject(await response.text())?.data).Users)
        .map(object)
        .find((found) => found.IsInWhatsapp === true);
      // The JID can be a LID, which has no phone in it. `Query` is the form that was asked.
      const [form] = [user?.JID, user?.Query].flatMap((address) =>
        phoneForms(text(address)).slice(0, 1)
      );
      return form ?? phone;
    } catch {
      return phone;
    }
  }

  /** The app's own token, or the backup's when the backup sent it: only an online number can ask. */
  function tokenOf(sent: Sent, own: string): string {
    if (!sent.from) return own;
    return text(db.prepare("SELECT token FROM numbers WHERE id = ?").get(sent.from)?.token);
  }

  async function send(request: Request): Promise<Response> {
    const { id: numberId, token } = await callerOf(host, request);
    const input = await bodyOf(request, ["Phone", "Template", "Length", "Reveal"]);
    const { phone, person } = phoneOf(input.Phone);
    const template = input.Template === undefined ? DEFAULT_TEMPLATE : templateOf(input.Template);
    const length = input.Length ?? DEFAULT_LENGTH;
    if (typeof length !== "number" || !Number.isInteger(length) || length < 4 || length > 10)
      throw new Refused("bad_request", "Length must be a whole number from 4 to 10.");
    if (input.Reveal !== undefined && typeof input.Reveal !== "boolean")
      throw new Refused("bad_request", "Reveal must be true or false.");

    // From here to the send there is no `await`, so two requests can't both get a code.
    const now = host.now();
    db.prepare("DELETE FROM codes WHERE expires_at <= ?").run(now);
    const last = db
      .prepare("SELECT max(created_at) AS at FROM codes WHERE number_id = ? AND person = ?")
      .get(numberId, person)?.at;
    const wait = typeof last === "number" ? Math.ceil((last + RESEND_WAIT_MS - now) / 1000) : 0;
    if (wait > 0)
      throw new Refused(
        "code_just_sent",
        `A code was just sent to this phone. Wait ${wait} seconds before you send another.`,
        wait
      );

    // Saved before it is sent: a code that arrives and can't be checked is worse than a dead row.
    const code = newCode(length);
    const { lastInsertRowid: row } = db
      .prepare(
        `INSERT INTO codes (number_id, person, phone, hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(numberId, person, phone, hashOf(numberId, person, code), now, now + CODE_TTL_MS);
    const words = template
      .replaceAll("{code}", code)
      .replaceAll("{minutes}", String(CODE_TTL_MS / 60_000));
    let sent: Sent;
    try {
      sent = await deliver(host, token, phone, words);
    } catch (error) {
      // It never left, so the next try doesn't wait and an earlier code still counts.
      // One that may have arrived stays: the person could be typing it.
      if (error instanceof Refused && error.code !== "may_have_arrived")
        db.prepare("DELETE FROM codes WHERE id = ?").run(row);
      throw error;
    }

    const known = await confirmed(phone, tokenOf(sent, token));
    db.prepare("UPDATE codes SET phone = ? WHERE id = ?").run(known, row);
    return done({
      Phone: known,
      ExpiresIn: CODE_TTL_MS / 1000,
      Id: sent.id,
      ...(input.Reveal === true && { Code: code }),
    });
  }

  /** A right code answers 200 once. Anything else is an error, so a forgotten `if` lets nobody in. */
  async function check(request: Request): Promise<Response> {
    const { id: numberId } = await callerOf(host, request);
    const input = await bodyOf(request, ["Phone", "Code"]);
    const { person } = phoneOf(input.Phone);
    const code = text(input.Code).trim();
    if (!code) throw new Refused("bad_request", "Code must be what the person typed, as text.");

    // The guess counts before anyone looks at it, and only the newest code can be guessed.
    const row = db
      .prepare(
        `UPDATE codes SET attempts = attempts + 1
         WHERE id = (SELECT max(id) FROM codes WHERE number_id = ? AND person = ?)
           AND expires_at > ? AND attempts < ?
         RETURNING hash, phone`
      )
      .get(numberId, person, host.now(), MAX_ATTEMPTS);
    // One answer for no code, an old one, a dead one and a wrong one: a guesser learns nothing.
    if (!row || !sameHash(text(row.hash), hashOf(numberId, person, code)))
      throw new Refused("wrong_code", "This code is wrong or has expired.");
    db.prepare("DELETE FROM codes WHERE number_id = ? AND person = ?").run(numberId, person);
    return done({ Phone: text(row.phone), Valid: true });
  }

  return {
    async handle(request, path) {
      if (request.method !== "POST") return null;
      if (path === "/codes") return answering(() => send(request));
      if (path === "/codes/check") return answering(() => check(request));
      return null;
    },
    forget(userId) {
      db.prepare("DELETE FROM codes WHERE number_id = ?").run(userId);
    },
  };
}
