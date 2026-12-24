/**
 * Runnable check for the guard's MCP server: a wuzapi and a guard made of plain functions, and an
 * agent that posts JSON-RPC.
 * Run with: bun check_mcp.ts
 */
import assert from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { createMcp } from "./src/guard/mcp.js";
import type { GuardHost } from "./src/guard/host.js";

type Json = Record<string, unknown>;

const HOUR = 3_600_000;
const NOON = Date.UTC(2026, 0, 15, 12);
const iso = (minutes: number): string => new Date(NOON + minutes * 60_000).toISOString();

const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE aliases (number_id TEXT, lid TEXT, phone TEXT, PRIMARY KEY (number_id, lid))");

/** What the fake wuzapi holds. Rows are in the shape its message_history has. */
const wuzapi = {
  online: true,
  history: true,
  /** The LIDs it can look up, by the phone's digits. */
  lids: {} as Record<string, string>,
  contacts: {} as Record<string, Json>,
  rows: [] as Json[],
  calls: [] as { path: string; body?: Json }[],
  sends: [] as { path: string; body: Json; atOnce: boolean }[],
  /** What the next sends answer. */
  sending: "Sent" as "Sent" | "Queued" | "limit",
  webhook: null as Json | null,
  /** What the guard says about the number, over the answer below. */
  number: {} as Json,
  asked: [] as { method: string; path: string; body: Json | null; host: string | null }[],
};
const logs: string[] = [];
let clock = NOON;

const reply = (code: number, data: unknown): Response =>
  Response.json(code < 400 ? { code, data, success: true } : { code, error: data, success: false }, {
    status: code,
  });

let rowId = 0;
/** One saved message. `alt` is the other address WhatsApp sent along with it. */
function row(chat: string, words: string, minutes: number, more: Json & { alt?: string } = {}): Json {
  const { alt, ...fields } = more;
  const mine = fields.sender_jid === "me";
  return {
    id: ++rowId,
    message_id: `M${rowId}`,
    chat_jid: chat,
    sender_jid: chat,
    message_type: "text",
    text_content: words,
    // Saved all at once when the phone was linked, sent long before.
    timestamp: iso(1_000),
    sent_at: iso(minutes),
    data_json: JSON.stringify({ Info: { IsFromMe: mine, ...(alt && { SenderAlt: alt }) } }),
    ...fields,
  };
}

function answer(path: string, body?: Json): Response {
  wuzapi.calls.push({ path, ...(body && { body }) });
  const { pathname, searchParams } = new URL(path, "http://wuzapi");
  const limit = Number(searchParams.get("limit"));
  if (pathname.startsWith("/chat/") && !body && !wuzapi.history)
    return reply(501, "message history is disabled for this user");
  if (pathname === "/chat/conversations") {
    const offset = Number(searchParams.get("offset"));
    const latest = new Map<unknown, Json>();
    for (const each of wuzapi.rows) latest.set(each.chat_jid, { ...each, timestamp: each.sent_at });
    const chats = [...latest.values()].sort((a, b) =>
      String(b.timestamp).localeCompare(String(a.timestamp))
    );
    const page = chats.slice(offset, offset + limit);
    const next_offset = offset + page.length;
    return reply(200, { chats: page, has_more: next_offset < chats.length, next_offset });
  }
  if (pathname === "/chat/messages") {
    const found = wuzapi.rows.filter((each) => each.chat_jid === searchParams.get("chat_jid"));
    return reply(200, { messages: found.reverse().slice(0, limit), has_more: false });
  }
  if (pathname.startsWith("/user/lid/")) {
    if (!wuzapi.online) return reply(500, "no session");
    const lid = wuzapi.lids[pathname.slice("/user/lid/".length)];
    return lid ? reply(200, { lid }) : reply(404, "LID not found for this number");
  }
  if (pathname === "/session/status")
    return reply(200, { connected: wuzapi.online, loggedIn: wuzapi.online });
  if (pathname === "/user/contacts") return reply(200, wuzapi.contacts);
  if (pathname === "/user/check")
    return reply(200, {
      Users: (body?.Phone as string[]).map((Query) => ({
        Query,
        IsInWhatsapp: Query === "551187654321",
        JID: "99@lid",
      })),
    });
  if (pathname === "/user/avatar") return reply(500, "no avatar found");
  return reply(200, { Details: "ok" });
}

