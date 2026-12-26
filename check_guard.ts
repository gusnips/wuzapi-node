/**
 * Runnable check for the guard: a fake wuzapi, a clock the test moves by hand,
 * and the package's own client talking to the guard as an app would.
 * Run with: bun check_guard.ts
 */
import assert from "node:assert";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createGuard } from "./src/guard/index.js";
import type { Guard, GuardOptions, MessageOutcome, NumberNotice } from "./src/guard/index.js";
import {
  gapMs,
  personKey,
  phoneForms,
  proxyWithSession,
  quietEnd,
  recommendedPerDay,
  retryMs,
  typingMs,
} from "./src/guard/policy.js";
import { WuzapiClient, WuzapiError } from "./src/index.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = new Date(2026, 0, 15, 9, 0, 0).getTime();

interface Call {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

interface User {
  id: string;
  name: string;
  token: string;
  jid: string;
  online: boolean;
  /** What wuzapi holds while the user is not online. */
  session: "held" | "gone" | "linking";
  /** Where `/session/connect` leads. */
  opens: "online" | "linking" | "nowhere";
  /** Where wuzapi posts its events. */
  webhook: string;
}

/** A wuzapi that says yes, records everything, and can be told to misbehave. Its first user is the shop. */
const gateway = {
  calls: [] as Call[],
  id: "u1",
  name: "Shop",
  token: "t1",
  online: true,
  jid: "5511900000000:7@s.whatsapp.net",
  session: "held" as User["session"],
  opens: "online" as User["opens"],
  webhook: "",
  others: [] as User[],
  chats: [] as string[],
  /** Whom WhatsApp knows, by the digits asked, and the LIDs wuzapi has learned. */
  registered: {} as Record<string, string>,
  lids: {} as Record<string, string>,
  mute: false,
  fail: null as { code: number; error: string } | null,
  hold: null as Promise<void> | null,
  /** The connection drops during a send: before any answer, or halfway through it. */
  drop: null as "before" | "halfway" | null,
  sends(): Call[] {
    return this.calls.filter((call) => call.path.startsWith("/chat/send/"));
  },
  to(): unknown[] {
    return this.sends().map((call) => call.body.Phone);
  },
  /** Whose number each message left from. */
  from(): unknown[] {
    return this.sends().map((call) => call.headers.token);
  },
  count(path: string): number {
    return this.calls.filter((call) => call.path === path).length;
  },
};

async function respond(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = Buffer.concat(await req.toArray()).toString();
  const url = new URL(req.url ?? "/", "http://fake");
  const isMultipart = (req.headers["content-type"] ?? "").includes("multipart/form-data");
  const body =
    !raw || isMultipart ? {} : (JSON.parse(raw) as Record<string, unknown>);
  gateway.calls.push({ method: req.method ?? "", path: url.pathname, headers: req.headers, body });
  // Like Go's router, which matches the decoded path.
  const path = decodeURIComponent(url.pathname);
  const reply = (code: number, data: unknown): void => {
    res.writeHead(code, { "content-type": "application/json", "x-from": "wuzapi" });
    res.end(
      JSON.stringify(
        code < 400 ? { code, data, success: true } : { code, error: data, success: false }
      )
    );
  };
  const users: User[] = [gateway, ...gateway.others];
  const about = ({ id, name, token, jid, online, session, webhook }: User): object => {
    const connected = online || session === "linking";
    return { id, name, token, jid, webhook, connected, loggedIn: online, events: "Message,Connected" };
  };
  if (path.startsWith("/admin/")) {
    if (req.headers.authorization !== "admin") return reply(401, "unauthorized");
    return reply(200, users.map(about));
  }
  const user = users.find((one) => one.token === (req.headers.token ?? url.searchParams.get("token")));
  if (!user) return reply(401, "unauthorized");
  if (gateway.mute) return void res.destroy();
  if (path.startsWith("/user/lid/")) {
    const jid = path.slice("/user/lid/".length);
    return gateway.lids[jid] ? reply(200, { jid, lid: gateway.lids[jid] }) : reply(404, "LID not found for this number");
  }
  if (path === "/user/check")
    return reply(200, {
      Users: (body.Phone as string[]).map((Query) => ({
        Query,
        IsInWhatsapp: Query in gateway.registered,
        JID: gateway.registered[Query] ?? `${Query}@s.whatsapp.net`,
      })),
    });
  if (path === "/session/status") return reply(200, about(user));
  if (path === "/session/qr") {
    if (user.session === "linking") return reply(200, { QRCode: "data:image/png;base64,x" });
    return reply(500, user.session === "gone" ? "no session" : "not connected");
  }
  if (path === "/session/connect") {
    user.online = user.opens === "online";
    if (user.opens === "linking") user.session = "linking";
    return reply(200, { Details: "Connected!" });
  }
  if (path === "/session/disconnect" || path === "/session/logout") {
    if (!user.online && user.session === "gone") return reply(500, "no session");
    Object.assign(user, { online: false, session: "gone" });
    return reply(200, { Details: "Disconnected" });
  }
  if (path === "/chat/history")
    return reply(200, {
      u1: gateway.chats.map((chat_jid) => ({ chat_jid })),
      other: [{ chat_jid: "5511911111111@s.whatsapp.net" }],
    });
  if (path.startsWith("/chat/send/")) {
    if (gateway.hold) await gateway.hold;
    if (gateway.drop === "before") return void res.destroy();
    if (gateway.drop === "halfway") {
      res.writeHead(200, { "content-length": "500" });
      return void res.write('{"code":200,', () => res.destroy());
    }
    if (gateway.fail) return reply(gateway.fail.code, gateway.fail.error);
    if (!user.online) return reply(500, "no session");
    return reply(200, { Details: "Sent", Timestamp: 1, Id: body.Id });
  }
  return reply(200, { echo: url.search });
}

const upstream = createServer((req, res) => void respond(req, res));
await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

let guard: Guard;
let now = START;
const logs: string[] = [];
const options: GuardOptions = {
  url: upstreamUrl,
  db: ":memory:",
  log: (line: string): void => void logs.push(line),
  now: (): number => now,
  random: (): number => 0.5,
  sleep: async (): Promise<void> => {},
};

const front = createServer((req, res) => {
  void (async (): Promise<void> => {
    const body = Buffer.concat(await req.toArray());
    const response = await guard.fetch(
      new Request(`http://guard${req.url}`, {
        method: req.method ?? "GET",
        headers: Object.entries(req.headers).map(([name, value]) => [name, String(value)]),
        body: req.method === "GET" ? null : body,
      })
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  })();
});
await new Promise<void>((done) => front.listen(0, "127.0.0.1", done));
const client = new WuzapiClient({
  apiUrl: `http://127.0.0.1:${(front.address() as AddressInfo).port}`,
  token: "t1",
});

const send = (Phone: string, Body = "Hi", Id?: string): ReturnType<typeof client.chat.sendText> =>
  client.chat.sendText({ Phone, Body, ...(Id && { Id }) });

const call = (path: string, init?: RequestInit): Promise<Response> =>
  guard.fetch(new Request(`http://guard${path}`, init));

async function event(type: string, payload: unknown = {}, userID = "u1", beside = {}): Promise<void> {
  const form = new URLSearchParams({
    jsonData: JSON.stringify({ type, event: payload, ...beside }),
    userID,
    instanceName: "Shop",
  });
  const response = await call(guard.eventsPath, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  assert.equal(response.status, 200);
}

const asJson = { "content-type": "application/json" };
const wrote = (Chat: string, extra: object = {}): Promise<void> =>
  event("Message", {
    Info: { Chat, Sender: Chat, IsFromMe: false, IsGroup: false, Timestamp: new Date(now).toISOString(), ...extra },
    Message: { conversation: "hello" },
  });

/** Lets work the guard started on its own finish. */
const settle = async (): Promise<void> => {
  for (let quiet = 0, seen = -1; quiet < 4; quiet++) {
    if (gateway.calls.length !== seen) quiet = 0;
    seen = gateway.calls.length;
    await new Promise((done) => setTimeout(done, 15));
  }
};
const later = async (ms: number): Promise<void> => {
  now += ms;
  await guard.tick();
  await settle();
};

interface Answer {
  status: number;
  /** The number that sent, when it was not the app's own. */
  from: string | null;
  data: Record<string, unknown>;
  error: string;
}
/** A guard that writes down what its owner hears. */
function listening(extra: object = {}): NumberNotice[] {
  const told: NumberNotice[] = [];
  guard.close();
  guard = createGuard({ ...options, ...extra, onNumber: (notice): void => void told.push(notice) });
  return told;
}
/** What wuzapi posts when it could not connect a number and drops its session. Nothing else drops one unasked. */
const gaveUp = (userID = "u1"): Promise<void> =>
  event("ConnectFailure", "ConnectFailure", userID, { attempts: 3, error: "dial tcp: timeout" });
/** WhatsApp stops a number from writing first. `ends` is in milliseconds. */
const lock = (ends: number | null, userID = "u1"): Promise<void> =>
  event(
    "AccountReachoutTimelock",
    {
      is_active: true,
      ...(ends !== null && { time_enforcement_ends: String(ends / 1000) }),
      enforcement_type: "DEFAULT",
    },
    userID
  );
/** A request as an app or as the panel, with everything the guard answered. */
async function ask(path: string, headers: HeadersInit, method = "GET", body?: object): Promise<Answer> {
  const response = await call(path, { method, headers, ...(body && { body: JSON.stringify(body) }) });
  const { data = {}, error = "" } = (await response.json()) as Partial<Answer>;
  return { status: response.status, from: response.headers.get("x-guard-from"), data, error };
}
const admin = { authorization: "admin" };
const text = (token: string, Phone: string, Id?: string, headers: object = {}): Promise<Answer> =>
  ask("/chat/send/text", { token, ...headers }, "POST", { Phone, Body: "Hi", ...(Id && { Id }) });
const patch = (id: string, body: object): Promise<Answer> =>
  ask(`/guard/api/numbers/${id}`, admin, "PATCH", body);
const list = async (token: string, query = ""): Promise<Record<string, unknown>[]> =>
  Object.values((await ask(`/guard/messages${query}`, { token })).data) as Record<string, unknown>[];

const user = (id: string, extra: Partial<User> = {}): User => {
  const one: User = {
    id,
    name: `App ${id}`,
    token: `t${id.slice(1)}`,
    jid: "",
    online: false,
    session: "gone",
    opens: "online",
    webhook: "",
    ...extra,
  };
  gateway.others.push(one);
  return one;
};
/** An app that never linked a phone, and a shared number that is linked and sends for it. */
async function borrows(): Promise<{ app: User; shared: User }> {
  const app = user("u2");
  const shared = user("u3", { jid: "5511955550000:1@s.whatsapp.net", online: true });
  assert.equal((await patch("u2", { backup: "u3" })).status, 200);
  return { app, shared };
}
const notices = (list: NumberNotice[]): string[] =>
  list.map(({ type, number, reason }) => [type, number.id, ...(reason ? [reason] : [])].join(" "));
/** Ticks like a running guard does, so nothing is found out later than it would be. */
async function run(ms: number, step = 5000): Promise<void> {
  for (const end = now + ms; now < end; ) {
    now += Math.min(step, end - now);
    await guard.tick();
  }
  await settle();
}

async function refused(run: Promise<unknown>, code: number, words: RegExp): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof WuzapiError);
    assert.equal(error.code, code);
    assert.match(error.message, words);
    return true;
  });
}

