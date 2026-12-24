/**
 * Runnable check for what an app hears: reading wuzapi's events, the signed
 * webhooks, and the files of messages. An app that listens, a wuzapi that hands
 * over files, and a clock the test moves by hand.
 * Run with: bun check_events.ts
 */
import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAX_MEDIA_BYTES, createMedia } from "./src/guard/media.js";
import { reach } from "./src/guard/post.js";
import {
  KEEP_UNDELIVERED_MS,
  MAX_FAILURES,
  PATIENCE_MS,
  createWebhooks,
} from "./src/guard/webhooks.js";
import { publicAddress, readAliases, readEvent, readHistoryMessage } from "./src/read-event.js";
import { WebhookSignatureError, verifyWebhook } from "./src/verify-webhook.js";
import type { GuardHost } from "./src/guard/host.js";
import type { Media } from "./src/guard/media.js";
import type { Webhooks, WebhooksOptions } from "./src/guard/webhooks.js";
import type { AppEvent, ChatMessage } from "./src/read-event.js";

type Json = Record<string, unknown>;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse("2026-08-24T19:00:00Z");
const ANA = "5511988887777";
const LID = "123456789@lid";
const GROUP = "120363000000000000@g.us";

let now = START;

// What wuzapi posts

const messageEvent = (info: Json, message: Json): Json => ({
  type: "Message",
  event: {
    Info: {
      ID: "3EB0ABC",
      Chat: `${ANA}@s.whatsapp.net`,
      Sender: `${ANA}@s.whatsapp.net`,
      Timestamp: "2026-08-24T19:00:00Z",
      PushName: "Ana",
      ...info,
    },
    Message: message,
  },
});
const receiptEvent = (Type: string, extra: Json = {}): Json => ({
  type: "ReadReceipt",
  event: {
    Chat: `${ANA}@s.whatsapp.net`,
    MessageIDs: ["3EB0ABC", "3EB0DEF"],
    Timestamp: "2026-08-24T19:00:05Z",
    Type,
    ...extra,
  },
});
const PDF = {
  mimetype: "application/pdf",
  title: "offer",
  fileName: "offer.pdf",
  fileLength: 48213,
  caption: "here is the offer",
  directPath: "/v/t62.7119-24/1.enc?ccb=11-4",
  mediaKey: "bWVkaWFLZXk=",
  fileEncSHA256: "ZW5jSGFzaA==",
  fileSHA256: "cGxhaW5IYXNo",
};
const form = (body: Json, userID = "u1"): string =>
  new URLSearchParams({ jsonData: JSON.stringify(body), userID, instanceName: "Shop" }).toString();

/** The message inside an event, for a test that expects one. */
function messageOf(info: Json, message: Json): ChatMessage {
  const event = readEvent(messageEvent(info, message), now);
  assert.ok(event?.type === "message.received");
  return event.data;
}
const partly = (actual: unknown, expected: object): void =>
  assert.partialDeepStrictEqual(actual, expected);

// An app that listens

interface Delivery {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}
const app = {
  got: [] as Delivery[],
  /** What it answers, by path. 200 when nothing is said. */
  answers: {} as Record<string, { status: number; headers?: Record<string, string> }>,
  on(path: string): AppEvent[] {
    return this.got
      .filter((delivery) => delivery.path === path)
      .map(({ body }) => JSON.parse(body) as AppEvent);
  },
  types(path: string): string[] {
    return this.on(path).map((event) => event.type);
  },
};
const listener = createServer(async (req, res) => {
  const path = req.url ?? "";
  const body = Buffer.concat(await req.toArray()).toString();
  app.got.push({ path, headers: req.headers, body });
  const { status, headers } = app.answers[path] ?? { status: 200 };
  res.writeHead(status, headers).end("thanks");
});
await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
const { port } = listener.address() as AddressInfo;
const appUrl = `http://127.0.0.1:${port}`;

// The guard around the two modules

const wuzapi = {
  calls: [] as { path: string; token: string; body?: Json }[],
  /** What it says about the number when somebody asks. */
  online: false,
  file: (): Response => Response.json({}),
};
const folder = mkdtempSync(join(tmpdir(), "wuzapi-guard-"));
const file = join(folder, "guard.db");
const logs: string[] = [];
let db: DatabaseSync;
let webhooks: Webhooks;
let media: Media;
const USERS: Record<string, string> = { t1: "u1", t2: "u2" };
const host = (): GuardHost => ({
  db,
  now: () => now,
  log: (line) => void logs.push(line),
  whoIs: async (token) => (USERS[token] ? { id: USERS[token] } : null),
  send: async () => assert.fail("events never send"),
  canSend: async () => true,
  call: async (path, token, body) => {
    wuzapi.calls.push({ path, token, ...(body && { body }) });
    if (path !== "/session/status") return wuzapi.file();
    const { online } = wuzapi;
    const data = { jid: "14155550100:7@s.whatsapp.net", connected: online, loggedIn: online };
    return Response.json({ code: 200, success: true, data });
  },
});
const start = (options: WebhooksOptions = { allowPrivate: true }): void => {
  webhooks = createWebhooks(host(), options);
};

