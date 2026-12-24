/**
 * Runnable check for one-time codes and Supabase's phone sign-in: a fake wuzapi, the
 * real guard's sending rules in front of it, and a clock the test moves by hand.
 * Run with: bun check_codes.ts
 */
import assert from "node:assert";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { createCodes } from "./src/guard/codes.js";
import { createGuard } from "./src/guard/index.js";
import { createSupabase, ROTATION_WINDOW_MS, SEND_DEADLINE_MS } from "./src/guard/supabase.js";
import type { GuardHost } from "./src/guard/host.js";
import type { Guard } from "./src/guard/index.js";

type Json = Record<string, unknown>;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = new Date(2026, 0, 15, 9, 0, 0).getTime();
const PHONE = "14155550100";

const fresh = () => ({
  calls: [] as { path: string; token: string; body: Json }[],
  online: true,
  /** Whom WhatsApp knows, by the digits asked. */
  registered: {} as Record<string, string>,
  fail: null as { code: number; error: string } | null,
  /** The connection drops during a send, before any answer. */
  drop: false,
  hold: null as Promise<void> | null,
});
const gateway = fresh();
const texts = (): string[] =>
  gateway.calls.filter(({ path }) => path === "/chat/send/text").map(({ body }) => String(body.Body));

async function respond(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = Buffer.concat(await req.toArray()).toString();
  const { pathname: path } = new URL(req.url ?? "/", "http://fake");
  const token = String(req.headers.token);
  const body = raw ? (JSON.parse(raw) as Json) : {};
  gateway.calls.push({ path, token, body });
  const reply = (code: number, data: unknown): void => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(code < 400 ? { code, data, success: true } : { code, error: data, success: false }));
  };
  const number = /^t([123])$/.exec(token)?.[1];
  if (!number) return reply(401, "unauthorized");
  if (path === "/session/status")
    return reply(200, {
      id: `u${number}`,
      jid: `551190000000${number}:7@s.whatsapp.net`,
      connected: gateway.online,
      loggedIn: gateway.online,
    });
  if (path === "/user/check")
    return reply(200, {
      Users: (body.Phone as string[]).map((Query) => ({
        Query,
        IsInWhatsapp: Query in gateway.registered,
        JID: gateway.registered[Query] ?? "",
      })),
    });
  if (path === "/chat/send/text") {
    if (gateway.hold) await gateway.hold;
    if (gateway.drop) return void res.destroy();
    if (gateway.fail) return reply(gateway.fail.code, gateway.fail.error);
    if (!gateway.online) return reply(500, "no session");
    return reply(200, { Details: "Sent", Timestamp: 1, Id: body.Id ?? "WUZ1" });
  }
  return reply(200, {});
}

const upstream = createServer((req, res) => void respond(req, res));
await new Promise<void>((ready) => upstream.listen(0, "127.0.0.1", ready));
const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

let now = START;
const logs: string[] = [];
let guard: Guard;
let host: GuardHost & { canSend(token: string): Promise<boolean> };
let codes: ReturnType<typeof createCodes>;
let supabase: ReturnType<typeof createSupabase>;
/** Ends the 4 seconds of the Supabase call that is waiting. */
let endDeadline = (): void => {};
let deadline = 0;

function build(): void {
  const log = (line: string): void => void logs.push(line);
  guard = createGuard({ url: upstreamUrl, db: ":memory:", log, now: () => now, random: () => 0.5 });
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE numbers (id TEXT PRIMARY KEY, token TEXT)");
  const call: GuardHost["call"] = (path, token, body) =>
    fetch(`${upstreamUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { token },
      ...(body && { body: JSON.stringify(body) }),
    });
  const status = async (token: string): Promise<Json | null> => {
    const response = await call("/session/status", token);
    return response.ok ? ((await response.json()) as { data: Json }).data : null;
  };
  host = {
    db,
    now: () => now,
    log,
    call,
    whoIs: async (token) => {
      const data = await status(token);
      return data && { id: String(data.id) };
    },
    send: (token, path, body, { atOnce }) =>
      guard.fetch(
        new Request(`http://guard${path}`, {
          method: "POST",
          headers: { token, "content-type": "application/json", ...(atOnce && { "x-guard": "now" }) },
          body: JSON.stringify(body),
        })
      ),
    canSend: async (token) => (await status(token))?.loggedIn === true,
  };
  codes = createCodes(host);
  supabase = createSupabase(host, (ms) => {
    deadline = ms;
    return new Promise<void>((end) => (endDeadline = end));
  });
}

