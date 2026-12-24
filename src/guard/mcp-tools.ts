/**
 * What an agent can do with one number. Names, fields and behavior are the API an agent reads, so
 * the descriptions are the documentation: say what happens, and what to do next.
 */
import { list, object, text } from "./events.js";
import { phoneForms } from "./policy.js";
import { APP_EVENTS } from "../read-event.js";
import type { Json } from "./events.js";
import type { Chats } from "./mcp-chats.js";

/** Why a tool can't do its job. The agent reads the message, so it says what to do next. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export interface SentMessage {
  id: string;
  to: string;
  status: "sent" | "queued";
  /** When a message that waits should leave. */
  scheduledAt?: string;
  /** The number itself can't send right now, so its backup did. */
  sentFrom?: "backup number";
}

export interface SendOptions {
  skipQueue: boolean;
  /** Makes a retry the same message. Empty when the agent gave none. */
  key: string;
}

/** What a tool can do, as the number behind the token. */
export interface Door {
  /** A wuzapi route: a POST when there is a body, a GET when there isn't. */
  wuzapi(path: string, body?: Json): Promise<unknown>;
  /** One of the guard's own routes. */
  guard(method: string, path: string, body?: Json): Promise<unknown>;
  send(kind: string, to: unknown, body: Json, options: SendOptions): Promise<SentMessage>;
  chats: Chats;
}

/** The part of JSON Schema the tools use. An agent reads it, and the door checks it. */
export interface Field {
  type: "string" | "integer" | "number" | "boolean" | "array";
  description?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  items?: Field;
  minItems?: number;
  maxItems?: number;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  /** What a client reads to decide whether the call needs the person's yes first. */
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean };
  input: Record<string, Field>;
  required?: string[];
  run(door: Door, args: Json): Promise<unknown>;
}

/** Reads of the number's own data. */
const READS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
/** A read that asks WhatsApp about any phone. */
const LOOKS_UP = { ...READS, openWorldHint: true };
/** Reaches a person and leaves nothing behind. */
const SIGNALS = { ...LOOKS_UP, readOnlyHint: false };
/** Replaces or removes something for good. */
const CHANGES = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
/** Reaches somebody outside and can't be taken back. */
const SENDS = { ...CHANGES, openWorldHint: true };

const MAX_BATCH_RECIPIENTS = 25;

/** wuzapi and the guard give times in seconds. */
export const isoOf = (seconds: unknown): string => new Date(Number(seconds) * 1000).toISOString();

const to: Field = {
  type: "string",
  description:
    "Recipient: a phone number in international format (+14155550100), or an address from " +
    "list_chats or find_contact, such as a group.",
  minLength: 1,
};
const words: Field = {
  type: "string",
  description: "The message body.",
  minLength: 1,
  maxLength: 4096,
};
/** What every send takes beside its content. */
const sending: Record<string, Field> = {
  skipQueue: {
    type: "boolean",
    description:
      "Send now instead of waiting in the queue. Only for a message the recipient expects right " +
      "now, such as a confirmation they asked for. Used to write to many people, it increases the " +
      "risk of a block. Default: off.",
  },
  idempotencyKey: {
    type: "string",
    description:
      "Your own unique id for this call, such as a UUID. If the call fails with no answer, call " +
      "again with the same key and the message is sent once.",
    minLength: 1,
    maxLength: 255,
  },
};
const optionsOf = (args: Json): SendOptions => ({
  skipQueue: args.skipQueue === true,
  key: text(args.idempotencyKey),
});

const WAITS =
  "A message to one person waits its turn unless they wrote to this number in the last 24 hours. " +
  'A message that waits comes back as `status: "queued"` with `scheduledAt`, about when it leaves.';

/** Says it in words too: a queued message that reads like a sent one gets sent again. */
const told = (sent: SentMessage): Json => ({
  ...sent,
  ...(sent.status === "queued" && {
    note:
      `Not sent yet. It is waiting its turn and should leave around ${sent.scheduledAt}. ` +
      "Don't send it again. cancel_queued_message takes it back.",
  }),
});

