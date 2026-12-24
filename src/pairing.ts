import { WuzapiError } from "./client.js";
import type { RequestOptions } from "./types/common.js";
import type { GuardNumber, NumberAge } from "./types/guard.js";
import type { WuzapiClient } from "./wuzapi-client.js";

/** WhatsApp gives a session six codes: the first lasts 60 s, the other five 20 s each. */
const SESSION_MS = 160_000;
/**
 * A session can look closed and still be on its way: it takes a second or two to open, and it
 * drops for a moment right after a scan. Opening another one then would break the link.
 */
const GRACE_MS = 15_000;
/** How many reads end an old session that won't let go, before the caller hears about it. */
const MAX_RESTARTS = 3;
/**
 * WhatsApp gives a phone about five linking codes in 30 minutes, and its refusal can look like
 * any other 400. Stopping at three keeps a person who insists from being locked out.
 */
const CODE_WINDOW_MS = 30 * 60_000;
const MAX_CODES = 3;
const CODE_GAP_MS = 60_000;
const REFUSED_GAP_MS = 5 * 60_000;
/** How long an old link has to come back up, when it needs a connection to be removed. */
const REOPEN_MS = 10_000;
const REOPEN_LOOK_MS = 1000;

export type PairingState =
  | { state: "connected"; phone: string }
  | {
      state: "pairing";
      /** The code WhatsApp is showing right now, ready for an `<img src>`. Missing while there is none. */
      qrCode?: string;
      /** How long this session still shows codes. At zero, stop reading until someone asks for more. */
      secondsLeft: number;
    };

/** What the person said before linking. Only the guard uses it: WuzAPI alone has no such rules. */
export interface PairingStart {
  /** How long the phone has used WhatsApp. A newer one may write to fewer new people a day. */
  age?: NumberAge;
  /** They checked, and WhatsApp works on the phone. A `restricted` number links again only then. */
  recovered?: boolean;
}

type ReadOptions = RequestOptions & PairingStart;

/** What a pairing screen asks. `WhatsAppNumber` from `@whatsapi.sh/react` sends exactly these. */
export type PairingRequest =
  | { action: "status" }
  | ({ action: "pair" } & PairingStart)
  | { action: "code"; phone: string }
  | { action: "unlink" };

/**
 * What `handle()` answers. `problem` says why it can't go on:
 * - `setup`: WuzAPI doesn't take the token.
 * - `phone`: that is not a full phone number, with its country code.
 * - `wait`: too many linking codes. `retryAfter` says how many seconds to wait.
 * - `restricted`: WhatsApp stopped the number. Its owner has to check WhatsApp on the phone first.
 * - `busy`: the last session is still closing, or the first QR code isn't here yet.
 * - `unavailable`: WuzAPI didn't answer.
 */
export type PairingAnswer =
  | { number: LinkedNumber }
  | { pairing: PairingState }
  | { linkingCode: string }
  | Refusal;

interface LinkedNumber {
  /** `restricted` comes only from the guard: WhatsApp stopped the number. */
  status: "none" | "connected" | "disconnected" | "restricted";
  phone: string | null;
}

interface Refusal {
  problem: "setup" | "phone" | "wait" | "restricted" | "busy" | "unavailable";
  retryAfter?: number;
}

export class PairingError extends Error {
  constructor(
    /**
     * - `phone`: that is not a full phone number, with its country code.
     * - `not-ready`: a linking code needs the first QR code, which is not here yet.
     * - `wait`: too many linking codes. `retryAfter` says how many seconds to wait.
     * - `restricted`: WhatsApp stopped the number. Read again with `recovered: true` once its owner
     *   sees that WhatsApp works on the phone.
     * - `stuck`: wuzapi keeps an old session open. Try again in a minute.
     */
    readonly reason: "phone" | "not-ready" | "wait" | "restricted" | "stuck",
    message: string,
    readonly retryAfter?: number
  ) {
    super(message);
    this.name = "PairingError";
  }
}