interface Answer {
  status: number;
  data: Json;
  error: string;
  headers: Headers;
}
async function ask(
  module: { handle: ReturnType<typeof createCodes>["handle"] },
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = { token: "t1" }
): Promise<Answer> {
  const response = await module.handle(
    new Request(`http://guard/guard${path}`, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
    path
  );
  assert.ok(response, `${method} ${path} was not answered`);
  const json = (await response.json()) as Json;
  assert.equal(json.code, response.status);
  assert.equal(json.success, response.status < 400);
  return {
    status: response.status,
    data: (json.data ?? {}) as Json,
    error: String(json.error),
    headers: response.headers,
  };
}
const send = (body: Json = {}, token = "t1"): Promise<Answer> =>
  ask(codes, "POST", "/codes", { Phone: PHONE, ...body }, { token });
const checkCode = (Code: unknown, Phone = PHONE, token = "t1"): Promise<Answer> =>
  ask(codes, "POST", "/codes/check", { Phone, Code }, { token });
const reveal = async (body: Json = {}): Promise<string> => {
  const { status, data, error } = await send({ Reveal: true, ...body });
  assert.equal(status, 200, error);
  return String(data.Code);
};
/** A code that is surely not this one. */
const other = (code: string): string => (code === "000000" ? "000001" : "000000");
const refusedWith = (answer: Answer, status: number, Code: string): void =>
  assert.deepEqual([answer.status, answer.data.Code], [status, Code], answer.error);

const failures: string[] = [];
async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  now = START;
  logs.length = 0;
  Object.assign(gateway, fresh());
  build();
  try {
    await run();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    guard.close();
    host.db.close();
  }
}

// Codes

await check("a code arrives, works once, and is never kept", async () => {
  const { status, data } = await send({ Reveal: true });
  assert.equal(status, 200);
  const code = String(data.Code);
  assert.match(code, /^\d{6}$/);
  assert.equal(data.Phone, PHONE);
  assert.equal(data.ExpiresIn, 300);
  assert.ok(data.Id);
  assert.deepEqual(texts(), [`${code} is your verification code. It expires in 5 minutes.`]);
  assert.ok(!JSON.stringify(host.db.prepare("SELECT hash, person, phone FROM codes").all()).includes(code));
  assert.deepEqual((await checkCode(` ${code} `)).data, { Phone: PHONE, Valid: true });
  refusedWith(await checkCode(code), 422, "wrong_code");
});

await check("the answer carries the code only when the app asks", async () => {
  assert.deepEqual(Object.keys((await send()).data), ["Phone", "ExpiresIn", "Id"]);
});

await check("the app writes the message and picks the length", async () => {
  const code = await reveal({ Template: "Acme: {code} ({minutes} min). {code}", Length: 4 });
  assert.match(code, /^\d{4}$/);
  assert.deepEqual(texts(), [`Acme: ${code} (5 min). ${code}`]);
});

await check("every code has its length, zeros in front included", async () => {
  host.send = async () => Response.json({ code: 200, data: { Id: "X" }, success: true });
  const all: string[] = [];
  for (let i = 0; i < 200; i++) all.push(await reveal({ Phone: `1415555${1000 + i}` }));
  assert.ok(all.every((code) => /^\d{6}$/.test(code)));
  assert.ok(all.some((code) => code.startsWith("0")));
  assert.ok(new Set(all).size > 150);
});

await check("five wrong guesses kill a code", async () => {
  const code = await reveal();
  for (let i = 0; i < 5; i++) refusedWith(await checkCode(other(code)), 422, "wrong_code");
  refusedWith(await checkCode(code), 422, "wrong_code");
});

