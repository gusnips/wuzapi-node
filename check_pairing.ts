/**
 * Runnable check for linking a phone: a fake wuzapi that behaves like the real one around a
 * session, with or without a guard in front, and a clock the test moves by hand. It ends with how
 * the client reads the guard's answers.
 * Run with: bun check_pairing.ts
 */
import assert from "node:assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { guardRefusal, Pairing, PairingError, WuzapiClient, WuzapiError } from "./src/index.js";

/** One number in wuzapi. `session` is the socket, `phone` is set once someone scans. */
const number = {
  /** What a guard in front of wuzapi says about the number. Null when there is no guard. */
  guard: null as Record<string, unknown> | null,
  /** Answers 500 to the status, as a server in trouble does. */
  broken: false,
  session: "closed" as "closed" | "open" | "closing",
  phone: "",
  qr: "",
  refuseCode: 0,
  calls: [] as string[],
  bodies: [] as unknown[],
};
const reset = (): void => {
  Object.assign(number, {
    guard: null,
    broken: false,
    session: "closed",
    phone: "",
    qr: "",
    refuseCode: 0,
    calls: [],
    bodies: [],
  });
};
const count = (path: string): number => number.calls.filter((call) => call === path).length;

const server = createServer(async (req, res) => {
  const raw = Buffer.concat(await req.toArray()).toString();
  const path = req.url ?? "";
  number.calls.push(req.method === "PATCH" ? `PATCH ${path}` : path);
  if (raw) number.bodies.push(JSON.parse(raw));
  const reply = (code: number, data: unknown): void => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(code < 400 ? { code, data, success: true } : { code, error: data, success: false }));
  };
  if (path === "/guard/number" && number.guard) {
    if (req.method === "PATCH") Object.assign(number.guard, JSON.parse(raw));
    return number.broken ? reply(502, "The guard can't reach wuzapi") : reply(200, number.guard);
  }
  if (path === "/chat/send/text") {
    const Details = number.guard ? "Queued" : "Sent";
    return reply(200, { Details, Id: "M1", Timestamp: 1_767_225_600 });
  }
  if (path === "/guard/codes" && number.guard) {
    const data = { Code: "code_just_sent", RetryAfter: 40 };
    res.writeHead(409, { "content-type": "application/json", "retry-after": "40" });
    return void res.end(JSON.stringify({ code: 409, error: "Wait.", data, success: false }));
  }
  // wuzapi serves files on every address it doesn't know.
  if (path.startsWith("/guard/")) return void res.writeHead(404).end("404 page not found\n");
  const open = number.session === "open";
  if (path === "/session/status")
    return reply(200, {
      connected: open,
      loggedIn: open && number.phone !== "",
      jid: number.phone && `${number.phone}:7@s.whatsapp.net`,
    });
  if (path === "/session/connect") {
    if (open) return reply(409, "already connected");
    if (number.session === "closing")
      return reply(409, "session is active; disconnect and wait for shutdown first");
    number.session = "open";
    // The guard takes a connection on purpose as the end of a restriction.
    if (number.guard?.Status === "restricted") number.guard.Status = "disconnected";
    return reply(200, { details: "Connected!" });
  }
  if (path === "/session/disconnect") return reply(200, { Details: "Disconnected" });
  if (path === "/session/logout") {
    if (!open) return reply(500, "no session");
    Object.assign(number, { session: "closed", phone: "", qr: "" });
    return reply(200, { Details: "Logged out" });
  }
  if (path === "/session/qr")
    return open ? reply(200, { QRCode: number.qr }) : reply(500, "no session");
  if (path === "/session/pairphone")
    return number.refuseCode ? reply(number.refuseCode, "bad-request") : reply(200, { LinkingCode: "ABCD-1234" });
  return reply(404, "not found");
});

let clock = 1_000_000;
const pass = (seconds: number): void => void (clock += seconds * 1000);

