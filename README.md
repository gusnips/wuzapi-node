# WuzAPI Client

A comprehensive TypeScript client library for the [WuzAPI WhatsApp API](https://github.com/asternic/wuzapi). This library provides a simple and intuitive interface to interact with WhatsApp through the WuzAPI service.

It also comes with a [guard](#-guard-space-out-your-messages) that spaces out your messages, so WhatsApp is less likely to block your number.

## 🚀 Features

- 🔥 **Full TypeScript Support** - Complete type definitions for all API endpoints
- 🏗️ **Modular Architecture** - Organized by functionality (admin, session, chat, user, group, webhook)
- 🚀 **Promise-based** - Modern async/await support
- 🛡️ **Error Handling** - Comprehensive error handling with detailed error types
- 📦 **Tree Shakable** - Import only what you need
- 🔧 **Easy Configuration** - Simple setup with minimal configuration
- 📖 **Well Documented** - Extensive documentation and examples
- 📞 **Call Management** - Reject incoming calls
- 📝 **Status Updates** - Set WhatsApp status text

## 📦 Installation

```bash
bun add wuzapi
```

or with npm

```bash
npm install wuzapi
```

or with Yarn

```bash
yarn add wuzapi
```

## ⚡ Quick Start

### Basic Setup

```typescript
import WuzapiClient from "wuzapi";

const client = new WuzapiClient({
  apiUrl: "http://localhost:8080",
  token: "your-user-token",
});

// Connect to WhatsApp
await client.session.connect({
  Subscribe: ["Message", "ReadReceipt"],
  Immediate: false,
});

// Send a message
await client.chat.sendText({
  Phone: "5491155554444",
  Body: "Hello from WuzAPI! 🎉",
});
```

### Login Options

#### Option 1: QR Code (Traditional)

```typescript
// Get QR code for scanning
const qr = await client.session.getQRCode();
console.log("Scan this QR code:", qr.QRCode);
```

#### Option 2: Phone Pairing (New!)

```typescript
// Pair using phone number (generates verification code)
await client.session.pairPhone("5491155554444");
```

### Show the QR code in your app

`getQRCode()` gives you one image, and WhatsApp replaces it every 20 seconds. `Pairing` follows it for you. Put this behind a route of your own server, and call the route every 3 seconds while the screen is open:

```typescript
import { Pairing, WuzapiClient } from "wuzapi";

const client = new WuzapiClient({ apiUrl: "http://localhost:8080", token: "your-token" });
const pairing = new Pairing(client);

app.post("/whatsapp/pair", async (req, res) => res.json(await pairing.read()));
```

The first call opens the session. Every call answers with what to show now:

```typescript
{ state: "pairing", secondsLeft: 158 }                                  // no code yet, or just scanned
{ state: "pairing", qrCode: "data:image/png;base64,…", secondsLeft: 155 } // put it in an <img>
{ state: "connected", phone: "5511999998888" }                          // done
```

- Stop calling at `secondsLeft: 0` and show a button. The next call opens a new session.
- The code goes away for a few seconds after a scan, while WhatsApp logs the number in. Say "connecting", not "failed".
- Create one `Pairing` and keep it. It remembers the open session, so two open tabs share it.
- Only show this to the owner of the number. Whoever scans the code links their phone to your app.

For someone who can't scan, ask for a code to type on the phone. It works while a QR code is up:

```typescript
const { linkingCode } = await pairing.code("5511999998888");
```

WhatsApp gives out about five of these codes in 30 minutes, so `Pairing` stops at three. When it can't go on it throws a `PairingError`, and its `reason` is `"phone"`, `"not-ready"`, `"wait"` (with `retryAfter`, in seconds), `"restricted"` or `"stuck"`.

One server for many numbers? Pass the token on each call: `pairing.read({ token })`. A number with no events yet needs `new Pairing(client, { events: ["Message"] })`.

Don't want to build the screen? In React, `WhatsAppNumber` from [`@whatsapi.sh/react`](https://www.npmjs.com/package/@whatsapi.sh/react) is all of it: the number, the QR code, the typed code and changing the number. It needs one route:

```typescript
app.post("/admin/whatsapp", requireAdmin, async (req, res) => res.json(await pairing.handle(req.body)));
```

```tsx
<WhatsAppNumber request={(body) => post("/admin/whatsapp", body)} />
```

`handle` answers a refusal as `{ problem: "wait", retryAfter: 60 }` instead of throwing, so the screen can explain it. `pairing.unlink()` logs the phone out from your own code.

With the [guard](#-guard-space-out-your-messages) in front, the screen does two more things:

- It asks how long the phone has used WhatsApp, and the guard sets the daily limit by the answer.
- It shows when WhatsApp stopped the number. `Pairing` links that number again only after its owner says that WhatsApp works on the phone. In your own code, that is `pairing.read({ recovered: true })`.

Without the guard, the screen still asks about the phone, and the answer changes nothing. `askAge={false}` hides the question.

## 🚦 Guard: space out your messages

WhatsApp blocks numbers that write to many people in a short time. The guard is
a small server that sits in front of WuzAPI and spaces your messages out. It
comes with this package:

```bash
npx wuzapi http://localhost:8080
```

Then change one thing in your app: the WuzAPI address. Use
`http://localhost:8090` instead of `http://localhost:8080`. The routes and the
tokens stay the same, in any language.

The guard lowers the risk of a block. It can't remove it: WhatsApp doesn't
support this kind of connection.

### What it does with a message

| Who gets it                              | When it leaves                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------ |
| Someone who wrote in the last 24 hours   | At once                                                                        |
| A group or a channel                     | At once                                                                        |
| Anyone else                              | One person at a time, 15 to 25 minutes apart                                   |
| Someone this number never wrote to       | Same wait, and it uses one of the day's new people: 5, 10 or 20 by number age  |

Several messages to the same person within 2 minutes go together, so a text and
its photo don't get split up. All other routes go straight to WuzAPI.

**Nights.** Set quiet hours in the panel, for example from 21:00 to 8:00. Between
them only replies and `sendNow` messages go out. The rest wait for the morning
and then leave one by one. The hours follow the clock of the machine the guard
runs on, so start it with the right `TZ` (`TZ=America/Sao_Paulo`). It starts off.

The guard also asks WhatsApp how it files each phone. A Brazilian number
registered without the ninth digit gets your message whichever way you write it.

### Set it up

1. Start the guard. It prints three addresses: one for your apps, one for the
   panel and one for the replies.
2. Start WuzAPI with the third one, so the guard knows who wrote to you:

   ```bash
   WUZAPI_GLOBAL_WEBHOOK="http://localhost:8090/guard/events?key=..."
   ```

   Your own webhooks keep working. Each user must be subscribed to `Message`.
   Do you already use this variable? Start the guard with
   `--events-to <the old address>`, and every event still gets there.
3. Open the panel at `http://localhost:8090/guard/` and sign in with WuzAPI's
   admin token. You can link phones, see and cancel what waits, and change the
   rules of each number.

**Is the number already busy?** Turn the spacing off in the panel for the first
24 hours. The guard learns who writes to you, and then you turn it back on.

### What your app gets back

A message that waits gets an answer right away:

```json
{
  "code": 200,
  "data": { "Details": "Queued", "Timestamp": 1767225600, "Id": "3EB0..." },
  "success": true
}
```

`Timestamp` is when it should leave. To see what became of it, ask with the same
token:

```bash
curl -H "token: your-user-token" http://localhost:8090/guard/messages/3EB0...
```

| `Status`   | Meaning                                                                    |
| ---------- | -------------------------------------------------------------------------- |
| `queued`   | It is waiting                                                              |
| `sending`  | It is leaving right now                                                    |
| `sent`     | WhatsApp took it                                                           |
| `failed`   | It didn't leave. `Error` says why                                          |
| `unknown`  | WuzAPI stopped answering halfway. It may have arrived, so it is not resent |
| `canceled` | Someone canceled it in the panel, or another phone was linked              |

When the number has written to all the new people it can today, the answer is
`429`, with `Retry-After` in seconds.

Send your own `Id` if your app retries: the same `Id` twice is one message, for 7
days. Give each message its own: an `Id` that another message already has is
refused with `id_taken`. It also lets you ask what became of a reply. The guard
doesn't keep the replies that come without one.

In TypeScript, every send tells you whether it waits:

```typescript
const sent = await client.chat.sendText({ Phone: "5491155554444", Body: "Hi" });

if (sent.queued) console.log("It is waiting. Don't send it again.");
```

`client.guard` has the rest:

```typescript
await client.guard.number(); // can it send now? how many people did it write to today?
await client.guard.messages("queued"); // what waits, the next to leave first
await client.guard.message(sent.Id); // what became of one message
await client.guard.cancel(sent.Id); // take it out of the queue
```

It also sends and checks login codes (`sendCode`, `checkCode`), sets where the
number's events go (`setWebhook`, `getWebhook`, `deleteWebhook`), sends the
phone sign-in codes of a Supabase project (`setSupabaseHook`, `getSupabaseHook`,
`deleteSupabaseHook`) and gets the file of a message (`media`).

When the guard says no, the call throws a `WuzapiError`. `guardRefusal` reads
the reason and how many seconds to wait:

```typescript
import { guardRefusal } from "wuzapi";

try {
  await client.guard.sendCode({ Phone: "5491155554444" });
} catch (error) {
  const refusal = guardRefusal(error); // { Code: "code_just_sent", RetryAfter: 40 }
  if (!refusal) throw error;
}
```

A send that fails has a name too, next to WuzAPI's own words:

| `Code`             | Did it leave?                                             |
| ------------------ | --------------------------------------------------------- |
| `unavailable`      | No. The number is offline, or nothing answers there       |
| `bad_request`      | No. Something in the request is wrong                     |
| `not_on_whatsapp`  | No. This phone has no WhatsApp                            |
| `not_sent`         | No. The error says why                                    |
| `daily_limit`      | No. Wait `RetryAfter` seconds                             |
| `id_taken`         | No. Another message has this `Id`. Use a new one          |
| `may_have_arrived` | Nobody knows. Look at the chat before you send it again   |

A call waits for as long as the server takes. To stop waiting, give the client a
limit in milliseconds: `new WuzapiClient({ apiUrl, token, timeout: 30_000 })`. A
send that ran out of time is `may_have_arrived`.

### Send without waiting

For a login code someone is waiting for:

```typescript
await client.chat.sendText(
  { Phone: "5491155554444", Body: "Your code is 123456" },
  { sendNow: true }
);
```

Without this client, send the header `X-Guard: now`. The daily limit still
counts.

### Send and check login codes

The guard makes the code, sends it at once and checks what the person typed. Your
app keeps nothing:

```typescript
await client.guard.sendCode({ Phone: "5491155554444" });
await client.guard.checkCode({ Phone: "5491155554444", Code: "123456" }); // throws when it is wrong
```

A code works once, for 5 minutes, and dies after 5 wrong tries. A phone gets one
code a minute. The daily limit counts it when the person is new.

### Give a number a backup

When a number is offline, or WhatsApp stopped it, another one can send in its
place. Pick the backup in the panel. An app with no phone of its own works too:
create a user for it, give it a backup, and it sends from there until you link
its own phone.

- The message follows the queue and the daily limit of the number that sends it.
- The answer has the header `X-Guard-From`, with the id of that number.
- People see the backup's number, and what they answer goes to the backup.
- When the first number is back, new messages leave from it again.

### Know when a number stops

The guard brings back a number whose connection dropped. It never insists on one
that WhatsApp stopped or that somebody unlinked. After 5 minutes without the
number, and once a day until it is back, it writes a line in its log. Inside your
own server, `onNumber` gets the same notice, so you can send an email:

```typescript
createGuard({
  url: "http://localhost:8080",
  onNumber: ({ type, number, reason }) => mail(`${number.name}: ${type} (${reason})`),
});
```

Sometimes WhatsApp only stops a number from writing first to people. The guard
keeps it connected, answers keep leaving, and the rest waits or goes through the
backup until WhatsApp lifts it.

### Get events in your app

The guard can post what happens to a number to your app, in a small shape that is
the same for every kind of message:

```typescript
const { Secret } = await client.guard.setWebhook({ Url: "https://example.com/whatsapp" });
```

`Secret` comes only this once. Use it to check that a request came from the guard:

```typescript
import { verifyWebhook } from "wuzapi";

const event = await verifyWebhook({
  payload: await request.text(),
  signature: request.headers.get("x-guard-signature"),
  secret: process.env.GUARD_WEBHOOK_SECRET,
});

if (event.type === "message.received") console.log(event.data.from, event.data.text);
```

| Event                                              | When                                                  |
| -------------------------------------------------- | ----------------------------------------------------- |
| `message.received`                                 | Someone wrote, or you wrote from the phone (`fromMe`) |
| `message.sent`, `message.failed`                   | A message that waited left, or didn't                 |
| `message.status`                                   | It was delivered, read or played                      |
| `number.connected`, `number.disconnected`          | The number is back, or it dropped                     |
| `number.logged_out`, `number.restricted`           | Somebody unlinked it, or WhatsApp stopped it          |
| `number.history_synced`                            | The phone finished sending its old messages           |

Events of one number arrive in order. When your app doesn't answer, the guard
tries again for 24 hours and then deletes the event. After 10 lost events in a row
it stops, until you call `setWebhook` again: call it each time your app starts.
The same event can arrive twice, always with the same `id`.

The WuzAPI user must be subscribed to `All`, or at least to `Message`,
`ReadReceipt`, `Connected`, `Disconnected`, `LoggedOut`, `TemporaryBan` and
`HistorySync`. To get a file someone sent, ask with the message's id, for up to 30
days: `client.guard.media(event.data.id)`.

WhatsApp gives some people a private id, the LID, in place of their phone. The
messages a phone brings when you link it are saved with that id alone, so
`/chat/history` shows `123456789@lid`. Ask the guard whose it is, so the same
person doesn't become two conversations:

```typescript
const phone = await client.guard.phoneOf("123456789@lid"); // "5491155554444", or null
```

It is null when the guard never saw that id and a phone together. Keep the id then:
you can send to it as it is.

An app on the guard's own machine, such as `http://localhost:3000`, needs
`--allow-private-webhooks`.

Without the guard, `readEvent(raw)` turns what WuzAPI posts into the same shape.

### Let an AI agent use the number

The guard is also an MCP server, the kind of address an AI agent can use tools
from. In Claude Code:

```bash
claude mcp add --transport http whatsapp http://localhost:8090/guard/mcp \
  --header "token: your-user-token"
```

Any other client that speaks MCP over HTTP takes the same address and header.
The agent gets the one number the token belongs to. It can send, read chats, find
people by name, see and cancel what waits, send and check login codes, and set
the webhook.

What the agent sends follows the same rules as your app. A message that waits
says so, with the time it should leave. At most 30 messages an hour leave without
waiting, so an agent that someone tricks can't write to everyone.

To read chats, WuzAPI has to save them. This keeps the last 100 messages of each
chat:

```typescript
await client.session.setHistoryCount(100);
```

The token is a password: whoever has it can read those chats and send as you.

### Options

| Option   | Variable     | Default               |                                                        |
| -------- | ------------ | --------------------- | ------------------------------------------------------ |
| address  | `WUZAPI_URL` |                       | Where WuzAPI is                                        |
| `--port` | `PORT`       | `8090`                |                                                        |
| `--host` | `HOST`       | `127.0.0.1`           | Use `0.0.0.0` in a container                           |
| `--db`   | `GUARD_DB`   | `./wuzapi-guard.db`   | Holds the queue and the tokens. Keep it private        |
| `--events-to` | `GUARD_EVENTS_TO` |                   | Where `WUZAPI_GLOBAL_WEBHOOK` pointed before           |
| `--proxy` | `GUARD_PROXY` |                       | The proxy for numbers you add from now on. Each one gets a session of its own, so no two share an address |
| `--allow-private-webhooks` | `GUARD_ALLOW_PRIVATE_WEBHOOKS` | off | Lets `setWebhook` take an address on this machine or network |

It needs Node 22.13 or newer. Run one guard per WuzAPI server.

<details>
<summary><strong>With Docker Compose</strong></summary>

```yaml
services:
  guard:
    image: node:24-alpine
    command: npx -y wuzapi http://wuzapi:8080 # the name of your WuzAPI service
    environment:
      HOST: 0.0.0.0
      GUARD_DB: /data/guard.db
    volumes:
      - guard:/data
    ports:
      - "127.0.0.1:8090:8090"
    restart: unless-stopped

volumes:
  guard:
```

Inside Compose, WuzAPI reaches the guard by its service name:
`WUZAPI_GLOBAL_WEBHOOK=http://guard:8090/guard/events?key=...`. The key is in
the guard's log.

</details>

<details>
<summary><strong>Inside your own server</strong></summary>

```typescript
import { createGuard } from "wuzapi/guard";

const guard = createGuard({ url: "http://localhost:8080" }).start();
Bun.serve({ port: 8090, fetch: guard.fetch });
```

`guard.fetch` takes a `Request` and returns a `Response`, so it fits any server
that speaks fetch.

</details>

### What it doesn't cover

- Adding strangers to a group. WhatsApp blocks numbers for that too.
- Messages sent from the phone, or by an app that still uses WuzAPI's address.
- A proxy set on a WuzAPI user can also carry its webhooks. If replies don't
  reach the guard, check that the proxy can reach the guard's address.

## 🔧 Configuration

WuzAPI has two credentials, and each one has its own header:

| Credential      | Header          | Used by                                        |
| --------------- | --------------- | ---------------------------------------------- |
| **User token**  | `token`         | Every endpoint except `/admin/*` and `/health`  |
| **Admin token** | `Authorization` | `/admin/*` (user provisioning)                  |

The server never falls back from one header to the other, so the client picks
the header from **the endpoint you call**, never from the token value. Set
either or both on the client:

```typescript
interface WuzapiConfig {
  apiUrl: string; // Your WuzAPI server URL
  token?: string; // User token   → sent as `token` on user endpoints
  adminToken?: string; // Admin token  → sent as `Authorization` on /admin/*
  debug?: boolean; // Log requests/responses through the `debug` package
}

const client = new WuzapiClient({
  apiUrl: "http://localhost:8080",
  token: "your-user-token", // client.chat, client.session, client.group, ...
  adminToken: "your-admin-token", // client.admin.*
});

await client.chat.sendText({ Phone: "123", Body: "Hello" }); // token: your-user-token
await client.admin.listUsers(); // Authorization: your-admin-token
```

### Per-request tokens

`options.token` overrides the credential for a single call. It is useful when one
process serves many WhatsApp users. It does **not** change which header is sent:
on a user endpoint it is the user token, on `client.admin.*` it is the admin
token.

```typescript
// No tokens on the client at all
const client = new WuzapiClient({ apiUrl: "http://localhost:8080" });

await client.chat.sendText(
  { Phone: "123", Body: "Hello" },
  { token: "user-specific-token" } // → token: user-specific-token
);

await client.admin.listUsers({ token: "admin-token" }); // → Authorization: admin-token
```

If the credential an endpoint needs is missing, the call throws
`WuzapiError(401)` before any request is sent.

## 💬 Essential Chat Operations

```typescript
// Send text message
await client.chat.sendText({
  Phone: "5491155554444",
  Body: "Hello World!",
});

// Send image
await client.chat.sendImage({
  Phone: "5491155554444",
  Image: "data:image/jpeg;base64,/9j/4AAQ...",
  Caption: "Check this out!",
});

// Send interactive buttons
await client.chat.sendButtons({
  Phone: "5491155554444",
  Body: "Choose an option:",
  Buttons: [
    { ButtonId: "yes", ButtonText: { DisplayText: "Yes" }, Type: 1 },
    { ButtonId: "no", ButtonText: { DisplayText: "No" }, Type: 1 },
  ],
});

// Send list menu
await client.chat.sendList(
  "5491155554444", // Phone
  "View Menu", // Button text
  "Select from menu:", // Description
  "Options", // Top text/title
  [
    {
      // Sections
      Title: "Main Options",
      Rows: [
        { Title: "Option 1", Desc: "First choice", RowId: "opt1" },
        { Title: "Option 2", Desc: "Second choice", RowId: "opt2" },
      ],
    },
  ]
);

// Send poll (for groups only)
await client.chat.sendPoll(
  "120362023605733675@g.us", // Group JID
  "What's your favorite color?", // Header
  ["Red", "Blue", "Green"] // Options array
);
```

## 👥 Group Management

```typescript
// Create group
const group = await client.group.create("My Group", [
  "5491155553934",
  "5491155553935",
]);

// Get group info
const info = await client.group.getInfo(group.JID);

// Add participants
await client.group.updateParticipants(group.JID, "add", ["5491155553936"]);

// Set group settings
await client.group.setName(group.JID, "New Group Name");
await client.group.setTopic(group.JID, "Welcome message");
await client.group.setAnnounce(group.JID, true); // Only admins can send
```

## 👤 User Operations

```typescript
// Check if numbers are WhatsApp users
const check = await client.user.check(["5491155554444"]);

// Get user info
const info = await client.user.getInfo(["5491155554444"]);

// Get contacts
const contacts = await client.user.getContacts();

// Send presence status
await client.user.sendPresence("available");

// Subscribe to a contact's presence updates
await client.user.subscribePresence("5491155554444");
```

## 🔗 Webhook Setup

```typescript
// Set webhook URL with events
await client.webhook.setWebhook("https://your-server.com/webhook", [
  "Message",
  "ReadReceipt",
]);

// Get webhook config
const config = await client.webhook.getWebhook();

// Update webhook with new URL, events, and status
await client.webhook.updateWebhook(
  "https://new-server.com/webhook",
  ["Message", "ReadReceipt"],
  true
);
```

## 📚 Examples

Check out the complete examples in the `examples/` directory:

- **[basic-usage.js](examples/basic-usage.js)** - Getting started, connection, basic operations
- **[advanced-features.js](examples/advanced-features.js)** - Phone pairing, interactive messages, advanced group management
- **[chatbot-example.js](examples/chatbot-example.js)** - Complete bot with commands and auto-replies
- **[webhook-events-example.js](examples/webhook-events-example.js)** - Comprehensive webhook event handling
- **[webhook-types-example.js](examples/webhook-types-example.js)** - ⭐ **NEW!** Complete webhook types with message discovery utilities

### Run Examples

```bash
# Basic usage
node examples/basic-usage.js

# Advanced features
node examples/advanced-features.js

# Start chatbot
node examples/chatbot-example.js

# Webhook types example (with complete type safety)
node examples/webhook-types-example.js
```

## 🤖 Simple Bot Example

```typescript
import WuzapiClient from "wuzapi";

const client = new WuzapiClient({
  apiUrl: "http://localhost:8080",
  token: "your-token",
});

// Connect and wait for messages
await client.session.connect({ Subscribe: ["Message"] });
await client.webhook.setWebhook("https://your-server.com/webhook", ["Message"]);

// In your webhook handler:
app.post("/webhook", async (req, res) => {
  const webhookPayload = req.body;

  // Validate payload structure
  if (webhookPayload.token !== "your-expected-token") {
    return res.status(401).json({ error: "Invalid token" });
  }

  // Handle by event type
  switch (webhookPayload.type) {
    case "Message":
      const { event } = webhookPayload;
      if (event.Message?.conversation) {
        const message = event.Message.conversation;
        const from = event.Info.RemoteJid.replace("@s.whatsapp.net", "");

        if (message.toLowerCase().includes("hello")) {
          await client.chat.sendText({
            Phone: from,
            Body: "Hello! 👋 How can I help you?",
          });
        }
      }
      break;

    case "Connected":
      console.log("✅ WhatsApp connected");
      break;

    case "QR":
      console.log("📱 QR Code:", webhookPayload.event.Codes);
      break;
  }

  res.json({ success: true });
});
```

---

## 📖 Complete API Reference

<details>
<summary><strong>📱 Session Module</strong> - Connection and authentication</summary>

### Connection

```typescript
// Connect to WhatsApp
await client.session.connect({
  Subscribe: ["Message", "ReadReceipt", "HistorySync"],
  Immediate: false,
});

// Get connection status
const status = await client.session.getStatus();

// Disconnect (keeps session and event subscriptions by default)
await client.session.disconnect();

// Disconnect and also clear stored event subscriptions
await client.session.disconnect(true);

// Logout (destroys session)
await client.session.logout();
```

#### Offline or logged out?

`getStatus()` returns `connected: false, loggedIn: false` both when the network dropped and when WhatsApp logged the number out. `getQRCode()` only reads, and its error tells you which one it is:

```typescript
import { WuzapiError } from "wuzapi";

async function sessionState(token: string) {
  try {
    await client.session.getQRCode({ token });
    return "pairing"; // a QR code is waiting to be scanned
  } catch (error) {
    if (!(error instanceof WuzapiError)) throw error;
    switch (error.message) {
      case "no session":
        return "gone"; // logged out, QR expired, or you called disconnect()/logout()
      case "not connected":
        return "offline"; // the server is reconnecting it on its own
      case "already logged in":
        return "online";
      default:
        throw error;
    }
  }
}
```

After a logout, `"gone"` means the number has to pair again. After your own `disconnect()`, `connect()` brings it back without a QR code.

### Authentication

```typescript
// Get QR code for scanning
const qr = await client.session.getQRCode();
// If the device pairs via passkey instead, qr.passkeyPending is true and
// qr.publicKey holds the WebAuthn challenge, see "Passkey pairing" below.

// Pair phone using phone number (generates verification code)
await client.session.pairPhone("5491155554444");

// Request message history sync
await client.session.requestHistory();

// Configure proxy (optionally route webhook deliveries through it too)
await client.session.setProxy("socks5://user:pass@proxy:port", true);
await client.session.setProxy("socks5://user:pass@proxy:port", true, true);

// Set historyfor user
await client.session.setHistoryCount(100); // use 0 for disabled
```

#### Passkey pairing

When the phone initiates passkey pairing instead of QR, the server delivers a
`PasskeyRequest` webhook carrying the WebAuthn challenge. Resolve it in the
browser with `navigator.credentials.get()`, POST the credential back, then
confirm the 8-character code shown on the phone:

```typescript
// 1. `PasskeyRequest` webhook arrives → payload.publicKey is the challenge
const credential = await navigator.credentials.get({ publicKey: challenge });

// 2. Send the authenticator's response to the server
await client.session.sendPasskeyResponse(credential);

// 3. A `PasskeyConfirmation` webhook arrives with an 8-char code.
//    After the user verifies it matches the phone:
await client.session.confirmPasskey();

// Poll pending state manually if you prefer (same shape as /session/qr):
const passkey = await client.session.getPasskeyStatus();
```

### S3 Storage

```typescript
// Configure S3 storage
await client.session.configureS3({
  enabled: true,
  endpoint: "https://s3.amazonaws.com",
  region: "us-east-1",
  bucket: "my-bucket",
  accessKey: "AKIAIOSFODNN7EXAMPLE",
  secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  pathStyle: false,
  mediaDelivery: "both",
  retentionDays: 30,
});

// Get S3 configuration
const s3Config = await client.session.getS3Config();

// Test S3 connection
await client.session.testS3();

// Delete S3 configuration
await client.session.deleteS3Config();
```

### HMAC Configuration

```typescript
// Configure HMAC key for webhook signing (minimum 32 characters)
await client.session.configureHmac("your_hmac_key_minimum_32_characters_long");

// Get HMAC configuration status
const hmacConfig = await client.session.getHmacConfig();

// Delete HMAC configuration
await client.session.deleteHmacConfig();
```

</details>

<details>
<summary><strong>💬 Chat Module</strong> - Send and manage messages</summary>

### Basic Messages

```typescript
// Send text message
await client.chat.sendText({
  Phone: "5491155554444",
  Body: "Hello World!",
  Id: "optional-message-id",
});

// Reply to a message
await client.chat.sendText({
  Phone: "5491155554444",
  Body: "This is a reply",
  ContextInfo: {
    StanzaId: "original-message-id",
    Participant: "5491155553935@s.whatsapp.net",
  },
});
```

### Media Messages

```typescript
// Send image
await client.chat.sendImage({
  Phone: "5491155554444",
  Image: "data:image/jpeg;base64,/9j/4AAQ...",
  Caption: "Check this out!",
});

// Send audio
await client.chat.sendAudio({
  Phone: "5491155554444",
  Audio: "data:audio/ogg;base64,T2dnUw...",
});

// Send video
await client.chat.sendVideo({
  Phone: "5491155554444",
  Video: "data:video/mp4;base64,AAAAIGZ0eXA...",
  Caption: "Video caption",
});

// Send document
await client.chat.sendDocument({
  Phone: "5491155554444",
  Document: "data:application/pdf;base64,JVBERi0x...",
  FileName: "document.pdf",
});

// Send sticker
await client.chat.sendSticker({
  Phone: "5491155554444",
  Sticker: "data:image/webp;base64,UklGRuI...",
});
```

### Interactive Messages

```typescript
// Send buttons (titles are capped at 20 characters by WhatsApp)
await client.chat.sendButtons({
  Phone: "5491155554444",
  Body: "Choose an option:",
  Footer: "Select one:",
  Buttons: [
    { title: "Option 1", id: "option1" }, // reply button ("type" defaults to "reply")
    { type: "reply", title: "Option 2", id: "option2" },
    { type: "cta_url", title: "Visit site", url: "https://example.com" },
    { type: "cta_call", title: "Call us", phone_number: "5491155554444" },
    { type: "copy", title: "Copy code", copy_code: "SAVE20" },
  ],
});

// Send list message
await client.chat.sendList(
  "5491155554444", // Phone
  "View Menu", // Button text
  "Please select from the menu:", // Description
  "Menu Options", // Top text/title
  [
    {
      // Sections
      Title: "Main Course",
      Rows: [
        { Title: "Pizza", Desc: "Delicious pizza", RowId: "pizza" },
        { Title: "Burger", Desc: "Tasty burger", RowId: "burger" },
      ],
    },
  ]
);

// Send poll (for groups only)
await client.chat.sendPoll(
  "120362023605733675@g.us", // Group JID
  "What's your favorite color?", // Header
  ["Red", "Blue", "Green"] // Options array
);
```

### Message Management

```typescript
// Delete a message (revoke for everyone)
await client.chat.deleteMessage("message-id-to-delete", "5491155554444");

// Edit a message
await client.chat.editMessage(
  "message-id-to-edit",
  "5491155554444",
  "This is the updated message text"
);

// React to message
await client.chat.react({
  Phone: "5491155554444",
  Body: "❤️",
  id: "message-id-to-react-to",
});

// Mark messages as read
await client.chat.markRead({
  id: ["message-id-1", "message-id-2"],
  Chat: "5491155553934@s.whatsapp.net",
});

// Send chat presence (typing indicator)
await client.chat.sendPresence({
  Phone: "5491155554444",
  State: "composing", // or "paused"
});

// Send chat presence (recording indicator)
await client.chat.sendPresence({
  Phone: "5491155554444",
  State: "composing",
  Media: "audio",
});
```

### Chat History

```typescript
// Get chat message history (requires message history to be enabled on server)
const history = await client.chat.getChatHistory(
  "5491155553333@s.whatsapp.net", // Chat JID
  100 // Optional: limit (default 50, max 1000)
);

// History contains array of messages in reverse chronological order (newest first)
history.data.forEach((message) => {
  console.log(`Message ${message.id}:`);
  console.log(`From: ${message.sender_jid}`);
  console.log(`Time: ${message.timestamp}`);
  console.log(`Type: ${message.message_type}`);
  console.log(`Content: ${message.text_content}`);
  if (message.media_link) {
    console.log(`Media: ${message.media_link}`);
  }
});
```

### Location and Contacts

```typescript
// Send location
await client.chat.sendLocation({
  Phone: "5491155554444",
  Latitude: 48.85837,
  Longitude: 2.294481,
  Name: "Eiffel Tower, Paris",
});

// Send contact
await client.chat.sendContact({
  Phone: "5491155554444",
  Name: "John Doe",
  Vcard:
    "BEGIN:VCARD\nVERSION:3.0\nN:Doe;John;;;\nFN:John Doe\nTEL:+1234567890\nEND:VCARD",
});
```

### Media Download

```typescript
// Download image
const image = await client.chat.downloadImage({
  Url: "https://mmg.whatsapp.net/d/f/...",
  MediaKey: "media-key...",
  Mimetype: "image/jpeg",
  FileSHA256: "file-hash...",
  FileLength: 2039,
});

// Download sticker
const sticker = await client.chat.downloadSticker({
  Url: "https://mmg.whatsapp.net/d/f/...",
  MediaKey: "media-key...",
  Mimetype: "image/webp",
  FileSHA256: "file-hash...",
  FileLength: 1024,
});
```

### Chat Management

```typescript
// Archive a chat
await client.chat.archiveChat("5491155554444@s.whatsapp.net", true);

// Unarchive a chat
await client.chat.archiveChat("5491155554444@s.whatsapp.net", false);

// Request unavailable message (for messages that couldn't be decrypted)
await client.chat.requestUnavailableMessage(
  "5491155554444@s.whatsapp.net",  // chat JID
  "5491155554444@s.whatsapp.net",  // sender JID
  "ABCD1234"                        // message ID
);

// Pin a message for 7 days (24h = 86400, 30d = 2592000)
await client.chat.pinMessage({
  Chat: "5491155554444@s.whatsapp.net",
  Id: "ABCD1234",
});

// Pin a group message. Sender is required for groups
await client.chat.pinMessage({
  Chat: "120363123456789012@g.us",
  Id: "ABCD1234",
  Sender: "5491155554444@s.whatsapp.net",
  DurationSeconds: 604800,
});

// Unpin
await client.chat.pinMessage({ Chat: "...", Id: "ABCD1234", Pin: false });
```

</details>

<details>
<summary><strong>👤 User Module</strong> - User information and contacts</summary>

```typescript
// Check if numbers are WhatsApp users
const check = await client.user.check(["5491155554444", "5491155554445"]);

// Get user information
const info = await client.user.getInfo(["5491155554444"]);

// Get user avatar
const avatar = await client.user.getAvatar("5491155554444", true); // true for preview

// Get all contacts
const contacts = await client.user.getContacts();

// Send user presence (online/offline status)
await client.user.sendPresence("available"); // or "unavailable"

// Subscribe to a contact's presence updates (delivered via Presence webhooks)
await client.user.subscribePresence("5491155554444");

// Get LID (Linked ID) from phone number
const lid = await client.user.getLid("5491155554444");
console.log("LID:", lid.LID);

// Get user privacy settings
const privacy = await client.user.getPrivacy();
console.log("Privacy:", privacy);

// Set user privacy setting
await client.user.setPrivacy("last", "contacts");

// Block and Unblock Users
await client.user.blockUser({ Phone: "5491155554444" });
await client.user.unblockUser({ Phone: "5491155554444" });

// Get Blocklist
const blocklist = await client.user.getBlocklist();
```

</details>

<details>
<summary><strong>👥 Group Module</strong> - Group management</summary>

### Basic Group Operations

```typescript
// List all groups
const groups = await client.group.list();

// Create a group
const newGroup = await client.group.create("My New Group", [
  "5491155553934",
  "5491155553935",
]);

// Get group info
const groupInfo = await client.group.getInfo("120362023605733675@g.us");

// Leave a group
await client.group.leave("120362023605733675@g.us");
```

### Group Settings

```typescript
// Set group name
await client.group.setName("120362023605733675@g.us", "New Group Name");

// Set group topic/description
await client.group.setTopic(
  "120362023605733675@g.us",
  "Welcome to our group! Please read the rules."
);

// Set group announcement setting (only admins can send messages)
await client.group.setAnnounce("120362023605733675@g.us", true);

// Set group locked (only admins can modify info)
await client.group.setLocked("120362023605733675@g.us", true);

// Set disappearing messages
await client.group.setEphemeral("120362023605733675@g.us", "24h"); // '24h', '7d', '90d', or 'off'
```

### Group Media

```typescript
// Set group photo (JPEG only)
await client.group.setPhoto(
  "120362023605733675@g.us",
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQ..."
);

// Remove group photo
await client.group.removePhoto("120362023605733675@g.us");
```

### Invites and Participants

```typescript
// Get invite link
const invite = await client.group.getInviteLink("120362023605733675@g.us");

// Join a group using invite link
const joinResult = await client.group.join(
  "https://chat.whatsapp.com/XXXXXXXXX"
);

// Get group invite information
const inviteInfo = await client.group.getInviteInfo(
  "https://chat.whatsapp.com/XXXXXXXXX"
);

// Update group participants (add, remove, promote, demote)
await client.group.updateParticipants(
  "120362023605733675@g.us",
  "add", // "add", "remove", "promote", "demote"
  ["5491155553936", "5491155553937"]
);

// Group Join Requests & Approval Mode
await client.group.setJoinApprovalMode("120362023605733675@g.us", true);

const requests = await client.group.getRequestParticipants("120362023605733675@g.us");

// Approve or reject join requests
await client.group.updateRequestParticipants(
  "120362023605733675@g.us",
  "approve", // "approve" or "reject"
  ["5491155553936"]
);
```

</details>

<details>
<summary><strong>👨‍💼 Admin Module</strong> - User management (requires admin token)</summary>

These endpoints authenticate with `config.adminToken` (sent as `Authorization`).
Pass `{ token: "admin-token" }` per call to override it.

```typescript
// List all users
const users = await client.admin.listUsers();

// Get a specific user by ID
const user = await client.admin.getUser("user-id-string");

// Add new user
const newUser = await client.admin.addUser(
  {
    name: "John Doe",
    token: "user-token-123",
    webhook: "https://example.com/webhook",
    events: "Message,ReadReceipt", // optional
    proxyConfig: {
      enabled: true,
      proxyURL: "socks5://user:pass@proxy:port",
    },
    s3Config: {
      enabled: true,
      endpoint: "https://s3.amazonaws.com",
      region: "us-east-1",
      bucket: "user-media-bucket",
      accessKey: "AKIA...",
      secretKey: "secret...",
      pathStyle: false,
      mediaDelivery: "both",
      retentionDays: 30,
    },
    history: 20, // Number of messages to save in the database, defaults to 0, which is disabled
  }
);

// Delete user by ID (ID is a string)
await client.admin.deleteUser("user-id-string");

// Update/edit a user
await client.admin.updateUser(
  "user-id-string",
  {
    name: "Updated Name",
    webhook: "https://new-webhook.com/webhook",
    events: "Message,ReadReceipt",
    history: 100,
  }
);

// Delete user completely (full deletion including all data)
await client.admin.deleteUserComplete("user-id-string");
```

</details>

<details>
<summary><strong>🏥 System Module</strong> - System statistics and health</summary>

```typescript
// Get system health and statistics
const health = await client.system.getHealth();
console.log("Status:", health.status);
console.log("Memory usage:", health.memory_stats);
console.log("Active connections:", health.active_connections);
```

</details>

<details>
<summary><strong>🚦 Guard Module</strong> - The guard's own routes</summary>

These need `apiUrl` to be the [guard](#-guard-space-out-your-messages). WuzAPI alone answers them with a 404.

```typescript
// The number: its phone, whether it can send now, today's count
const number = await client.guard.number();

// Before you link a phone: how long it has used WhatsApp
await client.guard.updateNumber({ Age: "new" }); // "new", "weeks" or "established"

// Messages
const waiting = await client.guard.messages("queued");
const message = await client.guard.message("message-id");
await client.guard.cancel("message-id");

// Login codes
const { ExpiresIn } = await client.guard.sendCode({ Phone: "5491155554444" });
await client.guard.checkCode("5491155554444", "123456"); // throws when the code is wrong

// Where this number's events go
const { Secret } = await client.guard.setWebhook({ Url: "https://example.com/whatsapp" });
const webhook = await client.guard.getWebhook(); // null when there is none
await client.guard.deleteWebhook();

// Supabase sends its phone sign-in codes through this number. Url and Secret go in its Send SMS hook
const hook = await client.guard.setSupabaseHook({ Template: "{code} is your code." });
await client.guard.getSupabaseHook(); // null when there is none
await client.guard.deleteSupabaseHook();

// The file of a message, as a data: URI
const { Data, Mimetype, FileName } = await client.guard.media("message-id");

// The phone behind a LID, or null when the guard never learned it
const phone = await client.guard.phoneOf("123456789@lid");
```

</details>

<details>
<summary><strong>🔗 Webhook Module</strong> - Webhook configuration</summary>

```typescript
// Set webhook URL with specific events
await client.webhook.setWebhook("https://my-server.com/webhook", [
  "Message",
  "Receipt",
  "Connected",
  "Disconnected",
]);

// Get current webhook configuration
const webhookConfig = await client.webhook.getWebhook();
console.log("Webhook URL:", webhookConfig.webhook);
console.log("Subscribed events:", webhookConfig.subscribe);

// Update webhook URL, events, and status
await client.webhook.updateWebhook(
  "https://my-new-server.com/webhook",
  ["Message", "Receipt", "Presence"],
  true
);

// Delete webhook configuration
await client.webhook.deleteWebhook();

// Get all available events
const availableEvents = client.webhook.constructor.getAvailableEvents();
console.log("Available events:", availableEvents);

// Use the enum for type safety (TypeScript)
import { WebhookEventType } from "wuzapi";
await client.webhook.setWebhook("https://my-server.com/webhook", [
  WebhookEventType.MESSAGE,
  WebhookEventType.RECEIPT,
  WebhookEventType.CONNECTED,
]);
```

### 📋 Complete Webhook Events List

WuzAPI supports **46 different webhook events**. Here's the complete list:

#### 🔧 **Connection & Session Events**

```typescript
WebhookEventType.CONNECTED; // "Connected"
WebhookEventType.DISCONNECTED; // "Disconnected"
WebhookEventType.CONNECT_FAILURE; // "ConnectFailure"
WebhookEventType.LOGGED_OUT; // "LoggedOut"
WebhookEventType.KEEP_ALIVE_RESTORED; // "KeepAliveRestored"
WebhookEventType.KEEP_ALIVE_TIMEOUT; // "KeepAliveTimeout"
WebhookEventType.CLIENT_OUTDATED; // "ClientOutdated"
WebhookEventType.TEMPORARY_BAN; // "TemporaryBan"
WebhookEventType.STREAM_ERROR; // "StreamError"
WebhookEventType.STREAM_REPLACED; // "StreamReplaced"
```

#### When LoggedOut never arrives

The server can drop the `LoggedOut` webhook. On `LoggedOut` it shuts the session down, and the shutdown deletes the user's webhook HTTP client. The webhook goes out from a separate goroutine that often runs after that, finds no client and gives up. The server logs `HTTP client is nil for user, skipping webhook`. (Checked against upstream WuzAPI `30d7780`.)

It isn't rare. On one production server, 9 of 16 logouts in three weeks never reached the webhook, and 8 of those 9 had `OnConnect: true`. That's the case where WhatsApp drops the connection, the server reconnects a few seconds later, and WhatsApp refuses it. Usually the only webhook you get is the `Disconnected` from before the reconnect.

So check a `Disconnected` before you treat it as a network blip. Some seconds after it, call `getQRCode()` (see [Offline or logged out?](#offline-or-logged-out)). `"no session"` means the session is gone. Ask twice, some seconds apart, before you act on it: a server that just restarted recreates its sessions in the background, and answers `"no session"` until it gets to yours.

`Reason` is a number from `ConnectFailureReason`. The three that end the session:

| `Reason` | What happened |
| --- | --- |
| 401 | The device was removed, from the phone or by WhatsApp |
| 403 | WhatsApp locked the number (a restriction), or its owner changed phones |
| 406 | WhatsApp banned the number |

#### 🔐 **Authentication Events**

```typescript
WebhookEventType.QR; // "QR"
WebhookEventType.QR_SCANNED_WITHOUT_MULTIDEVICE; // "QRScannedWithoutMultidevice"
WebhookEventType.QR_TIMEOUT; // "QRTimeout"
WebhookEventType.PAIR_SUCCESS; // "PairSuccess"
WebhookEventType.PAIR_ERROR; // "PairError"
WebhookEventType.PASSKEY_REQUEST; // "PasskeyRequest", passkey pairing challenge
WebhookEventType.PASSKEY_CONFIRMATION; // "PasskeyConfirmation", 8-char pairing code
WebhookEventType.PAIR_PASSKEY_ERROR; // "PairPasskeyError", passkey pairing failure
```

#### 💬 **Message Events**

```typescript
WebhookEventType.MESSAGE; // "Message"
WebhookEventType.UNDECRYPTABLE_MESSAGE; // "UndecryptableMessage"
WebhookEventType.RECEIPT; // "Receipt"
WebhookEventType.MEDIA_RETRY; // "MediaRetry"
```

#### 👥 **Group Events**

```typescript
WebhookEventType.GROUP_INFO; // "GroupInfo"
WebhookEventType.JOINED_GROUP; // "JoinedGroup"
```

#### 👤 **User & Contact Events**

```typescript
WebhookEventType.PICTURE; // "Picture"
WebhookEventType.USER_ABOUT; // "UserAbout"
WebhookEventType.PUSH_NAME_SETTING; // "PushNameSetting"
WebhookEventType.PRIVACY_SETTINGS; // "PrivacySettings"
WebhookEventType.PRESENCE; // "Presence"
WebhookEventType.CHAT_PRESENCE; // "ChatPresence"
WebhookEventType.IDENTITY_CHANGE; // "IdentityChange"
```

#### 🚫 **Blocklist Events**

```typescript
WebhookEventType.BLOCKLIST; // "Blocklist"
WebhookEventType.BLOCKLIST_CHANGE; // "BlocklistChange"
```

#### 📱 **App State & Sync Events**

```typescript
WebhookEventType.APP_STATE; // "AppState"
WebhookEventType.APP_STATE_SYNC_COMPLETE; // "AppStateSyncComplete"
WebhookEventType.HISTORY_SYNC; // "HistorySync"
WebhookEventType.OFFLINE_SYNC_COMPLETED; // "OfflineSyncCompleted"
WebhookEventType.OFFLINE_SYNC_PREVIEW; // "OfflineSyncPreview"
```

#### 📞 **Call Events**

```typescript
WebhookEventType.CALL_OFFER; // "CallOffer"
WebhookEventType.CALL_ACCEPT; // "CallAccept"
WebhookEventType.CALL_TERMINATE; // "CallTerminate"
WebhookEventType.CALL_OFFER_NOTICE; // "CallOfferNotice"
WebhookEventType.CALL_RELAY_LATENCY; // "CallRelayLatency"
```

#### 📰 **Newsletter Events**

```typescript
WebhookEventType.NEWSLETTER_JOIN; // "NewsletterJoin"
WebhookEventType.NEWSLETTER_LEAVE; // "NewsletterLeave"
WebhookEventType.NEWSLETTER_MUTE_CHANGE; // "NewsletterMuteChange"
WebhookEventType.NEWSLETTER_LIVE_UPDATE; // "NewsletterLiveUpdate"
```

#### 🔧 **System Events**

```typescript
WebhookEventType.CAT_REFRESH_ERROR; // "CATRefreshError"
WebhookEventType.FB_MESSAGE; // "FBMessage"
```

### 📦 **Webhook Payload Structure**

All webhook payloads follow this structure:

```typescript
{
  "event": { /* Event-specific data */ },
  "type": "Message",  // Event type from the list above
  "userID": "16a75d...",  // The WuzAPI user the event belongs to
  "instanceName": "Support",  // That user's name

  // Optional media fields (when media is involved)
  "s3": {
    "url": "https://bucket.s3.amazonaws.com/media/file.jpg",
    "key": "media/file.jpg",
    "bucket": "your-bucket",
    "size": 1024000,
    "mimeType": "image/jpeg",
    "fileName": "file.jpg"
  },
  "base64": "data:image/jpeg;base64,/9j/4AAQ...",
  "mimeType": "image/jpeg",
  "fileName": "image.jpg"
}
```

### 🎯 **Event Subscription Examples**

```typescript
// Subscribe to all message-related events
await client.webhook.setWebhook("https://your-server.com/webhook", [
  "Message",
  "UndecryptableMessage",
  "Receipt",
  "MediaRetry",
]);

// Subscribe to connection events only
await client.webhook.setWebhook("https://your-server.com/webhook", [
  "Connected",
  "Disconnected",
  "LoggedOut",
  "QR",
]);

// Subscribe to group events
await client.webhook.setWebhook("https://your-server.com/webhook", [
  "GroupInfo",
  "JoinedGroup",
]);

// Subscribe to all events
await client.webhook.setWebhook("https://your-server.com/webhook", ["All"]);

// TypeScript: Use enum for type safety
import { WebhookEventType } from "wuzapi";
await client.webhook.setWebhook("https://your-server.com/webhook", [
  WebhookEventType.MESSAGE,
  WebhookEventType.RECEIPT,
  WebhookEventType.CONNECTED,
  WebhookEventType.QR,
]);
```

</details>

<details>
<summary><strong>📰 Newsletter Module</strong> - Newsletter management (Business accounts only)</summary>

```typescript
// List all subscribed newsletters
const newsletters = await client.newsletter.list();

newsletters.Newsletters.forEach((newsletter) => {
  console.log(`Newsletter: ${newsletter.Name}`);
  console.log(`Description: ${newsletter.Description}`);
  console.log(`Handle: ${newsletter.Handle}`);
  console.log(`State: ${newsletter.State}`);
});
```

</details>

<details>
<summary><strong>📝 Status Module</strong> - WhatsApp status updates</summary>

```typescript
// Set status text message
await client.status.setStatusText("Hello from WuzAPI! 🎉");
```

</details>

<details>
<summary><strong>📞 Call Module</strong> - Call management</summary>

```typescript
// Reject an incoming call
await client.call.rejectCall(
  "5491155554444",  // call_from: phone number of caller
  "CALL_ID_12345"   // call_id: unique call identifier from webhook
);
```

</details>

---

## 🎣 Webhook Event Handling

WuzAPI sends real-time events to your webhook endpoint. Here's how to handle them:

### 🆕 Type-Safe Message Discovery

The library now includes comprehensive TypeScript types and utilities for handling webhook messages:

```typescript
import WuzapiClient, {
  discoverMessageType,
  MessageType,
  hasS3Media,
  hasBase64Media,
} from "wuzapi";

// Discover message type automatically
const messageType = discoverMessageType(webhookPayload.event.Message);

switch (messageType) {
  case MessageType.TEXT:
    console.log("Text:", webhookPayload.event.Message.conversation);
    break;

  case MessageType.EXTENDED_TEXT:
    console.log("Text:", webhookPayload.event.Message.extendedTextMessage.text);
    break;

  case MessageType.IMAGE:
    const imageMsg = webhookPayload.event.Message.imageMessage;
    console.log("Image:", imageMsg.mimetype, imageMsg.fileLength);
    break;

  case MessageType.VIDEO:
    const videoMsg = webhookPayload.event.Message.videoMessage;
    console.log("Video:", `${videoMsg.seconds}s`, videoMsg.caption);
    break;

  case MessageType.AUDIO:
    const audioMsg = webhookPayload.event.Message.audioMessage;
    console.log(audioMsg.ptt ? "Voice message" : "Audio file");
    break;

  case MessageType.DOCUMENT:
    const docMsg = webhookPayload.event.Message.documentMessage;
    console.log("Document:", docMsg.fileName, `${docMsg.pageCount} pages`);
    break;

  case MessageType.CONTACT:
    const contactMsg = webhookPayload.event.Message.contactMessage;
    console.log("Contact:", contactMsg.displayName);
    break;

  case MessageType.LOCATION:
    const locationMsg = webhookPayload.event.Message.locationMessage;
    console.log(
      "Location:",
      locationMsg.degreesLatitude,
      locationMsg.degreesLongitude
    );
    break;

  case MessageType.STICKER:
    const stickerMsg = webhookPayload.event.Message.stickerMessage;
    console.log(
      "Sticker:",
      stickerMsg.isAnimated ? "Animated" : "Static",
      stickerMsg.mimetype
    );
    break;

  case MessageType.REACTION:
    const reactionMsg = webhookPayload.event.Message.reactionMessage;
    console.log(
      "Reaction:",
      reactionMsg.text,
      "to message",
      reactionMsg.key.ID
    );
    break;

  case MessageType.POLL_CREATION:
    const pollMsg = webhookPayload.event.Message.pollCreationMessageV3;
    console.log("Poll:", pollMsg.name, `${pollMsg.options.length} options`);
    break;

  case MessageType.BUTTONS_RESPONSE:
    const buttonResponse = webhookPayload.event.Message.buttonsResponseMessage;
    console.log("Button clicked:", buttonResponse.selectedButtonId);
    break;

  case MessageType.LIST_RESPONSE:
    const listResponse = webhookPayload.event.Message.listResponseMessage;
    console.log(
      "List item selected:",
      listResponse.singleSelectReply.selectedRowId
    );
    break;

  case MessageType.GROUP_INVITE:
    const groupInvite = webhookPayload.event.Message.groupInviteMessage;
    console.log("Group invite:", groupInvite.groupName);
    break;

  case MessageType.VIEW_ONCE:
    const viewOnceMsg = webhookPayload.event.Message.viewOnceMessage;
    console.log("View once message received");
    break;

  // Handle other new message types
  case MessageType.BUTTONS:
  case MessageType.LIST:
  case MessageType.TEMPLATE:
  case MessageType.POLL:
  case MessageType.POLL_UPDATE:
    console.log(`Interactive message type: ${messageType}`);
    break;
}

// Handle media intelligently
if (hasS3Media(webhookPayload)) {
  console.log("S3 URL:", webhookPayload.s3.url);
} else if (hasBase64Media(webhookPayload)) {
  console.log("Base64 media available");
}
```

### 🎯 Available Message Types

```typescript
enum MessageType {
  // Basic messages
  TEXT = "conversation", // Simple text messages
  EXTENDED_TEXT = "extendedTextMessage", // Rich text messages

  // Media messages
  IMAGE = "imageMessage", // Photos, screenshots
  VIDEO = "videoMessage", // Video files, GIFs
  AUDIO = "audioMessage", // Audio files, voice messages
  DOCUMENT = "documentMessage", // PDFs, Word docs, etc.
  STICKER = "stickerMessage", // Stickers (animated/static)

  // Contact & location
  CONTACT = "contactMessage", // Shared contacts
  LOCATION = "locationMessage", // Location pins

  // Interactive messages
  BUTTONS = "buttonsMessage", // Interactive buttons
  LIST = "listMessage", // List menus
  TEMPLATE = "templateMessage", // Template messages

  // Response messages
  BUTTONS_RESPONSE = "buttonsResponseMessage", // Button click responses
  LIST_RESPONSE = "listResponseMessage", // List selection responses

  // Group messages
  GROUP_INVITE = "groupInviteMessage", // Group invitations

  // Poll messages
  POLL = "pollCreationMessage", // Polls (standard)
  POLL_CREATION = "pollCreationMessageV3", // Polls (v3)
  POLL_UPDATE = "pollUpdateMessage", // Poll vote updates

  // Special messages
  VIEW_ONCE = "viewOnceMessage", // View once messages
  REACTION = "reactionMessage", // Message reactions (emoji)
  EDITED = "editedMessage", // Edited messages

  // System messages
  PROTOCOL = "protocolMessage", // System messages
  DEVICE_SENT = "deviceSentMessage", // Multi-device messages

  UNKNOWN = "unknown", // Unrecognized types
}
```

### Basic Webhook Setup

```typescript
import express from "express";
import WuzapiClient, { getMessageContent, hasS3Media } from "wuzapi";

const app = express();
app.use(express.json());

const client = new WuzapiClient({
  apiUrl: "http://localhost:8080",
  token: "your-token",
});

app.post("/webhook", async (req, res) => {
  try {
    const webhookPayload = req.body;

    // Validate payload structure with token and type
    if (
      !webhookPayload.token ||
      !webhookPayload.type ||
      !webhookPayload.event
    ) {
      return res
        .status(400)
        .json({ error: "Invalid webhook payload structure" });
    }

    // Verify token (optional security check)
    if (webhookPayload.token !== "your-expected-token") {
      return res.status(401).json({ error: "Invalid webhook token" });
    }

    console.log(`Received webhook event: ${webhookPayload.type}`);

    // Handle S3 media if present
    if (hasS3Media(webhookPayload)) {
      console.log("S3 Media:", webhookPayload.s3.url);
    }

    const event = webhookPayload.event;

    // Handle different event types
    switch (webhookPayload.type) {
      case "Message":
        if (event.Message && event.Info) {
          const messageContent = getMessageContent(event.Message);
          const from = event.Info.RemoteJid.replace("@s.whatsapp.net", "");

          if (messageContent?.type === "text") {
            console.log(`Message from ${from}: ${messageContent.content}`);

            // Auto-reply
            if (messageContent.content.toLowerCase().includes("hello")) {
              await client.chat.sendText({
                Phone: from,
                Body: "Hello! 👋 How can I help you?",
              });
            }
          }
        }
        break;

      case "Receipt":
        console.log("Message receipt:", event.Type, event.MessageIDs);
        break;

      case "Connected":
        console.log("✅ WhatsApp connected successfully");
        break;

      case "Disconnected":
        console.log("❌ WhatsApp disconnected");
        break;

      case "QR":
        console.log("📱 QR Code received:", event.Codes);
        break;

      case "GroupInfo":
        console.log("👥 Group info updated:", event.GroupName);
        break;

      case "Presence":
        console.log(
          "👤 User presence:",
          event.From,
          event.Unavailable ? "offline" : "online"
        );
        break;

      // Handle all other webhook events
      default:
        console.log(`Unhandled event type: ${webhookPayload.type}`, event);
    }

    res.json({ success: true });
  } catch (error) {
    console.error("Webhook error:", error);
    res.status(500).json({ error: error.message });
  }
});
```

### Message Types

The `getMessageContent()` utility function returns structured message data:

```typescript
const messageContent = getMessageContent(event.Message);

switch (messageContent?.type) {
  case "text":
    console.log("Text:", messageContent.content);
    break;
  case "image":
    console.log("Image:", messageContent.content.caption);
    break;
  case "buttonsResponse":
    console.log("Button clicked:", messageContent.content.selectedButtonId);
    break;
  case "listResponse":
    console.log(
      "List selection:",
      messageContent.content.singleSelectReply?.selectedRowId
    );
    break;
  // ... handle other types
}
```

---

## 🛠️ Advanced Topics

<details>
<summary><strong>⚠️ Error Handling</strong></summary>

```typescript
import { WuzapiError } from "wuzapi";

try {
  await client.chat.sendText({
    Phone: "invalid-number",
    Body: "This will fail",
  });
} catch (error) {
  if (error instanceof WuzapiError) {
    console.error("WuzAPI Error:", {
      code: error.code,
      message: error.message,
      details: error.details,
    });
  } else {
    console.error("Unexpected error:", error);
  }
}
```

### Common error codes

- **401**: Authentication required
- **404**: Endpoint not found
- **409**: `connect()` on a session that is already connected (`"already connected"`)
- **500**: Server error, and most session-state errors: `"no session"`, `"not connected"`, `"already logged in"`

`error.message` is the server's own text, so compare against it rather than the code. `error.details` holds the whole response body.

</details>

<details>
<summary><strong>🔧 Custom Configuration</strong></summary>

```typescript
// Custom axios configuration
import { BaseClient } from "wuzapi";

class CustomClient extends BaseClient {
  constructor(config) {
    super(config);

    // Add custom interceptors
    this.axios.interceptors.request.use((config) => {
      console.log("Making request:", config.url);
      return config;
    });
  }
}
```

</details>

<details>
<summary><strong>📝 TypeScript Support</strong></summary>

```typescript
import {
  WuzapiClient,
  SendTextRequest,
  SendMessageResponse,
  GroupInfo,
  User,
} from "wuzapi";

// All API requests and responses are fully typed
const request: SendTextRequest = {
  Phone: "5491155554444",
  Body: "Typed message",
};

const response: SendMessageResponse = await client.chat.sendText(request);
```

</details>

<details>
<summary><strong>🔄 Legacy Aliases</strong></summary>

```typescript
// These are equivalent:
await client.user.check(["5491155554444"]);
await client.users.check(["5491155554444"]); // Alias

await client.chat.sendText({ Phone: "123", Body: "Hi" });
await client.message.sendText({ Phone: "123", Body: "Hi" }); // Alias
```

</details>

---

## 🤝 Contributing

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add some amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

### Development Setup

```bash
# Clone the repository
git clone https://github.com/gusnips/wuzapi-node.git
cd wuzapi

# Install dependencies
bun install

# Run linter
bun run lint

# Run type checker
bun run typecheck

# Build the project
bun run build
```

## 📄 License

MIT License - see the [LICENSE](LICENSE) file for details.

## 🔗 Links

- 📚 [WuzAPI Documentation](https://github.com/asternic/wuzapi)
- 🐛 [Issue Tracker](https://github.com/gusnips/wuzapi-node/issues)
- 💬 [Discussions](https://github.com/gusnips/wuzapi-node/discussions)

---

## 📊 Changelog

See [CHANGELOG.md](CHANGELOG.md) for detailed version history.

---

Made with ❤️ for the WhatsApp automation community.
