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
 *
 * A number can name another one as its backup. While it has no connection, what its
 * app sends leaves from the backup, under the backup's queue, turn and limit. The
 * message still belongs to the app that asked: only that app can read or cancel it.
 *
 * The guard also brings back a number that lost its connection, and tells the owner
 * when it can't. It never reconnects one that WhatsApp restricted, that left the
 * phone's linked devices, or that someone disconnected on purpose.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { list, object, parseEvent, parseObject, text } from "./events.js";
import {
  gapMs,
  GIVE_UP_MS,
  GRACE_MS,
  isProxy,
  localDay,
  msToMidnight,
  parseSettings,
  personKey,
  phoneForms,
  phoneIn,
  proxyWithSession,
  recommendedPerDay,
  REPLY_WINDOW_MS,
  retryMs,
  TURN_MS,
  typingMs,
} from "./policy.js";
import {
  GuardStore,
  isMessageStatus,
  MESSAGE_STATUSES,
  PHONE_CHANGED,
  SENDER_REMOVED,
  STOPPED_HALFWAY,
} from "./store.js";
import type { DatabaseSync } from "node:sqlite";
import type { DownReason, GuardEvent, Json } from "./events.js";
import type { MessageRow, MessageView, NumberRow } from "./store.js";

export type { DownReason } from "./events.js";
export type { MessageStatus } from "./store.js";
export type { NumberAge, NumberSettings } from "./policy.js";

export interface GuardOptions {
  /** Where wuzapi answers, for example `http://localhost:8080`. */
  url: string;
  /** The SQLite file. Default: `wuzapi-guard.db` in the current folder. */
  db?: string;
  /** Where `WUZAPI_GLOBAL_WEBHOOK` pointed before the guard. Every event still gets there, unchanged. */
  eventsTo?: string;
  /**
   * The proxy for new numbers, for example `http://user:password@host:port`. Each number
   * created through the guard gets it with a `-session-` of its own in the user name.
   */
  proxy?: string;
  /** Called when a number stops working, once a day while it is out, and when it is back. */
  onNumber?: (notice: NumberNotice) => void | Promise<void>;
  /** Called with one line when something needs a look. Default: `console.warn`. */
  log?: (line: string) => void;
  /** For tests: the clock, the dice and the pause. */
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

export interface NumberNotice {
  /**
   * - `down`: it lost the connection more than five minutes ago. The guard keeps trying for a day.
   * - `restricted`: WhatsApp locked it. Check the phone, then connect it again by hand.
   * - `logged_out`: it is not linked anymore. Someone has to link the phone again.
   * - `up`: it works again.
   */
  type: "down" | "up" | "restricted" | "logged_out";
  number: { id: string; name: string; phone: string | null };
  /** When it stopped working. `up` has it too, so you can say how long it was out. */
  since: number;
  reason?: DownReason;
}

/**
 * What became of a message that waited in the queue, for the app that asked for it.
 * @internal
 */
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

/**
 * What the guard lends to the modules beside this file.
 * @internal
 */
export interface GuardHost {
  db: DatabaseSync;
  now(): number;
  log(line: string): void;
  /** Whose token this is. `null` when wuzapi doesn't know it. Throws when wuzapi doesn't answer. */
  whoIs(token: string): Promise<{ id: string } | null>;
  /** Sends like an app would, with the queue, the limit and the backup. `atOnce` skips the queue. */
  send(token: string, path: string, body: Json, options: { atOnce: boolean }): Promise<Response>;
  /** Asks wuzapi as this app: a POST with a body, a GET without. Answers 502 when wuzapi doesn't. */
  call(path: string, token: string, body?: Json): Promise<Response>;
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
/** wuzapi may be starting too. Before this, every number would look like it dropped. */
const STARTUP_MS = 30_000;
const LOOK_MS = 30_000;
/** How long wuzapi gets to open a connection before the guard looks at it. */
const OPENING_MS = 5_000;
/** A connection can end without an event, so every number gets a look this often. */
const SWEEP_MS = 2 * 60_000;
const REMIND_MS = 86_400_000;
const MESSAGES_PER_ANSWER = 500;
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
/** One try at a send. `offline` when the number has no connection, so nothing left. */
interface Attempt {
  response: Response;
  offline: boolean;
}

interface Sender {
  id: string;
  online: boolean;
  /** It had a phone at some point. Without one, only a backup can send for it. */
  linked: boolean;
}

/** A number as wuzapi sees it right now. */
interface Live {
  id: string;
  name: string;
  phone: string | null;
  /** The connection is open. Without `online`, it is showing a QR code. */
  connected: boolean;
  online: boolean;
  events: string[];
}

/** Who sends for an app right now: its own number, or its backup. */
interface Route {
  own: Sender;
  backup: Sender | null;
  sender: Sender;
  /** The sender's token. */
  token: string;
}

/** A number that lost its connection, while the guard waits for it or tries to bring it back. */
interface Outage {
  since: number;
  lookAt: number;
  /** Looks in a row that found wuzapi without a session for it. One can be wuzapi starting. */
  gone: number;
  firstTryAt: number | null;
  /** No new try before this. */
  tryAt: number;
  /** The session that is opening is the guard's, not somebody linking a phone. */
  mine: boolean;
}

/** wuzapi's own envelope, so an app reads the guard's answers with the code it already has. */
function answer(code: number, body: unknown, headers: Record<string, string> = {}): Response {
  const envelope =
    code < 400 ? { code, data: body, success: true } : { code, error: body, success: false };
  return Response.json(envelope, { status: code, headers });
}

const noMessage = (): Response =>
  answer(404, "The guard has no message with this Id. Replies go straight to wuzapi.");

const kindOf = (message: MessageRow): string => message.path.slice("/chat/send/".length);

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

/** Every spelling of a route is that route to wuzapi: `/chat/%68istory` is `/chat/history`. */
function plainPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const eventList = (events: unknown): string[] =>
  text(events)
    .split(",")
    .map((event) => event.trim())
    .filter(Boolean);

/** Says which number an answer comes from, when it is not the app's own. */
function signed(response: Response, from: string, askedBy: string): Response {
  if (from !== askedBy) response.headers.set("x-guard-from", from);
  return response;
}

const wireBody = (parsed: ParsedSend): string | Uint8Array<ArrayBuffer> =>
  parsed.kind === "multipart" ? parsed.bytes : parsed.raw;

/** What the person will read, for the panel and for how long typing takes. */
const wordsOf = (body: Json): string =>
  field(body, "Body") || field(body, "Caption") || field(body, "header") || field(body, "Name");

/** The format WhatsApp's own web client uses. */
const newMessageId = (): string => `3EB0${randomBytes(9).toString("hex").toUpperCase()}`;

const newProxySession = (): string =>
  randomBytes(16)
    .toString("base64")
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 6);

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
  /** @internal For the modules beside this file. */
  readonly host: GuardHost;
  /** @internal Called once for each message that waited, when it is over. */
  onOutcome: (outcome: MessageOutcome) => void = () => {};

