/**
 * The guard sits in front of a wuzapi server and speaks the same API. Point an
 * app at it instead of at wuzapi and every route works as before, except that a
 * message to someone who hasn't written lately takes its turn.
 *
 * What happens to a send:
 *  - a reply to someone who wrote in the last 24 hours goes out at once;
 *  - a message to a group or a channel goes out at once;
 *  - anything else goes out when the number's turn is free, one person at a
 *    time, 15 to 25 minutes apart. The app gets `Details: "Queued"` and the
 *    message id right away;
 *  - a first message to a stranger also spends one of the number's daily slots.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { list, object, parseEvent, parseObject, text } from "./events.js";
import {
  gapMs,
  localDay,
  msToMidnight,
  parseSettings,
  personKey,
  phoneForms,
  recommendedPerDay,
  REPLY_WINDOW_MS,
  TURN_MS,
  typingMs,
} from "./policy.js";
import { GuardStore } from "./store.js";
import type { GuardEvent, Json } from "./events.js";
import type { MessageRow, MessageView, NumberRow } from "./store.js";

export type { MessageStatus } from "./store.js";
export type { NumberAge, NumberSettings } from "./policy.js";

export interface GuardOptions {
  /** Where wuzapi answers, for example `http://localhost:8080`. */
  url: string;
  /** The SQLite file. Default: `wuzapi-guard.db` in the current folder. */
  db?: string;
  /** Where `WUZAPI_GLOBAL_WEBHOOK` pointed before the guard. Every event still gets there, unchanged. */
  eventsTo?: string;
  /** Called with one line when something needs a look. Default: `console.warn`. */
  log?: (line: string) => void;
  /** For tests: the clock, the dice and the pause. */
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

/** Routes under `/chat/send/` that change an existing message rather than send a new one. */
const NON_SEND_ROUTES = new Set(["/chat/send/edit"]);

/** Every other `/chat/send/*` route writes to somebody, including `/raw`, `/carousel` and `/voice`. */
const isSendRoute = (pathname: string): boolean =>
  pathname.startsWith("/chat/send/") && !NON_SEND_ROUTES.has(pathname);

type ForwardBody = ReadableStream<Uint8Array<ArrayBuffer>> | Uint8Array<ArrayBuffer> | string | null;

const SEND_TIMEOUT_MS = 120_000;
const CALL_TIMEOUT_MS = 15_000;
const TOKEN_TTL_MS = 60_000;
/** How long to leave an offline number alone before asking again. */
const OFFLINE_RETRY_MS = 60_000;
const KEEP_SETTLED_MS = 7 * 86_400_000;
/** A connection's own headers, and lengths that change when a body is rewritten. */
const HOP_HEADERS = [
  "connection",
  "content-encoding",
  "content-length",
  "expect",
  "host",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
];
const FILE_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

interface Outcome {
  status: "sent" | "failed" | "unknown";
  error: string | null;
  /** The number has no live connection, so nothing left. */
  offline: boolean;
  /** WhatsApp itself said no. The attempt counts, or the next one would follow at once. */
  refused: boolean;
}
interface Sender {
  id: string;
  online: boolean;
}

/** wuzapi's own envelope, so an app reads the guard's answers with the code it already has. */
function answer(code: number, body: unknown, headers: Record<string, string> = {}): Response {
  const envelope =
    code < 400 ? { code, data: body, success: true } : { code, error: body, success: false };
  return Response.json(envelope, { status: code, headers });
}

const cantReach = (): Response =>
  answer(502, "The guard can't reach wuzapi. Check that it is running.");

/** Go matches JSON names without looking at case, so `phone` and `Phone` are the same field. */
function fieldName(body: Json, name: string): string {
  if (name in body) return name;
  return Object.keys(body).find((key) => key.toLowerCase() === name.toLowerCase()) ?? name;
}

const field = (body: Json, name: string): string => text(body[fieldName(body, name)]);

type ParsedSend =
  | { kind: "json"; raw: string; body: Json | null; recipient: string; requestedId: string }
  | {
      kind: "multipart";
      bytes: Uint8Array<ArrayBuffer>;
      parsed: boolean;
      recipient: string;
      requestedId: string;
    };

/** Case-insensitive text field from a multipart form (e.g. `Phone` or `phone`). */
function formField(form: FormData, name: string): string {
  const lower = name.toLowerCase();
  for (const [key, value] of form.entries()) {
    if (key.toLowerCase() === lower && typeof value === "string") return value;
  }
  return "";
}