async function sendOne(door: Door, kind: string, args: Json, body: Json): Promise<Json> {
  return told(await door.send(kind, args.to, body, optionsOf(args)));
}

/** A phone as digits, or an address from list_chats as it is. */
export function recipient(value: unknown): string {
  const address = text(value).trim();
  if (address.includes("@")) return address;
  const digits = address.replace(/\D/g, "");
  if (/\p{L}/u.test(address) || !/^[1-9]\d{7,14}$/.test(digits))
    throw new Refused(
      400,
      `"${address}" is not a phone number with its country code. find_contact looks people up by name.`
    );
  return digits;
}

/** Where wuzapi reads each kind of file, and its type when nobody says. */
const MEDIA: Record<string, { field: string; mimeField: string; mimeType: string }> = {
  image: { field: "Image", mimeField: "MimeType", mimeType: "image/jpeg" },
  video: { field: "Video", mimeField: "MimeType", mimeType: "video/mp4" },
  audio: { field: "Audio", mimeField: "mimetype", mimeType: "audio/ogg" },
  document: { field: "Document", mimeField: "MimeType", mimeType: "application/octet-stream" },
};

function mediaBody(args: Json): Json {
  const refuse = (reason: string): never => {
    throw new Refused(400, reason);
  };
  const type = text(args.type);
  const { field, mimeField, mimeType } = MEDIA[type] ?? refuse("`type` is not a kind of file.");
  const [url, base64, caption, mime] = [args.url, args.base64, args.caption, args.mimeType].map(text);
  if (!url === !base64) refuse("Give exactly one of `url` or `base64`.");
  if (url && !/^https?:\/\//i.test(url)) refuse("`url` must start with https:// or http://.");
  if (caption && type !== "image" && type !== "video")
    refuse("WhatsApp shows a caption only under an image or a video. Send the text as its own message.");
  const file =
    url || (base64?.startsWith("data:") ? base64 : `data:${mime || mimeType};base64,${base64}`);
  const named = url && decodeURIComponent(new URL(url).pathname.split("/").at(-1) ?? "");
  return {
    [field]: file,
    ...(caption && { Caption: caption }),
    ...(mime && { [mimeField]: mime }),
    ...(type === "document" && { FileName: text(args.fileName) || named || "file" }),
  };
}

const RECONNECTS =
  "The guard reconnects a number that dropped. If it stays like this, a person can link the phone " +
  "again at /guard/ on this server.";

/** What still works, and who has to act, when a number is not simply connected. */
async function noteOn(door: Door, { Status, RestrictedUntil }: Json): Promise<string | null> {
  if (Status === "connected") return null;
  if (Status === "disconnected") return RECONNECTS;
  if (Status === "none")
    return "A person has to link a phone. They can do it at /guard/ on this server.";
  const { connected, loggedIn } = object(await door.wuzapi("/session/status"));
  if (connected === true && loggedIn === true)
    return (
      "WhatsApp stopped this number from writing first to people. Replies to people who wrote in " +
      "the last 24 hours and group messages still go out. Other messages leave from the backup, or " +
      "wait until the restriction ends. Nobody has to do anything."
    );
  // Only a restriction that ends by itself has an end.
  if (RestrictedUntil != null) return RECONNECTS;
  return (
    "WhatsApp stopped this number, and nothing leaves from it. Its owner has to open WhatsApp on " +
    "the phone and check that it works, then reconnect it at /guard/ on this server."
  );
}

const statusTool: Tool = {
  name: "number_status",
  title: "Get the number's status",
  description:
    "This number's current state: `connected` (ready to send), `disconnected` (the connection " +
    "dropped), `restricted` (WhatsApp limits it, and `note` says what still works) or `none` (no " +
    "phone linked). `canSend` is true when a message to someone new can leave, from this number or " +
    "from its backup. It also says how many new people the number may write to today, how many it " +
    "already did, and how many messages wait.",
  annotations: READS,
  input: {},
  run: async (door) => {
    const number = object(await door.guard("GET", "/guard/number"));
    const backup = object(number.Backup);
    const note = await noteOn(door, number);
    return {
      phone: number.Phone,
      status: number.Status,
      ...(number.RestrictedUntil != null && { restrictedUntil: isoOf(number.RestrictedUntil) }),
      canSend: number.CanSend,
      newPeoplePerDay: number.Limit,
      newPeopleToday: number.UsedToday,
      waiting: number.Waiting,
      ...(number.Backup != null && { backup: { phone: backup.Phone, status: backup.Status } }),
      ...(note && { note }),
    };
  },
};

const checkNumber: Tool = {
  name: "check_number",
  title: "Check whether a phone is on WhatsApp",
  description:
    "Ask WhatsApp whether a phone number has an account, and get its profile picture when it " +
    "does. Countries where a phone has two forms, such as Brazil with and without the extra 9, " +
    "are checked both ways, and the answer has the form that matched.",
  annotations: LOOKS_UP,
  input: {
    phone: { type: "string", description: "The phone number to look up, e.g. +14155550100." },
  },
  required: ["phone"],
  run: async (door, args) => {
    const phone = recipient(args.phone);
    const forms = phoneForms(phone);
    if (!forms.length) throw new Refused(400, "`phone` must be a phone number.");
    const { Users } = object(await door.wuzapi("/user/check", { Phone: forms }));
    const found = list(Users)
      .map(object)
      .find((user) => user.IsInWhatsapp === true);
    if (!found) return { phone, hasWhatsApp: false };
    const matched = text(found.Query).replace(/\D/g, "") || phone;
    // Many people hide their picture, and wuzapi answers that with an error.
    const avatar = await door
      .wuzapi("/user/avatar", { Phone: matched, Preview: false })
      .catch(() => null);
    return { phone: matched, hasWhatsApp: true, avatarUrl: text(object(avatar).url) || null };
  },
};

const findContact: Tool = {
  name: "find_contact",
  title: "Find a person by name",
  description:
    "Find people in this number's contacts by part of their name. Gives the `chat` that the other " +
    "tools take. Up to 20 people.",
  annotations: READS,
  input: { name: { type: "string", description: "Part of the name.", minLength: 2 } },
  required: ["name"],
  run: async (door, args) => ({ contacts: await door.chats.find(text(args.name)) }),
};

const sendMessage: Tool = {
  name: "send_message",
  title: "Send a WhatsApp message",
  description:
    `Send a text message over WhatsApp. ${WAITS} Messages leave one person at a time, 15 to 25 ` +
    "minutes apart unless the owner changed it. Group messages don't wait. A first message to " +
    "someone new also uses one of the day's new people. When there are none left, the call fails " +
    "and says so.",
  annotations: SENDS,
  input: {
    to,
    text: words,
    linkPreview: {
      type: "boolean",
      description: "Show a preview card for the first link in the text. Default: on.",
    },
    ...sending,
  },
  required: ["to", "text"],
  run: (door, args) =>
    sendOne(door, "text", args, {
      Body: args.text,
      ...(args.linkPreview !== undefined && { LinkPreview: args.linkPreview }),
    }),
};

const sendMedia: Tool = {
  name: "send_media",
  title: "Send a photo, video, voice note or file",
  description:
    "Send media over WhatsApp from a public URL or base64 data. `type` chooses the format: " +
    "`image` and `video` can have a caption, `document` uses `fileName`, and `audio` arrives as " +
    `a voice note. ${WAITS} A \`url\` is fetched when the message leaves, so it must still work then.`,
  annotations: SENDS,
  input: {
    to,
    type: {
      type: "string",
      enum: Object.keys(MEDIA),
      description: "Which kind of media to send.",
    },
    url: { type: "string", description: "Public URL of the file. Better than base64 for big files." },
    base64: { type: "string", description: "The file as base64, bare or as a data URI." },
    mimeType: { type: "string", description: "The file's type, e.g. `image/webp`." },
    caption: { type: "string", description: "Text under an image or a video.", maxLength: 1024 },
    fileName: {
      type: "string",
      description: "Documents: the name WhatsApp shows.",
      minLength: 1,
      maxLength: 255,
    },
    ...sending,
  },
  required: ["to", "type"],
  run: (door, args) => sendOne(door, text(args.type), args, mediaBody(args)),
};

const sendBatch: Tool = {
  name: "send_batch",
  title: "Send one text to many recipients",
  description:
    `Send the same text to up to ${MAX_BATCH_RECIPIENTS} recipients in one call. Each one has its ` +
    `own result: \`sent\`, \`queued\` or \`failed\` with the reason. ${WAITS} With \`skipQueue\` they all ` +
    "leave at once, which is what gets numbers blocked.",
  annotations: SENDS,
  input: {
    to: {
      type: "array",
      description: "Recipients. Each gets its own message.",
      items: to,
      minItems: 1,
      maxItems: MAX_BATCH_RECIPIENTS,
    },
    text: { ...words, description: "The message body, the same for everyone." },
    ...sending,
  },
  required: ["to", "text"],
  run: async (door, args) => {
    const results: (SentMessage | { to: string; status: "failed"; error: string })[] = [];
    // One after the other, so they queue in the order they were given.
    for (const person of new Set(list(args.to).map(text))) {
      try {
        results.push(await door.send("text", person, { Body: args.text }, optionsOf(args)));
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        results.push({ to: person, status: "failed", error: error.message });
      }
    }
    const count = (status: string): number =>
      results.filter((result) => result.status === status).length;
    const queued = count("queued");
    return {
      sent: count("sent"),
      queued,
      failed: count("failed"),
      results,
      ...(queued && {
        note: "Queued messages were not sent yet. Each leaves around its `scheduledAt`. Don't send them again.",
      }),
    };
  },
};

const sendLocation: Tool = {
  name: "send_location",
  title: "Send a location pin",
  description: `Send a map pin over WhatsApp. ${WAITS}`,
  annotations: SENDS,
  input: {
    to,
    latitude: { type: "number", minimum: -90, maximum: 90 },
    longitude: { type: "number", minimum: -180, maximum: 180 },
    name: { type: "string", description: "Label shown on the pin.", maxLength: 200 },
    ...sending,
  },
  required: ["to", "latitude", "longitude"],
  run: (door, args) =>
    sendOne(door, "location", args, {
      Latitude: args.latitude,
      Longitude: args.longitude,
      ...(args.name !== undefined && { Name: args.name }),
    }),
};

const sendContact: Tool = {
  name: "send_contact",
  title: "Send a contact card",
  description:
    "Send a contact card (vCard) over WhatsApp, so the recipient can save the number with one " +
    `tap. ${WAITS}`,
  annotations: SENDS,
  input: {
    to,
    name: {
      type: "string",
      description: "Display name on the card.",
      minLength: 1,
      maxLength: 200,
    },
    vcard: {
      type: "string",
      description: "The vCard, e.g. `BEGIN:VCARD\\nVERSION:3.0\\n...\\nEND:VCARD`.",
      minLength: 1,
    },
    ...sending,
  },
  required: ["to", "name", "vcard"],
  run: (door, args) => sendOne(door, "contact", args, { Name: args.name, Vcard: args.vcard }),
};

const sendOtp: Tool = {
  name: "send_otp",
  title: "Send a verification code",
  description:
    "Generate a 6-digit code, send it over WhatsApp and return it. It never waits in the queue. " +
    "Verify it yourself, or hand what the person typed to check_otp. A code lasts 5 minutes, and " +
    "one phone can get a new one once a minute.",
  annotations: SENDS,
  input: {
    to,
    template: {
      type: "string",
      description:
        "Message body. Must have `{code}`. `{minutes}` becomes how long the code lasts. " +
        'Default: "{code} is your verification code. It expires in {minutes} minutes."',
      minLength: 1,
      maxLength: 1000,
    },
  },
  required: ["to"],
  run: async (door, args) => {
    const sent = await door.guard("POST", "/guard/codes", {
      Phone: recipient(args.to),
      Reveal: true,
      ...(args.template !== undefined && { Template: args.template }),
    });
    const { Phone, Code, ExpiresIn, Id } = object(sent);
    return { to: Phone, code: Code, expiresInSeconds: ExpiresIn, messageId: Id };
  },
};

const checkOtp: Tool = {
  name: "check_otp",
  title: "Check a verification code",
  description:
    "Verify a code sent with send_otp and use it up, so it can't work twice. A wrong or expired " +
    "code is an error, never `verified: false`. Five wrong guesses kill the code.",
  annotations: CHANGES,
  input: {
    to,
    code: { type: "string", description: "The code the person typed.", minLength: 4, maxLength: 10 },
  },
  required: ["to", "code"],
  run: async (door, args) => {
    const { Phone } = object(
      await door.guard("POST", "/guard/codes/check", { Phone: recipient(args.to), Code: args.code })
    );
    return { verified: true, to: Phone };
  },
};

const listQueued: Tool = {
  name: "list_queued_messages",
  title: "See what is waiting to be sent",
  description:
    "Every message waiting in this number's queue. `scheduledAt` is about when each one leaves. " +
    "While the number is offline or restricted they stay in the queue, and leave with the same " +
    "spacing when it is back.",
  annotations: READS,
  input: {},
  run: async (door) => ({
    messages: list(await door.guard("GET", "/guard/messages?status=queued"))
      .map(object)
      .map(({ Id, Phone, Type, Preview, Timestamp }) => ({
        id: Id,
        to: Phone,
        type: Type,
        preview: Preview,
        scheduledAt: isoOf(Timestamp),
      })),
  }),
};

const cancelQueued: Tool = {
  name: "cancel_queued_message",
  title: "Cancel a message that hasn't been sent yet",
  description:
    "Take a waiting message out of the queue. If it was a first message to someone new, the day " +
    "gets that new person back. A message that already left can't be canceled.",
  annotations: CHANGES,
  input: {
    id: {
      type: "string",
      description: "Id of the queued message, from the send call or list_queued_messages.",
      minLength: 1,
    },
  },
  required: ["id"],
  run: async (door, { id }) => {
    await door.guard("DELETE", `/guard/messages/${encodeURIComponent(text(id))}`);
    return { id, status: "canceled" };
  },
};

const typing: Tool = {
  name: "typing",
  title: "Show the typing indicator",
  description:
    'Show (or clear) "typing..." in a chat. WhatsApp clears it on its own after a few seconds, so ' +
    "call it again for a long reply.",
  annotations: SIGNALS,
  input: {
    to,
    state: {
      type: "string",
      enum: ["composing", "paused"],
      description: "`composing` shows it, `paused` clears it. Default: composing.",
    },
    recording: { type: "boolean", description: 'Show "recording audio..." instead.' },
  },
  required: ["to"],
  run: async (door, args) => {
    const Phone = recipient(args.to);
    const State = text(args.state) || "composing";
    await door.wuzapi("/chat/presence", {
      Phone,
      State,
      ...(args.recording === true && { Media: "audio" }),
    });
    return { to: Phone, state: State };
  },
};

const markRead: Tool = {
  name: "mark_read",
  title: "Mark messages as read",
  description:
    "Put blue ticks on messages this number received in a chat. Message ids come from " +
    "get_chat_history.",
  annotations: SENDS,
  input: {
    to,
    messageIds: {
      type: "array",
      description: "Ids of the received messages.",
      items: { type: "string", minLength: 1 },
      minItems: 1,
      maxItems: 100,
    },
  },
  required: ["to", "messageIds"],
  run: async (door, args) => {
    const chat = recipient(args.to);
    const ids = list(args.messageIds).map(text);
    // WhatsApp wants the address each message came with, which is often not the phone.
    const saved = await door.chats.history(chat, 100).catch(() => null);
    const places = new Map<string, Json & { Id: string[] }>();
    for (const id of ids) {
      const message = saved?.messages.find((each) => each.id === id);
      const ChatPhone = message?.filedUnder ?? chat;
      const SenderPhone = message?.sender;
      const key = `${ChatPhone} ${SenderPhone}`;
      const place = places.get(key) ?? { ChatPhone, ...(SenderPhone && { SenderPhone }), Id: [] };
      place.Id.push(id);
      places.set(key, place);
    }
    for (const place of places.values()) await door.wuzapi("/chat/markread", place);
    return { to: chat, messageIds: ids };
  },
};

const listChats: Tool = {
  name: "list_chats",
  title: "List the chats the number kept",
  description:
    "The chats this number kept messages from, most recent first: people and groups, with the last " +
    "message of each. Read one with get_chat_history. Someone whose phone WhatsApp hides shows as " +
    "an address ending in @lid until the number learns the phone. Every tool takes both. For chats " +
    "that came along when the phone was linked, `lastMessageAt` is when they were saved here.",
  annotations: READS,
  input: {
    limit: {
      type: "integer",
      description: "How many to return. Up to 100; 20 when left out.",
      minimum: 1,
      maximum: 100,
    },
  },
  run: async (door, args) => ({ chats: await door.chats.recent(Number(args.limit ?? 20)) }),
};

const getChatHistory: Tool = {
  name: "get_chat_history",
  title: "Read a chat's recent messages",
  description:
    "The latest messages of one chat, newest first: what this number received and what it sent, " +
    'from the phone or from an app. `from` is "me" for the ones this number sent.',
  annotations: READS,
  input: {
    chat: {
      type: "string",
      description:
        "The chat: a phone number in international format (+14155550100), or an address from " +
        "list_chats or find_contact.",
      minLength: 1,
    },
    limit: {
      type: "integer",
      description: "How many to return, newest first. Up to 100; 50 when left out.",
      minimum: 1,
      maximum: 100,
    },
  },
  required: ["chat"],
  run: async (door, args) => {
    const chat = recipient(args.chat);
    const { messages, complete } = await door.chats.history(chat, Number(args.limit ?? 50));
    return {
      chat,
      messages: messages.map(({ id, from, name, at, type, text: body }) => ({
        id,
        from,
        ...(name && { name }),
        at,
        ...(type && { type }),
        text: body,
      })),
      ...(!complete && {
        note:
          "What this person wrote may be missing: WhatsApp keeps it under another address, and " +
          "the number has to be connected to look it up.",
      }),
    };
  },
};

const getWebhook: Tool = {
  name: "get_webhook",
  title: "Get the webhook endpoint",
  description:
    "The address this number's events are sent to, which events it gets, and how the deliveries are " +
    "going. `enabled` is false once 10 events in a row could not be delivered: new events are lost " +
    "until the address is fixed and set_webhook is called again. `webhook` is null when there is none.",
  annotations: READS,
  input: {},
  run: async (door) => {
    const hook = await door.guard("GET", "/guard/webhook");
    if (hook == null) return { webhook: null };
    const { Url, Events, Enabled, Waiting, LastError, LastDeliveredAt } = object(hook);
    return {
      webhook: {
        url: Url,
        events: Events,
        enabled: Enabled,
        waiting: Waiting,
        lastError: LastError,
        lastDeliveredAt: LastDeliveredAt == null ? null : isoOf(LastDeliveredAt),
      },
    };
  },
};

const setWebhook: Tool = {
  name: "set_webhook",
  title: "Register the webhook endpoint",
  description:
    "Send this number's events to a URL. The answer has the signing secret only the first time and " +
    "when you rotate it, so keep it: it is how the app knows a request is really from here. " +
    "Calling this again changes the URL or the events and keeps the secret. One number has one " +
    "webhook, so this replaces the address in use.",
  annotations: SENDS,
  input: {
    url: {
      type: "string",
      description: "Where to POST events, e.g. https://api.example.com/webhooks/whatsapp.",
      minLength: 1,
    },
    events: {
      type: "array",
      description:
        "Which events to send, e.g. message.received. All of them when left out, even if it had " +
        "fewer before.",
      items: { type: "string", enum: [...APP_EVENTS] },
      minItems: 1,
      maxItems: APP_EVENTS.length,
    },
    rotateSecret: {
      type: "boolean",
      description: "Make a new signing secret and return it. The old one stops working.",
    },
  },
  required: ["url"],
  run: async (door, args) => {
    const saved = await door.guard("PUT", "/guard/webhook", {
      Url: args.url,
      ...(args.events !== undefined && { Events: args.events }),
      ...(args.rotateSecret === true && { RotateSecret: true }),
    });
    const { Url, Events, Secret } = object(saved);
    return { url: Url, events: Events, ...(Secret !== undefined && { secret: Secret }) };
  },
};

const getSupabaseHook: Tool = {
  name: "get_supabase_hook",
  title: "Get the Supabase phone-code hook",
  description:
    "The hook Supabase Auth calls to send a phone code: its URL, the message template, and " +
    "`statusUrl`, which says whether a code would go out right now. `hook` is null when there is none.",
  annotations: READS,
  input: {},
  run: async (door) => {
    const hook = await door.guard("GET", "/guard/supabase");
    const { Url, StatusUrl, Template } = object(hook);
    return { hook: hook == null ? null : { url: Url, statusUrl: StatusUrl, template: Template } };
  },
};

const setSupabaseHook: Tool = {
  name: "set_supabase_hook",
  title: "Send Supabase phone codes over WhatsApp",
  description:
    "Create or change the hook that lets a Supabase project send its phone sign-in codes over " +
    "WhatsApp instead of SMS. Supabase keeps making and checking the code. In Supabase, open " +
    "Authentication, then Auth Hooks, add a Send SMS hook, and give it the `url` and the `secret` " +
    "from this answer. The secret comes only the first time and when you rotate it.",
  annotations: CHANGES,
  input: {
    template: {
      type: "string",
      description: 'The message. Must have `{code}`. Default: "{code} is your verification code."',
      minLength: 1,
      maxLength: 1000,
    },
    rotateSecret: {
      type: "boolean",
      description: "Make a new secret and return it. The old one still works for 24 hours.",
    },
  },
  run: async (door, args) => {
    const saved = await door.guard("PUT", "/guard/supabase", {
      ...(args.template !== undefined && { Template: args.template }),
      ...(args.rotateSecret === true && { RotateSecret: true }),
    });
    const { Url, StatusUrl, Template, Secret } = object(saved);
    return {
      url: Url,
      statusUrl: StatusUrl,
      template: Template,
      ...(Secret !== undefined && { secret: Secret }),
    };
  },
};

/** In the order an agent sees them. */
export const TOOLS: readonly Tool[] = [
  statusTool,
  sendMessage,
  sendMedia,
  sendBatch,
  sendLocation,
  sendContact,
  listQueued,
  cancelQueued,
  findContact,
  listChats,
  getChatHistory,
  markRead,
  typing,
  checkNumber,
  sendOtp,
  checkOtp,
  getWebhook,
  setWebhook,
  getSupabaseHook,
  setSupabaseHook,
];