/** Lets the deliveries that are on their way arrive. */
const settle = async (): Promise<void> => {
  for (let quiet = 0, seen = -1; quiet < 3; quiet++) {
    if (app.got.length !== seen) quiet = 0;
    seen = app.got.length;
    await new Promise((done) => setTimeout(done, 15));
  }
};
const later = async (ms: number): Promise<void> => {
  now += ms;
  await webhooks.tick();
  await settle();
};
const post = async (body: Json, user = "u1"): Promise<void> => {
  webhooks.onRawEvent(user, "application/x-www-form-urlencoded", form(body, user));
  media.onRawEvent(user, "application/x-www-form-urlencoded", form(body, user));
  await settle();
};
const says = (id: string, words = id, user = "u1"): Promise<void> =>
  post(
    messageEvent({ ID: id, Timestamp: new Date(now).toISOString() }, { conversation: words }),
    user
  );

async function ask(
  method: string,
  body?: unknown,
  token = "t1"
): Promise<{ code: number; data: Json; error: string }> {
  const init = {
    method,
    headers: { token },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  };
  const response = await webhooks.handle(
    new Request("http://guard/guard/webhook", init),
    "/webhook"
  );
  assert.ok(response);
  const answer = (await response.json()) as { code: number; data: Json; error: string };
  assert.equal(answer.code, response.status);
  return answer;
}
async function register(path = "/a", token = "t1", more: Json = {}): Promise<string> {
  const { code, data } = await ask("PUT", { Url: appUrl + path, ...more }, token);
  assert.equal(code, 200);
  return String(data.Secret);
}
/** Every text the guard still has on disk. */
const kept = (): string =>
  JSON.stringify(db.prepare("SELECT body FROM webhook_events WHERE body IS NOT NULL").all());

const failures: string[] = [];
async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  now = START;
  logs.length = 0;
  Object.assign(app, { got: [], answers: {} });
  Object.assign(wuzapi, { calls: [], online: false, file: () => Response.json({}) });
  for (const end of ["", "-wal", "-shm"]) rmSync(file + end, { force: true });
  db = new DatabaseSync(file);
  // As the guard opens it.
  db.exec("PRAGMA journal_mode = WAL");
  media = createMedia(host());
  start();
  try {
    await run();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await settle();
    db.close();
  }
}

console.log("Reading events");

await check("a text comes out small, whichever way wuzapi posted it", () => {
  const body = messageEvent({}, { conversation: "hi" });
  const expected = {
    id: "message.received:u1:3EB0ABC",
    type: "message.received",
    at: "2026-08-24T19:00:00.000Z",
    number: { id: "u1", phone: null },
    data: {
      id: "3EB0ABC",
      chat: ANA,
      from: ANA,
      fromMe: false,
      isGroup: false,
      pushName: "Ana",
      timestamp: "2026-08-24T19:00:00.000Z",
      type: "text",
      text: "hi",
    },
  };
  const json = { ...body, userID: "u1", instanceName: "Shop" };
  const parsedForm = { jsonData: JSON.stringify(body), userID: "u1" };
  for (const raw of [form(body), JSON.stringify(json), json, parsedForm])
    assert.deepEqual(readEvent(raw, now), expected);
  for (const junk of [
    "",
    "hello",
    "{",
    "[]",
    null,
    7,
    {},
    { type: "Message" },
    { type: "constructor" },
  ])
    assert.equal(readEvent(junk, now), null);
});

await check("words come out of every kind of message that has them", () => {
  partly(messageOf({}, { extendedTextMessage: { text: "a link" } }), {
    type: "text",
    text: "a link",
  });
  partly(messageOf({}, { ephemeralMessage: { message: { conversation: "gone soon" } } }), {
    type: "text",
    text: "gone soon",
  });
  partly(messageOf({}, { reactionMessage: { text: "👍" } }), { type: "reaction", text: "👍" });
  // A stand-in WhatsApp sends for what it shows only on the phone, and a business message with nothing in it.
  partly(messageOf({}, { placeholderMessage: { type: 0 } }), { type: "other" });
  partly(messageOf({}, { buttonsMessage: {} }), { type: "other" });
  const words = { hydratedContentText: "Your bill is due.", hydratedFooterText: "Example Bank" };
  const template = (Title: Json): Json => ({
    templateMessage: { hydratedTemplate: { ...words, Title } },
  });
  partly(messageOf({}, template({ HydratedTitleText: "Reminder" })), {
    type: "text",
    text: "Reminder\n\nYour bill is due.\n\nExample Bank",
  });
  partly(
    messageOf(
      {},
      template({ DocumentMessage: { mimetype: "application/pdf", fileName: "bill.pdf" } })
    ),
    {
      type: "document",
      caption: "Your bill is due.\n\nExample Bank",
      media: { mimeType: "application/pdf", fileName: "bill.pdf" },
    }
  );
});

await check("a file comes as its details, never with the keys that open it", () => {
  const imageMessage = {
    mimetype: "image/jpeg",
    caption: "look",
    fileLength: "20481",
    mediaKey: "secret",
  };
  assert.deepEqual(messageOf({}, { imageMessage }).media, { mimeType: "image/jpeg", bytes: 20481 });
  const audioMessage = { mimetype: "audio/ogg; codecs=opus", seconds: 7, PTT: true };
  partly(messageOf({}, { audioMessage }), { type: "audio", media: { seconds: 7, voice: true } });
  const wrapped = { documentWithCaptionMessage: { message: { documentMessage: PDF } } };
  const document = messageOf({}, wrapped);
  assert.equal(document.type, "document");
  assert.equal(document.caption, "here is the offer");
  assert.deepEqual(document.media, {
    mimeType: "application/pdf",
    fileName: "offer.pdf",
    bytes: 48213,
    downloadable: true,
  });
  assert.doesNotMatch(JSON.stringify(document), /mediaKey|bWVkaWFLZXk|directPath/);
  now += 31 * DAY;
  assert.equal(messageOf({}, wrapped).media?.downloadable, undefined);
});