const failures: string[] = [];
async function check(name: string, test: () => Promise<void> | void): Promise<void> {
  now = START;
  logs.length = 0;
  Object.assign(gateway, {
    calls: [],
    online: true,
    jid: "5511900000000:7@s.whatsapp.net",
    session: "held",
    opens: "online",
    webhook: "",
    others: [],
    chats: [],
    registered: {},
    lids: {},
    mute: false,
    fail: null,
    hold: null,
    drop: null,
  });
  guard = createGuard(options);
  try {
    await test();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await settle();
    guard.close();
  }
}

await check("one person has one name, however they are addressed", () => {
  assert.equal(personKey("+55 11 98765-4321"), personKey("551187654321@s.whatsapp.net"));
  assert.equal(personKey("5215512345678"), personKey("525512345678:3@s.whatsapp.net"));
  assert.equal(personKey("5491122334455"), personKey("541122334455"));
  assert.equal(personKey("123@lid"), "123@lid");
  // A mobile that never had eight digits, and the landline that shares its ending.
  assert.notEqual(personKey("5511933334444"), personKey("551133334444"));
  assert.deepEqual(phoneForms("5511933334444"), ["5511933334444"]);
  assert.deepEqual(phoneForms("5511987654321"), ["5511987654321", "551187654321"]);
  assert.deepEqual(phoneForms("551187654321@s.whatsapp.net"), ["551187654321", "5511987654321"]);
  assert.deepEqual(phoneForms("+1 415 555-0100"), ["14155550100"]);
  assert.deepEqual(phoneForms("551133334444"), ["551133334444"]);
  assert.deepEqual(phoneForms("123@lid"), []);
  for (const group of ["1203@g.us", "1@newsletter", "status@broadcast", "", "abc"])
    assert.equal(personKey(group), null);
});

await check("the daily limit grows with age and starts over after a restriction", () => {
  const number = { settings: { age: "new" as const }, firstSeenAt: START, restrictedAt: null };
  const old = { ...number, settings: { age: "established" as const } };
  assert.equal(recommendedPerDay(number, START), 5);
  assert.equal(recommendedPerDay(number, START + 7 * DAY), 10);
  assert.equal(recommendedPerDay(number, START + 30 * DAY), 20);
  assert.equal(recommendedPerDay(old, START), 20);
  assert.equal(recommendedPerDay({ ...old, restrictedAt: START }, START), 5);
  assert.equal(gapMs({ minMinutes: 15, maxMinutes: 25 }, () => 0), 15 * MINUTE);
  assert.equal(gapMs({ minMinutes: 15, maxMinutes: 25 }, () => 1), 25 * MINUTE);
  assert.equal(typingMs("", () => 0.5), 1000);
  assert.equal(typingMs("x".repeat(9999), () => 0.5), 12_000);
});

await check("every other route reaches wuzapi untouched, and so does its answer", async () => {
  const response = await call("/group/info?groupJID=1@g.us", { headers: { token: "t1", "x-mine": "1" } });
  assert.equal(response.headers.get("x-from"), "wuzapi");
  assert.deepEqual(await response.json(), {
    code: 200,
    data: { echo: "?groupJID=1@g.us" },
    success: true,
  });
  assert.equal(gateway.calls[0]?.headers["x-mine"], "1");
  await client.chat.react({ Phone: "5511911111111", Body: "👍", Id: "X" });
  assert.deepEqual(gateway.calls.at(-1)?.body, { Phone: "5511911111111", Body: "👍", Id: "X" });
});

await check("wuzapi still explains bad tokens and bad bodies", async () => {
  await refused(client.chat.sendText({ Phone: "55119", Body: "x" }, { token: "nope" }), 401, /unauthorized/);
  const response = await call("/chat/send/text", { method: "POST", headers: { token: "t1" }, body: "{}" });
  assert.equal(response.headers.get("x-from"), "wuzapi");
});

await check("the first person hears at once and the next ones take turns", async () => {
  assert.equal((await send("5511911111111")).Details, "Sent");
  const second = await send("5511922222222");
  const third = await send("5511933333333");
  assert.equal(second.Details, "Queued");
  assert.match(second.Id, /^3EB0[0-9A-F]{18}$/);
  assert.equal(Number(second.Timestamp), (START + 20 * MINUTE) / 1000);
  assert.equal(Number(third.Timestamp), (START + 40 * MINUTE) / 1000);

  await later(19 * MINUTE);
  assert.deepEqual(gateway.to(), ["5511911111111"]);
  await later(MINUTE);
  assert.deepEqual(gateway.to(), ["5511911111111", "5511922222222"]);
  assert.equal(gateway.sends()[1]?.body.Id, second.Id);
  await later(19 * MINUTE);
  assert.equal(gateway.sends().length, 2);
  await later(MINUTE);
  assert.equal(gateway.sends().length, 3);
});

await check("a long pause does not let the queue out in a burst", async () => {
  for (const last of [1, 2, 3, 4]) await send(`551191111111${last}`);
  await later(5 * HOUR);
  await later(1000);
  assert.equal(gateway.sends().length, 2);
});

await check("a reply never waits, also when WhatsApp drops the ninth digit", async () => {
  await send("5511911111111");
  await wrote("551187654321@s.whatsapp.net");
  assert.equal((await send("5511987654321")).Details, "Sent");
  now += DAY + 1;
  await send("5511911111111");
  assert.equal((await send("5511987654321")).Details, "Queued");
});

await check("a reaction or a message sent by hand is not a reply", async () => {
  await send("5511911111111");
  const Info = { Chat: "551122222222@s.whatsapp.net", IsFromMe: false, IsGroup: false, Timestamp: new Date(now).toISOString() };
  await event("Message", { Info, Message: { reactionMessage: { text: "👍" }, messageContextInfo: {} } });
  await event("Message", { Info: { ...Info, IsFromMe: true }, Message: { conversation: "by hand" } });
  assert.equal((await send("551122222222")).Details, "Queued");
});

await check("someone who writes while a message waits for them gets it right away, in order", async () => {
  await send("5511911111111");
  await send("5511922222222", "first");
  await send("5511922222222", "second");
  await wrote("5511922222222@s.whatsapp.net");
  assert.equal((await send("5511922222222", "third")).Details, "Queued");
  await settle();
  assert.deepEqual(gateway.sends().map((sent) => sent.body.Body), ["Hi", "first", "second", "third"]);
});

await check("messages to the same person go out together", async () => {
  await send("5511911111111", "text");
  assert.equal((await send("5511911111111", "photo")).Details, "Sent");
  await send("5511922222222", "text");
  await send("5511922222222", "photo");
  await later(20 * MINUTE);
  assert.equal(gateway.sends().length, 4);
  await send("5511933333333");
  await later(19 * MINUTE);
  assert.equal(gateway.sends().length, 4);
});

await check("a LID and its phone are one person", async () => {
  await send("5511911111111");
  await wrote("999@lid", { SenderAlt: "5511922222222@s.whatsapp.net" });
  assert.equal((await send("5511922222222")).Details, "Sent");
  assert.equal((await send("999@lid")).Details, "Sent");
  await wrote("888@lid");
  assert.equal((await send("888@lid")).Details, "Sent");
  now += DAY;
  await event("Message", {
    Info: { Chat: "888@lid", RecipientAlt: "5511933333333@s.whatsapp.net", IsFromMe: true, Timestamp: "" },
    Message: { conversation: "x" },
  });
  await send("5511911111111");
  assert.equal((await send("5511933333333")).Details, "Queued");
});

await check("groups and channels go straight through", async () => {
  await send("5511911111111");
  assert.equal((await send("1203630@g.us")).Details, "Sent");
  await client.chat.sendPoll("1203630@g.us", "?", ["a", "b"]);
  assert.equal(gateway.sends().length, 3);
});

await check("the daily limit counts new people only, and says what to do", async () => {
  await event("PairSuccess", { ID: "5511900000000:7@s.whatsapp.net" });
  for (const last of [1, 2, 3, 4, 5]) await send(`551191111111${last}`);
  await refused(send("5511922222222"), 429, /already wrote to 5 new people today.*\/guard/);
  assert.equal((await send("5511911111111")).Details, "Sent");
  await wrote("5511922222222@s.whatsapp.net");
  assert.equal((await send("5511922222222")).Details, "Sent");
  now = new Date(2026, 0, 16, 0, 0, 1).getTime();
  assert.ok((await send("5511933333333")).Id);
});

await check("people from saved chats and from the pairing sync are not new", async () => {
  await event("PairSuccess", { ID: "5511900000000:7@s.whatsapp.net" });
  gateway.chats = ["551184444444@s.whatsapp.net", "1203@g.us"];
  await event("HistorySync", {
    Data: {
      conversations: [
        { ID: "777@lid", messages: [{ message: { key: { fromMe: false }, message: { conversation: "x" } } }] },
        { ID: "551166666666@s.whatsapp.net", messages: [{ message: { key: { fromMe: true }, message: { conversation: "x" } } }] },
      ],
      phoneNumberToLidMappings: [{ pnJID: "551185555555@s.whatsapp.net", lidJID: "777@lid" }],
    },
  });
  const usedToday = async (): Promise<number> => {
    const response = await call("/guard/api/state", { headers: { authorization: "admin" } });
    return ((await response.json()) as { data: { numbers: { usedToday: number }[] } }).data.numbers[0]!.usedToday;
  };
  await send("5511985555555");
  assert.equal(await usedToday(), 0);
  await send("551166666666");
  assert.equal(await usedToday(), 1);
});

await check("a message that never left gives its turn and its slot back", async () => {
  await event("PairSuccess", { ID: "5511900000000:7@s.whatsapp.net" });
  gateway.fail = { code: 500, error: "no session" };
  await refused(send("5511911111111"), 500, /no session/);
  gateway.fail = null;
  for (const last of [2, 3, 4, 5, 6]) await send(`551191111111${last}`);
  assert.equal(gateway.sends().length, 2);
  await refused(send("5511911111119"), 429, /5 new people/);
});

await check("a send wuzapi is vague about keeps its turn and is never repeated", async () => {
  gateway.fail = { code: 500, error: "Error sending message: timed out" };
  await refused(send("5511911111111", "Hi", "SAME"), 500, /timed out/);
  gateway.fail = null;
  await refused(send("5511911111111", "Hi", "SAME"), 409, /may have arrived/);
  assert.equal((await send("5511922222222")).Details, "Queued");
  assert.equal(gateway.sends().length, 1);
});

await check("an error from before the send is a plain failure", async () => {
  gateway.fail = { code: 500, error: "could not decode image for thumbnail preparation" };
  await refused(send("5511911111111", "Hi", "BAD"), 500, /decode image/);
  gateway.fail = null;
  assert.equal((await send("5511911111111", "Hi", "BAD")).Details, "Sent");
});

for (const drop of ["before", "halfway"] as const)
  await check(`a connection lost ${drop} an answer may have sent the message`, async () => {
    gateway.drop = drop;
    await refused(send("5511911111111", "Hi", "LOST"), 504, /may have been sent/);
    gateway.drop = null;
    await refused(send("5511911111111", "Hi", "LOST"), 409, /new Id/);
    assert.equal((await send("5511922222222")).Details, "Queued");
    assert.equal(gateway.sends().length, 1);
  });