export interface PairingOptions {
  /** The events to subscribe to on connect. Left out, wuzapi keeps the ones the number has. */
  events?: string[];
  /** For tests: the clock. */
  now?: () => number;
}

interface Session {
  startedAt: number;
  /** When wuzapi last showed it running. */
  seenAt: number;
  restarts: number;
  /** The age the guard was told for this phone. */
  age?: NumberAge;
}

interface Codes {
  since: number;
  asked: number;
  waitUntil: number;
}

/**
 * Links a phone to wuzapi. Call `read()` every few seconds while the screen is open: it opens the
 * session, or joins the one already open, and answers with what to show.
 *
 * ponytail: sessions live in this process. A restart forgets how long the open one has left, and
 * two processes linking the same number at once don't see each other. A shared store fixes both.
 */
export class Pairing {
  private readonly sessions = new Map<string, Session>();
  private readonly codes = new Map<string, Codes>();
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly events: string[];
  private readonly now: () => number;

  constructor(
    private readonly client: WuzapiClient,
    options: PairingOptions = {}
  ) {
    this.events = options.events ?? [];
    this.now = options.now ?? Date.now;
  }

  /**
   * Answers the pairing screen: give it the request body as it came, behind your own admin check.
   * A refusal comes back as `problem`, not as a throw, so the screen can explain it.
   */
  async handle(body: unknown, options?: RequestOptions): Promise<PairingAnswer> {
    const request = parse(body);
    try {
      switch (request.action) {
        case "status":
          return { number: await this.number(options) };
        case "pair": {
          const { age, recovered } = request;
          return { pairing: await this.read({ ...options, age, recovered }) };
        }
        case "code":
          return await this.code(request.phone, options);
        case "unlink":
          await this.unlink(options);
          return { number: { status: "none", phone: null } };
      }
    } catch (error) {
      return problemOf(error);
    }
  }

  /** What the screen should show now. Opens a session when there is none. */
  read(options?: ReadOptions): Promise<PairingState> {
    return this.inTurn(options, () => this.look(options));
  }

  /** A code to type on the phone, for someone who can't scan. Only works while a QR code is up. */
  code(phone: string, options?: RequestOptions): Promise<{ linkingCode: string }> {
    return this.inTurn(options, () => this.askCode(phone, options));
  }

  /** Logs the phone out, so another one can be linked. */
  unlink(options?: RequestOptions): Promise<void> {
    return this.inTurn(options, async () => {
      try {
        await this.client.session.logout(options);
        this.sessions.delete(keyOf(options));
      } catch (error) {
        const closed = error instanceof WuzapiError && /no session/i.test(error.message);
        if (!closed || !(await this.unlinkClosed(options))) throw error;
      }
    });
  }

  /**
   * wuzapi has no session open, and that alone doesn't say whether the phone is still linked: it
   * may have removed the link, or the session just stopped. Opening one tells. False when the phone
   * is linked and doesn't come back in time to be logged out.
   */
  private async unlinkClosed(options?: RequestOptions): Promise<boolean> {
    const key = keyOf(options);
    this.sessions.delete(key);
    const startedAt = this.now();
    await this.client.session.connect({ Subscribe: this.events, Immediate: true }, options);
    while (this.now() - startedAt < REOPEN_MS) {
      const { connected, loggedIn } = await this.client.session.getStatus(options);
      if (connected && loggedIn) {
        await this.client.session.logout(options);
        return true;
      }
      // WhatsApp gives a code only when no phone is linked. The screen can use it right away.
      if (connected && (await this.qrCode(options))) {
        this.open(key, startedAt);
        return true;
      }
      await new Promise((done) => globalThis.setTimeout(done, REOPEN_LOOK_MS));
    }
    return false;
  }

  private async number(options?: RequestOptions): Promise<LinkedNumber> {
    // A backup can send for a number with no phone. This screen links the number's own.
    const guarded = await this.guarded(options);
    if (guarded && guarded.Status !== "restricted")
      return { status: guarded.Status, phone: guarded.Phone };
    const { connected, loggedIn, jid } = await this.client.session.getStatus(options);
    // A restricted number that is online still answers people. The link works, so nobody has to act.
    if (connected && loggedIn) return { status: "connected", phone: phoneOf(jid) };
    if (guarded && isStopped(guarded)) return { status: "restricted", phone: guarded.Phone };
    return jid ? { status: "disconnected", phone: phoneOf(jid) } : { status: "none", phone: null };
  }