async function parseSendPayload(request: Request, recipientField: string): Promise<ParsedSend> {
  const isMultipart = (request.headers.get("content-type") ?? "")
    .toLowerCase()
    .includes("multipart/form-data");
  if (isMultipart) {
    const bytes = new Uint8Array(await request.arrayBuffer());
    try {
      const form = await new Request(request.url, {
        method: "POST",
        headers: request.headers,
        body: bytes,
      }).formData();
      return {
        kind: "multipart",
        bytes,
        parsed: true,
        recipient: formField(form, recipientField),
        requestedId: formField(form, "Id"),
      };
    } catch {
      return { kind: "multipart", bytes, parsed: false, recipient: "", requestedId: "" };
    }
  }
  const raw = await request.text();
  const body = parseObject(raw);
  return {
    kind: "json",
    raw,
    body,
    recipient: body ? field(body, recipientField) : "",
    requestedId: body ? field(body, "Id") : "",
  };
}

const tokenOf = (request: Request, url: URL): string =>
  request.headers.get("token") || url.searchParams.get("token") || "";

/** What the person will read, for the panel and for how long typing takes. */
const wordsOf = (body: Json): string =>
  field(body, "Body") || field(body, "Caption") || field(body, "header") || field(body, "Name");

/** The format WhatsApp's own web client uses. */
const newMessageId = (): string => `3EB0${randomBytes(9).toString("hex").toUpperCase()}`;

const sameSecret = (a: string, b: string): boolean =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/** No connection, or it dropped while whatsmeow was still looking the person up. */
const OFFLINE =
  /no session|websocket not connected|not logged in|contain a device JID|disconnected before info query/i;
/** How wuzapi starts an error that came from the send itself. Any other error is from before it. */
const ATTEMPTED = /^(error sending|failed to send)\b/i;
/** What whatsmeow raises inside a send while it still prepares the message. */
const NEVER_LEFT =
  /no LID found|failed to (get|fetch|prefetch|marshal)\b|encryption failed|unknown server|must be a user JID/i;
/** WhatsApp got the message and refused it. 463 is the common one: this number may not write first to that person. */
const REFUSED = /server returned error \d+/i;

/**
 * Did the message leave? Only an error that proves it didn't counts as `failed`.
 * Anything vaguer may have arrived, and is never sent twice.
 */
function readOutcome(code: number, raw: string): Outcome {
  const envelope = parseObject(raw);
  if (code < 300 && envelope?.success !== false)
    return { status: "sent", error: null, offline: false, refused: false };
  const said = text(envelope?.error);
  const error = said || `wuzapi answered ${code}`;
  const offline = OFFLINE.test(error);
  const refused = REFUSED.test(error);
  const early = said !== "" && !ATTEMPTED.test(said);
  const failed = code < 500 || early || offline || refused || NEVER_LEFT.test(error);
  return { status: failed ? "failed" : "unknown", error, offline, refused };
}

/** The connection never opened, so nothing left. A connection that drops later proves nothing. */
function neverOpened(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return [error, cause].some(
    (reason) =>
      typeof reason === "object" &&
      reason !== null &&
      "code" in reason &&
      /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ConnectionRefused)$/.test(text(reason.code))
  );
}

/** What became of a message when wuzapi gave no answer to read. */
function unanswered(error: unknown): Outcome {
  const offline = neverOpened(error);
  return {
    status: offline ? "failed" : "unknown",
    error: `wuzapi did not answer: ${String(error)}`,
    offline,
    refused: false,
  };
}

export class Guard {
  /** The address wuzapi's `WUZAPI_GLOBAL_WEBHOOK` must point to, after the guard's own host. */
  readonly eventsPath: string;

  private readonly url: string;
  private readonly eventsTo: string | undefined;
  private readonly store: GuardStore;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<unknown>;
  private readonly eventsKey: string;
  private readonly tokens = new Map<string, { until: number; sender: Promise<Sender | null> }>();
  private readonly busy = new Set<string>();
  private readonly offlineUntil = new Map<string, number>();
  private readonly panel = new Map<string, { body: Buffer<ArrayBuffer>; type: string }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private prunedAt = 0;

  constructor(options: GuardOptions) {
    this.url = options.url.replace(/\/+$/, "");
    this.eventsTo = options.eventsTo;
    this.log = options.log ?? console.warn;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? wait;
    this.store = new GuardStore(options.db ?? "wuzapi-guard.db");
    this.store.recover(this.now());
    this.eventsKey = this.store.eventsKey();
    this.eventsPath = `/guard/events?key=${this.eventsKey}`;
    this.loadPanel(resolve(__dirname, "../panel"));
  }