await check("a send that fails says why by name, in wuzapi's own words", async () => {
  await wrote("5511911111111@s.whatsapp.net");
  for (const [code, error, name] of [
    [500, "no session", "unavailable"],
    [500, "Error sending message: timed out", "may_have_arrived"],
    [500, "error sending message: no LID found for x from server", "not_on_whatsapp"],
    [500, "error sending message: server returned error 463", "not_sent"],
    [500, "carousel delivery unconfirmed; do not automatically resend", "may_have_arrived"],
    [400, "missing Body in Payload", "bad_request"],
  ] as const) {
    gateway.fail = { code, error };
    const answered = await text("t1", "5511911111111");
    assert.deepEqual(answered, { status: code, from: null, data: { Code: name }, error });
  }
});

await check("a body the guard can't read goes nowhere", async () => {
  const post = (body: string): Promise<Response> =>
    call("/chat/send/text", { method: "POST", headers: { token: "t1" }, body });
  // Go stops reading at the end of the first object, and takes the last of two names.
  for (const body of ['{"Phone":"5511911111111","Body":"Hi"} x', '{"Phone":"1","phone":"2","Body":"Hi"}', ""])
    assert.equal((await post(body)).status, 400, body);
  assert.equal(gateway.sends().length, 0);
});

await check("the same Id is one message for a reply and for a group too", async () => {
  await wrote("5511911111111@s.whatsapp.net");
  for (const to of ["5511911111111", "1203@g.us"]) {
    const before = gateway.sends().length;
    // Twice at once, the way an app does it when its first call takes too long.
    let open = (): void => {};
    gateway.hold = new Promise((done) => (open = done));
    const first = text("t1", to, `ID-${to}`);
    await settle();
    assert.deepEqual((await text("t1", to, `ID-${to}`)).data, { Code: "being_sent" });
    open();
    gateway.hold = null;
    assert.equal((await first).status, 200);
    assert.equal((await text("t1", to, `ID-${to}`)).data.Details, "Sent");
    assert.equal(gateway.sends().length, before + 1);
    // An answer that got lost: nobody knows, so it isn't sent again.
    gateway.drop = "halfway";
    assert.deepEqual((await text("t1", to, `LOST-${to}`)).data, { Code: "may_have_arrived" });
    gateway.drop = null;
    assert.deepEqual((await text("t1", to, `LOST-${to}`)).data, { Code: "may_have_arrived" });
    assert.equal(gateway.sends().length, before + 2);
    assert.equal((await ask(`/guard/messages/LOST-${to}`, { token: "t1" })).data.Status, "unknown");
    // One that never left can go again with the same Id.
    gateway.fail = { code: 500, error: "no session" };
    assert.equal((await text("t1", to, `OFF-${to}`)).status, 500);
    gateway.fail = null;
    assert.equal((await text("t1", to, `OFF-${to}`)).data.Details, "Sent");
  }
});

await check("one Id for two messages is refused, never answered as sent", async () => {
  await wrote("5511911111111@s.whatsapp.net");
  await wrote("5511987654321@s.whatsapp.net");
  assert.equal((await text("t1", "5511987654321", "ORDER-55")).data.Details, "Sent");
  for (const to of ["1203@g.us", "5511911111111"])
    assert.deepEqual((await text("t1", to, "ORDER-55")).data, { Code: "id_taken" });
  const photo = { Phone: "5511987654321", Image: "data:image/png;base64,AA==", Id: "ORDER-55" };
  assert.equal((await ask("/chat/send/image", { token: "t1" }, "POST", photo)).status, 409);
  // The same person, written without the ninth digit.
  assert.equal((await text("t1", "551187654321", "ORDER-55")).data.Details, "Sent");
  // The same holds for one that waits.
  await text("t1", "5511922222222", "FIRST");
  assert.equal((await text("t1", "5511933333333", "WAITS")).data.Details, "Queued");
  assert.deepEqual((await text("t1", "5511944444444", "WAITS")).data, { Code: "id_taken" });
  assert.equal(gateway.sends().length, 2);
});

await check("a reply on its way doesn't send the next one to the queue", async () => {
  await wrote("5511911111111@s.whatsapp.net");
  let open = (): void => {};
  gateway.hold = new Promise((done) => (open = done));
  const both = ["ONE", "TWO"].map((id) => text("t1", "5511911111111", id));
  await settle();
  open();
  gateway.hold = null;
  assert.deepEqual((await Promise.all(both)).map(({ data }) => data.Details), ["Sent", "Sent"]);
  // Without an Id of the app's own there is nothing to repeat, so nothing is kept.
  await text("t1", "5511911111111");
  assert.equal((await list("t1")).length, 2);
});

await check("a wuzapi that is down got nothing, so the same Id can try again", async () => {
  const listen = (port: number): Promise<Server> =>
    new Promise((done) => {
      const server = createServer((req, res) => void respond(req, res));
      server.listen(port, "127.0.0.1", () => done(server));
    });
  const first = await listen(0);
  const { port } = first.address() as AddressInfo;
  guard.close();
  guard = createGuard({ ...options, url: `http://127.0.0.1:${port}` });
  await send("5511911111111");
  now += HOUR;
  await send("5511922222222");
  now += 59_000;
  const stop = (server: Server): Promise<void> =>
    new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });
  await stop(first);
  const again = (): ReturnType<typeof send> =>
    client.chat.sendText({ Phone: "5511933333333", Body: "Hi", Id: "DOWN" }, { sendNow: true });
  await refused(again(), 502, /can't reach/);
  const second = await listen(port);
  assert.equal((await again()).Details, "Sent");
  assert.equal(gateway.sends().filter((sent) => sent.body.Id === "DOWN").length, 1);
  await stop(second);
});