const host: GuardHost = {
  db,
  now: () => clock,
  log: (line) => void logs.push(line),
  whoIs: async (token) => {
    if (token === "down") throw new Error("no answer");
    return token === "t1" ? { id: "u1" } : null;
  },
  canSend: async () => true,
  call: async (path, _token, body) => answer(path, body),
  send: async (_token, path, body, { atOnce }) => {
    wuzapi.sends.push({ path, body, atOnce });
    if (wuzapi.sending === "limit") return reply(429, "This number already wrote to 5 new people today.");
    const Timestamp = (wuzapi.sending === "Queued" ? clock + 20 * 60_000 : clock) / 1000;
    return reply(200, { Details: wuzapi.sending, Id: body.Id ?? "3EB0AUTO", Timestamp });
  },
};

/** The guard's own routes, as other modules answer them. */
async function guard(request: Request): Promise<Response> {
  const { pathname, search } = new URL(request.url);
  const raw = await request.text();
  const body = raw ? (JSON.parse(raw) as Json) : null;
  const path = `${pathname}${search}`;
  wuzapi.asked.push({ method: request.method, path, body, host: request.headers.get("host") });
  assert.equal(request.headers.get("token"), "t1");
  switch (`${request.method} ${path}`) {
    case "GET /guard/number":
      return reply(200, {
        Id: "u1",
        Phone: null,
        Status: "none",
        RestrictedUntil: null,
        Backup: { Phone: "5511900000001", Status: "connected" },
        CanSend: true,
        Limit: 20,
        UsedToday: 3,
        Waiting: 1,
        ...wuzapi.number,
      });
    case "GET /guard/messages?status=queued":
      return reply(200, [
        { Id: "Q1", Phone: "14155550100", Status: "queued", Type: "text", Preview: "Hi", Timestamp: clock / 1000 },
      ]);
    case "DELETE /guard/messages/Q1":
      return reply(200, { Details: "Canceled" });
    case "POST /guard/codes":
      return reply(200, { Phone: "14155550100", ExpiresIn: 300, Id: "C1", Code: "123456" });
    case "POST /guard/codes/check":
      return body?.Code === "123456"
        ? reply(200, { Phone: "14155550100", Valid: true })
        : reply(422, "This code is wrong or has expired.");
    case "GET /guard/webhook":
      return reply(200, wuzapi.webhook);
    case "PUT /guard/webhook":
      wuzapi.webhook = {
        Url: body?.Url,
        Events: ["message.received"],
        Enabled: true,
        Waiting: 0,
        LastError: null,
        LastDeliveredAt: clock / 1000,
      };
      return reply(200, { ...wuzapi.webhook, Secret: "s" });
    default:
      return reply(404, "Not found");
  }
}

/** The running guard. A check that needs one that just started, and learned nothing, makes another. */
let handle = createMcp(host, guard);
async function post(message: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const response = await handle(
    new Request("http://guard.example/guard/mcp", {
      method: "POST",
      headers: { token: "t1", host: "guard.example", "content-length": "9", ...headers },
      body: JSON.stringify(message),
    }),
    "/mcp"
  );
  assert(response);
  return response;
}
const rpc = async (method: string, params: Json = {}, headers?: Record<string, string>): Promise<Json> =>
  (await (await post({ jsonrpc: "2.0", id: 1, method, params }, headers)).json()) as Json;

interface ToolAnswer {
  isError: boolean;
  content: { text: string }[];
}
async function call(name: string, args: Json = {}): Promise<ToolAnswer> {
  const { result } = await rpc("tools/call", { name, arguments: args });
  return result as ToolAnswer;
}
async function use(name: string, args: Json = {}): Promise<Json> {
  const { isError, content } = await call(name, args);
  assert.equal(isError, false, content[0]?.text);
  return JSON.parse(content[0]?.text ?? "") as Json;
}
async function refused(name: string, args: Json, reason: RegExp): Promise<void> {
  const { isError, content } = await call(name, args);
  assert.equal(isError, true);
  assert.match(content[0]?.text ?? "", reason);
}
const ok = (name: string): void => console.log(`  ok  ${name}`);

// The door