async function main(): Promise<void> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new WuzapiClient({ apiUrl, token: "t1" });
  const start = (): Pairing => {
    reset();
    return new Pairing(client, { events: ["Message"], now: () => clock });
  };
  const ok = (name: string): void => console.log(`  ok  ${name}`);
  const refused = (reason: string) => (error: unknown) =>
    error instanceof PairingError && error.reason === reason;

  let pairing = start();
  assert.deepEqual(await pairing.read(), { state: "pairing", secondsLeft: 160 });
  assert.deepEqual(number.bodies, [{ Subscribe: ["Message"], Immediate: true }]);
  number.qr = "data:first";
  pass(3);
  assert.deepEqual(await pairing.read(), { state: "pairing", qrCode: "data:first", secondsLeft: 157 });
  number.qr = "data:second";
  pass(57);
  assert.deepEqual(await pairing.read(), { state: "pairing", qrCode: "data:second", secondsLeft: 100 });
  assert.equal(count("/session/connect"), 1);
  ok("opens one session, then follows its code");

  number.session = "closed";
  number.qr = "";
  pass(3);
  assert.deepEqual(await pairing.read(), { state: "pairing", secondsLeft: 97 });
  assert.equal(count("/session/connect"), 1);
  Object.assign(number, { session: "open", phone: "5511900000000" });
  assert.deepEqual(await pairing.read(), { state: "connected", phone: "5511900000000" });
  ok("the drop right after a scan is not the end, and nothing opens over it");

  pairing = start();
  await pairing.read();
  number.session = "closed";
  pass(20);
  assert.deepEqual(await pairing.read(), { state: "pairing", secondsLeft: 160 });
  assert.equal(count("/session/connect"), 2);
  ok("a session that really ended gives way to a new one");

  pairing = start();
  await Promise.all([pairing.read(), pairing.read(), pairing.read()]);
  assert.equal(count("/session/connect"), 1);
  ok("two open tabs share one session");

  pairing = start();
  Object.assign(number, { session: "open", qr: "data:x" });
  assert.deepEqual(await pairing.read(), { state: "pairing", qrCode: "data:x", secondsLeft: 160 });
  assert.equal(count("/session/connect"), 0);
  ok("joins a session somebody else opened");

  pairing = start();
  number.session = "closing";
  await pairing.read();
  assert.equal(count("/session/disconnect"), 1);
  number.session = "closed";
  pass(3);
  await pairing.read();
  assert.equal(number.session, "open");
  ok("ends an old session that holds the number, then opens a new one");

  pairing = start();
  number.session = "closing";
  for (let i = 0; i < 3; i++) await pairing.read();
  await assert.rejects(pairing.read(), refused("stuck"));
  ok("says so when the old session never lets go");

  pairing = start();
  await pairing.read();
  await assert.rejects(pairing.code("5511911111111"), refused("not-ready"));
  await assert.rejects(pairing.code("11 9111"), refused("phone"));
  assert.equal(count("/session/pairphone"), 0);
  number.qr = "data:x";
  assert.deepEqual(await pairing.code("+55 (11) 91111-1111"), { linkingCode: "ABCD-1234" });
  assert.deepEqual(number.bodies.at(-1), { Phone: "5511911111111" });
  await assert.rejects(
    pairing.code("5511911111111"),
    (error: unknown) => refused("wait")(error) && (error as PairingError).retryAfter === 60
  );
  pass(60);
  number.refuseCode = 400;
  await assert.rejects(pairing.code("5511911111111"));
  pass(120);
  await assert.rejects(pairing.code("5511911111111"));
  pass(180);
  await assert.rejects(pairing.code("5511911111111"), refused("wait"));
  assert.equal(count("/session/pairphone"), 3);
  pass(30 * 60);
  number.refuseCode = 0;
  await pairing.code("5511911111111");
  ok("linking codes wait for the QR code and stop at three in half an hour");

  pairing = start();
  const asked = (body: unknown): Promise<unknown> => pairing.handle(body);
  assert.deepEqual(await asked({ action: "status" }), { number: { status: "none", phone: null } });
  assert.deepEqual(await asked({ action: "pair" }), {
    pairing: { state: "pairing", secondsLeft: 160 },
  });
  assert.deepEqual(await asked({ action: "code", phone: "123" }), { problem: "phone" });
  assert.deepEqual(await asked({ action: "code", phone: "5511911111111" }), { problem: "busy" });
  number.qr = "data:x";
  assert.deepEqual(await asked({ action: "code", phone: "5511911111111" }), {
    linkingCode: "ABCD-1234",
  });
  assert.deepEqual(await asked({ action: "code", phone: "5511911111111" }), {
    problem: "wait",
    retryAfter: 60,
  });
  number.phone = "5511900000000";
  assert.deepEqual(await asked({ action: "status" }), {
    number: { status: "connected", phone: "5511900000000" },
  });
  assert.deepEqual(await asked({ action: "unlink" }), { number: { status: "none", phone: null } });
  await assert.rejects(asked({ action: "drop" }), TypeError);
  await assert.rejects(asked(null), TypeError);
  ok("answers a pairing screen, and a refusal comes back as a reason");

  const linkedTo = "5511900000000";
  pairing = start();
  Object.assign(number, { qr: "data:x" });
  assert.deepEqual(await asked({ action: "unlink" }), { number: { status: "none", phone: null } });
  pass(3);
  assert.deepEqual(await asked({ action: "pair" }), {
    pairing: { state: "pairing", qrCode: "data:x", secondsLeft: 157 },
  });
  assert.equal(count("/session/connect"), 1);
  ok("a number whose phone already removed the link can take another phone");

  pairing = start();
  number.phone = linkedTo;
  assert.deepEqual(await asked({ action: "unlink" }), { number: { status: "none", phone: null } });
  assert.equal(count("/session/logout"), 2);
  assert.equal(number.phone, "");
  pairing = start();
  const slow = setInterval(() => pass(6), 500);
  assert.deepEqual(await asked({ action: "unlink" }), { problem: "unavailable" });
  clearInterval(slow);
  ok("a stopped session is opened to log the phone out, and one that can't be is not called unlinked");

  /** The guard's side of the number, before anybody pairs. */
  const guarded = (Status: string, Phone: string | null = null): void => {
    pairing = start();
    number.guard = { Status, Phone, Backup: null };
  };
  guarded("restricted", linkedTo);
  const stopped = { number: { status: "restricted", phone: linkedTo } };
  assert.deepEqual(await asked({ action: "status" }), stopped);
  assert.deepEqual(await asked({ action: "pair" }), { problem: "restricted" });
  assert.deepEqual(await asked({ action: "pair", recovered: "yes" }), { problem: "restricted" });
  assert.equal(count("/session/connect"), 0);
  const opened = { pairing: { state: "pairing", secondsLeft: 160 } };
  assert.deepEqual(await asked({ action: "pair", recovered: true }), opened);
  Object.assign(number, { session: "closed", guard: { Status: "restricted", Phone: linkedTo } });
  pass(20);
  assert.deepEqual(await asked({ action: "pair", recovered: true }), { problem: "restricted" });
  assert.equal(count("/session/connect"), 1);
  assert.deepEqual(await asked({ action: "pair", recovered: true }), opened);
  ok("a restricted number links again only after its owner says it works, each time");

  guarded("restricted", linkedTo);
  Object.assign(number, { session: "open", phone: linkedTo });
  assert.deepEqual(await asked({ action: "status" }), {
    number: { status: "connected", phone: linkedTo },
  });
  Object.assign(number, { session: "closed" });
  Object.assign(number.guard ?? {}, { RestrictedUntil: 1_767_225_600 });
  assert.deepEqual(await asked({ action: "status" }), {
    number: { status: "disconnected", phone: linkedTo },
  });
  assert.deepEqual(await asked({ action: "pair" }), opened);
  ok("a number that only may not write first is still linked, and needs no check");

  guarded("restricted", linkedTo);
  assert.deepEqual(await asked({ action: "pair", age: "weeks" }), opened);
  assert.equal(number.guard?.Age, "weeks");
  ok("another phone can take the place of a restricted one");

  guarded("none");
  await asked({ action: "pair", age: "established" });
  number.qr = "data:x";
  await asked({ action: "pair", age: "established" });
  assert.equal(number.guard?.Age, "established");
  assert.equal(count("PATCH /guard/number"), 1);
  await asked({ action: "pair", age: "new" });
  assert.equal(number.guard?.Age, "new");
  await asked({ action: "pair", age: "ancient" });
  await asked({ action: "pair" });
  assert.equal(count("PATCH /guard/number"), 2);
  ok("the guard hears the phone's age once, before the scan");

  guarded("none");
  Object.assign(number.guard ?? {}, { CanSend: true, Backup: { Phone: "5511955555555", Status: "connected" } });
  assert.deepEqual(await asked({ action: "status" }), { number: { status: "none", phone: null } });
  assert.deepEqual(await asked({ action: "pair", age: "new" }), opened);
  Object.assign(number, { phone: linkedTo });
  assert.deepEqual(await asked({ action: "pair", age: "new" }), {
    pairing: { state: "connected", phone: linkedTo },
  });
  number.guard = { Status: "connected", Phone: linkedTo };
  assert.deepEqual(await asked({ action: "status" }), {
    number: { status: "connected", phone: linkedTo },
  });
  number.broken = true;
  assert.deepEqual(await asked({ action: "status" }), { problem: "unavailable" });
  ok("a number that only has a backup reads as none, and linking its own phone is all it takes");

  pairing = start();
  assert.deepEqual(await asked({ action: "pair", age: "new", recovered: true }), opened);
  assert.deepEqual(await asked({ action: "status" }), { number: { status: "none", phone: null } });
  ok("without a guard the same screen works, and nobody asks about restrictions");

  const hello = { Phone: "5511911111111", Body: "Hi" };
  assert.equal((await client.chat.sendText(hello)).queued, false);
  number.guard = {};
  assert.equal((await client.chat.sendText(hello)).queued, true);
  const refusal = await client.guard.sendCode({ Phone: "5511911111111" }).catch((error) => error);
  assert(refusal instanceof WuzapiError);
  assert.deepEqual(guardRefusal(refusal), { Code: "code_just_sent", RetryAfter: 40 });
  assert.equal(guardRefusal(new WuzapiError(0, "Network error")), null);
  ok("a send says whether it waits, and a refusal says why and for how long");

  console.log("\nAll pairing checks passed");
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => server.close());