  private readonly url: string;
  private readonly eventsTo: string | undefined;
  private readonly proxy: string | undefined;
  private readonly onNumber: GuardOptions["onNumber"];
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
  /** What a crash left without an answer. It goes out with the first tick, once somebody listens. */
  private unheard: MessageRow[];

  // ponytail: outages live in this process. A restart starts them over, and the first sweep
  // finds every number that is still out.
  private readonly outages = new Map<string, Outage>();
  private readonly looking = new Set<string>();
  /** Restricted numbers that wuzapi was not yet told to disconnect. */
  private readonly unhalted = new Set<string>();
  private firstTickAt: number | null = null;
  private sweptAt = 0;
  private sweeping = false;

  constructor(options: GuardOptions) {
    this.url = options.url.replace(/\/+$/, "");
    this.eventsTo = options.eventsTo;
    // Without the value: it holds a password.
    if (options.proxy && !isProxy(options.proxy))
      throw new Error("The proxy is not an address like http://user:password@host:port");
    this.proxy = options.proxy;
    this.onNumber = options.onNumber;
    this.log = options.log ?? console.warn;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? wait;
    this.store = new GuardStore(options.db ?? "wuzapi-guard.db");
    this.unheard = this.store.recover(this.now());
    this.eventsKey = this.store.eventsKey();
    this.eventsPath = `/guard/events?key=${this.eventsKey}`;
    this.loadPanel(resolve(__dirname, "../panel"));
    this.host = {
      db: this.store.db,
      now: this.now,
      log: this.log,
      whoIs: async (token): Promise<{ id: string } | null> => {
        const sender = await this.senderOf(token);
        return sender && { id: sender.id };
      },
      send: (token, path, body, { atOnce }): Promise<Response> =>
        this.asApp(path, { token, ...(atOnce && { "x-guard": "now" }) }, body),
      call: (path, token, body): Promise<Response> => this.asApp(path, { token }, body),
    };
  }

