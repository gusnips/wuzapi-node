/**
 * The whole guard with every module wired in, over a fake wuzapi. Each module has its own
 * check: this one is about what only shows up when they share one database and one door.
 * Run: `bun check_together.ts`
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createGuard } from "./src/guard/index.js";
import { verifyWebhook } from "./src/verify-webhook.js";

type Json = Record<string, unknown>;

const read = async (request: IncomingMessage): Promise<string> =>
  Buffer.concat(await request.toArray()).toString();
const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

// u1 has a phone, u2 never linked one and sends through u1.
const USERS: Record<string, { id: string; jid: string; up: boolean }> = {
  t1: { id: "u1", jid: "5511900000000:1@s.whatsapp.net", up: true },
  t2: { id: "u2", jid: "", up: false },
};
const sends: { token: string; body: Json }[] = [];
const wuzapi = createServer((request, response) => {
  void read(request).then((raw) => {
    const { pathname } = new URL(request.url ?? "/", "http://wuzapi");
    const reply = (code: number, data: unknown): void => {
      response.writeHead(code, { "content-type": "application/json" });
      const body = code < 400 ? { data, success: true } : { error: data, success: false };
      response.end(JSON.stringify({ code, ...body }));
    };
    if (pathname === "/admin/users")
      return reply(
        200,
        Object.entries(USERS).map(([token, { id, jid, up }]) => ({
          id,
          token,
          name: id,
          jid,
          connected: up,
          loggedIn: up,
          events: "All",
        }))
      );
    if (pathname.startsWith("/admin/users/")) return reply(200, {});
    const token = String(request.headers.token);
    const user = USERS[token];
    if (!user) return reply(401, "unauthorized");
    if (pathname === "/session/status")
      return reply(200, {
        id: user.id,
        name: user.id,
        jid: user.jid,
        connected: user.up,
        loggedIn: user.up,
        events: "All",
      });
    if (pathname.startsWith("/chat/send/")) {
      if (!user.up) return reply(500, "no session");
      const body = JSON.parse(raw) as Json;
      sends.push({ token, body });
      return reply(200, { Details: "Sent", Timestamp: 1, Id: body.Id ?? "X" });
    }
    if (pathname === "/user/check") return reply(200, { Users: [] });
    return reply(404, "nothing here");
  });
});

const posted: { signature: string; body: string }[] = [];
const app = createServer((request, response) => {
  void read(request).then((body) => {
    posted.push({ signature: String(request.headers["x-guard-signature"]), body });
    response.end("ok");
  });
});

let now = Date.now();
const told: string[] = [];
const appUrl = await listen(app);
const guard = createGuard({
  url: await listen(wuzapi),
  db: ":memory:",
  allowPrivateWebhooks: true,
  now: () => now,
  sleep: async () => {},
  log: () => {},
  onNumber: ({ type, reason }) => void told.push(`${type} ${reason ?? ""}`.trim()),
});

async function ask(
  path: string,
  { token = "t1", method = "GET", body, headers = {} }: {
    token?: string;
    method?: string;
    body?: Json;
    headers?: Record<string, string>;
  } = {}
): Promise<{ status: number; headers: Headers; data: Json; error: string }> {
  const response = await guard.fetch(
    new Request(`http://guard${path}`, {
      method,
      headers: { token, "content-type": "application/json", ...headers },
      ...(body && { body: JSON.stringify(body) }),
    })
  );
  const { data, error } = (await response.json()) as { data: Json; error: string };
  return { status: response.status, headers: response.headers, data, error };
}
const event = (type: string, about: Json): ReturnType<typeof ask> =>
  ask(guard.eventsPath, { method: "POST", body: { type, event: about, userID: "u1" } });

/** Moves the clock, lets the guard work, and gives the app time to hear about it. */
async function pass(ms: number, times = 1): Promise<void> {
  for (let i = 0; i < times; i++) {
    now += ms;
    await guard.tick();
    await new Promise((done) => setTimeout(done, 5));
  }
}
async function heard(): Promise<{ type: string; data: Json }[]> {
  await pass(1000, 5);
  await new Promise((done) => setTimeout(done, 60));
  return posted.splice(0).map(({ body }) => JSON.parse(body) as { type: string; data: Json });
}
const rowsOf = (table: string): number =>
  Number(guard.host.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);

async function check(what: string, run: () => Promise<void>): Promise<void> {
  await run();
  console.log(`  ok  ${what}`);
}

const text = (Phone: string, Body = "Hi"): { method: string; body: Json } => ({
  method: "POST",
  body: { Phone, Body },
});

await check("a message that waited tells the app it left, signed", async () => {
  const saved = await ask("/guard/webhook", { method: "PUT", body: { Url: `${appUrl}/hook` } });
  assert.equal(saved.status, 200);
  const secret = String(saved.data.Secret);
  assert.equal((await ask("/chat/send/text", text("5511911111111"))).data.Details, "Sent");
  const waits = await ask("/chat/send/text", text("5511922222222"));
  assert.equal(waits.data.Details, "Queued");
  await pass(60_000, 27);
  await pass(1000, 5);
  const [delivery] = posted.filter(({ body }) => body.includes("message.sent"));
  assert.ok(delivery, "the app heard nothing");
  const read = await verifyWebhook({
    payload: delivery.body,
    signature: delivery.signature,
    secret,
    toleranceSeconds: 86_400,
  });
  assert.equal(read.type, "message.sent");
  assert.equal(read.type === "message.sent" && read.data.messageId, waits.data.Id);
  posted.length = 0;
});