  /** Starts sending what waits. Without it the guard answers, but nothing leaves the queue. */
  start(): this {
    this.timer ??= setInterval(() => void this.tick(), 1000);
    return this;
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Stops, and closes the database. */
  close(): void {
    this.stop();
    this.store.close();
  }

  /** One look at every queue. `start` calls it each second. */
  async tick(): Promise<void> {
    const now = this.now();
    if (now - this.prunedAt > 3_600_000) {
      this.prunedAt = now;
      this.store.prune(now - KEEP_SETTLED_MS);
    }
    await Promise.all(this.store.numbersWaiting().map((id) => this.drain(id)));
  }

  /** Answers one request: `Bun.serve({ fetch: guard.fetch })`, or any server that speaks fetch. */
  readonly fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/guard" || url.pathname.startsWith("/guard/"))
        return await this.own(request, url);
      if (request.method === "POST" && isSendRoute(url.pathname))
        return await this.send(request, url);
      const response = await this.forward(request, url, request.body);
      const [, removed] = /^\/admin\/users\/([^/]+)(\/full)?$/.exec(url.pathname) ?? [];
      if (removed && request.method === "DELETE" && response.ok)
        this.store.remove(decodeURIComponent(removed));
      return response;
    } catch (error) {
      this.log(`${request.method} ${url.pathname}: ${String(error)}`);
      return answer(500, "The guard failed on this request. Its log has the reason.");
    }
  };

  // Talking to wuzapi

  private async forward(request: Request, url: URL, body: ForwardBody): Promise<Response> {
    try {
      return await this.relay(request, url, body);
    } catch (error) {
      return this.explain(error, request, url);
    }
  }

  /** The same request, made to wuzapi. Throws when wuzapi doesn't answer. */
  private async relay(request: Request, url: URL, body: ForwardBody): Promise<Response> {
    const headers = new Headers(request.headers);
    for (const name of HOP_HEADERS) headers.delete(name);
    // `duplex` is required to stream a body, and the DOM types don't know it yet.
    const init: RequestInit & { duplex: "half" } = {
      method: request.method,
      headers,
      body,
      // An app that hangs up doesn't stop a message halfway.
      signal: isSendRoute(url.pathname) ? AbortSignal.timeout(SEND_TIMEOUT_MS) : request.signal,
      redirect: "manual",
      duplex: "half",
    };
    const response = await fetch(`${this.url}${url.pathname}${url.search}`, init);
    const answered = new Headers(response.headers);
    for (const name of HOP_HEADERS) answered.delete(name);
    return new Response(response.body, { status: response.status, headers: answered });
  }

  /** What the app reads when wuzapi gave no answer. */
  private explain(error: unknown, request: Request, url: URL): Response {
    if (request.signal.aborted) return answer(499, "The app closed the connection.");
    this.log(`wuzapi did not answer ${url.pathname}: ${String(error)}`);
    if (neverOpened(error)) return cantReach();
    if (!isSendRoute(url.pathname)) return answer(502, "wuzapi stopped answering. Try again.");
    return answer(
      504,
      "wuzapi stopped answering. The message may have been sent: check the chat before you send it again."
    );
  }

  private call(path: string, headers: Record<string, string>, body?: Json): Promise<Response> {
    return fetch(`${this.url}${path}`, {
      method: body ? "POST" : "GET",
      headers: { ...headers, ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  }

  /** Null when wuzapi doesn't know the token. Throws when wuzapi doesn't answer. */
  private async status(token: string): Promise<(Sender & { phone: string | null }) | null> {
    const response = await this.call("/session/status", { token });
    if (!response.ok) return null;
    const data = object(parseObject(await response.text())?.data);
    const id = text(data.id);
    if (!id) return null;
    return {
      id,
      phone: text(data.jid) ? personKey(text(data.jid)) : null,
      online: data.connected === true && data.loggedIn === true,
    };
  }

  // Who is sending

  /** The number behind a token. Null when it never paired: wuzapi explains that better. */
  private senderOf(token: string): Promise<Sender | null> {
    const known = this.tokens.get(token);
    if (known && known.until > this.now()) return known.sender;
    const forget = (): void => void this.tokens.delete(token);
    const sender = this.meet(token).then(
      (found) => {
        if (!found?.online) forget();
        return found;
      },
      (error: unknown) => {
        forget();
        throw error;
      }
    );
    this.tokens.set(token, { until: this.now() + TOKEN_TTL_MS, sender });
    return sender;
  }

  private async meet(token: string): Promise<Sender | null> {
    let status: Awaited<ReturnType<Guard["status"]>>;
    try {
      status = await this.status(token);
    } catch (error) {
      // A slow wuzapi must not be a way around the rules.
      const saved = this.store.numberWith(token);
      if (saved?.phone) return { id: saved.id, online: false };
      throw error;
    }
    if (!status) return null;
    const { id, phone, online } = status;
    const saved = this.store.number(id);
    // wuzapi can drop the phone from a number that is offline. The rules still know it.
    if (!phone) return saved?.phone ? { id, online: false } : null;
    // It was paired before the guard arrived, so it has been in use for a while.
    const number = saved ?? this.store.createNumber(id, "established", this.now());
    const first = number.token === null;
    this.usePhone(number, phone);
    number.token = token;
    this.store.saveNumber(number);
    if (first) await this.importChats(id, token);
    return { id, online };
  }

  /** wuzapi may know the LID of someone the guard only met by it. */
  private async learnLid(id: string, token: string, recipient: string, phone: string): Promise<void> {
    for (const form of phoneForms(recipient)) {
      try {
        const response = await this.call(`/user/lid/${form}`, { token });
        const data = object(parseObject(await response.text())?.data);
        const lid = personKey(text(data.lid));
        if (response.ok && lid?.endsWith("@lid")) return this.store.alias(id, lid, phone);
      } catch {
        return;
      }
    }
  }

  /**
   * The body, addressed the way WhatsApp files this person. Without this, a
   * Brazilian number registered without its ninth digit answers "no LID found".
   * When WhatsApp can't say, the message goes to the address the app wrote.
   */
  private async addressed(message: MessageRow, token: string, raw: string): Promise<string> {
    const forms = phoneForms(message.recipient);
    const body = forms.length > 1 ? parseObject(raw) : null;
    if (!body) return raw;
    let address = this.store.address(message.numberId, message.person);
    if (!address) {
      try {
        const response = await this.call("/user/check", { token }, { Phone: forms });
        const found = list(object(parseObject(await response.text())?.data).Users)
          .map(object)
          .find((user) => user.IsInWhatsapp === true && personKey(text(user.JID)) !== null);
        if (!response.ok || !found) return raw;
        address = text(found.JID);
        this.store.saveAddress(message.numberId, message.person, address);
        const lid = personKey(address);
        if (lid?.endsWith("@lid") && !message.person.endsWith("@lid"))
          this.store.alias(message.numberId, lid, message.person);
      } catch {
        return raw;
      }
    }
    return JSON.stringify({ ...body, [fieldName(body, "Phone")]: address });
  }

  private numberFor(id: string, age: "new" | "established"): NumberRow {
    return this.store.number(id) ?? this.store.createNumber(id, age, this.now());
  }

  /** A different phone on the same wuzapi user starts from zero. */
  private usePhone(number: NumberRow, phone: string): void {
    if (number.phone !== null && number.phone !== phone) {
      this.store.forget(number.id, this.now());
      number.settings = { ...number.settings, age: "new", perDay: null };
      number.firstSeenAt = this.now();
      number.restrictedAt = null;
      number.turnPerson = null;
    }
    number.phone = phone;
  }

  /** The chats wuzapi has saved are people this number already talks to. */
  private async importChats(id: string, token: string): Promise<void> {
    try {
      const response = await this.call("/chat/history?chat_jid=index", { token });
      if (!response.ok) return;
      const chats = list(object(parseObject(await response.text())?.data)[id]);
      const people = chats.flatMap((chat) => personKey(text(object(chat).chat_jid)) ?? []);
      this.store.know(id, people);
    } catch (error) {
      this.log(`Could not read the saved chats of ${id}: ${String(error)}`);
    }
  }

  // Sending

  private async send(request: Request, url: URL): Promise<Response> {
    const recipientField = url.pathname === "/chat/send/poll" ? "group" : "Phone";
    const parsed = await parseSendPayload(request, recipientField);
    const wireBody: string | Uint8Array<ArrayBuffer> =
      parsed.kind === "multipart" ? parsed.bytes : parsed.raw;
    const straight = (): Promise<Response> => this.forward(request, url, wireBody);
    const hasPayload = parsed.kind === "multipart" ? parsed.parsed : parsed.body !== null;
    const key = personKey(parsed.recipient);
    const token = tokenOf(request, url);
    // Groups are not covered, and wuzapi explains a bad request better than we would.
    if (!hasPayload || !key || !token) return straight();
    let sender: Sender | null;
    try {
      sender = await this.senderOf(token);
    } catch {
      return cantReach();
    }
    if (!sender) return straight();
    if (sender.online && !key.endsWith("@lid") && !this.met(sender.id, key))
      await this.learnLid(sender.id, token, parsed.recipient, key);
    const number = this.store.number(sender.id);
    if (!number) return straight();

    // From here to the send there is no `await`, so two requests can't take the same turn.
    const now = this.now();
    const person = this.store.resolve(number.id, key);
    const messageId = parsed.requestedId || newMessageId();
    const pending = this.store.pending(number.id);

    const earlier = this.store.message(number.id, messageId);
    if (earlier && earlier.status !== "failed" && earlier.status !== "canceled")
      return this.repeat(number, earlier, pending);

    const inLine = pending.some((message) => message.person === person);
    const known = this.store.person(number.id, person);
    const atOnce = request.headers.get("x-guard")?.toLowerCase() === "now";
    if (!inLine && this.replied(known?.lastInAt ?? null, now)) return straight();

    const day = localDay(now);
    if (!known) {
      const limit = this.limitOf(number, now);
      if (this.store.openedOn(number.id, day) >= limit)
        return answer(
          429,
          `This number already wrote to ${limit} new people today, which is its daily limit. ` +
            "People who wrote to it can still be answered. Try again after midnight, or change the limit at /guard.",
          { "retry-after": String(Math.ceil(msToMidnight(now) / 1000)) }
        );
    }

    // A free turn belongs to whoever waited longest, not to who asked last.
    const nobodyWaits = !pending.some((message) => message.status === "queued");
    const goesNow =
      atOnce ||
      !number.settings.paced ||
      (!inLine && (this.inTurn(number, person, now) || (nobodyWaits && number.freeAt <= now)));
    if (parsed.kind === "multipart" && !goesNow)
      return answer(
        400,
        "Multipart uploads cannot be queued. Use /chat/send/audio to queue a voice note, or send /chat/send/voice only when replying within 24 hours."
      );

    if (!known) this.store.open(number.id, person, day);

    const jsonBody = parsed.kind === "json" ? parsed.body : null;
    const words = jsonBody ? wordsOf(jsonBody) : "";
    const full = jsonBody
      ? parsed.requestedId
        ? parsed.raw
        : JSON.stringify({ ...jsonBody, Id: messageId })
      : "";
    const message = this.store.addMessage({
      numberId: number.id,
      messageId,
      person,
      recipient: parsed.recipient,
      path: url.pathname,
      preview: goesNow ? "" : words.slice(0, 120),
      body: goesNow ? null : full,
      status: goesNow ? "sending" : "queued",
      opened: !known,
      createdAt: now,
    });

    if (goesNow) {
      const giveTurnBack = this.takeTurn(number, person, now);
      let payload: string | Uint8Array<ArrayBuffer>;
      if (parsed.kind === "multipart") {
        payload = parsed.bytes;
      } else {
        payload = sender.online ? await this.addressed(message, token, full) : full;
      }
      const { response, outcome } = await this.attempt(request, url, payload);
      if (outcome.status === "failed" && !outcome.refused) giveTurnBack();
      this.store.settle(message, outcome.status, outcome.error, this.now(), outcome.refused);
      void this.drain(number.id);
      return response;
    }
    const answered = this.queued(number, message, this.store.pending(number.id));
    void this.drain(number.id);
    return answered;
  }

  /** Sends for an app that is waiting: wuzapi's answer for the app, and what it means for the rules. */
  private async attempt(
    request: Request,
    url: URL,
    body: string | Uint8Array<ArrayBuffer>
  ): Promise<{ response: Response; outcome: Outcome }> {
    try {
      const response = await this.relay(request, url, body);
      const reply = await response.clone().text();
      return { response, outcome: readOutcome(response.status, reply) };
    } catch (error) {
      return { response: this.explain(error, request, url), outcome: unanswered(error) };
    }
  }

  private met(id: string, key: string): boolean {
    return this.store.person(id, this.store.resolve(id, key)) !== null;
  }

  private limitOf(number: NumberRow, now: number): number {
    return number.settings.perDay ?? recommendedPerDay(number, now);
  }

  /** A first message that waited past midnight needs a slot of the day it leaves. */
  private needsSlot(message: MessageRow, now: number): boolean {
    return message.opened && message.openedOn !== localDay(now);
  }

  private hasSlots(number: NumberRow, now: number): boolean {
    return this.store.openedOn(number.id, localDay(now)) < this.limitOf(number, now);
  }

  private replied(lastInAt: number | null, now: number): boolean {
    return lastInAt !== null && now - lastInAt < REPLY_WINDOW_MS;
  }

  /** The number wrote to this person a moment ago, so this is the same turn. */
  private inTurn(number: NumberRow, person: string, now: number): boolean {
    return number.turnPerson === person && now - number.turnAt < TURN_MS;
  }

  /** The next person's turn has come, or this is still the last person's. */
  private hasTurn(number: NumberRow, person: string, now: number): boolean {
    return number.freeAt <= now || this.inTurn(number, person, now);
  }

  /** Starts the gap to the next person. The returned function undoes it, for a message that never left. */
  private takeTurn(number: NumberRow, person: string, now: number): () => void {
    if (this.inTurn(number, person, now)) return () => {};
    const { turnPerson, turnAt, freeAt } = number;
    const next = Math.max(freeAt, now + gapMs(number.settings, this.random));
    this.store.saveNumber({ ...number, turnPerson: person, turnAt: now, freeAt: next });
    return () => {
      const current = this.store.number(number.id);
      if (current?.freeAt !== next) return;
      this.store.saveNumber({ ...current, turnPerson, turnAt, freeAt });
    };
  }

  /** The same id again, from an app that retried: the first answer, and no second message. */
  private repeat(number: NumberRow, message: MessageRow, pending: MessageRow[]): Response {
    if (message.status === "queued") return this.queued(number, message, pending);
    if (message.status === "sent")
      return answer(200, {
        Details: "Sent",
        Timestamp: Math.floor((message.settledAt ?? message.createdAt) / 1000),
        Id: message.messageId,
      });
    return answer(
      409,
      message.status === "sending"
        ? "This message is being sent right now. Ask again in a few seconds."
        : "This message may have arrived. Check the chat, and use a new Id to send it again."
    );
  }

  private queued(number: NumberRow, message: MessageRow, pending: MessageRow[]): Response {
    const at = this.estimate(number, pending).get(message.row) ?? this.now();
    return answer(
      200,
      { Details: "Queued", Timestamp: Math.floor(at / 1000), Id: message.messageId },
      { "x-guard": "queued" }
    );
  }

  /** When each waiting message should leave: one person per gap, in order. */
  private estimate(number: NumberRow, pending: MessageRow[]): Map<number, number> {
    const now = this.now();
    const gap = ((number.settings.minMinutes + number.settings.maxMinutes) / 2) * 60_000;
    const turns = new Map<string, number>();
    const times = new Map<number, number>();
    let slots = this.limitOf(number, now) - this.store.openedOn(number.id, localDay(now));
    let next = Math.max(now, number.freeAt);
    for (const message of pending) {
      let at = turns.get(message.person);
      if (at === undefined) {
        const free =
          message.status === "sending" ||
          this.inTurn(number, message.person, now) ||
          this.replied(message.lastInAt, now);
        if (!free && this.needsSlot(message, now) && slots-- <= 0)
          next = Math.max(next, now + msToMidnight(now));
        at = free ? now : next;
        if (!free) next += gap;
        turns.set(message.person, at);
      }
      times.set(message.row, at);
    }
    return times;
  }

  // The queue

  private async drain(id: string): Promise<void> {
    if (this.busy.has(id) || (this.offlineUntil.get(id) ?? 0) > this.now()) return;
    this.busy.add(id);
    try {
      for (let next = this.pick(id); next; next = this.pick(id))
        if (!(await this.release(next))) break;
    } catch (error) {
      this.log(`Queue of ${id}: ${String(error)}`);
      this.offlineUntil.set(id, this.now() + OFFLINE_RETRY_MS);
    } finally {
      this.busy.delete(id);
    }
  }

  /** Answers first, then whoever has waited longest if the turn is free. */
  private pick(id: string): MessageRow | undefined {
    const number = this.store.number(id);
    if (!number) return undefined;
    const now = this.now();
    const pending = this.store.pending(id);
    const sending = new Set(
      pending.filter((message) => message.status === "sending").map((message) => message.person)
    );
    const ready = pending.filter((message) => !sending.has(message.person));
    const slots = this.hasSlots(number, now);
    return (
      ready.find((message) => this.replied(message.lastInAt, now)) ??
      ready.find(
        (message) =>
          this.hasTurn(number, message.person, now) && (slots || !this.needsSlot(message, now))
      )
    );
  }

  /** Sends one waiting message. False when the number is offline and the queue should rest. */
  private async release(message: MessageRow): Promise<boolean> {
    const token = this.store.number(message.numberId)?.token ?? "";
    const status = await this.status(token).catch(() => null);
    if (!status?.online) return this.rest(message.numberId);

    const raw = this.store.body(message.row);
    if (this.store.number(message.numberId)?.settings.typing) await this.type(token, message, raw);

    // The pause above is long enough for a cancel, a reply or an urgent message to change things.
    const now = this.now();
    const number = this.store.number(message.numberId);
    const current = this.store.message(message.numberId, message.messageId);
    if (!number || !current) return true;
    const answers = this.replied(current.lastInAt, now);
    if (!answers && !this.hasTurn(number, current.person, now)) return true;
    const spends = !answers && this.needsSlot(current, now);
    if (spends && !this.hasSlots(number, now)) return true;
    if (!this.store.claim(message.row)) return true;
    if (spends) this.store.open(number.id, current.person, localDay(now));

    const giveTurnBack = answers ? (): void => {} : this.takeTurn(number, current.person, now);
    const outcome = await this.deliver(message.path, token, await this.addressed(current, token, raw));
    if (outcome.status === "failed" && !outcome.refused) giveTurnBack();
    if (outcome.offline) {
      this.store.requeue(message.row);
      return this.rest(message.numberId);
    }
    this.store.settle(current, outcome.status, outcome.error, this.now(), outcome.refused);
    if (outcome.error) this.log(`Message ${message.messageId}: ${outcome.error}`);
    return true;
  }

  private rest(id: string): false {
    this.offlineUntil.set(id, this.now() + OFFLINE_RETRY_MS);
    return false;
  }

  private async deliver(path: string, token: string, raw: string): Promise<Outcome> {
    try {
      const response = await fetch(`${this.url}${path}`, {
        method: "POST",
        headers: { token, "content-type": "application/json" },
        body: raw,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      return readOutcome(response.status, await response.text());
    } catch (error) {
      return unanswered(error);
    }
  }

  /** "typing..." for as long as a person would take. It never stops a message. */
  private async type(token: string, message: MessageRow, raw: string): Promise<void> {
    const state = { Phone: message.recipient, State: "composing" };
    await this.call("/chat/presence", { token }, state).catch(() => {});
    await this.sleep(typingMs(wordsOf(parseObject(raw) ?? {}), this.random));
  }

  // The guard's own routes

  private async own(request: Request, url: URL): Promise<Response> {
    const path = url.pathname.slice("/guard".length) || "/";
    if (path === "/events" && request.method === "POST") return this.onEvent(request, url);
    if (path.startsWith("/messages/") && request.method === "GET")
      return this.messageStatus(request, url, decodeURIComponent(path.slice("/messages/".length)));
    if (path.startsWith("/api/")) return this.api(request, path.slice("/api".length));
    if (!["GET", "HEAD"].includes(request.method)) return answer(405, "Method not allowed");
    if (url.pathname === "/guard")
      return new Response(null, { status: 301, headers: { location: "/guard/" } });
    return this.page(path);
  }

  private async onEvent(request: Request, url: URL): Promise<Response> {
    if (!sameSecret(url.searchParams.get("key") ?? "", this.eventsKey))
      return answer(401, "Wrong key. Copy the address again from the panel at /guard.");
    const raw = await request.text();
    const event = parseEvent(request.headers.get("content-type") ?? "", raw, this.now());
    if (event) this.learn(event);
    return this.eventsTo ? this.passOn(this.eventsTo, request, raw) : answer(200, { Details: "Read" });
  }

  /** The same event, byte for byte, so its signature still matches. The answer goes back, so wuzapi can retry. */
  private async passOn(to: string, request: Request, raw: string): Promise<Response> {
    const headers = new Headers(request.headers);
    for (const name of HOP_HEADERS) headers.delete(name);
    const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
    try {
      const response = await fetch(to, { method: "POST", headers, body: raw, signal });
      await response.body?.cancel();
      return response.ok
        ? answer(200, { Details: "Read" })
        : answer(502, `The app that reads the events answered ${response.status}`);
    } catch (error) {
      this.log(`An event did not reach ${new URL(to).host}: ${String(error)}`);
      return answer(502, "The app that reads the events did not answer.");
    }
  }

  private learn(event: GuardEvent): void {
    const now = this.now();
    const pairing = event.type === "QR" || event.type === "PairSuccess";
    const number = this.numberFor(event.userId, pairing ? "new" : "established");
    number.lastEventAt = now;
    if (event.paired) this.usePhone(number, event.paired);
    if (event.restricted) {
      number.restrictedAt = now;
      number.settings = { ...number.settings, perDay: null };
      this.log(`WhatsApp restricted ${number.phone ?? number.id}`);
    }
    this.store.saveNumber(number);
    for (const { lid, phone } of event.aliases) this.store.alias(number.id, lid, phone);
    this.store.know(
      number.id,
      event.known.map((person) => this.store.resolve(number.id, person))
    );
    for (const { person, at } of event.heard)
      this.store.hear(number.id, this.store.resolve(number.id, person), at);
    if (event.type === "Connected") this.offlineUntil.delete(number.id);
    if (event.heard.length || event.type === "Connected") void this.drain(number.id);
  }

  /** What became of a message, for the app that sent it. */
  private async messageStatus(request: Request, url: URL, messageId: string): Promise<Response> {
    const token = tokenOf(request, url);
    let sender: Sender | null = null;
    try {
      sender = token ? await this.status(token) : null;
    } catch {
      return cantReach();
    }
    if (!sender) return answer(401, "unauthorized");
    const number = this.store.number(sender.id);
    const message = number && this.store.message(number.id, messageId);
    if (!number || !message)
      return answer(404, "The guard has no message with this Id. Replies go straight to wuzapi.");
    const at = this.estimate(number, this.store.pending(number.id)).get(message.row);
    return answer(200, {
      Id: message.messageId,
      Status: message.status,
      Timestamp: Math.floor((message.settledAt ?? at ?? message.createdAt) / 1000),
      ...(message.error && { Error: message.error }),
    });
  }

  // The panel

  /** The panel uses wuzapi's admin token, so there is no second password to keep. */
  private async api(request: Request, path: string): Promise<Response> {
    const authorization = request.headers.get("authorization") ?? "";
    let users: Response;
    try {
      users = await this.call("/admin/users", { authorization });
    } catch {
      return cantReach();
    }
    if (users.status === 401) return answer(401, "That is not wuzapi's admin token.");
    if (!users.ok) return answer(502, `wuzapi answered ${users.status} when asked for its users.`);

    const [, resource, id, action] = path.split("/").map(decodeURIComponent);
    if (resource === "state" && request.method === "GET") return this.state(await users.text());
    if (resource === "numbers" && id && request.method === "PATCH")
      return this.changeSettings(id, await request.text());
    if (resource === "messages" && id && action === "cancel" && request.method === "POST")
      return this.cancel(Number(id));
    return answer(404, "Not found");
  }

  private state(raw: string): Response {
    const now = this.now();
    const numbers = list(parseObject(raw)?.data).map((item) => {
      const user = object(item);
      const id = text(user.id);
      const number = this.numberFor(id, text(user.jid) ? "established" : "new");
      const pending = this.store.pending(id);
      const times = this.estimate(number, pending);
      return {
        id,
        name: text(user.name),
        token: text(user.token),
        phone: text(user.jid).split(/[:@]/)[0] || null,
        connected: user.connected === true,
        loggedIn: user.loggedIn === true,
        events: text(user.events)
          .split(",")
          .map((event) => event.trim())
          .filter(Boolean),
        settings: number.settings,
        recommended: recommendedPerDay(number, now),
        limit: this.limitOf(number, now),
        usedToday: this.store.openedOn(id, localDay(now)),
        restrictedAt: number.restrictedAt,
        waiting: pending.map((message) => ({
          ...this.toView(message),
          at: times.get(message.row) ?? now,
        })),
        lastEventAt: number.lastEventAt,
      };
    });
    return answer(200, {
      now,
      eventsPath: this.eventsPath,
      numbers,
      recent: this.store.recent(50).map((message) => this.toView(message)),
    });
  }

  private toView(message: MessageRow): MessageView {
    return {
      id: message.row,
      numberId: message.numberId,
      recipient: message.recipient,
      kind: message.path.slice("/chat/send/".length),
      preview: message.preview,
      status: message.status,
      error: message.error,
      createdAt: message.createdAt,
      settledAt: message.settledAt,
    };
  }

  private changeSettings(id: string, raw: string): Response {
    const parsed = parseSettings(parseObject(raw) ?? {});
    if ("error" in parsed) return answer(400, parsed.error);
    const number = this.numberFor(id, "established");
    const settings = { ...number.settings, ...parsed.settings };
    if (settings.minMinutes > settings.maxMinutes)
      return answer(400, "The shortest gap can't be longer than the longest one.");
    this.store.saveNumber({ ...number, settings });
    return answer(200, settings);
  }

  private cancel(row: number): Response {
    if (!this.store.claim(row))
      return answer(409, "This message is not waiting anymore, so it can't be canceled.");
    const message = this.store.messageAt(row);
    if (message) this.store.settle(message, "canceled", null, this.now());
    return answer(200, { Details: "Canceled" });
  }

  private loadPanel(folder: string): void {
    if (!existsSync(folder)) return;
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const name = file.slice(folder.length).replaceAll("\\", "/");
      const type = FILE_TYPES[extname(name)] ?? "application/octet-stream";
      this.panel.set(name, { body: Buffer.from(readFileSync(file)), type });
    }
  }

  private page(path: string): Response {
    const name = path === "/" ? "/index.html" : path;
    const file = this.panel.get(name);
    if (!file) return answer(404, "Not found");
    return new Response(file.body, {
      headers: {
        "content-type": file.type,
        "cache-control": name.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
        // Search engines have flagged pairing pages as phishing. This one is not for them.
        "x-robots-tag": "noindex",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
      },
    });
  }
}

/** `createGuard({ url: "http://localhost:8080" }).start()`, then serve `guard.fetch`. */
export function createGuard(options: GuardOptions): Guard {
  return new Guard(options);
}