  /** What the guard knows about the number. Null when WuzAPI answers directly. */
  private guarded(options?: RequestOptions): Promise<GuardNumber | null> {
    return this.client.guard.number(options).catch(withoutGuard);
  }

  /** Before the scan: from then on, the guard counts the new people this phone writes to. */
  private async tellAge(session: Session, options?: ReadOptions): Promise<void> {
    const age = options?.age;
    if (!age || age === session.age) return;
    await this.client.guard.updateNumber({ Age: age }, options).catch(withoutGuard);
    session.age = age;
  }

  /** One call at a time per number: two open tabs must not open two sessions. */
  private inTurn<T>(options: RequestOptions | undefined, work: () => Promise<T>): Promise<T> {
    const key = keyOf(options);
    const turn = (this.turns.get(key) ?? Promise.resolve()).then(work);
    this.turns.set(key, turn.catch(() => {}));
    return turn;
  }

  private async look(options?: ReadOptions): Promise<PairingState> {
    const key = keyOf(options);
    const { connected, loggedIn, jid } = await this.client.session.getStatus(options);
    if (connected && loggedIn) {
      this.sessions.delete(key);
      return { state: "connected", phone: phoneOf(jid) };
    }

    const now = this.now();
    const known = this.current(key, now);
    if (connected) {
      const session = known ?? this.open(key, now);
      session.seenAt = now;
      await this.tellAge(session, options);
      return this.showing(session, await this.qrCode(options));
    }
    if (known && now - known.seenAt < GRACE_MS) return this.showing(known);
    await this.refuseRestricted(known, options);

    try {
      await this.client.session.connect({ Subscribe: this.events, Immediate: true }, options);
    } catch (error) {
      const reason = error instanceof WuzapiError ? error.message : "";
      if (/session is active/i.test(reason)) return this.restart(key, known, options);
      // It opened between the two calls, so there is one to show.
      if (!/already connected/i.test(reason)) throw error;
    }
    const session = this.open(key, now);
    await this.tellAge(session, options);
    return this.showing(session);
  }

  /**
   * Linking a number that WhatsApp just stopped can make it worse, so its owner has to say that it
   * works again. That counts once: a number that stops again while it links needs another look.
   */
  private async refuseRestricted(known?: Session, options?: ReadOptions): Promise<void> {
    const guarded = await this.guarded(options);
    if (!guarded || !isStopped(guarded)) return;
    // An age comes only with another phone, and WhatsApp stopped the old one.
    if (!known && (options?.recovered || options?.age)) return;
    this.sessions.delete(keyOf(options));
    throw new PairingError(
      "restricted",
      "WhatsApp stopped this number. Open WhatsApp on the phone and check that it works first."
    );
  }

  /** wuzapi still holds an old session, often of a phone that is gone. End it, and open on the next read. */
  private async restart(
    key: string,
    known: Session | undefined,
    options?: RequestOptions
  ): Promise<PairingState> {
    const restarts = (known?.restarts ?? 0) + 1;
    if (restarts > MAX_RESTARTS) {
      this.sessions.delete(key);
      throw new PairingError("stuck", "wuzapi is still closing the old session. Try again in a minute.");
    }
    await this.client.session.disconnect(false, options).catch(() => {});
    const now = this.now();
    const session = { startedAt: now, seenAt: now - GRACE_MS, restarts };
    this.sessions.set(key, session);
    return this.showing(session);
  }

