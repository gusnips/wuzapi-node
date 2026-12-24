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
import { createGuard } from "./src/guard/index.js";
import type { Guard } from "./src/guard/index.js";
import { gapMs, personKey, phoneForms, recommendedPerDay, typingMs } from "./src/guard/policy.js";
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

/** A wuzapi that says yes, records everything, and can be told to misbehave. */
const gateway = {
  calls: [] as Call[],
  online: true,
  jid: "5511900000000:7@s.whatsapp.net",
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
};

async function respond(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = Buffer.concat(await req.toArray()).toString();
  const url = new URL(req.url ?? "/", "http://fake");
  const isMultipart = (req.headers["content-type"] ?? "").includes("multipart/form-data");
  const body =
    !raw || isMultipart ? {} : (JSON.parse(raw) as Record<string, unknown>);
  gateway.calls.push({ method: req.method ?? "", path: url.pathname, headers: req.headers, body });
  const reply = (code: number, data: unknown): void => {
    res.writeHead(code, { "content-type": "application/json", "x-from": "wuzapi" });
    res.end(
      JSON.stringify(
        code < 400 ? { code, data, success: true } : { code, error: data, success: false }
      )
    );
  };
  if (url.pathname.startsWith("/admin/")) {
    if (req.headers.authorization !== "admin") return reply(401, "unauthorized");
    return reply(200, [
      { id: "u1", name: "Shop", token: "t1", jid: gateway.jid, connected: true, loggedIn: true, events: "Message" },
    ]);
  }
  if (req.headers.token !== "t1") return reply(401, "unauthorized");
  if (gateway.mute) return void res.destroy();
  if (url.pathname.startsWith("/user/lid/")) {
    const jid = url.pathname.slice("/user/lid/".length);
    return gateway.lids[jid] ? reply(200, { jid, lid: gateway.lids[jid] }) : reply(404, "LID not found for this number");
  }
  if (url.pathname === "/user/check")
    return reply(200, {
      Users: (body.Phone as string[]).map((Query) => ({
        Query,
        IsInWhatsapp: Query in gateway.registered,
        JID: gateway.registered[Query] ?? `${Query}@s.whatsapp.net`,
      })),
    });
  if (url.pathname === "/session/status")
    return reply(200, { id: "u1", jid: gateway.jid, connected: gateway.online, loggedIn: gateway.online });
  if (url.pathname === "/chat/history")
    return reply(200, {
      u1: gateway.chats.map((chat_jid) => ({ chat_jid })),
      other: [{ chat_jid: "5511911111111@s.whatsapp.net" }],
    });
  if (url.pathname.startsWith("/chat/send/")) {
    if (gateway.hold) await gateway.hold;
    if (gateway.drop === "before") return void res.destroy();
    if (gateway.drop === "halfway") {
      res.writeHead(200, { "content-length": "500" });
      return void res.write('{"code":200,', () => res.destroy());
    }
    if (gateway.fail) return reply(gateway.fail.code, gateway.fail.error);
    if (!gateway.online) return reply(500, "no session");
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
const options = {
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

async function event(type: string, payload: unknown = {}): Promise<void> {
  const form = new URLSearchParams({
    jsonData: JSON.stringify({ type, event: payload }),
    userID: "u1",
    instanceName: "Shop",
  });
  const response = await call(guard.eventsPath, { method: "POST", body: form });
  assert.equal(response.status, 200);
}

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

async function refused(run: Promise<unknown>, code: number, words: RegExp): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof WuzapiError);
    assert.equal(error.code, code);
    assert.match(error.message, words);
    return true;
  });
}

const failures: string[] = [];
async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  now = START;
  logs.length = 0;
  Object.assign(gateway, {
    calls: [],
    online: true,
    jid: "5511900000000:7@s.whatsapp.net",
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
    await run();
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

await check("a number removed from wuzapi takes its queue along", async () => {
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
  await call("/admin/users/u1/full", { method: "DELETE", headers: admin });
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

upstream.close();
front.close();
if (failures.length) {
  console.error(`\n${failures.length} failed`);
  process.exit(1);
}
console.log("\nAll guard checks passed");
process.exit(0);
