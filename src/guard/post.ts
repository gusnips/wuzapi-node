/**
 * One POST to an address an app gave us. The guard often runs beside things that
 * trust their own network, so an app must not be able to aim it at them.
 *
 * The name is looked up once, every address behind it is checked, and the request
 * goes to one of those addresses. Handing the name to `fetch` after the check would
 * look it up again, and the second answer can be a different one.
 */
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import type { RequestOptions } from "node:https";

export const TIMEOUT_MS = 10_000;

export interface Network {
  /** Also allow this machine and its private network. */
  allowPrivate: boolean;
  /** For tests: what DNS answers. */
  resolve?: (host: string) => Promise<string[]>;
}

/** The guard may not post there. The message is for whoever registered the address. */
export class BadAddress extends Error {}

const familyOf = (address: string): "ipv4" | "ipv6" => (isIP(address) === 6 ? "ipv6" : "ipv4");

function blocks(...ranges: string[]): BlockList {
  const found = new BlockList();
  for (const range of ranges) {
    const [network = "", prefix] = range.split("/");
    found.addSubnet(network, Number(prefix), familyOf(network));
  }
  return found;
}

/** This machine, home and office networks, and the range VPNs and carriers share. */
const PRIVATE = blocks(
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "::1/128",
  "fc00::/7"
);
/** Never a webhook, whatever the operator allows. `169.254.169.254` hands out cloud credentials. */
const NEVER = blocks(
  "0.0.0.0/8",
  "169.254.0.0/16",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20"
);
/** Every public IPv6 address is in here. The forms that hide an IPv4 address inside are not. */
const PUBLIC_IPV6 = blocks("2000::/3");

export function reach(address: string): "public" | "private" | "never" {
  if (!isIP(address) || address.includes("%")) return "never";
  const family = familyOf(address);
  if (NEVER.check(address, family)) return "never";
  if (PRIVATE.check(address, family)) return "private";
  return family === "ipv4" || PUBLIC_IPV6.check(address, family) ? "public" : "never";
}

interface Target {
  url: URL;
  /** The name or the address in it, without the brackets of an IPv6 one. */
  host: string;
  addresses: string[];
}

/** Every address behind a webhook's address, or `BadAddress` with what is wrong with it. */
export async function findTarget(raw: string, network: Network): Promise<Target> {
  if (!URL.canParse(raw) || !/^https?:$/.test(new URL(raw).protocol))
    throw new BadAddress("Url must be a full address, like https://example.com/whatsapp.");
  const url = new URL(raw);
  if (url.username || url.password)
    throw new BadAddress(
      "Take the user and password out of Url. Check the x-guard-signature header to know who is calling."
    );

  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const find =
    network.resolve ??
    (async (name): Promise<string[]> =>
      (await lookup(name, { all: true })).map(({ address }) => address));
  const addresses = isIP(host) ? [host] : await find(host).catch(() => []);
  if (addresses.length === 0)
    throw new BadAddress(`The guard can't find ${host}. Check that the address is right.`);

  // One private address among public ones is enough to refuse, because the request could go there.
  const reaches = new Set(addresses.map(reach));
  if (reaches.has("never")) throw new BadAddress(`The guard doesn't send webhooks to ${host}.`);
  if (reaches.has("private") && !network.allowPrivate)
    throw new BadAddress(
      `${host} is on a private network. If the app runs there, start the guard with --allow-private-webhooks.`
    );
  if (url.protocol === "http:" && reaches.has("public"))
    throw new BadAddress(
      "Url must start with https://. Over http, anyone on the way could read your messages."
    );
  // A machine without IPv6 fails those slowly, so IPv4 goes first.
  return { url, host, addresses: addresses.sort((a, b) => isIP(a) - isIP(b)) };
}

export interface Reply {
  /** Null when no answer came. */
  status: number | null;
  retryAfter: string | null;
  error: string | null;
}

/** Nothing was sent, so the next address is a first try and not a repeat. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL"]);
const codeOf = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

function dial(
  { url, host }: Target,
  address: string,
  headers: Record<string, string>,
  body: Buffer,
  signal: AbortSignal
): Promise<Reply> {
  const secure = url.protocol === "https:";
  const options: RequestOptions = {
    host: address,
    port: url.port || (secure ? 443 : 80),
    path: `${url.pathname}${url.search}`,
    method: "POST",
    headers: { ...headers, host: url.host, "content-length": body.byteLength },
    // The certificate must belong to the name the app registered, not to the address behind it.
    ...(secure && !isIP(host) && { servername: host }),
    // A connection of its own: a reused one that was already closed would send the event twice.
    agent: false,
    signal,
  };
  return new Promise((resolve, reject) => {
    const request = (secure ? httpsRequest : httpRequest)(options, (response) => {
      const status = response.statusCode ?? 0;
      const ok = status >= 200 && status < 300;
      resolve({
        status,
        retryAfter: response.headers["retry-after"] ?? null,
        error: ok ? null : `The app answered ${status}`,
      });
      // The status says it all, so the body is never read.
      response.on("error", () => {});
      response.destroy();
    });
    request.on("error", reject);
    request.end(body);
  });
}

/** Posts once. It never throws, and a redirect is an answer like any other: nobody checked where it leads. */
export async function post(
  url: string,
  headers: Record<string, string>,
  body: string,
  network: Network
): Promise<Reply> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const failed = (error: string): Reply => ({ status: null, retryAfter: null, error });
  // DNS has no deadline of its own.
  const late = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  late.catch(() => {});
  try {
    const target = await Promise.race([findTarget(url, network), late]);
    let refused: unknown;
    for (const address of target.addresses) {
      try {
        return await dial(target, address, headers, Buffer.from(body), signal);
      } catch (error) {
        if (!NEVER_CONNECTED.has(String(codeOf(error)))) throw error;
        refused = error;
      }
    }
    throw refused;
  } catch (error) {
    if (error instanceof BadAddress) return failed(error.message);
    if (signal.aborted) return failed(`No answer in ${TIMEOUT_MS / 1000} seconds`);
    const code = codeOf(error);
    return failed(code === "ECONNREFUSED" ? "Nothing is running at that address" : String(error));
  }
}