  /** The same door the apps use, so a module beside this file gets the same rules. */
  private asApp(path: string, headers: Record<string, string>, body?: Json): Promise<Response> {
    return this.fetch(
      new Request(`http://guard${path}`, {
        method: body ? "POST" : "GET",
        headers: { ...headers, ...(body && { "content-type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      })
    );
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
    for (const message of this.unheard.splice(0)) this.tellAsker(message, "unknown", STOPPED_HALFWAY);
    await Promise.all([
      this.keepUp(now),
      ...this.store.numbersWaiting().map((id) => this.drain(id)),
    ]);
  }

  /** Answers one request: `Bun.serve({ fetch: guard.fetch })`, or any server that speaks fetch. */
  readonly fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = plainPath(url.pathname);
    const { method } = request;
    try {
      if (url.pathname === "/guard" || url.pathname.startsWith("/guard/"))
        return await this.own(request, url);
      if (method === "POST" && isSendRoute(path)) {
        url.pathname = path;
        return await this.send(request, url);
      }
      if (method === "POST" && path === "/user/check") return await this.check(request, url);
      if (method === "POST" && path === "/admin/users") return await this.addUser(request, url);
      if (path === "/chat/history" && url.searchParams.getAll("chat_jid").includes("index"))
        return await this.chats(request, url);
      const response = await this.forward(request, url, request.body);
      const [, removed] = /^\/admin\/users\/([^/]+)(\/full)?$/.exec(path) ?? [];
      if (removed && method === "DELETE" && response.ok) this.removed(removed);
      if (method === "POST" && path.startsWith("/session/"))
        await this.byHand(path, tokenOf(request, url), response.status);
      return response;
    } catch (error) {
      this.log(`${request.method} ${url.pathname}: ${String(error)}`);
      return answer(500, "The guard failed on this request. Its log has the reason.");
    }
  };

  // Talking to wuzapi

  private async forward(
    request: Request,
    url: URL,
    body: ForwardBody,
    token?: string
  ): Promise<Response> {
    try {
      return await this.relay(request, url, body, token);
    } catch (error) {
      return this.explain(error, request, url);
    }
  }

  /** The same request, made to wuzapi, as another number if there is a token. Throws when wuzapi doesn't answer. */
  private async relay(
    request: Request,
    url: URL,
    body: ForwardBody,
    token?: string
  ): Promise<Response> {
    const headers = new Headers(request.headers);
    for (const name of HOP_HEADERS) headers.delete(name);
    // wuzapi reads the header before a token in the address.
    if (token) headers.set("token", token);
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
    const slow = request.signal.reason instanceof Error && request.signal.reason.name === "TimeoutError";
    if (request.signal.aborted && !slow) return answer(499, "The app closed the connection.");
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
  private async status(token: string): Promise<Live | null> {
    const response = await this.call("/session/status", { token });
    if (response.status === 401) return null;
    if (!response.ok) throw new Error(`wuzapi answered ${response.status} when asked for a status`);
    const data = object(parseObject(await response.text())?.data);
    const id = text(data.id);
    if (!id) return null;
    return {
      id,
      name: text(data.name),
      phone: phoneIn(text(data.jid)),
      connected: data.connected === true,
      online: data.connected === true && data.loggedIn === true,
      events: eventList(data.events),
    };
  }

  // Who is sending

  /** The number behind a token. Null when wuzapi doesn't know it. */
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
    let live: Live | null;
    try {
      live = await this.status(token);
    } catch (error) {
      // A slow wuzapi must not be a way around the rules.
      const saved = this.store.numberWith(token);
      if (saved) return { id: saved.id, online: false, linked: saved.phone !== null };
      throw error;
    }
    if (!live) return null;
    const { id, name, phone, online } = live;
    // One that is already linked was paired before the guard arrived, so it has been in use for a while.
    const number = this.numberFor(id, phone ? "established" : "new");
    number.token = token;
    number.name = name;
    // wuzapi can drop the phone from a number that is offline. The rules still know it.
    if (phone) this.usePhone(number, phone);
    if (online && number.state === null) Object.assign(number, { state: "up", stateAt: this.now() });
    const first = phone !== null && !number.met;
    number.met ||= first;
    this.store.saveNumber(number);
    if (first) await this.importChats(id, token);
    return { id, online, linked: number.phone !== null };
  }

  /** It has a connection, and WhatsApp did not restrict it. */
  private works({ id, online }: Pick<Sender, "id" | "online">): boolean {
    return online && this.store.number(id)?.state !== "restricted";
  }

  /**
   * Which number sends for an app: its own while it works, then its backup. One hop
   * only, so nobody follows a chain to a number the owner never chose. With both out,
   * a number that had a phone keeps its own queue. `fresh` asks wuzapi about both.
   */
  private async route(token: string, fresh = false): Promise<Route | null> {
    const ask = (of: string): Promise<Sender | null> => (fresh ? this.meet(of) : this.senderOf(of));
    const own = await ask(token);
    if (!own) return null;
    const alone: Route = { own, backup: null, sender: own, token };
    const id = this.store.number(own.id)?.settings.backup;
    const spare = id ? this.store.number(id) : null;
    if (!spare?.token) return alone;
    if (this.works(own) && !fresh) return alone;
    const backup = await ask(spare.token);
    if (backup?.id !== spare.id) {
      this.log(`The backup of ${own.id} has a new token. Open the panel at /guard once to read it.`);
      return alone;
    }
    const lends = !this.works(own) && (this.works(backup) || (!own.linked && backup.linked));
    return lends ? { own, backup, sender: backup, token: spare.token } : { ...alone, backup };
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
    // A user can send through its backup for months before it links a phone of its own.
    if (number.phone === null) number.firstSeenAt = this.now();
    else if (personKey(number.phone) !== personKey(phone)) {
      for (const message of this.store.forget(number.id, this.now()))
        this.tellAsker(message, "failed", PHONE_CHANGED);
      number.settings = { ...number.settings, age: "new", perDay: null };
      number.firstSeenAt = this.now();
      number.restrictedAt = null;
      number.turnPerson = null;
    }
    number.phone = phone;
  }

  /** What an app checks before it sends. A number without a connection asks through its backup. */
  private async check(request: Request, url: URL): Promise<Response> {
    const token = tokenOf(request, url);
    let route: Route | null;
    try {
      route = token ? await this.route(token) : null;
    } catch {
      return cantReach();
    }
    const response = await this.forward(request, url, request.body, route?.token);
    return route ? signed(response, route.sender.id, route.own.id) : response;
  }

  /** wuzapi answers with the chats of every user it has. An app only gets its own. */
  private async chats(request: Request, url: URL): Promise<Response> {
    let id: string | undefined;
    try {
      id = (await this.senderOf(tokenOf(request, url)))?.id;
    } catch {
      return cantReach();
    }
    if (!id) return answer(401, "unauthorized");
    const response = await this.forward(request, url, request.body);
    if (!response.ok) return response;
    const everyone = object(parseObject(await response.text())?.data);
    return answer(200, { [id]: list(everyone[id]) });
  }

  /** A new number gets a session of its own on the proxy, unless it came with a proxy. */
  private async addUser(request: Request, url: URL): Promise<Response> {
    const raw = await request.text();
    const body = this.proxy ? parseObject(raw) : null;
    const name = body && fieldName(body, "proxyConfig");
    if (!this.proxy || !body || !name || field(object(body[name]), "proxyURL"))
      return this.forward(request, url, raw);
    const proxyURL = proxyWithSession(this.proxy, newProxySession());
    // Events stay on the local network. wuzapi would send them out through the proxy and back.
    const proxied = { ...body, [name]: { enabled: true, proxyURL, webhookUseProxy: false } };
    return this.forward(request, url, JSON.stringify(proxied));
  }

  private removed(id: string): void {
    this.outages.delete(id);
    for (const message of this.store.remove(id, this.now()))
      this.tellAsker(message, "failed", SENDER_REMOVED);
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
    const token = tokenOf(request, url);
    const hasPayload = parsed.kind === "multipart" ? parsed.parsed : parsed.body !== null;
    let route: Route | null = null;
    try {
      if (hasPayload && token) route = await this.route(token);
    } catch {
      return cantReach();
    }
    // wuzapi explains a bad request better than we would.
    if (!route) return this.forward(request, url, wireBody(parsed));
    const messageId = parsed.requestedId || newMessageId();
    const { response, offline } = await this.sendBy(route, request, url, parsed, messageId);
    if (!offline) return response;

    // It went down since the last look, and nothing left. The backup can still take this one.
    this.tokens.delete(route.token);
    const again = await this.route(token).catch(() => null);
    if (!again || again.sender.id === route.sender.id) return response;
    return (await this.sendBy(again, request, url, parsed, messageId)).response;
  }

  private async sendBy(
    route: Route,
    request: Request,
    url: URL,
    parsed: ParsedSend,
    messageId: string
  ): Promise<Attempt> {
    const { sender, token } = route;
    const askedBy = route.own.id;
    const done = (response: Response, offline = false): Attempt => ({
      response: signed(response, sender.id, askedBy),
      offline,
    });
    const straight = async (): Promise<Attempt> => {
      const { response, outcome } = await this.attempt(request, url, wireBody(parsed), token);
      return done(response, outcome.offline);
    };
    const key = personKey(parsed.recipient);
    // Groups are not covered, and neither is a number that never had a phone.
    if (!key || !sender.linked) return straight();
    if (sender.online && !key.endsWith("@lid") && !this.met(sender.id, key))
      await this.learnLid(sender.id, token, parsed.recipient, key);
    const number = this.store.number(sender.id);
    if (!number) return straight();

    // From here to the send there is no `await`, so two requests can't take the same turn.
    const now = this.now();
    const person = this.store.resolve(number.id, key);
    const pending = this.store.pending(number.id);

    const earlier = this.store.asked(askedBy, messageId);
    if (earlier && earlier.status !== "failed" && earlier.status !== "canceled")
      return { response: signed(this.repeat(earlier), earlier.numberId, askedBy), offline: false };
    const taken = this.store.message(number.id, messageId);
    if (taken && taken.askedBy !== askedBy)
      return done(answer(409, "Another app used this Id on the number that sends. Use a new Id."));

    const inLine = pending.some((message) => message.person === person);
    const known = this.store.person(number.id, person);
    const atOnce = request.headers.get("x-guard")?.toLowerCase() === "now";
    if (!inLine && this.replied(known?.lastInAt ?? null, now)) return straight();

    const day = localDay(now);
    if (!known) {
      const limit = this.limitOf(number, now);
      if (this.store.openedOn(number.id, day) >= limit)
        return done(
          answer(
            429,
            `${askedBy === number.id ? "This number" : "The backup number"} already wrote to ${limit} new people today, which is its daily limit. ` +
              "People who wrote to it can still be answered. Try again after midnight, or change the limit at /guard.",
            { "retry-after": String(Math.ceil(msToMidnight(now) / 1000)) }
          )
        );
    }

    // A free turn belongs to whoever waited longest, not to who asked last.
    const nobodyWaits = !pending.some((message) => message.status === "queued");
    const goesNow =
      atOnce ||
      !number.settings.paced ||
      (!inLine && (this.inTurn(number, person, now) || (nobodyWaits && number.freeAt <= now)));
    if (parsed.kind === "multipart" && !goesNow)
      return done(
        answer(
          400,
          "Multipart uploads cannot be queued. Use /chat/send/audio to queue a voice note, or send /chat/send/voice only when replying within 24 hours."
        )
      );

    if (!known) this.store.open(number.id, person, day);

    const words = parsed.kind === "json" && parsed.body ? wordsOf(parsed.body) : "";
    let full = "";
    if (parsed.kind === "json" && parsed.body) {
      full = parsed.requestedId ? parsed.raw : JSON.stringify({ ...parsed.body, Id: messageId });
    }
    const message = this.store.addMessage({
      numberId: number.id,
      askedBy,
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
      const { response, outcome } = await this.attempt(request, url, payload, token);
      if (outcome.status === "failed" && !outcome.refused) giveTurnBack();
      this.store.settle(message, outcome.status, outcome.error, this.now(), outcome.refused);
      void this.drain(number.id);
      return done(response, outcome.offline);
    }
    const answered = this.queued(message);
    void this.drain(number.id);
    return done(answered);
  }

  /** Sends for an app that is waiting: wuzapi's answer for the app, and what it means for the rules. */
  private async attempt(
    request: Request,
    url: URL,
    body: string | Uint8Array<ArrayBuffer>,
    token: string
  ): Promise<{ response: Response; outcome: Outcome }> {
    try {
      const response = await this.relay(request, url, body, token);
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
  private repeat(message: MessageRow): Response {
    if (message.status === "queued") return this.queued(message);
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

  private queued(message: MessageRow): Response {
    return answer(
      200,
      {
        Details: "Queued",
        Timestamp: Math.floor(this.leavesAt(message, this.timesOf(message.numberId)) / 1000),
        Id: message.messageId,
      },
      { "x-guard": "queued" }
    );
  }

  private leavesAt(message: MessageRow, times: Map<number, number>): number {
    return times.get(message.row) ?? this.now();
  }

  private timesOf(numberId: string): Map<number, number> {
    const number = this.store.number(numberId);
    return number ? this.estimate(number, this.store.pending(numberId)) : new Map();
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
    if (!status || !this.works(status)) return this.rest(message.numberId);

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
    this.tellAsker(current, outcome.status, outcome.error);
    if (outcome.error) this.log(`Message ${message.messageId}: ${outcome.error}`);
    return true;
  }

  private tellAsker(
    message: MessageRow,
    status: MessageOutcome["status"],
    error: string | null
  ): void {
    const { askedBy, numberId, messageId, recipient } = message;
    const at = this.now();
    try {
      this.onOutcome({ askedBy, numberId, messageId, recipient, status, error, at });
    } catch (reason) {
      this.log(`Message ${messageId}: its app could not be told: ${String(reason)}`);
    }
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

  // Keeping numbers up

  private connectionChanged({ id, token, state }: NumberRow, event: GuardEvent): void {
    if (!event.connection) return;
    if (token) this.tokens.delete(token);
    const { connection, reason = null } = event;
    if (connection === "up") void this.look(id);
    else if (connection === "restricted") this.restrict(id, reason);
    // The old link also ends when a restricted or stopped number is linked again. That is not news.
    else if (this.canComeBack(state)) {
      if (connection === "logged_out") this.down(id, "logged_out", reason);
      else this.outageOf(id);
    }
  }

  /** The others wait for a person: reconnecting them is useless, or makes a restriction worse. */
  private canComeBack(state: NumberRow["state"]): boolean {
    return state === null || state === "up" || state === "down";
  }

  private outageOf(id: string): Outage {
    const now = this.now();
    const outage = this.outages.get(id) ?? {
      since: now,
      lookAt: now + LOOK_MS,
      gone: 0,
      firstTryAt: null,
      tryAt: 0,
      mine: false,
    };
    this.outages.set(id, outage);
    return outage;
  }

  private async keepUp(now: number): Promise<void> {
    this.firstTickAt ??= now;
    if (now - this.firstTickAt < STARTUP_MS) return;
    const due = [...this.outages].filter(([, outage]) => outage.lookAt <= now);
    await Promise.all([this.sweep(now), ...due.map(([id]) => this.look(id))]);
  }

  /**
   * One look at every number. The first one is how the guard learns what happened while
   * it was off.
   *
   * ponytail: one request per number, one after the other. Fine for hundreds of numbers.
   */
  private async sweep(now: number): Promise<void> {
    if (this.sweeping || now - this.sweptAt < SWEEP_MS) return;
    this.sweeping = true;
    this.sweptAt = now;
    try {
      for (const { id } of this.store.numbers()) {
        if (!this.outages.has(id)) await this.look(id);
        this.remind(id);
      }
    } catch (error) {
      this.log(`Looking at every number: ${String(error)}`);
    } finally {
      this.sweeping = false;
    }
  }

  private async look(id: string): Promise<void> {
    if (this.looking.has(id)) return;
    this.looking.add(id);
    try {
      await (this.unhalted.has(id) ? this.halt(id) : this.lookAt(id));
    } catch (error) {
      this.log(`Connection of ${id}: ${String(error)}`);
    } finally {
      this.looking.delete(id);
    }
  }

  /** Who is back, who dropped, and what to do about it. */
  private async lookAt(id: string): Promise<void> {
    const before = this.store.number(id);
    if (!before?.token) return void this.outages.delete(id);
    const { token } = before;
    const watched = before.phone !== null && this.canComeBack(before.state);
    const live = await this.status(token).catch(() => undefined);
    const session = watched && live && !live.online ? await this.sessionOf(token) : null;

    const number = this.store.number(id);
    // Something happened while wuzapi answered, so this answer is old.
    if (!number || number.state !== before.state || number.stateAt !== before.stateAt) return;
    if (live?.online) return this.up(number, live);
    if (!watched || live === null) {
      this.outages.delete(id);
      // wuzapi doesn't know this token anymore, so there is nobody to remind.
      if (live === null && number.toldAt !== null) this.store.saveNumber({ ...number, toldAt: null });
      return;
    }

    const now = this.now();
    const outage = this.outageOf(id);
    // The guard opened a session with the link the number had, and WhatsApp asks for a new one.
    if (session === "linking" && outage.mine) {
      this.down(id, "logged_out", "session_ended");
      await this.call("/session/disconnect", { token }, {}).catch(() => {});
      return;
    }
    outage.gone = session === "gone" ? outage.gone + 1 : 0;
    const news = outage.since + GRACE_MS;
    if (now >= news && number.toldAt === null)
      this.down(id, "down", live ? "connection_lost" : "wuzapi_unreachable", outage.since);

    if (now >= news || outage.gone > 1) outage.firstTryAt ??= now;
    if (outage.firstTryAt === null) {
      outage.lookAt = now + LOOK_MS;
      return;
    }
    const pause = retryMs(now - outage.firstTryAt);
    const giveUp = now - outage.firstTryAt >= GIVE_UP_MS;
    // whatsmeow keeps trying on a session wuzapi still holds, and a second one would fight it. A number
    // the guard never saw connected may be off on purpose, so nobody turns it on.
    if (session === "gone" && live && now >= outage.tryAt && !giveUp && number.state !== null) {
      outage.tryAt = now + pause;
      outage.lookAt = now + OPENING_MS;
      await this.reconnect(token, live.events, outage);
      return;
    }
    outage.lookAt = outage.tryAt > now ? outage.tryAt : now + pause;
    if (now < news) outage.lookAt = Math.min(outage.lookAt, news);
  }

  /**
   * What wuzapi holds for a number that is not connected. It drops the session (`gone`) on
   * a logout or after three failed starts, and keeps it when only the network is lost.
   * `linking` means it is showing a QR code.
   */
  private async sessionOf(token: string): Promise<"gone" | "linking" | "held"> {
    try {
      const response = await this.call("/session/qr", { token });
      const { data, error } = parseObject(await response.text()) ?? {};
      if (/no session/i.test(text(error))) return "gone";
      return text(object(data).QRCode) ? "linking" : "held";
    } catch {
      return "held";
    }
  }

  private async reconnect(token: string, events: string[], outage: Outage): Promise<void> {
    outage.mine = true;
    try {
      // Older versions of wuzapi forget the events when they get none.
      const body = { Subscribe: events, Immediate: true };
      const response = await this.call("/session/connect", { token }, body);
      // 409: somebody else opened one in the meantime.
      if (!response.ok) outage.mine = false;
    } catch {
      outage.mine = false;
    }
  }

  private up(number: NumberRow, live: Live): void {
    const { id, state, toldAt, stateAt, reason } = number;
    const wasOut = this.outages.delete(id) || state !== "up";
    if (live.phone) this.usePhone(number, live.phone);
    Object.assign(number, { name: live.name || number.name, state: "up", reason: null, toldAt: null });
    if (state !== "up") number.stateAt = this.now();
    this.store.saveNumber(number);
    if (toldAt !== null) this.tellOwner(number, "up", stateAt, reason);
    if (!wasOut) return;
    this.offlineUntil.delete(id);
    void this.drain(id);
  }

  /** The number is out, and its owner hears about it. */
  private down(
    id: string,
    state: "down" | "restricted" | "logged_out",
    reason: DownReason | null,
    since = this.now()
  ): void {
    const number = this.store.number(id);
    if (!number) return;
    if (state !== "down") this.outages.delete(id);
    // One the guard never saw connected stays that way, or it would start reconnecting it.
    if (number.state !== null || state !== "down") number.state = state;
    Object.assign(number, { stateAt: since, reason, toldAt: this.now() });
    this.store.saveNumber(number);
    this.tellOwner(number, state, since, reason);
  }

  /** WhatsApp locked the number. The session stops, so nothing keeps knocking on WhatsApp's door. */
  private restrict(id: string, reason: DownReason | null): void {
    const number = this.store.number(id);
    // wuzapi delivers an event again when it gets no answer. Only the first one is news.
    if (!number || number.state === "restricted") return;
    number.restrictedAt = this.now();
    number.settings = { ...number.settings, perDay: null };
    this.store.saveNumber(number);
    this.down(id, "restricted", reason);
    this.unhalted.add(id);
    void this.halt(id);
  }

  /** Disconnect, never logout: the link stays good for when the restriction is over. */
  private async halt(id: string): Promise<void> {
    const token = this.store.number(id)?.token;
    if (!token) return;
    try {
      const response = await this.call("/session/disconnect", { token }, {});
      const nothingOpen = OFFLINE.test(await response.text());
      if (response.ok || response.status === 401 || nothingOpen) this.unhalted.delete(id);
    } catch {
      // The next sweep tries again.
    }
  }

  /** Someone connected or disconnected the number on purpose, so the guard goes along with it. */
  private async byHand(path: string, token: string, code: number): Promise<void> {
    const connect = path === "/session/connect" && (code < 300 || code === 409);
    // wuzapi answers 500 when there was nothing to disconnect. The wish is the same.
    const disconnect = path === "/session/disconnect" && code !== 401 && code !== 502;
    const logout = path === "/session/logout" && code < 300;
    if (!token || !(connect || disconnect || logout)) return;
    this.tokens.delete(token);
    const id = (await this.senderOf(token).catch(() => null))?.id;
    const number = id && this.store.number(id);
    if (!number) return;
    const { state, toldAt } = number;
    if (connect) {
      const outage = this.outages.get(number.id);
      if (outage) outage.mine = false;
      this.unhalted.delete(number.id);
      // A logout needs a phone, not a connection, so it stays until one is linked.
      if (state === "logged_out" || state === "up") return;
    } else {
      if (disconnect && !this.canComeBack(state)) return;
      this.outages.delete(number.id);
    }
    number.state = connect ? "down" : logout ? "logged_out" : "stopped";
    // Whoever heard that it was out still hears when it is back, unless it left on purpose.
    if (toldAt === null) number.stateAt = this.now();
    if (logout) Object.assign(number, { reason: "unlinked", toldAt: null });
    this.store.saveNumber(number);
  }

  /** Nobody acts on the first word every time. */
  private remind(id: string): void {
    const number = this.store.number(id);
    if (!number || number.toldAt === null || this.now() - number.toldAt < REMIND_MS) return;
    const { stateAt, reason } = number;
    const state = number.state ?? "down";
    if (state === "up" || state === "stopped") return;
    this.store.saveNumber({ ...number, toldAt: this.now() });
    this.tellOwner(number, state, stateAt, reason);
  }

  private tellOwner(
    { id, name, phone }: NumberRow,
    type: NumberNotice["type"],
    since: number,
    reason: DownReason | null
  ): void {
    const said = {
      up: "works again",
      down: "lost its connection to WhatsApp",
      restricted: "was restricted by WhatsApp. Check the phone before you connect it again",
      logged_out: "is not linked to a phone anymore. Link it again",
    }[type];
    this.log(`${phone ?? (name || id)} ${said}`);
    const notice = { type, number: { id, name, phone }, since, ...(reason && { reason }) };
    void (async (): Promise<void> => this.onNumber?.(notice))().catch((error: unknown) =>
      this.log(`onNumber failed: ${String(error)}`)
    );
  }

  // The guard's own routes

  private async own(request: Request, url: URL): Promise<Response> {
    const path = url.pathname.slice("/guard".length) || "/";
    if (path === "/events" && request.method === "POST") return this.onEvent(request, url);
    if (path === "/number" || path === "/messages" || path.startsWith("/messages/"))
      return this.app(request, url, path);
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
    if (event.userName) number.name = event.userName;
    if (event.paired) {
      this.usePhone(number, event.paired);
      // Someone linked a phone, so an old restriction or logout is over. The look below decides.
      if (number.state !== "up") number.state = "down";
      this.unhalted.delete(number.id);
    }
    this.store.saveNumber(number);
    for (const { lid, phone } of event.aliases) this.store.alias(number.id, lid, phone);
    this.store.know(
      number.id,
      event.known.map((person) => this.store.resolve(number.id, person))
    );
    for (const { person, at } of event.heard)
      this.store.hear(number.id, this.store.resolve(number.id, person), at);
    this.connectionChanged(number, event);
    if (event.type === "Connected") this.offlineUntil.delete(number.id);
    if (event.heard.length || event.type === "Connected") void this.drain(number.id);
  }

  /** What an app can ask about its own number and its own messages. */
  private async app(request: Request, url: URL, path: string): Promise<Response> {
    const token = tokenOf(request, url);
    let id: string | undefined;
    try {
      if (path === "/number" && request.method === "GET") {
        const route = token ? await this.route(token, true) : null;
        return route ? this.numberStatus(route) : answer(401, "unauthorized");
      }
      id = token ? (await this.senderOf(token))?.id : undefined;
    } catch {
      return cantReach();
    }
    if (!id) return answer(401, "unauthorized");
    const messageId = plainPath(path).slice("/messages/".length);
    switch (`${request.method} ${path.replace(/^(\/messages\/).+/, "$1")}`) {
      case "GET /messages":
        return this.messagesOf(id, url.searchParams.get("status"));
      case "GET /messages/":
        return this.messageStatus(id, messageId);
      case "DELETE /messages/":
        return this.cancel(this.store.asked(id, messageId), id);
      default:
        return answer(405, "Method not allowed");
    }
  }

  private numberStatus({ own, backup, sender }: Route): Response {
    const about = (one: Sender): { Phone: string | null; Status: string } => {
      const number = this.store.number(one.id);
      if (number?.state === "restricted") return { Phone: number.phone, Status: "restricted" };
      if (!one.linked) return { Phone: null, Status: "none" };
      return { Phone: number?.phone ?? null, Status: one.online ? "connected" : "disconnected" };
    };
    const now = this.now();
    const sends = this.numberFor(sender.id, "new");
    return answer(200, {
      Id: own.id,
      ...about(own),
      Backup: backup && about(backup),
      CanSend: this.works(sender),
      Limit: this.limitOf(sends, now),
      UsedToday: this.store.openedOn(sends.id, localDay(now)),
      Waiting: this.store.askedBy(own.id, "queued").length,
    });
  }

  private messagesOf(askedBy: string, status: string | null): Response {
    if (status !== null && !isMessageStatus(status))
      return answer(400, `"${status}" is not a status. Use one of ${MESSAGE_STATUSES.join(", ")}.`);
    const found = this.store.askedBy(askedBy, status, MESSAGES_PER_ANSWER);
    // A queue reads from the front, a history from the end.
    if (status === "queued") found.reverse();
    const senders = new Set(found.map((message) => message.numberId));
    const times = new Map([...senders].flatMap((id) => [...this.timesOf(id)]));
    return answer(200, found.map((message) => this.toApp(message, times)));
  }

  private messageStatus(askedBy: string, messageId: string): Response {
    const message = this.store.asked(askedBy, messageId);
    return message
      ? answer(200, this.toApp(message, this.timesOf(message.numberId)))
      : noMessage();
  }

  /** A message as its app reads it. `From` is the wuzapi user that sends it. */
  private toApp(message: MessageRow, times: Map<number, number>): Json {
    const waits = message.status === "queued" || message.status === "sending";
    const at = waits ? this.leavesAt(message, times) : (message.settledAt ?? message.createdAt);
    return {
      Id: message.messageId,
      Status: message.status,
      Timestamp: Math.floor(at / 1000),
      Phone: message.recipient,
      Type: kindOf(message),
      From: message.numberId,
      ...(message.error && { Error: message.error }),
    };
  }

  /** Takes a message out of the queue. `by` is the app that asks, or null for the panel. */
  private cancel(message: MessageRow | null, by: string | null): Response {
    if (!message) return noMessage();
    if (!this.store.claim(message.row))
      return answer(409, "This message is not waiting anymore, so it can't be canceled.");
    this.store.settle(message, "canceled", null, this.now());
    if (by === null) this.tellAsker(message, "failed", "Canceled in the panel");
    return answer(200, { Details: "Canceled", Id: message.messageId });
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

    const known = list(parseObject(await users.text())?.data).map(object);
    for (const user of known) this.adopt(user);
    const [, resource, id, action] = path.split("/").map(decodeURIComponent);
    if (resource === "state" && request.method === "GET") return this.state(known);
    if (resource === "numbers" && id && request.method === "PATCH")
      return this.changeSettings(id, await request.text(), known.map((user) => text(user.id)));
    if (resource === "messages" && id && action === "cancel" && request.method === "POST")
      return this.cancel(this.store.messageAt(Number(id)), null);
    return answer(404, "Not found");
  }

  /** Learns a number's name and token, so it can be a backup before any app sends with it. */
  private adopt(user: Json): void {
    const [name, token] = [text(user.name), text(user.token)];
    const number = this.numberFor(text(user.id), text(user.jid) ? "established" : "new");
    if (number.name !== name || number.token !== token)
      this.store.saveNumber({ ...number, name, token });
  }

  private state(users: Json[]): Response {
    const now = this.now();
    const numbers = users.map((user) => {
      const id = text(user.id);
      const number = this.numberFor(id, "new");
      const pending = this.store.pending(id);
      const times = this.estimate(number, pending);
      return {
        id,
        name: text(user.name),
        token: text(user.token),
        phone: phoneIn(text(user.jid)) ?? number.phone,
        connected: user.connected === true,
        loggedIn: user.loggedIn === true,
        state: number.state,
        events: eventList(user.events),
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
      askedBy: message.askedBy,
      recipient: message.recipient,
      kind: kindOf(message),
      preview: message.preview,
      status: message.status,
      error: message.error,
      createdAt: message.createdAt,
      settledAt: message.settledAt,
    };
  }

  private changeSettings(id: string, raw: string, users: string[]): Response {
    const parsed = parseSettings(parseObject(raw) ?? {});
    if ("error" in parsed) return answer(400, parsed.error);
    const number = this.numberFor(id, "established");
    const settings = { ...number.settings, ...parsed.settings };
    if (settings.minMinutes > settings.maxMinutes)
      return answer(400, "The shortest gap can't be longer than the longest one.");
    const { backup } = parsed.settings;
    if (backup === id) return answer(400, "A number can't be its own backup.");
    if (backup && !users.includes(backup))
      return answer(400, "The backup is not a number of this wuzapi server.");
    this.store.saveNumber({ ...number, settings });
    return answer(200, settings);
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