await check("an app with no phone sends through its backup, and hears about it", async () => {
  const chosen = await ask("/guard/api/numbers/u2", {
    method: "PATCH",
    body: { backup: "u1" },
    headers: { authorization: "admin" },
  });
  assert.equal(chosen.status, 200, chosen.error);
  const number = await ask("/guard/number", { token: "t2" });
  assert.equal(number.data.Status, "none");
  assert.equal(number.data.CanSend, true);
  const code = await ask("/guard/codes", {
    token: "t2",
    method: "POST",
    body: { Phone: "14155550123", Reveal: true },
  });
  assert.equal(code.status, 200, code.error);
  assert.equal(sends.at(-1)?.token, "t1");
  const right = { Phone: "14155550123", Code: code.data.Code };
  // The code belongs to the app that asked, not to the number that sent it.
  assert.equal((await ask("/guard/codes/check", { method: "POST", body: right })).status, 422);
  const mine = await ask("/guard/codes/check", { token: "t2", method: "POST", body: right });
  assert.equal(mine.data.Valid, true);
});

await check("an app learns whose a LID is, from what its own number saw", async () => {
  const phoneOf = async (address: string, token = "t1"): Promise<unknown> => {
    const { status, data } = await ask(`/guard/phone/${address}`, { token });
    assert.equal(status, 200);
    assert.equal(data.Lid, "777@lid");
    return data.Phone;
  };
  assert.equal(await phoneOf("777@lid"), null);
  const Info = {
    ID: "L1",
    Chat: "777@lid",
    Sender: "777@lid",
    SenderAlt: "5511987654321@s.whatsapp.net",
    Timestamp: new Date(now).toISOString(),
  };
  await event("Message", { Info, Message: { conversation: "Hi" } });
  for (const address of ["777@lid", "777%40lid", "777%3A7%40lid", "777"])
    assert.equal(await phoneOf(address), "5511987654321", address);
  // u2 sends through u1, and still hears nothing of what u1 saw.
  assert.equal(await phoneOf("777@lid", "t2"), null);

  // Core knows some pairs that no event brought, in its short form.
  guard.host.db.exec("DELETE FROM webhook_lids");
  assert.equal(await phoneOf("777@lid"), "5511987654321");

  assert.equal((await ask("/guard/phone/5511987654321@s.whatsapp.net")).data.Code, "bad_request");
  assert.equal((await ask("/guard/phone/777@lid", { token: "wrong" })).status, 401);
  assert.equal((await ask("/guard/phone/777@lid", { method: "POST" })).status, 405);
});

await check("a lock is one story for the app, the operator and the codes", async () => {
  await heard();
  const ends = String(Math.floor(now / 1000) + 6 * 3600);
  await event("AccountReachoutTimelock", { is_active: true, time_enforcement_ends: ends });
  assert.deepEqual((await heard()).map(({ type }) => type), ["number.restricted"]);
  assert.equal((await ask("/guard/number")).data.RestrictedUntil, Number(ends));
  const refused = await ask("/guard/codes", { method: "POST", body: { Phone: "14155550144" } });
  assert.equal(refused.status, 503);
  assert.equal(refused.data.Code, "unavailable");
  // WhatsApp lifts it with an event that has no `is_active` at all.
  await event("AccountReachoutTimelock", { enforcement_type: "DEFAULT" });
  assert.deepEqual((await heard()).map(({ type }) => type), ["number.connected"]);
  // The way back says what it is back from.
  assert.deepEqual(told, ["restricted reachout_timelock", "up reachout_timelock"]);
  const sent = await ask("/guard/codes", { method: "POST", body: { Phone: "14155550144" } });
  assert.equal(sent.status, 200, sent.error);
});

await check("an agent sees the same number the app does", async () => {
  const response = await guard.fetch(
    new Request("http://guard/guard/mcp", {
      method: "POST",
      headers: { token: "t1", "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "number_status", arguments: {} },
      }),
    })
  );
  const { result } = (await response.json()) as { result: { isError: boolean; content: Json[] } };
  assert.equal(result.isError, false, String(result.content[0]?.text));
  assert.match(String(result.content[0]?.text), /5511900000000/);
});

await check("a route nobody has is a 404, and the panel still opens", async () => {
  assert.equal((await ask("/guard/media/NOPE")).status, 404);
  const wrong = await guard.fetch(new Request("http://guard/guard/nothing", { method: "POST" }));
  assert.equal(wrong.status, 405);
});

await check("a removed user leaves nothing behind", async () => {
  assert.equal((await ask("/guard/supabase", { method: "PUT", body: {} })).status, 200);
  await ask("/admin/users/u1", { method: "DELETE", headers: { authorization: "admin" } });
  for (const table of ["webhooks", "webhook_events", "media", "codes", "supabase_hooks"])
    assert.equal(rowsOf(table), 0, `${table} still has rows`);
});

guard.close();
for (const server of [wuzapi, app]) {
  server.closeAllConnections();
  server.close();
}
console.log("\nAll good together");
