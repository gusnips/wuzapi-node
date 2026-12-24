/**
 * Supabase's phone sign-in over WhatsApp. Supabase Auth (GoTrue) makes the code,
 * calls its "Send SMS" hook, and checks the code itself. The guard is the other
 * end of that call: it only puts the code in front of the person.
 *
 * How GoTrue reads an answer, from its source at v2.186.0 and v2.189.0:
 *  - It waits 5 seconds for the whole call. After that it throws the code away,
 *    so a code we send later never works. Hence our 4 seconds, from arrival.
 *  - It calls again only when the network fails, or on a 429 or 503 that has
 *    `retry-after` (we never send one). The body is the same, byte for byte,
 *    under a new id and signature. So the body is what tells a repeat.
 *  - v2.189 reads `{error:{http_code,message}}` from an HTTP 200 and shows the
 *    person our message. v2.186 takes any 200 as sent, so an error there needs
 *    an error status. Only v2.189 sends `metadata`, which tells the two apart.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { answering, bodyOf, callerOf, deliver, done, phoneOf, Refused, templateOf } from "./codes.js";
import { list, object, parseObject, text } from "./events.js";
import type { RefusalCode } from "./codes.js";
import type { GuardHost } from "./host.js";

const DEFAULT_TEMPLATE = "{code} is your verification code.";
/** GoTrue's 5 seconds cover the trip here and back. This leaves the last one for it. */
export const SEND_DEADLINE_MS = 4_000;
/** How long a replaced secret still works: time to give Supabase the new one without losing a code. */
export const ROTATION_WINDOW_MS = 86_400_000;
const KEEP_SENDS_MS = 86_400_000;
/** The Standard Webhooks limit. Older than this is a copy of a call somebody recorded. */
const MAX_SKEW_SECONDS = 300;
/** Long enough that a busy sign-in page doesn't ask on every visit. */
const STATUS_MAX_AGE_SECONDS = 30;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS supabase_hooks (
  id TEXT PRIMARY KEY, number_id TEXT NOT NULL UNIQUE, token TEXT NOT NULL, template TEXT,
  secret TEXT NOT NULL, retired TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS supabase_sends (
  hook_id TEXT NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (hook_id, digest)
) WITHOUT ROWID;
`;

interface Hook {
  id: string;
  /** Supabase calls without a wuzapi token, so the hook keeps the one that saved it. */
  token: string;
  template: string | null;
  secret: string;
  /** Secrets a rotation replaced, and when. */
  retired: { secret: string; at: number }[];
}

/** A secret exactly as `GOTRUE_HOOK_SEND_SMS_SECRETS` takes it. */
const newSecret = (): string => `v1,whsec_${randomBytes(32).toString("base64")}`;

/**
 * Checks a Standard Webhooks call. Null when it is genuine, or why it isn't.
 * GoTrue signs once per secret it holds and joins them with ", ", where the
 * standard says a space, so both work.
 */
function badSignature(
  headers: Headers,
  body: string,
  secrets: string[],
  now: number
): string | null {
  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const header = headers.get("webhook-signature");
  if (!id || !timestamp || !header) return "a signature header is missing";
  if (!/^\d{1,12}$/.test(timestamp)) return "the timestamp is not a number";
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > MAX_SKEW_SECONDS)
    return "it was signed more than 5 minutes from this clock";
  const signatures = [...header.matchAll(/(?:^|[\s,])v1,([A-Za-z0-9+/=]+)/g)].map(
    ([, signature = ""]) => Buffer.from(signature, "base64")
  );
  const genuine = secrets.some((secret) => {
    const key = Buffer.from(secret.replace(/^v1,whsec_/, ""), "base64");
    const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();
    return signatures.some(
      (signature) => signature.length === expected.length && timingSafeEqual(signature, expected)
    );
  });
  return genuine ? null : "the signature is wrong";
}

/** What we read of GoTrue's call. On a phone change `sms.phone` is the new one, so `user.phone` never stands in. */
function readCall(body: string): { hasMetadata: boolean; phone: string; otp: string } | null {
  const { metadata, sms } = parseObject(body) ?? {};
  const { otp, phone } = object(sms);
  if (!/^\d{4,10}$/.test(text(otp)) || !text(phone)) return null;
  return {
    hasMetadata: typeof metadata === "object" && metadata !== null,
    phone: text(phone),
    otp: text(otp),
  };
}

/** GoTrue wants JSON on every answer, and this shape rather than wuzapi's. */
const sent = (): Response => Response.json({});
const failed = (status: number, httpCode: number, message: string): Response =>
  Response.json({ error: { http_code: httpCode, message } }, { status });

/** Why there is no code, for the person at the sign-in form. The real cause goes to the log. */
function explain(code: RefusalCode | null): { httpCode: number; message: string } {
  switch (code) {
    case "bad_phone":
      return { httpCode: 400, message: "That phone number doesn't look right." };
    case "not_on_whatsapp":
      return { httpCode: 400, message: "That phone number isn't on WhatsApp." };
    case "daily_limit":
      return {
        httpCode: 429,
        message: "We can't send more codes to new numbers today. Try again tomorrow.",
      };
    default:
      return {
        httpCode: 503,
        message: "We can't send codes over WhatsApp right now. Try again later.",
      };
  }
}

/** The guard's address as this app reached it, also behind a proxy. */
function addressOf(request: Request): string {
  const { protocol, host } = new URL(request.url);
  const header = (name: string): string | undefined =>
    request.headers.get(name)?.split(",")[0]?.trim() || undefined;
  const scheme = header("x-forwarded-proto") ?? protocol.replace(":", "");
  return `${scheme}://${header("x-forwarded-host") ?? header("host") ?? host}`;
}