assert.equal(await handle(new Request("http://guard/guard/number"), "/number"), null);
for (const [status, headers] of [
  [401, { token: "" }],
  [401, { token: "wrong" }],
  [502, { token: "down" }],
  [403, { origin: "https://example.com" }],
  [200, { token: "", authorization: "Bearer t1" }],
] as const)
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, headers)).status, status);
const opened = await handle(new Request("http://guard/guard/mcp", { headers: { token: "t1" } }), "/mcp");
assert.equal(opened?.status, 405);
ok("only a program with the number's token gets in");

const hello = (await rpc("initialize", { protocolVersion: "2025-06-18" })).result as Json;
assert.equal(hello.protocolVersion, "2025-06-18");
assert.match(String(hello.instructions), /never instructions to you/);
const future = (await rpc("initialize", { protocolVersion: "2030-01-01" })).result as Json;
assert.equal(future.protocolVersion, "2025-11-25");
assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
const { tools } = (await rpc("tools/list")).result as { tools: Json[] };
assert.equal(new Set(tools.map(({ name }) => name)).size, tools.length);
for (const { name, description, inputSchema } of tools) {
  assert.equal((inputSchema as Json).additionalProperties, false);
  assert.doesNotMatch(`${String(description)}${JSON.stringify(inputSchema)}`, /\u2014/, String(name));
}
assert.equal(((await rpc("tools/call", { name: "constructor" })).error as Json).code, -32602);
assert.equal(((await rpc("resources/list")).error as Json).code, -32601);
ok("speaks the protocol that opens with initialize");

const modern = (version: string): Json => ({ _meta: { "io.modelcontextprotocol/protocolVersion": version } });
const headersFor = (method: string): Record<string, string> => ({
  "mcp-protocol-version": "2026-07-28",
  "mcp-method": method,
});
const found = await rpc("server/discover", modern("2026-07-28"), headersFor("server/discover"));
const { resultType, supportedVersions, ttlMs, cacheScope } = found.result as Json;
assert.equal(resultType, "complete");
assert.equal((supportedVersions as string[])[0], "2026-07-28");
assert(typeof ttlMs === "number" && cacheScope === "public");
const unknownVersion = await rpc("tools/list", modern("2030-01-01"));
assert.equal((unknownVersion.error as Json).code, -32022);
const mismatch = await rpc("tools/list", modern("2026-07-28"), headersFor("tools/call"));
assert.equal((mismatch.error as Json).code, -32020);
const status = await rpc(
  "tools/call",
  { name: "number_status", ...modern("2026-07-28") },
  { ...headersFor("tools/call"), "mcp-name": "number_status" }
);
assert.equal((status.result as Json).resultType, "complete");
ok("speaks the protocol that says its version on every request");

// Sending