await check("four wrong guesses don't", async () => {
  const code = await reveal();
  for (let i = 0; i < 4; i++) await checkCode(other(code));
  assert.equal((await checkCode(code)).status, 200);
});

await check("a code lives five minutes", async () => {
  const code = await reveal();
  now += 5 * MINUTE;
  refusedWith(await checkCode(code), 422, "wrong_code");
  const next = await reveal();
  now += 5 * MINUTE - 1;
  assert.equal((await checkCode(next)).status, 200);
});

await check("one code per phone per minute, and the newest one wins", async () => {
  const first = await reveal();
  now += 18 * SECOND;
  const soon = await send();
  refusedWith(soon, 409, "code_just_sent");
  assert.equal(soon.data.RetryAfter, 42);
  assert.equal(soon.headers.get("retry-after"), "42");
  assert.match(soon.error, /42 seconds/);
  now += 42 * SECOND;
  const second = await reveal();
  if (first !== second) refusedWith(await checkCode(first), 422, "wrong_code");
  assert.equal((await checkCode(second)).status, 200);
  // The first one is gone too, not waiting behind the second.
  refusedWith(await checkCode(first), 422, "wrong_code");
  // It was used, so the person can sign in again right away.
  assert.equal((await send()).status, 200);
});

await check("two requests at the same moment send one code", async () => {
  const answers = await Promise.all([send(), send()]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
  assert.equal(texts().length, 1);
});

await check("a code belongs to the number that sent it", async () => {
  const code = await reveal();
  refusedWith(await checkCode(code, PHONE, "t2"), 422, "wrong_code");
  assert.equal((await send({}, "t2")).status, 200);
  assert.equal((await checkCode(code)).status, 200);
});

await check("a Brazilian phone is one person, in the form WhatsApp knows", async () => {
  gateway.registered = { "551187654321": "551187654321@s.whatsapp.net" };
  const { data } = await send({ Phone: "+55 11 98765-4321", Reveal: true });
  assert.equal(data.Phone, "551187654321");
  refusedWith(await send({ Phone: "551187654321" }), 409, "code_just_sent");
  assert.deepEqual((await checkCode(data.Code, "5511987654321")).data, {
    Phone: "551187654321",
    Valid: true,
  });
});

await check("WhatsApp may answer with a LID, or not at all", async () => {
  gateway.registered = { "551187654321": "999@lid" };
  assert.equal((await send({ Phone: "5511987654321" })).data.Phone, "551187654321");
  gateway.registered = {};
  assert.equal((await send({ Phone: "5511976543210" })).data.Phone, "5511976543210");
});

await check("when the backup sent it, the backup asks WhatsApp", async () => {
  host.db.exec("INSERT INTO numbers VALUES ('u3', 't3')");
  gateway.registered = { "551187654321": "551187654321@s.whatsapp.net" };
  host.send = async () =>
    Response.json({ code: 200, data: { Id: "X" }, success: true }, { headers: { "x-guard-from": "u3" } });
  assert.equal((await send({ Phone: "5511987654321" })).data.Phone, "551187654321");
  assert.deepEqual(
    gateway.calls.filter(({ path }) => path === "/user/check").map(({ token }) => token),
    ["t3"]
  );
});

await check("a code never waits, and still spends the day's new people", async () => {
  for (let i = 100; i < 120; i++) assert.equal((await send({ Phone: `14155550${i}` })).status, 200);
  assert.equal(texts().length, 20);
  const full = await send({ Phone: "14155550199" });
  refusedWith(full, 429, "daily_limit");
  assert.equal(full.data.RetryAfter, (15 * HOUR) / SECOND);
  assert.match(full.error, /20 new people today/);
  // Nothing was sent, so the next try is about the limit again, not about waiting a minute.
  refusedWith(await send({ Phone: "14155550199" }), 429, "daily_limit");
  // Somebody the number already wrote to still gets a code.
  now += MINUTE;
  assert.equal((await send()).status, 200);
});

await check("no number to send from is its own answer, and costs no wait", async () => {
  gateway.online = false;
  refusedWith(await send(), 503, "unavailable");
  gateway.online = true;
  assert.equal((await send()).status, 200);
});

await check("a wuzapi nobody can reach is the same answer", async () => {
  host.whoIs = () => Promise.reject(new Error("down"));
  refusedWith(await send(), 503, "unavailable");
  refusedWith(await checkCode("123456"), 503, "unavailable");
  build();
  host.send = async () =>
    Response.json({ code: 502, error: "The guard can't reach wuzapi.", success: false }, { status: 502 });
  refusedWith(await send(), 503, "unavailable");
});

await check("a code that may have arrived still works, and is not sent twice", async () => {
  gateway.drop = true;
  refusedWith(await send(), 504, "may_have_arrived");
  gateway.drop = false;
  refusedWith(await send(), 409, "code_just_sent");
  const code = texts()[0]!.slice(0, 6);
  assert.equal((await checkCode(code)).status, 200);
});

await check("a vague error from wuzapi may have sent it too", async () => {
  gateway.fail = { code: 500, error: "Error sending message: timed out" };
  refusedWith(await send(), 504, "may_have_arrived");
});

await check("a phone that isn't on WhatsApp costs no wait", async () => {
  gateway.fail = { code: 500, error: "error sending message: no LID found for x from server" };
  refusedWith(await send(), 400, "not_on_whatsapp");
  gateway.fail = null;
  assert.equal((await send()).status, 200);
});

await check("a resend that never left keeps the first code working", async () => {
  const code = await reveal();
  now += MINUTE;
  gateway.fail = { code: 500, error: "error sending message: server returned error 463" };
  refusedWith(await send(), 502, "not_sent");
  assert.equal((await checkCode(code)).status, 200);
});

await check("a bad request says what is wrong, and sends nothing", async () => {
  for (const Phone of ["", "123", "1203630@g.us", "999@lid", "011987654321", 14155550100])
    refusedWith(await send({ Phone }), 400, "bad_phone");
  for (const [body, words] of [
    [{ Template: "no place for it" }, /\{code\}/],
    [{ Template: `{code}${"x".repeat(1000)}` }, /1000/],
    [{ Length: 3 }, /4 to 10/],
    [{ Length: "6" }, /4 to 10/],
    [{ Reveal: "yes" }, /true or false/],
    [{ reveal: true }, /Unknown field: reveal/],
  ] as const) {
    const answer = await send(body);
    refusedWith(answer, 400, "bad_request");
    assert.match(answer.error, words);
  }
  refusedWith(await checkCode(""), 400, "bad_request");
  refusedWith(await checkCode(123456), 400, "bad_request");
  assert.equal(texts().length, 0);
});

await check("no token, no codes", async () => {
  refusedWith(await send({}, "nope"), 401, "unauthorized");
  refusedWith(await ask(codes, "POST", "/codes/check", {}, {}), 401, "unauthorized");
});

await check("routes of other modules are left alone", async () => {
  const request = (method: string): Request => new Request("http://guard/x", { method });
  assert.equal(await codes.handle(request("GET"), "/codes"), null);
  assert.equal(await codes.handle(request("POST"), "/webhook"), null);
  assert.equal(await supabase.handle(request("POST"), "/supabase"), null);
  assert.equal(await supabase.handle(request("GET"), "/supabase/abc"), null);
  assert.equal(await supabase.handle(request("GET"), "/number"), null);
});

// Supabase

function sign(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(/^(v1,)?whsec_/, ""), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/** A call shaped like GoTrue's: v2.189 adds `metadata`, v2.186 does not. */
const smsCall = (phone = PHONE, metadata = true): string =>
  JSON.stringify({
    ...(metadata && { metadata: { uuid: "c1", name: "send-sms" } }),
    user: { id: "someone", phone: "" },
    sms: { otp: "048213", phone },
  });

async function gotrue(
  hook: { Url: string; Secret: string },
  options: { body?: string; id?: string; headers?: Record<string, string>; stream?: BodyInit } = {}
): Promise<{ status: number; body: unknown }> {
  const { body = smsCall(), id = "msg_1", headers, stream } = options;
  const timestamp = Math.floor(now / 1000);
  const { pathname } = new URL(hook.Url);
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: {
      "webhook-id": id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": sign(hook.Secret, id, timestamp, body),
      ...headers,
    },
    body: stream ?? body,
    duplex: "half",
  };
  const response = await supabase.handle(new Request(hook.Url, init), pathname.slice("/guard".length));
  assert.ok(response);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(response.headers.get("retry-after"), null);
  return { status: response.status, body: await response.json() };
}
const save = async (body: Json = {}): Promise<{ Url: string; Secret: string; [field: string]: unknown }> => {
  const { status, data, error } = await ask(supabase, "PUT", "/supabase", body);
  assert.equal(status, 200, error);
  return { ...data, Url: String(data.Url), Secret: String(data.Secret) };
};
const SENT = { status: 200, body: {} };
const refusal = (http_code: number, message: RegExp, answer: { status: number; body: unknown }): void => {
  const { error } = answer.body as { error: { http_code: number; message: string } };
  assert.equal(error.http_code, http_code);
  assert.match(error.message, message);
};

await check("this file signs the way the Standard Webhooks examples do", () => {
  assert.equal(
    sign("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}'),
    "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE="
  );
});

await check("the hook gives its secret once, and keeps what a save leaves out", async () => {
  const read = (): Promise<Answer> => ask(supabase, "GET", "/supabase");
  assert.deepEqual((await read()).data, {});
  const hook = await save({ Template: "Acme: {code}" });
  assert.match(hook.Secret, /^v1,whsec_[A-Za-z0-9+/]{43}=$/);
  assert.equal(hook.StatusUrl, `${hook.Url}/status`);
  assert.deepEqual((await read()).data, {
    Url: hook.Url,
    StatusUrl: hook.StatusUrl,
    Template: "Acme: {code}",
  });
  const again = await ask(supabase, "PUT", "/supabase", {});
  assert.deepEqual(again.data, (await read()).data);
  assert.equal((await save({ Template: null })).Template, "{code} is your verification code.");
  for (const Template of ["nothing", "{code} for {minutes}"])
    refusedWith(await ask(supabase, "PUT", "/supabase", { Template }), 400, "bad_request");
  assert.deepEqual((await ask(supabase, "DELETE", "/supabase")).data, { Deleted: true });
  assert.deepEqual((await ask(supabase, "DELETE", "/supabase")).data, { Deleted: false });
  assert.deepEqual((await gotrue(hook)).status, 404);
  refusedWith(await ask(supabase, "PUT", "/supabase", {}, { token: "nope" }), 401, "unauthorized");
});

await check("the hook's address is the one the app used, also behind a proxy", async () => {
  const at = async (headers: Record<string, string>): Promise<string> =>
    new URL(String((await ask(supabase, "PUT", "/supabase", {}, { token: "t1", ...headers })).data.Url)).origin;
  assert.equal(await at({}), "http://guard");
  assert.equal(await at({ host: "localhost:8090" }), "http://localhost:8090");
  assert.equal(
    await at({ host: "127.0.0.1:8090", "x-forwarded-host": "wa.example.com", "x-forwarded-proto": "https" }),
    "https://wa.example.com"
  );
});

await check("Supabase's code reaches the phone it named", async () => {
  const hook = await save({ Template: "Acme: {code}" });
  assert.deepEqual(await gotrue(hook), SENT);
  assert.deepEqual(texts(), ["Acme: 048213"]);
  assert.equal(gateway.calls.at(-1)?.body.Phone, PHONE);
});

await check("the same call again is one message, whatever its signature", async () => {
  const hook = await save();
  await gotrue(hook);
  now += 2 * SECOND;
  assert.deepEqual(await gotrue(hook, { id: "msg_2" }), SENT);
  assert.equal(texts().length, 1);
});

await check("each GoTrue hears about a failure in the way it reads", async () => {
  const hook = await save();
  gateway.online = false;
  const modern = await gotrue(hook);
  assert.equal(modern.status, 200);
  refusal(503, /right now/, modern);
  // v2.186 takes any 200 as sent: the person would wait for a code that never comes.
  const legacy = await gotrue(hook, { body: smsCall(PHONE, false) });
  assert.equal(legacy.status, 503);
  refusal(503, /right now/, legacy);
  assert.equal(logs.filter((line) => line.includes("a code was not sent")).length, 2);
});

await check("a call that failed can try again", async () => {
  const hook = await save();
  gateway.online = false;
  await gotrue(hook);
  gateway.online = true;
  assert.deepEqual(await gotrue(hook, { id: "msg_2" }), SENT);
});

await check("the person reads what they can fix, and when to come back", async () => {
  const hook = await save();
  refusal(400, /doesn't look right/, await gotrue(hook, { body: smsCall("12") }));
  gateway.fail = { code: 500, error: "error sending message: no LID found for x from server" };
  refusal(400, /isn't on WhatsApp/, await gotrue(hook));
  host.send = async () =>
    Response.json({ code: 429, error: "limit", success: false }, { status: 429, headers: { "retry-after": "9" } });
  refusal(429, /tomorrow/, await gotrue(hook));
  host.send = async () =>
    Response.json({ code: 401, error: "unauthorized", success: false }, { status: 401 });
  refusal(503, /right now/, await gotrue(hook));
  assert.match(logs.at(-1) ?? "", /Save the hook/);
});

await check("a code that may have arrived counts as sent", async () => {
  const hook = await save();
  gateway.drop = true;
  assert.deepEqual(await gotrue(hook), SENT);
  assert.deepEqual(await gotrue(hook, { id: "msg_2" }), SENT);
  assert.equal(texts().length, 1);
});

await check("GoTrue gets its answer at 4 seconds, with the send still on its way", async () => {
  const hook = await save();
  let release = (): void => {};
  gateway.hold = new Promise((end) => (release = end));
  const answer = gotrue(hook);
  while (!texts().length) await new Promise((next) => setTimeout(next, 1));
  assert.equal(deadline, SEND_DEADLINE_MS);
  endDeadline();
  assert.deepEqual(await answer, SENT);
  gateway.fail = { code: 500, error: "no session" };
  release();
  while (!logs.some((line) => line.includes('failed after "sent"')))
    await new Promise((next) => setTimeout(next, 1));
});

await check("the 4 seconds start when the call arrives", async () => {
  const hook = await save();
  /** A body that takes `ms` to arrive. */
  const slow = (body: string, ms: number): ReadableStream =>
    new ReadableStream({
      pull(controller) {
        now += ms;
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    }, { highWaterMark: 0 });
  assert.deepEqual(await gotrue(hook, { stream: slow(smsCall(), 1000) }), SENT);
  assert.equal(deadline, SEND_DEADLINE_MS - 1000);
  const body = smsCall("14155550101");
  refusal(503, /right now/, await gotrue(hook, { body, stream: slow(body, SEND_DEADLINE_MS) }));
  assert.equal(texts().length, 1);
});

await check("a replaced secret works for a day more", async () => {
  const first = await save();
  now += HOUR;
  const second = await save({ RotateSecret: true });
  assert.notEqual(second.Secret, first.Secret);
  assert.equal(second.Url, first.Url);
  now += HOUR;
  // Two rotations in one day: Supabase may still hold the first secret.
  const third = await save({ RotateSecret: true });
  assert.deepEqual(await gotrue(first), SENT);
  now = START + HOUR + ROTATION_WINDOW_MS;
  const later = { body: smsCall("14155550101") };
  assert.equal((await gotrue(first, later)).status, 401);
  assert.deepEqual(await gotrue(second, later), SENT);
  assert.deepEqual(await gotrue(third, { body: smsCall("14155550102") }), SENT);
});

await check("GoTrue signs with every secret it holds, ours first or last", async () => {
  const hook = await save();
  const theirs = `v1,whsec_${Buffer.alloc(32, 7).toString("base64")}`;
  const timestamp = Math.floor(now / 1000);
  const both = (body: string): string[] => [hook.Secret, theirs].map((key) => sign(key, "msg_1", timestamp, body));
  const signed = (phone: string, header: (all: string[]) => string): Parameters<typeof gotrue>[1] => ({
    body: smsCall(phone),
    headers: { "webhook-signature": header(both(smsCall(phone))) },
  });
  assert.deepEqual(await gotrue(hook, signed("14155550101", (all) => all.join(", "))), SENT);
  assert.deepEqual(await gotrue(hook, signed("14155550102", (all) => all.reverse().join(", "))), SENT);
  assert.deepEqual(await gotrue(hook, signed("14155550103", (all) => all.reverse().join(" "))), SENT);
  assert.equal(texts().length, 3);
});

await check("a call nobody signed sends nothing", async () => {
  const hook = await save();
  const seconds = Math.floor(now / 1000);
  const old = { "webhook-timestamp": String(seconds - 301), "webhook-signature": sign(hook.Secret, "msg_1", seconds - 301, smsCall()) };
  for (const headers of [
    { "webhook-signature": "v1,AAAA" },
    { "webhook-signature": "" },
    { "webhook-id": "msg_other" },
    { "webhook-timestamp": "soon" },
    old,
  ] as Record<string, string>[])
    assert.equal((await gotrue(hook, { headers })).status, 401);
  assert.equal((await gotrue({ ...hook, Url: "http://guard/guard/supabase/nope" })).status, 404);
  assert.equal((await gotrue(hook, { body: '{"sms":{}}' })).status, 400);
  assert.equal((await gotrue(hook, { body: "not json" })).status, 400);
  assert.equal(texts().length, 0);
});

await check("the status says whether a code would leave, to any browser", async () => {
  const hook = await save();
  const path = new URL(`${hook.Url}/status`).pathname.slice("/guard".length);
  const status = (at = path): Promise<Answer> => ask(supabase, "GET", at, undefined, {});
  const up = await status();
  assert.deepEqual(up.data, { Ready: true });
  assert.equal(up.headers.get("access-control-allow-origin"), "*");
  assert.equal(up.headers.get("cache-control"), "public, max-age=30");
  gateway.online = false;
  assert.deepEqual((await status()).data, { Ready: false });
  host.canSend = () => Promise.reject(new Error("down"));
  assert.deepEqual((await status()).data, { Ready: false });
  const unknown = await status("/supabase/nope/status");
  refusedWith(unknown, 404, "not_found");
  assert.equal(unknown.headers.get("access-control-allow-origin"), "*");
});

await check("a number WhatsApp keeps from writing first is the same answer, with the time left", async () => {
  // What the guard answers during that lock to a send that can't wait.
  const locked = { code: 503, error: "WhatsApp stopped this number.", data: { Code: "unavailable" }, success: false };
  host.send = async () => Response.json(locked, { status: 503, headers: { "retry-after": "3600" } });
  const answer = await send();
  refusedWith(answer, 503, "unavailable");
  assert.equal(answer.data.RetryAfter, 3600);
  refusal(503, /right now/, await gotrue(await save()));
});

await check("a user removed from wuzapi leaves nothing behind", async () => {
  const hook = await save();
  await ask(supabase, "PUT", "/supabase", {}, { token: "t2" });
  await send();
  await send({}, "t2");
  await gotrue(hook, { body: smsCall("14155550101") });
  codes.forget("u1");
  supabase.forget("u1");
  const rows = (table: string): Json[] => host.db.prepare(`SELECT * FROM ${table}`).all();
  assert.deepEqual(rows("codes").map((row) => row.number_id), ["u2"]);
  assert.deepEqual(rows("supabase_hooks").map((row) => row.number_id), ["u2"]);
  assert.equal(rows("supabase_sends").length, 0);
  supabase.forget("nobody");
});

upstream.close();
upstream.closeAllConnections();
if (failures.length) {
  console.error(`\n${failures.length} failed`);
  process.exit(1);
}
console.log("\nAll code checks passed");
process.exit(0);