await check("plumbing is not a message, but words that travel with it are", () => {
  const nothing = [
    messageEvent({}, { protocolMessage: { type: 0 } }),
    messageEvent({}, { editedMessage: { message: { protocolMessage: { type: 14 } } } }),
    messageEvent({}, { albumMessage: {} }),
    messageEvent({ Chat: "status@broadcast", IsGroup: true }, { conversation: "my day" }),
    messageEvent({ Chat: "120363@newsletter" }, { conversation: "news" }),
    { type: "Presence", event: {} },
    { type: "HistorySync", event: { Data: {} } },
    { type: "QRTimeout", event: {} },
  ];
  for (const body of nothing) assert.equal(readEvent(body, now), null);
  const both = { senderKeyDistributionMessage: {}, conversation: "hi" };
  partly(messageOf({ IsGroup: true }, both), { type: "text", text: "hi" });
});

await check("a person is their phone when WhatsApp says it, and never a made-up one", () => {
  const words = { conversation: "hi" };
  const phone = `${ANA}@s.whatsapp.net`;
  partly(messageOf({ Chat: LID, Sender: LID, SenderAlt: phone }, words), { chat: ANA, from: ANA });
  partly(messageOf({ SenderAlt: LID }, words), { chat: ANA, from: ANA });
  partly(messageOf({ Chat: LID, Sender: LID }, words), { chat: LID, from: LID });
  const own = {
    IsFromMe: true,
    Chat: LID,
    Sender: "14155550100:3@s.whatsapp.net",
    RecipientAlt: phone,
  };
  partly(messageOf(own, words), { chat: ANA, from: "14155550100", fromMe: true });
  const group = { IsGroup: true, Chat: GROUP, Sender: LID, SenderAlt: phone };
  partly(messageOf(group, words), { chat: GROUP, from: ANA, isGroup: true });
  assert.equal(publicAddress("123456789:13@lid"), LID);
  assert.equal(publicAddress(`${ANA}:13@s.whatsapp.net`), ANA);

  const aliases = (body: Json): unknown =>
    readAliases({ userId: "u1", type: String(body.type), event: body.event as Json });
  assert.deepEqual(aliases(messageEvent({ SenderAlt: LID }, words)), [{ lid: LID, phone: ANA }]);
  assert.deepEqual(aliases(messageEvent(own, words)), [{ lid: LID, phone: ANA }]);
  // Our own phone is not the phone behind their LID.
  assert.deepEqual(aliases(messageEvent({ ...own, RecipientAlt: "" }, words)), []);
});

await check("a pairing sync names only the people who wrote", () => {
  const chat = (ID: string, fromMe: boolean, more: Json = {}): Json => ({
    ID,
    messages: [{ message: { key: { fromMe, ID: "M1" }, message: { conversation: "private" } } }],
    ...more,
  });
  const sync = (conversations: Json[], phoneNumberToLidMappings: Json[] = []): unknown =>
    readAliases({
      userId: "u1",
      type: "HistorySync",
      event: { Data: { conversations, phoneNumberToLidMappings } },
    });
  const pair = [{ lid: LID, phone: ANA }];
  assert.deepEqual(sync([chat(LID, false, { pnJID: `${ANA}:13@s.whatsapp.net` })]), pair);
  assert.deepEqual(sync([chat(`${ANA}@s.whatsapp.net`, false, { lidJID: LID })]), pair);
  const mapping = [{ pnJID: `${ANA}@s.whatsapp.net`, lidJID: LID }];
  assert.deepEqual(sync([chat(LID, false)], mapping), pair);
  assert.deepEqual(sync([chat(LID, true)], mapping), []);
  assert.deepEqual(sync([chat(LID, false)]), []);
});

await check("receipts say delivered, read or played, and nothing about our own reading", () => {
  const status = (type: string, extra?: Json): unknown =>
    readEvent({ ...receiptEvent(type, extra), userID: "u1" }, now);
  assert.deepEqual(status("read"), {
    id: "message.status:u1:read:2:3EB0ABC:3EB0DEF",
    type: "message.status",
    at: "2026-08-24T19:00:05.000Z",
    number: { id: "u1", phone: null },
    data: { messageIds: ["3EB0ABC", "3EB0DEF"], chat: ANA, status: "read" },
  });
  partly(status(""), { data: { status: "delivered" } });
  partly(status("delivery"), { data: { status: "delivered" } });
  partly(status("played"), { data: { status: "played" } });
  const alt = { Chat: LID, MessageSource: { SenderAlt: `${ANA}@s.whatsapp.net` } };
  partly(status("read", alt), { data: { chat: ANA } });
  partly(status("read", { Chat: LID }), { data: { chat: LID } });
  for (const noise of ["read-self", "sender", "inactive", "peer_msg"])
    assert.equal(status(noise), null);
});