  private async askCode(phone: string, options?: RequestOptions): Promise<{ linkingCode: string }> {
    const digits = phone.replace(/\D/g, "");
    if (!/^[1-9]\d{7,14}$/.test(digits))
      throw new PairingError("phone", "Send the full phone number, with its country code.");

    const key = keyOf(options);
    const now = this.now();
    const saved = this.codes.get(key);
    const codes =
      saved && now - saved.since < CODE_WINDOW_MS ? saved : { since: now, asked: 0, waitUntil: 0 };
    const until = codes.asked < MAX_CODES ? codes.waitUntil : codes.since + CODE_WINDOW_MS;
    if (until > now)
      throw new PairingError(
        "wait",
        "WhatsApp limits how many linking codes a phone gets. Wait, or scan the QR code.",
        Math.ceil((until - now) / 1000)
      );
    // Asked too early, WhatsApp refuses and the try is lost.
    if (!(await this.qrCode(options)))
      throw new PairingError("not-ready", "Wait for the QR code, then ask for a linking code.");

    const count = (gap: number): void => {
      codes.asked++;
      codes.waitUntil = now + gap;
      this.codes.set(key, codes);
    };
    try {
      const { LinkingCode } = await this.client.session.pairPhone(digits, options);
      count(CODE_GAP_MS * (codes.asked + 1));
      return { linkingCode: LinkingCode };
    } catch (error) {
      const status = error instanceof WuzapiError ? error.code : 0;
      if (status >= 400 && status < 500)
        count(status === 429 ? REFUSED_GAP_MS : CODE_GAP_MS * (codes.asked + 1));
      throw error;
    }
  }

  /** Empty when there is none: just opened, just scanned, or already over. The next read knows more. */
  private async qrCode(options?: RequestOptions): Promise<string> {
    return this.client.session.getQRCode(options).then(
      ({ QRCode }) => QRCode,
      () => ""
    );
  }

  private open(key: string, now: number): Session {
    const session = { startedAt: now, seenAt: now, restarts: 0 };
    this.sessions.set(key, session);
    return session;
  }

  /** The session that may still be running. A scan in the last seconds logs in after the codes end. */
  private current(key: string, now: number): Session | undefined {
    const session = this.sessions.get(key);
    if (session && now - session.startedAt >= SESSION_MS && now - session.seenAt >= GRACE_MS) {
      this.sessions.delete(key);
      return undefined;
    }
    return session;
  }

  private showing(session: Session, qrCode = ""): PairingState {
    const left = session.startedAt + SESSION_MS - this.now();
    return {
      state: "pairing",
      ...(qrCode && { qrCode }),
      secondsLeft: Math.max(0, Math.ceil(left / 1000)),
    };
  }
}

const AGES: readonly NumberAge[] = ["new", "weeks", "established"];

/** For a number that is offline. One whose restriction has an end comes back without a check. */
const isStopped = ({ Status, RestrictedUntil }: GuardNumber): boolean =>
  Status === "restricted" && !RestrictedUntil;

const keyOf = (options?: RequestOptions): string => options?.token ?? "";

const phoneOf = (jid: string): string => jid.replace(/[:.@].*$/, "");

/** WuzAPI alone, or an older guard, doesn't have the route. */
function withoutGuard(error: unknown): null {
  if (error instanceof WuzapiError && (error.code === 404 || error.code === 405)) return null;
  throw error;
}

function parse(body: unknown): PairingRequest {
  const { action, age, phone, recovered } = (
    typeof body === "object" && body !== null ? body : {}
  ) as Record<string, unknown>;
  if (action === "status" || action === "unlink") return { action };
  if (action === "pair")
    return { action, age: AGES.find((known) => known === age), recovered: recovered === true };
  if (action === "code" && typeof phone === "string") return { action, phone };
  throw new TypeError("Pairing.handle: not a request from the pairing screen");
}

function problemOf(error: unknown): Refusal {
  if (error instanceof PairingError) {
    const { reason, retryAfter } = error;
    if (reason === "phone" || reason === "restricted") return { problem: reason };
    if (reason === "wait") return { problem: "wait", retryAfter };
    return { problem: "busy" };
  }
  if (error instanceof WuzapiError)
    return { problem: error.code === 401 ? "setup" : "unavailable" };
  throw error;
}