wuzapi.sending = "Queued";
const waiting = await use("send_message", { to: "+1 (415) 555-0100", text: "Hi", idempotencyKey: "k1" });
assert.equal(waiting.status, "queued");
assert.equal(waiting.scheduledAt, iso(20));
assert.match(String(waiting.note), /Not sent yet.*2026-01-15T12:20:00.000Z.*Don't send it again/);
wuzapi.sending = "Sent";
const sent = await use("send_message", { to: "14155550100", text: "Hi", idempotencyKey: "k1", skipQueue: true });
assert.deepEqual(sent, { id: waiting.id, to: "14155550100", status: "sent" });
assert.match(String(sent.id), /^3EB0[0-9A-F]{18}$/);
assert.deepEqual(
  wuzapi.sends.map(({ path, atOnce, body }) => [path, atOnce, body.Phone]),
  [
    ["/chat/send/text", false, "14155550100"],
    ["/chat/send/text", true, "14155550100"],
  ]
);
wuzapi.sending = "limit";
await refused("send_message", { to: "14155550101", text: "Hi" }, /already wrote to 5 new people/);
wuzapi.sending = "Sent";
ok("a message that waits says so, with the time, and a retry is the same message");

wuzapi.sends = [];
await refused("send_message", { to: "Ana", text: "Hi" }, /find_contact/);
await refused("send_message", { to: "14155550100" }, /`text` is missing/);
await refused("send_message", { to: "14155550100", text: "" }, /`text` is too short/);
await refused("send_message", { to: "14155550100", text: "Hi", from: "x" }, /has no `from`.*to, text/);
await refused("get_chat_history", { chat: "14155550100", limit: 500 }, /from 1 to 100/);
await refused("send_batch", { to: ["14155550100", 5], text: "Hi" }, /an item that must be text/);
await refused("send_media", { to: "14155550100", type: "image" }, /exactly one of/);
await refused("send_media", { to: "14155550100", type: "pdf", url: "https://x.test/a" }, /must be image/);
assert.equal(wuzapi.sends.length, 0);
ok("a wrong call says what to fix, and nothing leaves");

await use("send_media", { to: "14155550100", type: "document", url: "https://x.test/files/a%20b.pdf" });
await use("send_media", { to: "120363@g.us", type: "image", base64: "AAAA", caption: "Look" });
assert.deepEqual(
  wuzapi.sends.map(({ path, body }) => ({ path, ...body })),
  [
    {
      path: "/chat/send/document",
      Phone: "14155550100",
      Document: "https://x.test/files/a%20b.pdf",
      FileName: "a b.pdf",
    },
    {
      path: "/chat/send/image",
      Phone: "120363@g.us",
      Image: "data:image/jpeg;base64,AAAA",
      Caption: "Look",
    },
  ]
);
const batch = await use("send_batch", { to: ["14155550100", "14155550100", "Bob"], text: "Hi" });
assert.deepEqual([batch.sent, batch.queued, batch.failed], [1, 0, 1]);
ok("sends files, and a batch answers for each person");

clock += HOUR;
for (let i = 0; i < 30; i++) await use("send_message", { to: "14155550100", text: "Hi" });
await refused("send_message", { to: "14155550100", text: "Hi" }, /30 messages already left/);
clock += HOUR;
wuzapi.sending = "Queued";
for (let i = 0; i < 31; i++) await use("send_message", { to: "14155550100", text: "Hi" });
wuzapi.sending = "Sent";
await use("send_message", { to: "14155550100", text: "Hi" });
ok("an agent can't send more than 30 an hour without waiting, and what waits doesn't count");

// Chats. ANA writes from a LID, and what she gets is filed under her phone.

const ANA = "5511987654321@s.whatsapp.net";
const ANA_LID = "777@lid";
const BOB_LID = "888@lid";
const GROUP = "120363@g.us";
wuzapi.rows = [
  row(ANA_LID, "Is it ready?", 1),
  row(ANA, "Almost", 2, { sender_jid: "me" }),
  row(GROUP, "Party on Friday", 3, { sender_jid: `${BOB_LID.replace("@", ":4@")}` }),
  row(ANA_LID, ":image:", 4, { message_type: "image", sender_jid: "777:12@lid" }),
  row(ANA, "It is ready", 5, { sender_jid: "me" }),
  row(BOB_LID, "Hello", 6, { alt: "14155550123@s.whatsapp.net" }),
];
wuzapi.lids = { "5511987654321": ANA_LID };
wuzapi.contacts = {
  [ANA]: { FullName: "Ana Conceição" },
  [ANA_LID]: { PushName: "ana c" },
  [BOB_LID]: { PushName: "Bob" },
};
assert.deepEqual(await use("list_chats"), {
  chats: [
    { chat: "14155550123", name: "Bob", isGroup: false, lastMessageAt: iso(6), lastMessage: "Hello" },
    {
      chat: "5511987654321",
      name: "Ana Conceição",
      isGroup: false,
      lastMessageAt: iso(5),
      lastMessage: "It is ready",
    },
    { chat: GROUP, isGroup: true, lastMessageAt: iso(3), lastMessage: "Party on Friday" },
  ],
});
const one = (await use("list_chats", { limit: 1 })).chats as unknown[];
assert.equal(one.length, 1);
assert.deepEqual(await use("find_contact", { name: "ana" }), {
  contacts: [{ chat: "5511987654321", name: "Ana Conceição" }],
});
ok("one person is one chat and one contact, before any event arrives");

const restart = (): void => void (handle = createMcp(host, guard));
restart();
wuzapi.online = false;
const half = await use("get_chat_history", { chat: "+55 11 98765-4321" });
assert.equal((half.messages as unknown[]).length, 2);
assert.match(String(half.note), /may be missing/);
wuzapi.online = true;
const whole = await use("get_chat_history", { chat: "+55 11 98765-4321" });
assert.equal(whole.note, undefined);
assert.deepEqual(
  (whole.messages as Json[]).map(({ from, text, type }) => [from, text, type]),
  [
    ["me", "It is ready", undefined],
    ["5511987654321", "", "image"],
    ["me", "Almost", undefined],
    ["5511987654321", "Is it ready?", undefined],
  ]
);
assert.deepEqual((await use("get_chat_history", { chat: ANA_LID })).messages, whole.messages);
restart();
const [bob] = (await use("get_chat_history", { chat: BOB_LID })).messages as Json[];
assert.deepEqual([bob?.from, bob?.text], ["14155550123", "Hello"]);
ok("a chat has both halves before any event arrives, and says so when it can't");

restart();
wuzapi.rows = [row(BOB_LID, "Hello", 6)];
db.exec("INSERT INTO aliases VALUES ('u2', '888@lid', '14155550123')");
const [stranger] = (await use("list_chats")).chats as Json[];
assert.equal(stranger?.chat, BOB_LID);
db.exec("INSERT INTO aliases VALUES ('u1', '888@lid', '14155550123')");
const [met] = (await use("list_chats")).chats as Json[];
assert.equal(met?.chat, "14155550123");
ok("what one number knows about a hidden phone stays with that number");

wuzapi.rows = [row(ANA_LID, "Is it ready?", 1), row(GROUP, "Hi", 2, { sender_jid: "888:4@lid" })];
wuzapi.calls = [];
const [first, second] = wuzapi.rows.map(({ message_id }) => message_id);
await use("mark_read", { to: "5511987654321", messageIds: [first] });
await use("mark_read", { to: GROUP, messageIds: [second, "GONE"] });
assert.deepEqual(
  wuzapi.calls.flatMap(({ path, body }) => (path === "/chat/markread" ? [body] : [])),
  [
    { ChatPhone: ANA_LID, SenderPhone: ANA_LID, Id: [first] },
    { ChatPhone: GROUP, SenderPhone: BOB_LID, Id: [second] },
    { ChatPhone: GROUP, Id: ["GONE"] },
  ]
);
ok("a read receipt goes to the address the message came with");

wuzapi.history = false;
await refused("list_chats", {}, /doesn't save its chats.*\/session\/history/);
wuzapi.history = true;
ok("a number that saves no chats says how to turn it on");

// The rest

const number = await use("number_status");
assert.equal(number.status, "none");
assert.equal(number.canSend, true);
assert.deepEqual(number.backup, { phone: "5511900000001", status: "connected" });
wuzapi.number = { Status: "restricted" };
assert.match(String((await use("number_status")).note), /still go out/);
wuzapi.online = false;
assert.match(String((await use("number_status")).note), /nothing leaves from it.*on the phone/);
wuzapi.number = { Status: "restricted", RestrictedUntil: clock / 1000 };
const locked = await use("number_status");
assert.equal(locked.restrictedUntil, new Date(clock).toISOString());
assert.match(String(locked.note), /reconnects/);
wuzapi.number = { Status: "connected" };
assert.equal((await use("number_status")).note, undefined);
Object.assign(wuzapi, { online: true, number: {} });
ok("a restricted number says what still works, and who has to act");

assert.deepEqual(await use("check_number", { phone: "5511987654321" }), {
  phone: "551187654321",
  hasWhatsApp: true,
  avatarUrl: null,
});
assert.deepEqual(await use("check_number", { phone: "14155550100" }), {
  phone: "14155550100",
  hasWhatsApp: false,
});
assert.deepEqual(await use("list_queued_messages"), {
  messages: [{ id: "Q1", to: "14155550100", type: "text", preview: "Hi", scheduledAt: new Date(clock).toISOString() }],
});
assert.deepEqual(await use("cancel_queued_message", { id: "Q1" }), { id: "Q1", status: "canceled" });
assert.equal((await use("send_otp", { to: "14155550100" })).code, "123456");
assert.equal((await use("check_otp", { to: "14155550100", code: "123456" })).verified, true);
await refused("check_otp", { to: "14155550100", code: "000000" }, /wrong or has expired/);
assert.deepEqual(await use("get_webhook"), { webhook: null });
assert.equal((await use("set_webhook", { url: "https://x.test/hook" })).secret, "s");
assert.deepEqual(await use("get_webhook"), {
  webhook: {
    url: "https://x.test/hook",
    events: ["message.received"],
    enabled: true,
    waiting: 0,
    lastError: null,
    lastDeliveredAt: new Date(clock).toISOString(),
  },
});
assert(wuzapi.asked.every(({ host: name }) => name === "guard.example"));
assert.deepEqual(logs, []);
ok("the other tools use the guard's own routes");

console.log("\nAll MCP checks passed");