await check("a lost link, a logout and a restriction are three different things", () => {
  const read = (type: string, event: Json = {}): unknown => {
    const found = readEvent({ type, event, userID: "u1" }, now);
    return found && "reason" in found.data
      ? [found.type, found.data.reason, found.data.until]
      : found;
  };
  const until = new Date(START + HOUR).toISOString();
  assert.deepEqual(read("Connected"), ["number.connected", null, null]);
  assert.deepEqual(read("Disconnected"), ["number.disconnected", "connection_lost", null]);
  assert.deepEqual(read("ConnectFailure"), ["number.disconnected", "connection_lost", null]);
  assert.deepEqual(read("LoggedOut", { Reason: 401 }), ["number.logged_out", "unlinked", null]);
  assert.deepEqual(read("LoggedOut", { Reason: 403 }), ["number.restricted", "locked", null]);
  assert.deepEqual(read("LoggedOut", { Reason: 406 }), ["number.restricted", "banned", null]);
  assert.deepEqual(read("TemporaryBan", { Expire: HOUR * 1e6 }), [
    "number.restricted",
    "temporary_ban",
    until,
  ]);
  const ends = String((START + HOUR) / 1000);
  const lock = { is_active: true, time_enforcement_ends: ends };
  assert.deepEqual(read("AccountReachoutTimelock", lock), [
    "number.restricted",
    "reachout_timelock",
    until,
  ]);
  // The server leaves `is_active` out when it is false.
  assert.deepEqual(read("AccountReachoutTimelock"), ["number.connected", null, null]);
  partly(read("OfflineSyncCompleted"), { type: "number.history_synced", data: {} });
});

await check("a chat's history reads like the messages did", () => {
  const event = messageEvent({}, { documentMessage: PDF }).event as Json;
  const row = {
    message_id: "3EB0ABC",
    chat_jid: `${ANA}@s.whatsapp.net`,
    sender_jid: `${ANA}@s.whatsapp.net`,
    message_type: "document",
    text_content: "here is the offer",
    timestamp: "2026-08-24T19:00:00Z",
  };
  const live = messageOf({}, { documentMessage: PDF });
  assert.deepEqual(
    readHistoryMessage({ ...row, data_json: JSON.stringify(event) }, "14155550100", now),
    live
  );
  assert.deepEqual(
    readHistoryMessage({ ...row, datajson: JSON.stringify(event) }, "14155550100", now),
    live
  );
  const mine = { ...row, sender_jid: "me", message_type: "image", text_content: "the menu" };
  const sent = {
    id: "3EB0ABC",
    chat: ANA,
    from: "14155550100",
    fromMe: true,
    isGroup: false,
    timestamp: "2026-08-24T19:00:00.000Z",
    type: "image",
    caption: "the menu",
  };
  assert.deepEqual(readHistoryMessage(mine, "14155550100", now), sent);
  // Newer servers keep the file of a message sent through them, with almost nothing around it.
  const data_json = JSON.stringify({
    Info: { IsFromMe: true },
    Message: { imageMessage: { caption: "the menu" } },
  });
  assert.deepEqual(readHistoryMessage({ ...mine, data_json }, "14155550100", now), sent);
  const bare = readHistoryMessage({ ...mine, text_content: ":image:" }, "14155550100", now);
  assert.equal(bare?.caption, undefined);
  const deleted = JSON.stringify({ ...event, Message: { protocolMessage: { type: 0 } } });
  assert.equal(
    readHistoryMessage({ ...row, message_type: "delete", data_json: deleted }, "1", now),
    null
  );
});

console.log("Webhooks");

await check("an app registers once, sees its secret once, and can change it", async () => {
  assert.equal((await ask("GET")).data, null);
  const secret = await register("/a");
  assert.match(secret, /^whsec_[0-9a-f]{64}$/);
  const { data } = await ask("GET");
  assert.equal(data.Url, `${appUrl}/a`);
  assert.equal((data.Events as string[]).length, 9);
  partly(data, { Enabled: true, Waiting: 0, LastError: null, LastDeliveredAt: null });
  assert.equal("Secret" in data, false);
  assert.equal(await register("/a"), "undefined");
  assert.notEqual(await register("/a", "t1", { RotateSecret: true }), secret);

  assert.equal((await ask("PUT", { Url: appUrl }, "nope")).code, 401);
  for (const body of [
    {},
    { Url: 7 },
    { Url: "example.com" },
    { Url: "ftp://example.com" },
    { Url: appUrl, Events: [] },
    { Url: appUrl, Events: ["message.created"] },
    { Url: appUrl, url: 1 },
    { Url: "http://a:b@127.0.0.1" },
  ])
    assert.equal((await ask("PUT", body)).code, 400, JSON.stringify(body));
  assert.deepEqual((await ask("DELETE")).data, { Deleted: true });
  assert.deepEqual((await ask("DELETE")).data, { Deleted: false });
  await says("A1");
  assert.equal(app.got.length, 0);
  assert.equal(await webhooks.handle(new Request("http://guard/guard/other"), "/other"), null);
  partly(await ask("PATCH", {}), { code: 405, data: { Code: "bad_method" } });
});

await check("what arrives is signed, and the app can check it", async () => {
  const secret = await register("/a");
  await says("A1", "hello");
  const [{ body, headers }] = app.got as [Delivery];
  const signature = String(headers["x-guard-signature"]);
  const event = await verifyWebhook({ payload: body, signature, secret, now });
  assert.ok(event.type === "message.received");
  assert.deepEqual(event.number, { id: "u1", phone: "14155550100" });
  assert.equal(event.data.text, "hello");
  const bytes = new TextEncoder().encode(body);
  await verifyWebhook({ payload: bytes, signature, secret, now });

  const refused = (change: object): Promise<void> =>
    assert.rejects(
      verifyWebhook({ payload: body, signature, secret, now, ...change }),
      WebhookSignatureError
    );
  await refused({ payload: body.replace("hello", "hallo") });
  await refused({ secret: "whsec_other" });
  await refused({ secret: "" });
  await refused({ signature: null });
  await refused({ signature: "v1=abc" });
  await refused({ signature: signature.replace(/t=\d+/, `t=${now / 1000 + 1}`) });
  await refused({ now: now + 6 * MINUTE });
  await verifyWebhook({ payload: body, signature, secret, now: now + 4 * MINUTE });
});