await check("the app that already read the events still gets them, unchanged", async () => {
  const seen: { signature: unknown; raw: string }[] = [];
  let status = 200;
  const app = createServer((req, res) => {
    void req.toArray().then((parts) => {
      seen.push({ signature: req.headers["x-hmac-signature"], raw: Buffer.concat(parts).toString() });
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  guard.close();
  const eventsTo = `http://127.0.0.1:${(app.address() as AddressInfo).port}/hook?token=x`;
  guard = createGuard({ ...options, eventsTo });
  const body = JSON.stringify({ type: "Message", userID: "u1", event: { Info: { Chat: "5511911111111@s.whatsapp.net", IsFromMe: false }, Message: { conversation: "olá" } } });
  const headers = { "content-type": "application/json", "x-hmac-signature": "abc" };
  const post = (path: string): Promise<Response> => call(path, { method: "POST", headers, body });
  assert.equal((await post(guard.eventsPath)).status, 200);
  assert.deepEqual(seen, [{ signature: "abc", raw: body }]);
  status = 500;
  assert.equal((await post(guard.eventsPath)).status, 502);
  assert.equal((await post("/guard/events?key=wrong")).status, 401);
  assert.equal(seen.length, 2);
  await send("5511922222222");
  assert.equal((await send("5511911111111")).Details, "Sent");
  app.close();
  app.closeAllConnections();
});

await check("a number's own events address speaks for that number only", async () => {
  user("u2");
  const post = (path: string, userID: string): Promise<Response> =>
    call(path, { method: "POST", headers: asJson, body: JSON.stringify({ type: "Connected", userID, event: {} }) });
  const own = guard.eventsPathOf("u1");
  assert.equal((await post(own, "u1")).status, 200);
  assert.equal((await post(own, "u2")).status, 401);
  assert.equal((await post(own.replace("user=u1", "user=u2"), "u2")).status, 401);
  assert.equal((await post(own.replace("user=u1&", ""), "u1")).status, 401);
});

await check("a second copy of an old logout says nothing about the new link", async () => {
  const app = createServer((_req, res) => void res.writeHead(429).end());
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  const told = listening({ eventsTo: `http://127.0.0.1:${(app.address() as AddressInfo).port}` });
  const post = async (type: string, payload: object): Promise<void> => {
    const body = JSON.stringify({ type, userID: "u1", event: payload });
    assert.equal((await call(guard.eventsPath, { method: "POST", headers: asJson, body })).status, 502);
    await settle();
  };
  await send("5511911111111");
  await post("LoggedOut", { OnConnect: false, Reason: 401 });
  assert.equal(told.length, 1);
  await post("PairSuccess", { ID: "5511900000000:8@s.whatsapp.net" });
  await post("Connected", {});
  const news = told.length;
  now += MINUTE;
  await post("LoggedOut", { OnConnect: false, Reason: 401 });
  assert.equal(told.length, news, notices(told).join());
  // Much later it is a new logout.
  now += HOUR;
  await post("LoggedOut", { OnConnect: false, Reason: 401 });
  assert.equal(told.length, news + 1);
  app.close();
  app.closeAllConnections();
});

await check("a look at the queues that fails is a line in the log, not the end", async () => {
  guard.start();
  guard.host.db.close();
  await new Promise((done) => setTimeout(done, 1100));
  guard.stop();
  assert.match(logs.join("\n"), /One look at the queues failed/);
  guard = createGuard(options);
});

for (const route of ["full", "preserve-devices"]) await check(`a number removed with /${route} takes its queue along`, async () => {
  await send("5511911111111");
  await send("5511922222222", "Waits");
  const admin = { authorization: "admin" };
  const waiting = async (): Promise<number> => {
    const { data } = (await (await call("/guard/api/state", { headers: admin })).json()) as {
      data: { numbers: { waiting: unknown[] }[]; recent: unknown[] };
    };
    return data.numbers[0]!.waiting.length + data.recent.length;
  };
  assert.equal(await waiting(), 2);
  await call(`/admin/users/u1/${route}`, { method: "DELETE", headers: admin });
  assert.equal(await waiting(), 0);
});

await check("the same Id twice is one message", async () => {
  await send("5511911111111", "Hi", "ONE");
  assert.equal((await send("5511911111111", "Hi", "ONE")).Details, "Sent");
  const queued = await send("5511922222222", "Hi", "TWO");
  assert.deepEqual(await send("5511922222222", "Hi", "TWO"), queued);
  await later(20 * MINUTE);
  await later(20 * MINUTE);
  assert.equal(gateway.sends().length, 2);
});

await check("two requests at the same moment can't take the same turn", async () => {
  const answers = await Promise.all([1, 2, 3].map((last) => send(`551191111111${last}`)));
  assert.equal(answers.filter((sent) => sent.Details === "Sent").length, 1);
});

await check("an offline number keeps its queue, then goes on one by one", async () => {
  for (const last of [1, 2, 3]) await send(`551191111111${last}`);
  gateway.online = false;
  await later(HOUR);
  assert.equal(gateway.sends().length, 1);
  gateway.online = true;
  await later(30_000);
  assert.equal(gateway.sends().length, 1);
  await later(31_000);
  assert.equal(gateway.sends().length, 2);
});

await check("a session lost at the last moment puts the message back", async () => {
  await send("5511911111111");
  await send("5511922222222");
  gateway.fail = { code: 500, error: "Error sending message: websocket not connected" };
  await later(20 * MINUTE);
  gateway.fail = null;
  await later(MINUTE);
  assert.equal(gateway.sends().filter((sent) => sent.body.Phone === "5511922222222").length, 2);
});

await check("sendNow skips the queue, and the next one still waits", async () => {
  await send("5511911111111");
  const code = await client.chat.sendText({ Phone: "5511922222222", Body: "123" }, { sendNow: true });
  assert.equal(code.Details, "Sent");
  assert.equal((await send("5511933333333")).Details, "Queued");
});

await check("a restricted number starts over", async () => {
  await send("5511911111111");
  await event("LoggedOut", { Reason: 401 });
  await event("LoggedOut", { Reason: 403 });
  assert.equal(logs.filter((line) => line.includes("restricted")).length, 1);
  for (const last of [2, 3, 4, 5]) await send(`551191111111${last}`);
  await refused(send("5511911111119"), 429, /5 new people/);
});

await check("another phone on the same user doesn't inherit people or messages", async () => {
  await send("5511911111111");
  const waiting = await send("5511922222222");
  await event("PairSuccess", { ID: "5521900000000:1@s.whatsapp.net" });
  gateway.jid = "5521900000000:1@s.whatsapp.net";
  await later(HOUR);
  assert.equal(gateway.sends().length, 1);
  const status = await call(`/guard/messages/${waiting.Id}`, { headers: { token: "t1" } });
  assert.match(await status.text(), /"Status":"canceled".*Another phone/);
});

await check("the panel needs wuzapi's admin token, and events need the key", async () => {
  assert.equal((await call("/guard/api/state", { headers: { authorization: "wrong" } })).status, 401);
  assert.equal((await call("/guard/events?key=wrong", { method: "POST", body: "" })).status, 401);
  assert.equal((await call("/guard/messages/X", { headers: { token: "wrong" } })).status, 401);
});

await check("the panel changes settings and cancels a waiting message", async () => {
  const headers = { authorization: "admin" };
  const patch = (body: object): Promise<Response> =>
    call("/guard/api/numbers/u1", { method: "PATCH", headers, body: JSON.stringify(body) });
  assert.equal((await patch({ minMinutes: 30 })).status, 400);
  assert.equal((await patch({ perDay: 0 })).status, 400);
  assert.equal((await patch({ nope: 1 })).status, 400);
  assert.equal((await patch({ minMinutes: 1, maxMinutes: 1, perDay: 2 })).status, 200);
  await send("5511911111111");
  await send("5511922222222");
  await refused(send("5511933333333"), 429, /2 new people/);
  const state = (await (await call("/guard/api/state", { headers })).json()) as {
    data: { numbers: { limit: number; waiting: { id: number; preview: string }[] }[] };
  };
  const [number] = state.data.numbers;
  assert.equal(number?.limit, 2);
  assert.equal(number?.waiting[0]?.preview, "Hi");
  const cancel = (): Promise<Response> =>
    call(`/guard/api/messages/${number?.waiting[0]?.id}/cancel`, { method: "POST", headers });
  assert.equal((await cancel()).status, 200);
  assert.equal((await cancel()).status, 409);
  assert.equal((await send("5511933333333")).Details, "Queued");
  await patch({ paced: false, perDay: 10 });
  assert.equal((await send("5511984444444")).Details, "Sent");
});

await check("a Brazilian number is written to under the form WhatsApp knows", async () => {
  gateway.registered = { "551187654321": "551187654321@s.whatsapp.net" };
  await send("5511987654321");
  assert.deepEqual(gateway.to(), ["551187654321@s.whatsapp.net"]);
  await send("5511987654321", "again");
  assert.equal(gateway.calls.filter((call) => call.path === "/user/check").length, 1);
  await send("14155550100");
  await later(21 * MINUTE);
  assert.equal(gateway.to().at(-1), "14155550100");
});

await check("a reply is written to under the form WhatsApp knows too", async () => {
  gateway.registered = { "551187654321": "551187654321@s.whatsapp.net" };
  await send("5511911111111");
  await wrote("551187654321@s.whatsapp.net");
  assert.equal((await send("5511987654321")).Details, "Sent");
  assert.equal(gateway.to().at(-1), "551187654321@s.whatsapp.net");
  const message = { Phone: "5511987654321", Body: "again" };
  await guard.host.send("t1", "/chat/send/text", message, { atOnce: true });
  assert.equal(gateway.to().at(-1), "551187654321@s.whatsapp.net");
  assert.equal(gateway.count("/user/check"), 1, "the answer is kept");
});

await check("the LID WhatsApp answers with is the same person when they reply", async () => {
  gateway.registered = { "5511987654321": "999@lid" };
  await send("5511987654321");
  assert.deepEqual(gateway.to(), ["999@lid"]);
  await wrote("999@lid");
  now += HOUR;
  assert.equal((await send("5511987654321")).Details, "Sent");
});

await check("a reply that came from a LID nobody explained is still a reply", async () => {
  await send("5511911111111");
  await wrote("888@lid");
  gateway.lids = { "5511922222222": "888@lid" };
  assert.equal((await send("5511922222222")).Details, "Sent");
});

await check("a slow or offline wuzapi is not a way around the rules", async () => {
  await send("5511911111111");
  now += 61_000;
  gateway.mute = true;
  assert.equal((await send("5511922222222")).Details, "Queued");
  gateway.mute = false;
  gateway.online = false;
  assert.equal((await send("5511933333333")).Details, "Queued");
  gateway.jid = "";
  assert.equal((await send("5511984444444")).Details, "Queued");
  assert.equal(gateway.sends().length, 1);
});

await check("a first message WhatsApp refuses still spends the turn and the slot", async () => {
  gateway.fail = { code: 500, error: "error sending message: server returned error 463" };
  await refused(send("5511911111111"), 500, /463/);
  gateway.fail = null;
  assert.equal((await send("5511922222222")).Details, "Queued");
});

await check("someone who isn't on WhatsApp costs nothing", async () => {
  gateway.fail = { code: 500, error: "error sending message: no LID found for 5511911111111@s.whatsapp.net from server" };
  await refused(send("5511911111111"), 500, /no LID/);
  gateway.fail = null;
  assert.equal((await send("5511922222222")).Details, "Sent");
});

await check("days offline don't add up to one big day", async () => {
  await event("PairSuccess", { ID: "5511900000000:7@s.whatsapp.net" });
  for (let i = 0; i < 5; i++) await send(`551191111110${i}`);
  gateway.online = false;
  now += DAY;
  for (let i = 0; i < 5; i++) await send(`551192222220${i}`);
  now += DAY;
  gateway.online = true;
  for (let i = 0; i < 40; i++) await later(20 * MINUTE);
  assert.equal(gateway.sends().length, 6);
  for (let i = 0; i < 72; i++) await later(20 * MINUTE);
  assert.equal(gateway.sends().length, 10);
});

await check("the saved chats of a number the guard meets are not new people", async () => {
  await event("PairSuccess", { ID: "5511900000000:7@s.whatsapp.net" });
  gateway.chats = ["551184444444@s.whatsapp.net", "1203@g.us"];
  await send("5511984444444");
  const state = await call("/guard/api/state", { headers: { authorization: "admin" } });
  const { data } = (await state.json()) as { data: { numbers: { usedToday: number }[] } };
  assert.equal(data.numbers[0]?.usedToday, 0);
});

await check("a number that comes back goes on without waiting for the next look", async () => {
  for (const last of [1, 2]) await send(`551191111111${last}`);
  gateway.online = false;
  await later(HOUR);
  gateway.online = true;
  await event("Connected");
  await settle();
  assert.equal(gateway.sends().length, 2);
});

await check("a restart keeps the queue, and never repeats what was on its way", async () => {
  const folder = mkdtempSync(join(tmpdir(), "guard-"));
  const db = join(folder, "guard.db");
  try {
    guard.close();
    guard = createGuard({ ...options, db });
    const { eventsPath } = guard;
    let release = (): void => {};
    await send("5511911111111");
    const waiting = await send("5511922222222");
    gateway.hold = new Promise((done) => (release = done));
    now += 20 * MINUTE;
    void guard.tick();
    await settle();
    assert.equal(gateway.sends().length, 2);
    const third = await send("5511933333333");

    const crashed = guard;
    guard = createGuard({ ...options, db });
    assert.equal(guard.eventsPath, eventsPath);
    assert.equal(statSync(db).mode & 0o077, 0);
    const status = await call(`/guard/messages/${waiting.Id}`, { headers: { token: "t1" } });
    assert.match(await status.text(), /"Status":"unknown"/);
    release();
    gateway.hold = null;
    await settle();
    crashed.close();
    await later(20 * MINUTE);
    assert.deepEqual(gateway.to(), ["5511911111111", "5511922222222", "5511933333333"]);
    assert.equal(gateway.sends()[2]?.body.Id, third.Id);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

await check("/chat/send/raw and /chat/send/carousel go through the queue and daily limit", async () => {
  await event("PairSuccess", { ID: "5511900000000:7@s.whatsapp.net" });
  const postJson = (path: string, body: object): Promise<Response> =>
    call(path, {
      method: "POST",
      headers: { token: "t1", "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const first = (await (await postJson("/chat/send/raw", { Phone: "5511911111111", Message: {} })).json()) as {
    data: { Details: string };
  };
  assert.equal(first.data.Details, "Sent");

  const second = (await (
    await postJson("/chat/send/carousel", { Phone: "5511922222222", Body: "Catalog" })
  ).json()) as { data: { Details: string } };
  assert.equal(second.data.Details, "Queued");
  assert.equal(gateway.sends().length, 1);

  for (const last of [3, 4, 5])
    assert.equal((await postJson("/chat/send/raw", { Phone: `551191111111${last}`, Message: {} })).status, 200);
  const blocked = await postJson("/chat/send/carousel", { Phone: "5511911111119", Body: "Over limit" });
  assert.equal(blocked.status, 429);
  assert.equal(gateway.sends().length, 1);
});

await check("multipart /chat/send/voice respects the reply window, spacing and daily limit", async () => {
  await event("PairSuccess", { ID: "5511900000000:7@s.whatsapp.net" });
  const sendVoice = (phone: string): Promise<Response> => {
    const form = new FormData();
    form.set("Phone", phone);
    form.set("Audio", new Blob(["ogg-bytes"], { type: "audio/ogg" }), "voice.ogg");
    return call("/chat/send/voice", { method: "POST", headers: { token: "t1" }, body: form });
  };

  // Groups pass straight through.
  assert.equal((await sendVoice("120363000000000000@g.us")).status, 200);
  assert.equal(gateway.sends().length, 1);

  // First cold voice note takes the free turn and consumes one daily slot.
  assert.equal((await sendVoice("5511911111111")).status, 200);
  assert.equal(gateway.sends().length, 2);

  // A second cold voice note during the gap cannot be queued and must not consume a daily slot.
  const refusedQueue = await sendVoice("5511922222222");
  assert.equal(refusedQueue.status, 400);
  assert.match(await refusedQueue.text(), /cannot be queued/);
  assert.equal(gateway.sends().length, 2);

  // A reply to someone who wrote within 24h goes straight through even during the gap.
  await wrote("5511933333333@s.whatsapp.net");
  assert.equal((await sendVoice("5511933333333")).status, 200);
  assert.equal(gateway.sends().length, 3);

  // Fill the remaining 4 daily slots (limit = 5 for a new number, slot 1 was 5511911111111).
  for (const last of [4, 5, 6, 7]) await send(`551191111111${last}`);
  const refusedLimit = await sendVoice("5511911111119");
  assert.equal(refusedLimit.status, 429);
  assert.equal(gateway.sends().length, 3);
});

// The backup number

await check("an app that never linked a phone sends through its backup, by the backup's rules", async () => {
  await borrows();
  const first = await text("t2", "5511911111111");
  assert.deepEqual([first.data.Details, first.from], ["Sent", "u3"]);
  const second = await text("t2", "5511922222222");
  assert.deepEqual([second.data.Details, second.from], ["Queued", "u3"]);
  // The shared number's own app stands in the same line.
  const third = await text("t3", "5511933333333");
  assert.deepEqual([third.data.Details, third.from], ["Queued", null]);
  assert.equal(third.data.Timestamp, (START + 40 * MINUTE) / 1000);
  await later(20 * MINUTE);
  await later(20 * MINUTE);
  assert.deepEqual(gateway.from(), ["t3", "t3", "t3"]);
  assert.deepEqual(gateway.to(), ["5511911111111", "5511922222222", "5511933333333"]);
});

await check("a backup lends itself to write to people, not to groups or its own status", async () => {
  await borrows();
  for (const to of ["1203@g.us", "status@broadcast"]) {
    const { from, data } = await text("t2", to);
    assert.deepEqual([from, data], [null, { Code: "unavailable" }]);
  }
  assert.equal(gateway.sends().filter((sent) => sent.headers.token === "t3").length, 0);
});

await check("a backup's daily limit holds for everyone who sends through it", async () => {
  await borrows();
  await patch("u3", { perDay: 2 });
  await text("t3", "5511911111111");
  await text("t2", "5511922222222");
  const over = await text("t2", "5511933333333");
  assert.deepEqual([over.status, over.from], [429, "u3"]);
  assert.match(over.error, /The backup number already wrote to 2 new people/);
  await wrote("5511933333333@s.whatsapp.net");
  assert.equal((await text("t2", "5511933333333")).status, 429, "a reply to another number is no reply");
});

await check("in the quiet hours only replies and urgent messages leave", async () => {
  const at = (day: number, hour: number, minute = 0): number =>
    new Date(2027, 0, day, hour, minute).getTime();
  const night = { from: 21, to: 8 };
  assert.equal(quietEnd(null, at(5, 23)), null);
  assert.equal(quietEnd(night, at(5, 20, 59)), null);
  assert.equal(quietEnd(night, at(5, 21)), at(6, 8));
  assert.equal(quietEnd(night, at(6, 0)), at(6, 8));
  assert.equal(quietEnd(night, at(6, 8)), null);
  assert.equal(quietEnd({ from: 12, to: 14 }, at(5, 13)), at(5, 14));
  assert.equal(quietEnd({ from: 12, to: 14 }, at(5, 14)), null);

  now = at(5, 20, 59);
  for (const quiet of [{ from: 21, to: 21 }, { from: 21, to: 24 }, { from: 21 }, "21-8", [21, 8]])
    assert.equal((await patch("u1", { quiet })).status, 400);
  assert.deepEqual((await patch("u1", { quiet: night })).data.quiet, night);
  await send("5511911111111");
  assert.equal(gateway.to().length, 1);

  now = at(5, 21, 30);
  await wrote("5511922222222@s.whatsapp.net");
  assert.equal((await send("5511922222222")).Details, "Sent");
  assert.equal(
    (await client.chat.sendText({ Phone: "5511933333333", Body: "Code" }, { sendNow: true })).Details,
    "Sent"
  );
  // The turn is free at this hour, and so is a number that doesn't space its messages out.
  await patch("u1", { paced: false });
  const waits = await send("5511944444444");
  assert.deepEqual([waits.Details, waits.Timestamp], ["Queued", at(6, 8) / 1000]);
  await send("5511955555555");
  now = at(6, 7, 59);
  await guard.tick();
  await settle();
  assert.equal(gateway.to().length, 3);
  await later(MINUTE);
  assert.equal(gateway.to().length, 4);
  await run(30 * MINUTE, 60_000);
  assert.equal(gateway.to().length, 5);
});

await check("many requests at once through a backup still take one turn", async () => {
  await borrows();
  const answers = await Promise.all(
    [1, 2, 3, 4, 5, 6].map((last) => text(last % 2 ? "t2" : "t3", `551191111111${last}`))
  );
  assert.equal(answers.filter(({ data }) => data.Details === "Sent").length, 1);
  assert.equal(gateway.sends().length, 1);
});

await check("a number uses its backup only while it is out, and what already waits stays", async () => {
  user("u3", { jid: "5511955550000:1@s.whatsapp.net", online: true });
  await patch("u1", { backup: "u3" });
  assert.equal((await text("t1", "5511911111111")).from, null);
  const waits = await text("t1", "5511922222222", "WAITS");
  assert.equal(waits.data.Details, "Queued");
  gateway.online = false;
  await event("Disconnected");
  const borrowed = await text("t1", "5511933333333");
  assert.deepEqual([borrowed.data.Details, borrowed.from], ["Sent", "u3"]);
  await later(30 * MINUTE);
  assert.deepEqual(gateway.to(), ["5511911111111", "5511933333333"]);
  gateway.online = true;
  await event("Connected");
  await settle();
  assert.deepEqual(gateway.from(), ["t1", "t3", "t1"]);
  assert.equal(gateway.sends()[2]?.body.Id, "WAITS");
  assert.equal((await text("t1", "5511911111111")).from, null);
});

await check("a number that drops between two looks still reaches its backup, once", async () => {
  user("u3", { jid: "5511955550000:1@s.whatsapp.net", online: true });
  await patch("u1", { backup: "u3" });
  await text("t1", "5511911111111");
  now += HOUR;
  await text("t1", "5511911111111");
  now += 30_000;
  gateway.online = false;
  const sent = await text("t1", "5511922222222", undefined, { "x-guard": "now" });
  assert.deepEqual([sent.status, sent.from], [200, "u3"]);
  assert.deepEqual(gateway.from(), ["t1", "t1", "t1", "t3"]);
  assert.deepEqual((await list("t1")).map(({ Status, From }) => [Status, From]), [
    ["sent", "u3"],
    ["sent", "u1"],
    ["sent", "u1"],
  ]);
});

await check("a backup's own backup is never used, and nobody backs up themselves", async () => {
  const { shared } = await borrows();
  assert.equal((await patch("u3", { backup: "u1" })).status, 200);
  shared.online = false;
  const answered = await text("t2", "5511911111111");
  assert.notEqual(answered.status, 200);
  assert.ok(!gateway.from().includes("t1"));
  assert.match((await patch("u2", { backup: "u2" })).error, /its own backup/);
  assert.match((await patch("u2", { backup: "nobody" })).error, /not a number of this wuzapi/);
  assert.equal((await patch("u2", { backup: 7 })).status, 400);
  assert.equal((await patch("u2", { backup: null })).status, 200);
  shared.online = true;
  assert.match((await text("t2", "5511911111111")).error, /no session/);
});

await check("a borrowed message belongs to the app that asked", async () => {
  await borrows();
  const outcomes: MessageOutcome[] = [];
  guard.use({ onOutcome: (outcome) => void outcomes.push(outcome) });
  await text("t2", "5511911111111", "ONE");
  await text("t2", "5511922222222", "TWO");
  await text("t2", "5511933333333", "THREE");
  const status = await ask("/guard/messages/TWO", { token: "t2" });
  assert.deepEqual([status.data.Status, status.data.From], ["queued", "u3"]);
  assert.equal((await ask("/guard/messages/TWO", { token: "t3" })).status, 404);
  assert.equal((await ask("/guard/messages/TWO", { token: "t3" }, "DELETE")).status, 404);
  assert.deepEqual(await list("t3"), []);
  assert.deepEqual((await list("t2", "?status=queued")).map(({ Id }) => Id), ["TWO", "THREE"]);
  assert.equal((await ask("/guard/messages?status=nope", { token: "t2" })).status, 400);

  // The owner of the shared number can't tell which Ids others used, so the answer says it.
  const clash = await text("t3", "5511944444444", "TWO");
  assert.equal(clash.status, 409);
  assert.deepEqual(clash.data, { Code: "id_taken" });
  assert.equal((await text("t2", "5511922222222", "TWO")).data.Details, "Queued");

  assert.equal((await ask("/guard/messages/THREE", { token: "t2" }, "DELETE")).status, 200);
  assert.equal((await ask("/guard/messages/THREE", { token: "t2" }, "DELETE")).status, 409);
  await later(20 * MINUTE);
  await later(20 * MINUTE);
  assert.equal(gateway.sends().length, 2);
  assert.deepEqual(outcomes, [
    {
      askedBy: "u2",
      numberId: "u3",
      messageId: "TWO",
      recipient: "5511922222222",
      status: "sent",
      error: null,
      at: START + 20 * MINUTE,
    },
  ]);
});

await check("an app hears about a waiting message that can't go out anymore", async () => {
  await borrows();
  const outcomes: string[] = [];
  guard.use({
    onOutcome: ({ askedBy, messageId, status }) => {
      outcomes.push(`${askedBy} ${messageId} ${status}`);
      throw new Error("the listener broke");
    },
  });
  await text("t2", "5511911111111");
  await text("t2", "5511922222222", "PANEL");
  await text("t2", "5511933333333", "FAILS");
  await text("t2", "5511944444444", "REMOVED");
  const { data } = await ask("/guard/api/state", admin);
  const numbers = data.numbers as { id: string; waiting: { id: number; askedBy: string }[] }[];
  const [first] = numbers.find(({ id }) => id === "u3")!.waiting;
  assert.equal(first?.askedBy, "u2");
  await ask(`/guard/api/messages/${first?.id}/cancel`, admin, "POST");
  gateway.fail = { code: 500, error: "error sending message: server returned error 463" };
  await later(20 * MINUTE);
  gateway.fail = null;
  await call("/admin/users/u3/full", { method: "DELETE", headers: admin });
  assert.deepEqual(outcomes, ["u2 PANEL failed", "u2 FAILS failed", "u2 REMOVED failed"]);
  const status = await ask("/guard/messages/REMOVED", { token: "t2" });
  assert.deepEqual([status.data.Status, status.data.Error], [
    "failed",
    "The number that would send this was removed",
  ]);
});

await check("a phone linked months after its user was created is still a new number", async () => {
  const { app } = await borrows();
  await text("t2", "5511911111111");
  now += 60 * DAY;
  Object.assign(app, { jid: "5511977770000:1@s.whatsapp.net", online: true });
  await event("PairSuccess", { ID: app.jid }, "u2");
  await settle();
  const { data } = await ask("/guard/number", { token: "t2" });
  assert.deepEqual([data.Status, data.Phone, data.Limit], ["connected", "5511977770000", 5]);
});

await check("a number check goes through the backup too", async () => {
  await borrows();
  const checked = await ask("/user/check", { token: "t2" }, "POST", { Phone: ["5511911111111"] });
  assert.deepEqual([checked.status, checked.from], [200, "u3"]);
  assert.equal(gateway.calls.at(-1)?.headers.token, "t3");
});

await check("a number whose phone was unlinked reads as none and sends through its backup", async () => {
  user("u3", { jid: "5511955550000:1@s.whatsapp.net", online: true });
  await patch("u1", { backup: "u3" });
  await send("5511911111111");
  await ask("/session/logout", { token: "t1" }, "POST", {});
  // wuzapi keeps the phone it had.
  Object.assign(gateway, { online: false, session: "gone" });
  const { Status, Phone, CanSend } = (await ask("/guard/number", { token: "t1" })).data;
  assert.deepEqual([Status, Phone, CanSend], ["none", null, true]);
  assert.equal((await text("t1", "5511922222222")).from, "u3");
  // The backup's turn is taken now, so this one waits there and not on a number without a phone.
  assert.equal((await text("t1", "5511933333333")).from, "u3");
  await run(20 * MINUTE, 10_000);
  assert.deepEqual(gateway.from(), ["t1", "t3", "t3"]);
  assert.equal(gateway.count("/session/connect"), 0);

  // The same phone again, which finds its people where it left them.
  gateway.online = true;
  assert.equal((await ask("/guard/number", { token: "t1" })).data.Status, "connected");
  assert.equal((await text("t1", "5511911111111")).from, null);
});

await check("an app says how old the next phone is, and nothing about today's limit", async () => {
  const says = (body: object): Promise<Answer> => ask("/guard/number", { token: "t1" }, "PATCH", body);
  const limit = async (): Promise<unknown> => (await ask("/guard/number", { token: "t1" })).data.Limit;
  Object.assign(gateway, { online: false, jid: "", session: "gone" });
  const { data } = await says({ Age: "new" });
  assert.deepEqual([data.Status, data.Limit], ["none", 5]);
  Object.assign(gateway, { online: true, jid: "5511900000000:7@s.whatsapp.net" });
  await event("PairSuccess", { ID: gateway.jid });
  assert.equal(await limit(), 5);
  assert.equal((await says({ Age: "established" })).data.Limit, 5, "the phone that is linked keeps its own");

  for (const body of [{}, { Age: "old" }, { Age: "new", perDay: 100 }, { perDay: 100 }, { age: "new" }]) {
    const no = await says(body);
    assert.equal(no.status, 400);
    assert.deepEqual(no.data, { Code: "bad_request" });
  }
  assert.equal((await ask("/guard/number", { token: "nope" }, "PATCH", { Age: "new" })).status, 401);

  // Another phone scans the code. What the app said was about this one.
  gateway.jid = "5511900009999:1@s.whatsapp.net";
  await event("PairSuccess", { ID: gateway.jid });
  assert.equal(await limit(), 20);
  // Nobody said anything about the third.
  gateway.jid = "5511900008888:1@s.whatsapp.net";
  await event("PairSuccess", { ID: gateway.jid });
  assert.equal(await limit(), 5);
});

await check("the queue reads from the next to leave, with the words of each message", async () => {
  for (const last of [1, 2, 3]) await text("t1", `551191111111${last}`, `ID${last}`);
  assert.deepEqual(
    (await list("t1", "?status=queued")).map(({ Id, Preview, Timestamp }) => [Id, Preview, Timestamp]),
    [
      ["ID2", "Hi", (START + 20 * MINUTE) / 1000],
      ["ID3", "Hi", (START + 40 * MINUTE) / 1000],
    ]
  );
  // The last one leaves first now, because the person wrote.
  gateway.online = false;
  await wrote("5511911111113@s.whatsapp.net");
  assert.deepEqual((await list("t1", "?status=queued")).map(({ Id }) => Id), ["ID3", "ID2"]);
  gateway.online = true;
  await later(MINUTE);
  const sent = (await list("t1")).find(({ Id }) => Id === "ID3");
  assert.deepEqual([sent?.Status, sent?.Preview], ["sent", undefined], "the words go when it leaves");
});

await check("every refusal has a name to branch on", async () => {
  await patch("u1", { perDay: 1 });
  await text("t1", "5511911111111");
  const full = await call("/chat/send/text", {
    method: "POST",
    headers: { token: "t1" },
    body: JSON.stringify({ Phone: "5511922222222", Body: "Hi" }),
  });
  const wait = Number(full.headers.get("retry-after"));
  assert.ok(wait > 0);
  const { code, data, error, success } = (await full.json()) as Record<string, unknown>;
  assert.deepEqual([code, success, data], [429, false, { Code: "daily_limit", RetryAfter: wait }]);
  assert.match(String(error), /daily limit/);
  const named = async (path: string, token: string, method?: string): Promise<unknown[]> => {
    const answered = await ask(path, { token }, method);
    return [answered.status, answered.data.Code];
  };
  assert.deepEqual(await named("/guard/messages", "nope"), [401, "unauthorized"]);
  assert.deepEqual(await named("/guard/messages/none", "t1"), [404, "not_found"]);
  assert.deepEqual(await named("/guard/messages?status=lost", "t1"), [400, "bad_request"]);
  assert.deepEqual(await named("/guard/number", "t1", "DELETE"), [405, "bad_method"]);
  // One the guard never met, so it has no saved answer.
  user("u9");
  gateway.mute = true;
  assert.deepEqual(await named("/guard/messages", "t9"), [502, "unavailable"]);
});

await check("an app reads its own number, and knows when it can send", async () => {
  const { shared } = await borrows();
  await text("t2", "5511911111111");
  await text("t2", "5511922222222");
  await text("t3", "5511933333333");
  const read = async (token: string): Promise<unknown> => (await ask("/guard/number", { token })).data;
  assert.deepEqual(await read("t2"), {
    Id: "u2",
    Phone: null,
    Status: "none",
    Backup: { Phone: "5511955550000", Status: "connected" },
    CanSend: true,
    Limit: 20,
    UsedToday: 3,
    Waiting: 1,
    RestrictedUntil: null,
  });
  shared.online = false;
  assert.deepEqual(await read("t3"), {
    Id: "u3",
    Phone: "5511955550000",
    Status: "disconnected",
    Backup: null,
    CanSend: false,
    Limit: 20,
    UsedToday: 3,
    Waiting: 1,
    RestrictedUntil: null,
  });
  await event("TemporaryBan", {}, "u3");
  const { Backup, CanSend } = (await read("t2")) as { Backup: unknown; CanSend: boolean };
  assert.deepEqual([Backup, CanSend], [{ Phone: "5511955550000", Status: "restricted" }, false]);
  assert.equal((await ask("/guard/number", { token: "wrong" })).status, 401);
  assert.equal((await ask("/guard/number", { token: "t2" }, "POST")).status, 405);
});

await check("a file from the first version opens, keeps its queue and learns the new columns", async () => {
  const folder = mkdtempSync(join(tmpdir(), "guard-"));
  const db = join(folder, "guard.db");
  try {
    const old = new DatabaseSync(db);
    old.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE numbers (
        id TEXT PRIMARY KEY, token TEXT, phone TEXT, settings TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL, restricted_at INTEGER,
        turn_person TEXT, turn_at INTEGER NOT NULL DEFAULT 0, free_at INTEGER NOT NULL DEFAULT 0,
        last_event_at INTEGER
      );
      CREATE TABLE people (
        number_id TEXT NOT NULL, person TEXT NOT NULL, opened_on TEXT, last_in_at INTEGER, address TEXT,
        PRIMARY KEY (number_id, person)
      ) WITHOUT ROWID;
      CREATE TABLE aliases (
        number_id TEXT NOT NULL, lid TEXT NOT NULL, phone TEXT NOT NULL,
        PRIMARY KEY (number_id, lid)
      ) WITHOUT ROWID;
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, number_id TEXT NOT NULL, message_id TEXT NOT NULL,
        person TEXT NOT NULL, recipient TEXT NOT NULL, path TEXT NOT NULL, preview TEXT NOT NULL,
        body TEXT, status TEXT NOT NULL, opened INTEGER NOT NULL, error TEXT,
        created_at INTEGER NOT NULL, settled_at INTEGER,
        UNIQUE (number_id, message_id)
      );
      INSERT INTO meta VALUES ('events_key', 'kept');
      INSERT INTO numbers VALUES ('u1', 't1', '${personKey("5511987650000")}',
        '{"paced":true,"minMinutes":30,"maxMinutes":30,"perDay":7,"age":"established","typing":true}',
        ${START - DAY}, NULL, '${personKey("5511911111111")}', ${START}, ${START + 30 * MINUTE}, NULL);
      INSERT INTO people VALUES ('u1', '${personKey("5511922222222")}', '2026-01-15', NULL, NULL);
      INSERT INTO messages VALUES (1, 'u1', 'OLD', '${personKey("5511922222222")}', '5511922222222', '/chat/send/text',
        'Hi', '{"Phone":"5511922222222","Body":"Hi","Id":"OLD"}', 'queued', 1, NULL, ${START}, NULL);
    `);
    old.close();
    // The first version kept the phone without its ninth digit. It is still the same phone.
    gateway.jid = "5511987650000:7@s.whatsapp.net";
    for (const time of ["first", "second"]) {
      guard.close();
      guard = createGuard({ ...options, db });
      const status = await ask("/guard/messages/OLD", { token: "t1" });
      assert.equal(status.data.Status, "queued", `the ${time} time it opens`);
    }
    const { data } = await ask("/guard/number", { token: "t1" });
    assert.deepEqual([data.Phone, data.Limit, data.Waiting], ["5511987650000", 7, 1]);
    assert.equal(gateway.count("/chat/history"), 0, "its chats were read by the first version");
    user("u3", { jid: "5511955550000:1@s.whatsapp.net", online: true });
    assert.equal((await patch("u1", { backup: "u3" })).data.minMinutes, 30);
    await later(30 * MINUTE);
    assert.deepEqual(gateway.to(), ["5511922222222"]);
    guard.close();
    guard = createGuard({ ...options, db });
    gateway.online = false;
    assert.equal((await text("t1", "5511933333333")).from, "u3");
  } finally {
    guard.close();
    guard = createGuard(options);
    rmSync(folder, { recursive: true });
  }
});

// Keeping numbers up

await check("a dropped number comes back by itself, and a short drop is not news", async () => {
  const told = listening();
  await send("5511911111111");
  await run(MINUTE);
  // whatsmeow still holds the session and tries by itself, so the guard keeps out of it.
  gateway.online = false;
  await event("Disconnected");
  await run(4 * MINUTE);
  assert.equal(gateway.count("/session/connect"), 0);
  gateway.online = true;
  await event("Connected");
  await run(MINUTE);
  assert.deepEqual(told, []);

  // wuzapi gave up and dropped the session.
  Object.assign(gateway, { online: false, session: "gone" });
  await gaveUp();
  await run(2 * MINUTE);
  assert.equal(gateway.count("/session/connect"), 1);
  assert.deepEqual(gateway.calls.find(({ path }) => path === "/session/connect")?.body, {
    Subscribe: ["Message", "Connected"],
    Immediate: true,
  });
  assert.equal(gateway.online, true);
  assert.deepEqual(told, []);
});

await check("the owner hears once when a number stays down, once a day after that, and when it is back", async () => {
  const told: NumberNotice[] = [];
  guard.close();
  guard = createGuard({
    ...options,
    onNumber: (notice): void => {
      told.push(notice);
      throw new Error("the pager broke");
    },
  });
  await send("5511911111111");
  await run(MINUTE);
  const dropped = now;
  Object.assign(gateway, { online: false, session: "gone", opens: "nowhere" });
  await gaveUp();
  await run(4 * MINUTE + 50_000);
  assert.deepEqual(told, []);
  await run(20_000);
  assert.deepEqual(told, [
    {
      type: "down",
      number: { id: "u1", name: "Shop", phone: "5511900000000" },
      since: dropped,
      reason: "connection_lost",
    },
  ]);
  assert.ok(logs.some((line) => /onNumber failed.*the pager broke/.test(line)));
  await run(23 * HOUR, 30_000);
  assert.equal(told.length, 1);
  const tries = gateway.count("/session/connect");
  assert.ok(tries > 80 && tries < 130, `${tries} tries in a day`);
  await run(HOUR + 5 * MINUTE, 30_000);
  assert.deepEqual(notices(told), ["down u1 connection_lost", "down u1 connection_lost"]);

  const lastTry = gateway.count("/session/connect");
  await run(5 * HOUR, MINUTE);
  assert.equal(gateway.count("/session/connect"), lastTry, "a day of trying is enough");
  // Somebody fixed it by hand, in wuzapi itself.
  gateway.online = true;
  await run(16 * MINUTE);
  assert.equal(told.at(-1)?.type, "up");
  assert.equal(told.at(-1)?.since, dropped);
});

await check("the first look finds what happened while the guard was off", async () => {
  const folder = mkdtempSync(join(tmpdir(), "guard-"));
  const told: NumberNotice[] = [];
  const started = { ...options, db: join(folder, "guard.db"), onNumber: (notice: NumberNotice): void => void told.push(notice) };
  try {
    guard.close();
    guard = createGuard(started);
    await send("5511911111111");
    guard.close();
    Object.assign(gateway, { online: false, session: "gone" });
    now += HOUR;
    guard = createGuard(started);
    await guard.tick();
    await run(20_000);
    assert.equal(gateway.count("/session/qr"), 0, "wuzapi may be starting too");
    // wuzapi repeats an event that got no answer.
    await gaveUp();
    await run(2 * MINUTE);
    assert.equal(gateway.online, true);
    assert.deepEqual(told, []);
  } finally {
    guard.close();
    guard = createGuard(options);
    rmSync(folder, { recursive: true });
  }
});

await check("wuzapi being down is news too, and not a reason to reconnect", async () => {
  const told = listening();
  await send("5511911111111");
  await run(MINUTE);
  gateway.mute = true;
  await run(10 * MINUTE, 10_000);
  assert.deepEqual(notices(told), ["down u1 wuzapi_unreachable"]);
  gateway.mute = false;
  await run(5 * MINUTE, 10_000);
  assert.deepEqual(notices(told).slice(1), ["up u1 wuzapi_unreachable"]);
  assert.equal(gateway.count("/session/connect"), 0);
});

const RESTRICTIONS: [string, object, string][] = [
  ["TemporaryBan", { Code: 101 }, "temporary_ban"],
  ["LoggedOut", { Reason: 403 }, "locked"],
  ["LoggedOut", { Reason: 406 }, "banned"],
];
for (const [type, payload, reason] of RESTRICTIONS)
  await check(`a number restricted by ${type} ${reason} is stopped and never reconnected`, async () => {
    const told = listening();
    user("u3", { jid: "5511955550000:1@s.whatsapp.net", online: true });
    await patch("u1", { backup: "u3" });
    await send("5511911111111");
    await event(type, payload);
    // wuzapi delivers an event again when it got no answer.
    await event(type, payload);
    await settle();
    assert.equal(gateway.count("/session/disconnect"), 1);
    assert.equal(gateway.count("/session/logout"), 0);
    await event("Disconnected");
    await run(3 * HOUR, 30_000);
    assert.equal(gateway.count("/session/connect"), 0);
    assert.deepEqual(notices(told), [`restricted u1 ${reason}`]);
    assert.equal((await text("t1", "5511922222222")).from, "u3");

    // The owner checked the phone and connects it again.
    await ask("/session/connect", { token: "t1" }, "POST", { Immediate: true });
    await event("Connected");
    await settle();
    assert.deepEqual(notices(told).slice(1), [`up u1 ${reason}`]);
    assert.equal((await text("t1", "5511911111111")).from, null);
  });

await check("wuzapi hears about a restriction until it answers", async () => {
  await send("5511911111111");
  gateway.mute = true;
  await event("TemporaryBan");
  await settle();
  gateway.mute = false;
  assert.equal(gateway.online, true);
  await run(3 * MINUTE);
  assert.equal(gateway.online, false);
  assert.equal((await ask("/guard/number", { token: "t1" })).data.Status, "restricted");
});

await check("a number that was logged out waits for a person", async () => {
  const told = listening();
  await send("5511911111111");
  Object.assign(gateway, { online: false, session: "gone" });
  await event("LoggedOut", { Reason: 401 });
  await run(HOUR, 30_000);
  assert.equal(gateway.count("/session/connect"), 0);
  assert.deepEqual(notices(told), ["logged_out u1 unlinked"]);
  gateway.online = true;
  await event("PairSuccess", { ID: gateway.jid });
  await settle();
  assert.deepEqual(notices(told).slice(1), ["up u1 unlinked"]);
});

await check("a logout nobody announced is found, and the linking code it opened is closed", async () => {
  const told = listening();
  await send("5511911111111");
  await run(MINUTE);
  Object.assign(gateway, { online: false, session: "gone", opens: "linking" });
  await gaveUp();
  await run(5 * MINUTE);
  assert.deepEqual(notices(told), ["logged_out u1 session_ended"]);
  assert.equal(gateway.count("/session/connect"), 1);
  assert.equal(gateway.session, "gone");
});

await check("somebody linking a phone is left alone", async () => {
  await send("5511911111111");
  await run(MINUTE);
  Object.assign(gateway, { online: false, session: "gone", opens: "linking" });
  await event("Disconnected");
  await ask("/session/connect", { token: "t1" }, "POST", { Immediate: true });
  await run(4 * MINUTE);
  assert.equal(gateway.session, "linking");
  assert.equal(gateway.count("/session/connect"), 1);
});

await check("a number disconnected on purpose stays that way, and nobody is paged", async () => {
  const told = listening();
  await send("5511911111111");
  await run(MINUTE);
  await ask("/session/disconnect", { token: "t1" }, "POST", {});
  await event("Disconnected");
  await run(2 * DAY, 10 * MINUTE);
  assert.equal(gateway.count("/session/connect"), 0);
  assert.deepEqual(told, []);
  await ask("/session/connect", { token: "t1" }, "POST", { Immediate: true });
  await run(3 * MINUTE);
  assert.equal((await ask("/guard/number", { token: "t1" })).data.Status, "connected");
});

await check("a number that may only answer stays connected, and strangers wait until the end", async () => {
  const told = listening();
  await send("5511911111111");
  await wrote("551182222222@s.whatsapp.net");
  const ends = now + 6 * HOUR;
  await lock(ends);
  // wuzapi delivers an event again when it got no answer.
  await lock(ends);
  await settle();
  assert.deepEqual(notices(told), ["restricted u1 reachout_timelock"]);
  const { data } = await ask("/guard/number", { token: "t1" });
  assert.equal(data.Status, "restricted");
  assert.equal(data.Phone, "5511900000000");
  assert.equal(data.RestrictedUntil, ends / 1000);
  assert.equal(data.CanSend, false);
  assert.equal(data.Limit, 5, "back to the first step");
  assert.equal(await guard.host.canSend("t1"), false);

  assert.equal((await text("t1", "551182222222")).data.Details, "Sent");
  assert.equal((await ask("/chat/send/text", { token: "t1" }, "POST", { Phone: "1@g.us", Body: "Hi" })).status, 200);
  // Also the person of the last turn: only an answer leaves.
  for (const person of ["5511911111111", "5511933333333"]) {
    const waits = await text("t1", person);
    assert.equal(waits.data.Details, "Queued");
    assert.ok(Number(waits.data.Timestamp) * 1000 >= ends);
  }
  await run(5 * HOUR, MINUTE);
  assert.equal(gateway.sends().length, 3);
  // Someone who writes while a message waits for them gets it right away.
  await wrote("5511933333333@s.whatsapp.net");
  await settle();
  assert.equal(gateway.to().at(-1), "5511933333333");
  await run(HOUR + 2 * MINUTE, MINUTE);
  assert.equal(gateway.to().at(-1), "5511911111111");
  assert.deepEqual(notices(told).slice(1), ["up u1 reachout_timelock"]);
  assert.equal((await ask("/guard/number", { token: "t1" })).data.Status, "connected");
  assert.equal(gateway.count("/session/disconnect"), 0);
  assert.equal(gateway.count("/session/connect"), 0);
});

await check("WhatsApp lifts a restriction by leaving the field out", async () => {
  const told = listening();
  await send("5511911111111");
  // Lifted before anyone heard of it.
  for (const payload of [{}, { is_active: false }, { is_active: "true" }])
    await event("AccountReachoutTimelock", payload);
  // Late news about a lock that is already over.
  await lock(now - MINUTE);
  assert.deepEqual(told, []);
  assert.equal((await ask("/guard/number", { token: "t1" })).data.Status, "connected");

  await lock(null);
  assert.equal((await text("t1", "5511922222222")).data.Details, "Queued");
  const { Status, RestrictedUntil } = (await ask("/guard/number", { token: "t1" })).data;
  assert.deepEqual([Status, RestrictedUntil], ["restricted", null]);
  await run(3 * DAY, 10 * MINUTE);
  assert.equal(gateway.sends().length, 1, "without an end, it waits for the event");
  await event("AccountReachoutTimelock", { enforcement_type: "DEFAULT" });
  await settle();
  assert.equal(gateway.sends().length, 2);
  assert.deepEqual(notices(told), ["restricted u1 reachout_timelock", "up u1 reachout_timelock"]);
  assert.equal(gateway.count("/session/disconnect"), 0);
});

await check("a lock without an end is over when a person disconnects and connects the number", async () => {
  const told = listening();
  await send("5511911111111");
  await lock(null);
  // Many apps do this each time they start.
  await ask("/session/connect", { token: "t1" }, "POST", { Immediate: true });
  assert.equal(await guard.host.canSend("t1"), false);
  await ask("/session/disconnect", { token: "t1" }, "POST", {});
  await ask("/session/connect", { token: "t1" }, "POST", { Immediate: true });
  await run(2 * MINUTE);
  assert.equal(await guard.host.canSend("t1"), true);
  assert.deepEqual(notices(told), ["restricted u1 reachout_timelock", "up u1 reachout_timelock"]);
});

await check("during a lock strangers get the backup, and people who wrote get the number they know", async () => {
  user("u3", { jid: "5511955550000:1@s.whatsapp.net", online: true });
  await patch("u1", { backup: "u3" });
  await send("5511911111111");
  await wrote("551182222222@s.whatsapp.net");
  await lock(now + 6 * HOUR);
  assert.equal(await guard.host.canSend("t1"), true);
  assert.equal((await ask("/guard/number", { token: "t1" })).data.CanSend, true);
  assert.equal((await text("t1", "551182222222")).from, null);
  assert.equal((await text("t1", "5511933333333", undefined, { "x-guard": "now" })).from, "u3");
  assert.deepEqual(gateway.from(), ["t1", "t1", "t3"]);
  // With both locked it waits on its own number, and an urgent one hears that it can't leave.
  await lock(now + HOUR, "u3");
  const waits = await text("t1", "5511944444444");
  assert.deepEqual([waits.from, waits.data.Details], [null, "Queued"]);
  const urgent = await text("t1", "5511966666666", undefined, { "x-guard": "now" });
  assert.equal(urgent.status, 503);
  assert.deepEqual(urgent.data, { Code: "unavailable", RetryAfter: (6 * HOUR) / 1000 });
});

await check("a drop during a lock comes back as restricted, not as fine", async () => {
  const told = listening();
  await send("5511911111111");
  await run(MINUTE);
  await lock(now + DAY);
  Object.assign(gateway, { online: false, session: "gone", opens: "nowhere" });
  await gaveUp();
  await run(6 * MINUTE);
  gateway.opens = "online";
  await run(10 * MINUTE);
  assert.equal(gateway.online, true, "it is still reconnected");
  assert.deepEqual(notices(told), [
    "restricted u1 reachout_timelock",
    "down u1 connection_lost",
    "restricted u1 reachout_timelock",
  ]);
});

await check("opening the panel reconnects nobody, whatever happens to the numbers in it", async () => {
  const told = listening();
  const other = user("u2", {
    jid: "5511966660000:1@s.whatsapp.net",
    online: true,
    webhook: "https://another-guard.test/guard/events?key=x",
  });
  assert.equal((await ask("/guard/api/state", admin)).status, 200);
  await run(4 * MINUTE);
  Object.assign(other, { online: false, session: "gone" });
  await run(9 * MINUTE);
  await ask("/guard/api/state", admin);
  // A webhook for the whole server brings the events of every user.
  await event("Disconnected", {}, "u2");
  await gaveUp("u2");
  await run(HOUR, 30_000);
  await event("LoggedOut", { Reason: 401 }, "u2");
  await event("TemporaryBan", { Code: 101 }, "u2");
  await lock(now + HOUR, "u2");
  await run(2 * HOUR, 30_000);
  assert.deepEqual(told, []);
  for (const path of ["/session/connect", "/session/disconnect", "/session/status"])
    assert.equal(gateway.count(path), 0, path);
});

await check("the guard looks after what comes through it, and only once it saw it connected", async () => {
  const connects = (one: User): number =>
    gateway.calls.filter(({ path, headers }) => path === "/session/connect" && headers.token === one.token).length;
  const linked = (id: string, extra: Partial<User> = {}): User =>
    user(id, { jid: `551196666000${id.slice(1)}:1@s.whatsapp.net`, online: true, ...extra });
  const reads = linked("u2");
  const posts = linked("u3", { webhook: `http://guard${guard.eventsPathOf("u3")}` });
  const chosen = linked("u4");
  const backup = linked("u5");
  const never = linked("u6", { online: false });
  await ask("/user/info", { token: reads.token }, "POST", { Phone: ["5511911111111"] });
  await ask("/guard/api/state", admin);
  await patch("u4", { paced: false });
  await patch("u1", { backup: "u5" });
  await ask("/user/info", { token: never.token }, "POST", { Phone: ["5511911111111"] });
  await run(2 * MINUTE);
  for (const one of [reads, posts, chosen, backup, never]) {
    Object.assign(one, { online: false, session: "gone" });
    await gaveUp(one.id);
  }
  await run(3 * MINUTE);
  assert.deepEqual([reads, posts, chosen, backup, never].map(connects), [1, 1, 1, 1, 0]);
});

await check("a session its owner closed in wuzapi itself is never opened again", async () => {
  const told = listening();
  const backup = user("u3", { jid: "5511955550000:1@s.whatsapp.net", online: true });
  await patch("u1", { backup: "u3" });
  await send("5511911111111");
  await run(2 * MINUTE);
  // whatsmeow's event with the same name is about one try, and proves nothing.
  await event("ConnectFailure", { Reason: 503 });
  // wuzapi posts nothing about it, and the guard was not asked.
  Object.assign(backup, { online: false, session: "gone" });
  Object.assign(gateway, { online: false, session: "gone" });
  await run(3 * DAY, MINUTE);
  assert.equal(gateway.count("/session/connect"), 0);
  // Whoever counts on them hears it once, not every day.
  assert.deepEqual(notices(told).sort(), ["down u1 session_closed", "down u3 session_closed"]);
  assert.equal((await ask("/guard/number", { token: "t1" })).data.Status, "disconnected");
  backup.online = true;
  await run(2 * MINUTE);
  assert.deepEqual(notices(told).slice(2), ["up u3 session_closed"]);

  // An owner who heard that wuzapi was down still hears that this one won't come back by itself.
  gateway.mute = true;
  await run(10 * MINUTE, 10_000);
  Object.assign(backup, { online: false, session: "gone" });
  gateway.mute = false;
  await run(DAY + HOUR, MINUTE);
  assert.deepEqual(notices(told).slice(3), ["down u3 wuzapi_unreachable", "down u3 session_closed"]);
  assert.equal(gateway.count("/session/connect"), 0);
});

await check("the pause between two tries grows, then settles", () => {
  assert.equal(retryMs(0), 30_000);
  assert.equal(retryMs(MINUTE), MINUTE);
  assert.equal(retryMs(10 * MINUTE), 3 * MINUTE);
  assert.equal(retryMs(15 * MINUTE), 15 * MINUTE);
});

// One app never reads or reaches past another

await check("the list of chats has the caller's own chats only", async () => {
  gateway.chats = ["551184444444@s.whatsapp.net"];
  const mine = { u1: [{ chat_jid: "551184444444@s.whatsapp.net" }] };
  for (const path of [
    "/chat/history?chat_jid=index",
    "/chat/%68istory?chat_jid=index",
    "/chat/history?chat_jid=ind%65x&limit=5",
    "/chat/history?chat_jid=x&chat_jid=index",
  ])
    assert.deepEqual((await ask(path, { token: "t1" })).data, mine, path);
  assert.equal((await ask("/chat/history?chat_jid=index", { token: "wrong" })).status, 401);
  assert.equal((await ask("/chat/history?chat_jid=index", {})).status, 401);
});

await check("another spelling of a send route is still a send", async () => {
  await send("5511911111111");
  for (const path of ["/chat/%73end/text", "/chat/send/%74ext"]) {
    const { data } = await ask(path, { token: "t1" }, "POST", { Phone: "5511922222222", Body: "Hi" });
    assert.equal(data.Details, "Queued", path);
  }
  // wuzapi reads this one as a route it doesn't have, so it must arrive as it came.
  await ask("/chat/%2573end/text", { token: "t1" }, "POST", { Phone: "5511922222222", Body: "Hi" });
  assert.equal(gateway.calls.at(-1)?.path, "/chat/%2573end/text");
});

// The proxy for new numbers

await check("each new number gets a session of its own on the proxy", async () => {
  const proxy = "http://customer-7-session-old:s3cret@proxy.example:9000";
  guard.close();
  guard = createGuard({ ...options, proxy });
  const add = async (extra: object = {}): Promise<Record<string, unknown> | undefined> => {
    await ask("/admin/users", admin, "POST", { name: "New", token: "t9", ...extra });
    return gateway.calls.at(-1)?.body;
  };
  const urls: string[] = [];
  for (const extra of [{}, { proxyConfig: { enabled: false, proxyURL: "" } }]) {
    const body = await add(extra);
    const config = body?.proxyConfig as { enabled: boolean; proxyURL: string; webhookUseProxy: boolean };
    assert.deepEqual([body?.name, config.enabled, config.webhookUseProxy], ["New", true, false]);
    assert.match(config.proxyURL, /^http:\/\/customer-7-session-[A-Za-z0-9]{6}:s3cret@proxy\.example:9000$/);
    urls.push(config.proxyURL);
  }
  assert.notEqual(urls[0], urls[1]);
  const own = { ProxyConfig: { enabled: true, ProxyURL: "socks5://mine:1080" } };
  assert.deepEqual(await add(own), { name: "New", token: "t9", ...own });
  assert.equal(proxyWithSession("http://proxy.example:9000", "abc"), "http://proxy.example:9000");
  assert.ok(!logs.some((line) => line.includes("s3cret")));
  assert.throws(
    () => createGuard({ ...options, proxy: "customer:s3cret@proxy.example" }),
    (error: Error) => !error.message.includes("s3cret")
  );
});

// What the modules beside the guard get

await check("modules get their routes, the events, the time and the goodbye", async () => {
  const heard: string[] = [];
  let broken = false;
  const failing = {
    onOutcome: (): void => {
      throw new Error("outcome");
    },
    forget: (): void => {
      throw new Error("forget");
    },
    tick: (): Promise<void> => Promise.reject(new Error("tick")),
  };
  guard.use(failing).use({
    handle: async (request, path) =>
      path === "/mine" ? new Response(`${request.method} ${path}`) : null,
    onRawEvent: (userId, contentType, raw) => {
      heard.push(`${userId} ${contentType.split(";")[0]} ${new URLSearchParams(raw).get("userID")}`);
      if (broken) throw new Error("the disk is full");
    },
    onOutcome: ({ status }) => void heard.push(status),
    onNumber: ({ type }) => void heard.push(type),
    tick: async () => void heard.push("tick"),
    forget: (id) => void heard.push(`forget ${id}`),
  });
  assert.equal(await (await call("/guard/mine", { method: "PUT" })).text(), "PUT /mine");
  assert.equal((await call("/guard/nobodys", { method: "PUT" })).status, 405);
  await later(1000);
  assert.deepEqual(heard.splice(0), ["tick"]);

  await send("5511911111111");
  await send("5511922222222");
  // An event that could not be saved comes again, and the guard still learned from it.
  broken = true;
  await assert.rejects(wrote("5511944444444@s.whatsapp.net"), /500/);
  assert.equal((await text("t1", "5511944444444")).data.Details, "Sent");
  broken = false;
  await later(20 * MINUTE);
  assert.ok(heard.includes("sent"));
  heard.length = 0;

  await event("TemporaryBan", { Code: 101 });
  assert.deepEqual(heard.splice(0), ["u1 application/x-www-form-urlencoded u1", "restricted"]);

  await ask("/admin/users/u1", admin, "DELETE");
  assert.deepEqual(heard, ["forget u1"]);
  for (const reason of ["tick", "outcome", "forget", "the disk is full"])
    assert.ok(logs.some((line) => line.includes(reason)), reason);
});

await check("a module beside the guard sends and asks by the same rules", async () => {
  await borrows();
  const { host } = guard;
  assert.deepEqual(await host.whoIs("t2"), { id: "u2" });
  assert.equal(await host.whoIs("wrong"), null);
  const code = { Phone: "5511911111111", Body: "123" };
  await host.send("t2", "/chat/send/text", code, { atOnce: false });
  const waits = await host.send("t2", "/chat/send/text", { ...code, Phone: "5511922222222" }, { atOnce: false });
  assert.match(await waits.text(), /Queued/);
  const now = await host.send("t2", "/chat/send/text", { ...code, Phone: "5511933333333" }, { atOnce: true });
  assert.deepEqual([now.headers.get("x-guard-from"), gateway.sends().length], ["u3", 2]);
  const checked = await host.call("/user/check", "t2", { Phone: ["5511911111111"] });
  assert.equal(checked.headers.get("x-guard-from"), "u3");
  assert.match(await (await host.call("/session/status", "t2")).text(), /"id":"u2"/);
  assert.equal(host.now(), START);
  assert.ok(host.db.prepare("SELECT count(*) AS total FROM messages").get()?.total);
});

upstream.close();
front.close();
if (failures.length) {
  console.error(`\n${failures.length} failed`);
  process.exit(1);
}
console.log("\nAll guard checks passed");
process.exit(0);
