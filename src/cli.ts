#!/usr/bin/env node
/** `npx wuzapi http://localhost:8080`: the guard and its panel, in one process. */
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { isProxy } from "./guard/policy.js";

const HELP = `Usage: npx wuzapi <wuzapi address> [options]

  npx wuzapi http://localhost:8080

Puts a guard in front of your wuzapi server. Your apps use the guard's address
instead, and messages to people who haven't written lately leave one at a time.

Options (or environment variables):
  --port <number>   Port to listen on. Default 8090. (PORT)
  --host <address>  Address to listen on. Default 127.0.0.1. (HOST)
  --db <file>       Where the queue is kept. Default ./wuzapi-guard.db (GUARD_DB)
  --events-to <url> Where WUZAPI_GLOBAL_WEBHOOK pointed before, if you used it.
                    Every event still gets there. (GUARD_EVENTS_TO)
  --proxy <url>     The proxy for numbers you add from now on, for example
                    http://user:password@host:port. Each number gets a session
                    of its own: the guard adds -session-<id> to the user. It
                    holds a password, so prefer the variable. (GUARD_PROXY)
  --allow-private-webhooks
                    Lets an app on this machine or network get its events, for
                    example at http://localhost:3000. Off, so that nobody with
                    a number's token can reach inside your network.
                    (GUARD_ALLOW_PRIVATE_WEBHOOKS=true)
  --help            Show this text.

The wuzapi address can also come from WUZAPI_URL.`;

function fail(message: string): never {
  console.error(`${message}\n\n${HELP}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const { env } = process;
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: "string", default: env.PORT ?? "8090" },
      host: { type: "string", default: env.HOST ?? "127.0.0.1" },
      db: { type: "string", default: env.GUARD_DB ?? "wuzapi-guard.db" },
      "events-to": { type: "string", default: env.GUARD_EVENTS_TO ?? "" },
      proxy: { type: "string", default: env.GUARD_PROXY ?? "" },
      "allow-private-webhooks": {
        type: "boolean",
        default: env.GUARD_ALLOW_PRIVATE_WEBHOOKS === "true",
      },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return console.log(HELP);

  const url = positionals[0] ?? env.WUZAPI_URL;
  if (!url) fail("Tell me where wuzapi is.");
  if (!/^https?:\/\//.test(url)) fail(`"${url}" is not an address. It starts with http:// or https://`);
  const eventsTo = values["events-to"];
  if (eventsTo && !/^https?:\/\//.test(eventsTo))
    fail(`"${eventsTo}" is not an address. It starts with http:// or https://`);
  const { proxy } = values;
  // Without the value: it holds a password.
  if (proxy && !isProxy(proxy))
    fail("The proxy is not an address. It starts with http:// or socks5://");
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`"${values.port}" is not a port.`);

  // Loaded here, not at the top, so an old Node gets this message instead of a stack trace.
  const { createGuard } = await import("./guard/index.js").catch((error: unknown) => {
    if (!String(error).includes("node:sqlite")) throw error;
    console.error(`The guard needs Node 22.13 or newer. This is ${process.version}.`);
    return process.exit(1);
  });
  const guard = createGuard({
    url,
    db: values.db,
    ...(eventsTo && { eventsTo }),
    ...(proxy && { proxy }),
    allowPrivateWebhooks: values["allow-private-webhooks"],
  }).start();

  const server = createServer((incoming, outgoing) => {
    const serve = async (): Promise<void> => {
      const gone = new AbortController();
      outgoing.on("close", () => gone.abort());
      const headers = new Headers();
      for (let i = 0; i < incoming.rawHeaders.length; i += 2)
        headers.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
      const method = incoming.method ?? "GET";
      const body = Buffer.concat(await incoming.toArray());
      const response = await guard.fetch(
        new Request(`http://guard${incoming.url ?? "/"}`, {
          method,
          headers,
          body: method === "GET" || method === "HEAD" ? null : body,
          signal: gone.signal,
        })
      );
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    };
    serve().catch(() => outgoing.destroy());
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    const taken = error.code === "EADDRINUSE";
    console.error(taken ? `Port ${port} is in use. Pick another one with --port.` : error.message);
    process.exit(1);
  });
  server.listen(port, values.host, () => {
    const address = server.address();
    const listening = typeof address === "object" && address ? address.port : port;
    const own = `http://${values.host === "0.0.0.0" ? "localhost" : values.host}:${listening}`;
    console.log(`The guard is running in front of ${url}

  Your apps   ${own}
  Panel       ${own}/guard/
  Replies     Start wuzapi with WUZAPI_GLOBAL_WEBHOOK=${own}${guard.eventsPath}
              That is how the guard knows who wrote to you.`);
  });

  const stop = (): void => {
    server.close(() => {
      guard.close();
      process.exit(0);
    });
    guard.stop();
    server.closeIdleConnections();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

void main();