await check("the same event reaches the app once, and only what it asked for", async () => {
  await register("/a", "t1", { Events: ["message.received"] });
  await says("A1");
  await says("A1");
  await post(receiptEvent("read"));
  assert.deepEqual(app.types("/a"), ["message.received"]);
  await register("/a");
  await post(receiptEvent("read"));
  await post(receiptEvent("read"));
  await post(receiptEvent("delivery"));
  assert.deepEqual(app.types("/a").slice(1), ["message.status", "message.status"]);
});

await check("a LID becomes a phone once an earlier message said whose it is", async () => {
  await register("/a");
  await post(messageEvent({ ID: "A1", Chat: LID, Sender: LID }, { conversation: "who?" }));
  await post(
    messageEvent(
      { ID: "A2", Chat: LID, Sender: LID, SenderAlt: `${ANA}@s.whatsapp.net` },
      { conversation: "me" }
    )
  );
  await post(messageEvent({ ID: "A3", Chat: LID, Sender: LID }, { conversation: "again" }));
  await post(receiptEvent("read", { Chat: LID }));
  const chats = app.on("/a").map((event) => ("chat" in event.data ? event.data.chat : null));
  assert.deepEqual(chats, [LID, ANA, ANA, ANA]);
});

await check(
  "an app that is down gets everything later, in order, and holds nobody else back",
  async () => {
    const secret = await register("/a");
    await register("/b", "t2");
    app.answers["/a"] = { status: 503 };
    await says("A1");
    await says("A2");
    await post(receiptEvent("read"));
    await says("B1", "B1", "u2");
    assert.equal(app.on("/a").length, 1);
    assert.equal(app.on("/b").length, 1);
    await later(29 * SECOND);
    assert.equal(app.on("/a").length, 1);
    await later(SECOND);
    assert.equal(app.on("/a").length, 2);
    await later(59 * SECOND);
    assert.equal(app.on("/a").length, 2);
    partly((await ask("GET")).data, {
      Enabled: true,
      Waiting: 3,
      LastError: "The app answered 503",
    });

    // The guard restarts, and the app is back.
    start();
    app.answers = {};
    app.got.length = 0;
    await later(SECOND);
    assert.deepEqual(
      app.on("/a").map((event) => event.id),
      [
        "message.received:u1:A1",
        "message.received:u1:A2",
        "message.status:u1:read:2:3EB0ABC:3EB0DEF",
      ]
    );
    const [{ body, headers }] = app.got as [Delivery];
    await verifyWebhook({
      payload: body,
      signature: String(headers["x-guard-signature"]),
      secret,
      now,
    });
    partly((await ask("GET")).data, { Waiting: 0, LastError: null, LastDeliveredAt: now / 1000 });
    assert.equal(kept(), "[]");
  }
);

await check(
  "an app that says when to come back is believed, and the wait has a limit",
  async () => {
    await register("/a");
    app.answers["/a"] = { status: 429, headers: { "retry-after": "120" } };
    await says("A1");
    await later(119 * SECOND);
    assert.equal(app.got.length, 1);
    await later(SECOND);
    assert.equal(app.got.length, 2);
    app.answers["/a"] = { status: 500 };
    for (let i = 0; i < 8; i++) await later(5 * MINUTE);
    assert.equal(app.got.length, 10);
  }
);

await check(
  "a refusal is final, a redirect is not followed, and the text is gone right away",
  async () => {
    await register("/a");
    app.answers["/a"] = { status: 302, headers: { location: `${appUrl}/elsewhere` } };
    await says("A1", "a secret");
    app.answers["/a"] = { status: 400 };
    await says("A2", "another secret");
    app.answers = {};
    await says("A3", "fine");
    await later(HOUR);
    assert.deepEqual(
      app.got.map(({ path }) => path),
      ["/a", "/a", "/a"]
    );
    assert.equal(kept(), "[]");
    // Not in the file either, once SQLite folds its log into it.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    assert.equal(readFileSync(file, "latin1").includes("pushName"), false);
  }
);

await check(
  "saving works inside a transaction of the guard's, and fails as one piece",
  async () => {
    await register("/a");
    db.exec("BEGIN IMMEDIATE");
    webhooks.onOutcome({
      askedBy: "u1",
      numberId: "u1",
      messageId: "Q1",
      recipient: ANA,
      status: "sent",
      error: null,
    });
    db.exec("COMMIT");
    await settle();
    assert.deepEqual(app.types("/a"), ["message.sent"]);

    db.exec(
      "CREATE TRIGGER full BEFORE INSERT ON webhook_events BEGIN SELECT RAISE(ABORT, 'disk full'); END"
    );
    const alias = messageEvent({ ID: "A1", SenderAlt: LID }, { conversation: "hi" });
    assert.throws(() => webhooks.onRawEvent("u1", "", form(alias)), /disk full/);
    assert.equal(db.prepare("SELECT count(*) AS total FROM webhook_lids").get()?.total, 0);
    db.exec("DROP TRIGGER full");
    await post(alias);
    assert.deepEqual(app.types("/a"), ["message.sent", "message.received"]);
  }
);

