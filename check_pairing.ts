/**
 * Runnable check for linking a phone: a fake wuzapi that behaves like the real one around a
 * session, and a clock the test moves by hand.
 * Run with: bun check_pairing.ts
 */
import assert from "node:assert";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Pairing, PairingError, WuzapiClient } from "./src/index.js";

/** One number in wuzapi. `session` is the socket, `phone` is set once someone scans. */
const number = {
  session: "closed" as "closed" | "open" | "closing",
  phone: "",
  qr: "",
  refuseCode: 0,
  calls: [] as string[],
  bodies: [] as unknown[],
};
const reset = (): void => {
  Object.assign(number, { session: "closed", phone: "", qr: "", refuseCode: 0, calls: [], bodies: [] });
};
const count = (path: string): number => number.calls.filter((call) => call === path).length;

const server = createServer(async (req, res) => {
  const raw = Buffer.concat(await req.toArray()).toString();
  const path = req.url ?? "";
  number.calls.push(path);
  if (raw) number.bodies.push(JSON.parse(raw));
  const reply = (code: number, data: unknown): void => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(code < 400 ? { code, data, success: true } : { code, error: data, success: false }));
  };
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
  assert.deepEqual(await asked({ action: "unlink" }), { problem: "unavailable" });
  await assert.rejects(asked({ action: "drop" }), TypeError);
  await assert.rejects(asked(null), TypeError);
  ok("answers a pairing screen, and a refusal comes back as a reason");

  console.log("\nAll pairing checks passed");
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => server.close());