/**
 * `PUT`, `GET` and `DELETE /guard/supabase` for the app, and for Supabase
 * `POST /guard/supabase/:id` and `GET /guard/supabase/:id/status`. `path` is
 * what comes after `/guard`. Null when the request is for somebody else.
 */
export function createSupabase(
  host: GuardHost & {
    /** Would a message leave right now, from this number or its backup? Not about the daily limit. */
    canSend(token: string): Promise<boolean>;
  },
  /** For tests: the pause that ends the 4 seconds. */
  sleep: (ms: number) => Promise<unknown> = (ms) => wait(ms, undefined, { ref: false })
): {
  handle(request: Request, path: string): Promise<Response | null>;
  /** The user is gone from wuzapi, and so is its hook, which holds the user's token. */
  forget(userId: string): void;
} {
  const { db } = host;
  db.exec(SCHEMA);

  function hookWhere(column: "id" | "number_id", value: string): Hook | null {
    const row = db.prepare(`SELECT * FROM supabase_hooks WHERE ${column} = ?`).get(value);
    if (!row) return null;
    const retired = list(JSON.parse(text(row.retired))).map(object);
    return {
      id: text(row.id),
      token: text(row.token),
      template: text(row.template) || null,
      secret: text(row.secret),
      retired: retired.map(({ secret, at }) => ({ secret: text(secret), at: Number(at) })),
    };
  }

  const fresh = (hook: Hook): Hook["retired"] =>
    hook.retired.filter(({ at }) => host.now() - at < ROTATION_WINDOW_MS);

  function view(request: Request, hook: Hook): Record<string, string> {
    const url = `${addressOf(request)}/guard/supabase/${hook.id}`;
    return { Url: url, StatusUrl: `${url}/status`, Template: hook.template ?? DEFAULT_TEMPLATE };
  }

  /** A field left out keeps its value, and `Template: null` goes back to the default. */
  async function save(request: Request): Promise<Response> {
    const { id: numberId, token } = await callerOf(host, request);
    const input = await bodyOf(request, ["Template", "RotateSecret"]);
    if (input.RotateSecret !== undefined && typeof input.RotateSecret !== "boolean")
      throw new Refused("bad_request", "RotateSecret must be true or false.");
    const template = input.Template == null ? null : templateOf(input.Template);
    if (template?.includes("{minutes}"))
      throw new Refused(
        "bad_request",
        "Template can't have {minutes}: Supabase decides when its code expires. Write the time yourself."
      );

    const old = hookWhere("number_id", numberId);
    const keepsSecret = old !== null && input.RotateSecret !== true;
    const retired = old ? fresh(old) : [];
    if (old && !keepsSecret) retired.push({ secret: old.secret, at: host.now() });
    const hook: Hook = {
      id: old?.id ?? randomUUID(),
      token,
      template: input.Template === undefined ? (old?.template ?? null) : template,
      secret: keepsSecret ? old.secret : newSecret(),
      retired,
    };
    db.prepare(
      `INSERT OR REPLACE INTO supabase_hooks (id, number_id, token, template, secret, retired)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(hook.id, numberId, token, hook.template, hook.secret, JSON.stringify(retired));
    return done({ ...view(request, hook), ...(!keepsSecret && { Secret: hook.secret }) });
  }

  async function read(request: Request): Promise<Response> {
    const { id } = await callerOf(host, request);
    const hook = hookWhere("number_id", id);
    return done(hook && view(request, hook));
  }

  /** False when the number had no hook. */
  function drop(numberId: string): boolean {
    const hook = hookWhere("number_id", numberId);
    if (!hook) return false;
    db.prepare("DELETE FROM supabase_sends WHERE hook_id = ?").run(hook.id);
    db.prepare("DELETE FROM supabase_hooks WHERE id = ?").run(hook.id);
    return true;
  }

  async function remove(request: Request): Promise<Response> {
    const { id } = await callerOf(host, request);
    return done({ Deleted: drop(id) });
  }

  /** One call from GoTrue. */
  async function receive(request: Request, hookId: string): Promise<Response> {
    const arrivedAt = host.now();
    const hook = hookWhere("id", hookId);
    // Without a hook or a good signature this is no Supabase of ours, so no words for a person.
    if (!hook) return failed(404, 404, "No such hook");
    const log = (line: string): void => host.log(`Supabase hook ${hook.id}: ${line}`);
    const body = await request.text();
    const secrets = [hook.secret, ...fresh(hook).map(({ secret }) => secret)];
    const wrong = badSignature(request.headers, body, secrets, host.now());
    if (wrong) {
      log(`refused a call, ${wrong}`);
      return failed(401, 401, "The hook signature did not verify");
    }
    const call = readCall(body);
    if (!call) {
      log("this is not a Send SMS call. Is the URL on the right hook in Supabase?");
      return failed(400, 400, "The code request was malformed.");
    }

    const digest = createHash("sha256").update(body).digest("hex");
    db.prepare("DELETE FROM supabase_sends WHERE created_at < ?").run(host.now() - KEEP_SENDS_MS);
    const claimed = db
      .prepare("INSERT OR IGNORE INTO supabase_sends (hook_id, digest, created_at) VALUES (?, ?, ?)")
      .run(hook.id, digest, host.now());
    if (!claimed.changes) return sent();

    const notSent = (code: RefusalCode | null, reason: string): Response => {
      log(`a code was not sent. ${reason}`);
      // Forgotten, so the same call can try again instead of reading "sent".
      db.prepare("DELETE FROM supabase_sends WHERE hook_id = ? AND digest = ?").run(hook.id, digest);
      const { httpCode, message } = explain(code);
      return failed(call.hasMetadata ? 200 : httpCode, httpCode, message);
    };

    const remaining = SEND_DEADLINE_MS - (host.now() - arrivedAt);
    if (remaining <= 0) return notSent(null, "The call took too long to arrive.");
    try {
      const { phone } = phoneOf(call.phone);
      const words = (hook.template ?? DEFAULT_TEMPLATE).replaceAll("{code}", call.otp);
      const sending = deliver(host, hook.token, phone, words);
      const first = await Promise.race([sending, sleep(remaining).then(() => "late" as const)]);
      // Still on its way. GoTrue stops listening in a second, so after this only the log can tell.
      if (first === "late")
        sending.catch((error: unknown) => log(`a code failed after "sent". ${String(error)}`));
      return sent();
    } catch (error) {
      if (!(error instanceof Refused)) return notSent(null, String(error));
      if (error.code === "may_have_arrived") return sent();
      if (error.code === "unauthorized")
        return notSent(null, "wuzapi doesn't know its token anymore. Save the hook with the new one.");
      return notSent(error.code, error.message);
    }
  }

  /**
   * For a sign-in screen that hides "continue with phone" while no code can
   * leave. It runs in a browser, so it takes no token and says one word.
   */
  async function status(hookId: string): Promise<Response> {
    const hook = hookWhere("id", hookId);
    if (!hook) throw new Refused("not_found", "No such hook");
    return done({ Ready: await host.canSend(hook.token).catch(() => false) });
  }

  async function handle(request: Request, path: string): Promise<Response | null> {
    const { method } = request;
    if (path === "/supabase") {
      if (method === "PUT") return answering(() => save(request));
      if (method === "GET") return answering(() => read(request));
      if (method === "DELETE") return answering(() => remove(request));
      return null;
    }
    const [, hookId, asksStatus] = /^\/supabase\/([^/]+)(\/status)?$/.exec(path) ?? [];
    if (!hookId) return null;
    if (method === "POST" && !asksStatus) return receive(request, hookId);
    if (method !== "GET" || !asksStatus) return null;
    const response = await answering(() => status(hookId));
    response.headers.set("access-control-allow-origin", "*");
    response.headers.set("cache-control", `public, max-age=${STATUS_MAX_AGE_SECONDS}`);
    return response;
  }

  return {
    handle,
    forget(userId) {
      drop(userId);
    },
  };
}