await check(
  "ten lost events in a row switch the address off, and saving it turns it on",
  async () => {
    await register("/a");
    app.answers["/a"] = { status: 404 };
    for (let i = 1; i < MAX_FAILURES; i++) await says(`A${i}`);
    partly((await ask("GET")).data, { Enabled: true });
    await says("A10");
    partly((await ask("GET")).data, { Enabled: false, LastError: "The app answered 404" });
    assert.equal(logs.length, 1);
    app.answers = {};
    await says("A11");
    assert.equal(app.got.length, MAX_FAILURES);
    await register("/a");
    await says("A12");
    assert.equal(app.got.length, MAX_FAILURES + 1);
  }
);

await check("an event nobody took is forgotten after 24 hours", async () => {
  await register("/a");
  app.answers["/a"] = { status: 503 };
  await says("A1", "a secret");
  await later(KEEP_UNDELIVERED_MS - MINUTE);
  assert.match(kept(), /a secret/);
  await later(MINUTE);
  assert.equal(kept(), "[]");
  app.answers = {};
  app.got.length = 0;
  await later(5 * MINUTE);
  assert.equal(app.got.length, 0);
  // Its id stays a while longer, so a late copy from wuzapi is not news.
  await says("A1");
  assert.equal(app.got.length, 0);
  await later(7 * DAY);
  assert.equal(db.prepare("SELECT count(*) AS total FROM webhook_events").get()?.total, 0);
});

await check("a new address takes over what was waiting", async () => {
  await register("/old");
  app.answers["/old"] = { status: 503 };
  await says("A1");
  await register("/new");
  await settle();
  assert.deepEqual(
    app.on("/new").map((event) => event.id),
    ["message.received:u1:A1"]
  );
});

await check("an address can't point into the guard's own network", async () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "100.64.0.1",
    "172.20.0.1",
    "192.168.1.1",
    "::1",
    "fd12::1",
    "::ffff:10.0.0.1",
  ])
    assert.equal(reach(address), "private", address);
  for (const address of [
    "0.0.0.0",
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "224.0.0.1",
    "fe80::1",
    "fe80::1%en0",
    "::",
    "2002:7f00:1::",
    "64:ff9b::7f00:1",
    "x",
  ])
    assert.equal(reach(address), "never", address);
  for (const address of ["93.184.215.14", "2606:4700::1111"])
    assert.equal(reach(address), "public", address);

  const names: Record<string, string[]> = {
    "app.example": ["93.184.215.14"],
    "mixed.example": ["93.184.215.14", "10.0.0.1"],
    "cloud.example": ["169.254.169.254"],
  };
  const resolve = async (name: string): Promise<string[]> => names[name] ?? [];
  const save = async (Url: string): Promise<[number, string]> => {
    const { code, data, error } = await ask("PUT", { Url });
    if (code !== 200) assert.equal(data.Code, "bad_address");
    return [code, error];
  };
  start({ resolve });
  assert.equal((await save("https://app.example/x"))[0], 200);
  for (const url of [
    appUrl,
    "https://127.0.0.1/",
    "https://2130706433/",
    "https://[::ffff:7f00:1]/",
    "https://mixed.example/",
  ])
    assert.match((await save(url))[1], /private network/, url);
  assert.match((await save("http://app.example/"))[1], /https:/);
  assert.match((await save("https://nowhere.example/"))[1], /can't find nowhere\.example/);
  start({ resolve, allowPrivate: true });
  assert.equal((await save(appUrl))[0], 200);
  for (const url of ["http://169.254.169.254/", "http://cloud.example/"])
    assert.match((await save(url))[1], /doesn't send webhooks/, url);
  assert.match((await save("http://app.example/"))[1], /https:/);
});

await check("an address that moves into the network after it was saved gets nothing", async () => {
  let address = "93.184.215.14";
  start({ resolve: async () => [address] });
  const Url = `https://app.example:${port}/a`;
  assert.equal((await ask("PUT", { Url })).code, 200);
  address = "127.0.0.1";
  await says("A1");
  assert.equal(app.got.length, 0);
  assert.match(String((await ask("GET")).data.LastError), /private network/);
});

console.log("The number");

/** Two changes never happen in the same millisecond, so the clock moves a little with each. */
const connection = (type: string, event: Json = {}): Promise<void> => {
  now += SECOND;
  return post({ type, event });
};

await check("a short drop is not news, a long one is, and so is the way back", async () => {
  await register("/a");
  await connection("Disconnected");
  await connection("Connected");
  await connection("Connected");
  await connection("Disconnected");
  await later(PATIENCE_MS - MINUTE);
  await connection("Connected");
  await later(PATIENCE_MS);
  assert.deepEqual(app.types("/a"), ["number.connected"]);

  await connection("Disconnected");
  const downSince = new Date(now).toISOString();
  await connection("ConnectFailure");
  await later(PATIENCE_MS);
  await connection("Connected");
  const [first, down, up] = app.on("/a");
  assert.deepEqual(first?.data, { downSince: null, reason: null, until: null });
  assert.equal(down?.type, "number.disconnected");
  assert.deepEqual(down.data, { downSince, reason: "connection_lost", until: null });
  assert.equal(up?.type, "number.connected");
  assert.deepEqual(up.data, { downSince, reason: null, until: null });
});

await check("a logout and a restriction are told at once, and only once", async () => {
  await register("/a");
  await connection("Connected");
  await connection("Disconnected");
  await connection("LoggedOut", { Reason: 401 });
  await connection("LoggedOut", { Reason: 401 });
  await connection("PairSuccess", { ID: "14155550199:2@s.whatsapp.net" });
  await connection("Connected");
  await connection("TemporaryBan", { Code: 101, Expire: HOUR * 1e6 });
  await connection("LoggedOut", { Reason: 401 });
  await later(PATIENCE_MS);
  assert.deepEqual(app.types("/a"), [
    "number.connected",
    "number.logged_out",
    "number.connected",
    "number.restricted",
    // The sync that started with the pairing went quiet, but a number that is down can't have finished it.
  ]);
  assert.equal(app.on("/a").at(-1)?.number.phone, "14155550199");
});

await check("a number that may not write first is restricted until WhatsApp lifts it", async () => {
  await register("/a");
  await connection("Connected");
  const lock = { is_active: true, time_enforcement_ends: String((now + HOUR) / 1000) };
  await connection("AccountReachoutTimelock", lock);
  await connection("AccountReachoutTimelock", lock);
  await connection("Connected");
  assert.deepEqual(app.types("/a"), ["number.connected", "number.restricted"]);
  await connection("AccountReachoutTimelock");
  await connection("AccountReachoutTimelock");
  assert.deepEqual(app.types("/a").slice(2), ["number.connected"]);
  // Someone linked it again by hand, and the guard saw it working.
  await connection("AccountReachoutTimelock", lock);
  webhooks.onNumber({ type: "up", number: { id: "u1" }, since: now });
  await settle();
  assert.deepEqual(app.types("/a").slice(3), ["number.restricted", "number.connected"]);
});

await check("a number that was connected before the app registered can still go down", async () => {
  wuzapi.online = true;
  await register("/a");
  await connection("Connected");
  await connection("Disconnected");
  await later(PATIENCE_MS);
  assert.deepEqual(app.types("/a"), ["number.disconnected"]);
});

await check("what the guard finds out by asking and what wuzapi says are one story", async () => {
  await register("/a");
  const number = { id: "u1" };
  await connection("Connected");
  await connection("Disconnected");
  webhooks.onNumber({ type: "down", number, since: now, reason: "connection_lost" });
  webhooks.onNumber({ type: "down", number, since: now, reason: "connection_lost" });
  await later(PATIENCE_MS);
  webhooks.onNumber({ type: "up", number, since: now });
  await connection("Connected");
  webhooks.onNumber({ type: "logged_out", number, since: now });
  await connection("LoggedOut", { Reason: 401 });
  await settle();
  assert.deepEqual(app.types("/a"), [
    "number.connected",
    "number.disconnected",
    "number.connected",
    "number.logged_out",
  ]);
});

await check(
  "the end of a pairing sync is told once, even when wuzapi forgets to say it",
  async () => {
    await register("/a");
    const chunk = { type: "HistorySync", event: { Data: {} } };
    await connection("PairSuccess", { ID: "14155550199:2@s.whatsapp.net" });
    await connection("Connected");
    await post(chunk);
    await connection("OfflineSyncCompleted");
    await connection("OfflineSyncCompleted");
    await post(chunk);
    await later(HOUR);
    assert.deepEqual(app.types("/a"), ["number.connected", "number.history_synced"]);
    await connection("PairSuccess", { ID: "14155550199:2@s.whatsapp.net" });
    await later(9 * MINUTE);
    await post(chunk);
    await later(9 * MINUTE);
    assert.equal(app.got.length, 2);
    await later(MINUTE);
    assert.deepEqual(app.types("/a").slice(2), ["number.history_synced"]);
  }
);

await check("a queued message's outcome goes to the app that asked", async () => {
  await register("/a");
  await register("/b", "t2");
  const outcome = {
    askedBy: "u1",
    numberId: "u2",
    messageId: "Q1",
    recipient: "+55 11 98888-7777",
    error: null,
  };
  webhooks.onOutcome({ ...outcome, status: "failed", error: "WhatsApp said no" });
  await settle();
  now += SECOND;
  webhooks.onOutcome({ ...outcome, status: "failed", error: "WhatsApp said no" });
  webhooks.onOutcome({ ...outcome, status: "canceled" });
  webhooks.onOutcome({ ...outcome, status: "sent" });
  await settle();
  assert.equal(app.on("/b").length, 0);
  const message = {
    messageId: "Q1",
    to: "+55 11 98888-7777",
    sentFrom: { id: "u2", phone: "14155550100" },
  };
  assert.deepEqual(
    app.on("/a").map(({ type, data }) => [type, data]),
    [
      ["message.failed", { ...message, status: "failed", error: "WhatsApp said no" }],
      ["message.failed", { ...message, status: "failed", error: "WhatsApp said no" }],
      ["message.sent", message],
    ]
  );
});

console.log("Files");

const getFile = async (
  id: string,
  token = "t1"
): Promise<{ code: number; data: Json; error: string }> => {
  const request = new Request(`http://guard/guard/media/${id}`, { headers: { token } });
  const response = await media.handle(request, `/media/${id}`);
  assert.ok(response);
  return (await response.json()) as { code: number; data: Json; error: string };
};
const handsOver = (base64: string) => (): Response =>
  Response.json({
    code: 200,
    success: true,
    data: { Mimetype: "application/pdf", Data: `data:application/pdf;base64,${base64}` },
  });
const says500 = (error: string) => (): Response =>
  Response.json({ code: 500, error, success: false }, { status: 500 });

await check("a file comes by the message's id, for the number that got it", async () => {
  await post(
    messageEvent(
      { ID: "F1" },
      { documentWithCaptionMessage: { message: { documentMessage: PDF } } }
    )
  );
  wuzapi.file = handsOver("aGVsbG8=");
  assert.deepEqual((await getFile("F1")).data, {
    Mimetype: "application/pdf",
    FileName: "offer.pdf",
    Data: "data:application/pdf;base64,aGVsbG8=",
  });
  assert.deepEqual(wuzapi.calls, [
    {
      path: "/chat/downloaddocument",
      token: "t1",
      body: {
        Url: "",
        DirectPath: PDF.directPath,
        MediaKey: PDF.mediaKey,
        Mimetype: "application/pdf",
        FileEncSHA256: PDF.fileEncSHA256,
        FileSHA256: PDF.fileSHA256,
        FileLength: 48213,
      },
    },
  ]);
  partly(await getFile("F1", "t2"), { code: 404, data: { Code: "not_found" } });
  partly(await getFile("F2"), { code: 404 });
  partly(await getFile("F1", "nope"), { code: 401 });
  now += 30 * DAY;
  partly(await getFile("F1"), { code: 404 });
  await says("A1");
  assert.equal(db.prepare("SELECT count(*) AS total FROM media").get()?.total, 0);
});

await check("a file that can't come says why", async () => {
  await post(messageEvent({ ID: "F1" }, { documentMessage: PDF }));
  wuzapi.file = says500("failed to download document download failed with status code 410");
  partly(await getFile("F1"), { code: 410, data: { Code: "gone" } });
  wuzapi.file = says500("no session");
  partly(await getFile("F1"), { code: 503, data: { Code: "unavailable" } });
  wuzapi.file = says500("something odd");
  partly(await getFile("F1"), { code: 502, data: { Code: "not_fetched" } });
  // How the guard says that wuzapi is down, and what happens when wuzapi goes silent halfway.
  wuzapi.file = (): Response => Response.json({ code: 502, success: false }, { status: 502 });
  partly(await getFile("F1"), { code: 503, data: { Code: "unavailable" } });
  wuzapi.file = (): never => {
    throw new Error("socket closed");
  };
  partly(await getFile("F1"), { code: 503, data: { Code: "unavailable" } });
  // The sender said 48 KB.
  wuzapi.file = handsOver("A".repeat(Math.ceil((MAX_MEDIA_BYTES * 4) / 3) + 8192));
  partly(await getFile("F1"), { code: 413, data: { Code: "too_large" } });

  await post(
    messageEvent({ ID: "F2" }, { documentMessage: { ...PDF, fileLength: MAX_MEDIA_BYTES + 1 } })
  );
  wuzapi.calls.length = 0;
  partly(await getFile("F2"), { code: 413 });
  assert.equal(wuzapi.calls.length, 0);
});

await check("a file whose sender gave no usable type still comes", async () => {
  const { mimetype: _, ...bare } = PDF;
  await post(messageEvent({ ID: "F1" }, { documentMessage: bare }));
  await post(messageEvent({ ID: "F2" }, { documentMessage: { ...PDF, mimetype: "a/b/c" } }));
  wuzapi.file = handsOver("aGVsbG8=");
  wuzapi.calls.length = 0;
  for (const id of ["F1", "F2"])
    partly(await getFile(id), { code: 200, data: { Mimetype: "application/octet-stream" } });
  // wuzapi crashes on a type without exactly one slash.
  const asked = wuzapi.calls.map(({ body }) => body?.Mimetype);
  assert.deepEqual(asked, ["application/octet-stream", "application/octet-stream"]);
});

await check("a user that is gone leaves nothing behind", async () => {
  await register("/a");
  await register("/b", "t2");
  app.answers = { "/a": { status: 503 }, "/b": { status: 503 } };
  for (const user of ["u1", "u2"]) {
    await post(messageEvent({ ID: "F1", SenderAlt: LID }, { documentMessage: PDF }), user);
  }
  const tables = ["webhooks", "webhook_events", "webhook_numbers", "webhook_lids", "media"];
  const owners = (): unknown =>
    tables.map((table) => {
      const rows = db.prepare(`SELECT DISTINCT number_id AS id FROM ${table} ORDER BY id`).all();
      return rows.map(({ id }) => id);
    });
  assert.deepEqual(owners(), Array(5).fill(["u1", "u2"]));
  webhooks.forget("u1");
  media.forget("u1");
  await later(MINUTE);
  assert.deepEqual(owners(), Array(5).fill(["u2"]));
  assert.equal(app.on("/a").length, 1);
});

await check("files people sent while the number was unpaired come with the sync", async () => {
  const message = (ID: string, at: number): Json => ({
    message: {
      key: { ID, fromMe: false },
      messageTimestamp: at / 1000,
      message: { documentMessage: PDF },
    },
  });
  const messages = [message("S1", now - DAY), message("S2", now - 31 * DAY)];
  await post({ type: "HistorySync", event: { Data: { conversations: [{ ID: LID, messages }] } } });
  wuzapi.file = handsOver("aGVsbG8=");
  assert.equal((await getFile("S1")).code, 200);
  assert.equal((await getFile("S2")).code, 404);
});

listener.close();
listener.closeAllConnections();
rmSync(folder, { recursive: true });
if (failures.length) {
  console.log(`\n${failures.length} failed`);
  process.exit(1);
}
console.log("\nAll good");
