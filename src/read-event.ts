/**
 * Turns what wuzapi posts into one small event an app can use: a message that
 * arrived, a delivery receipt, a number that connected or went away.
 *
 * wuzapi hands over WhatsApp's own structures, and they are full of traps: a
 * person can appear as a private id (LID) instead of a phone, a disappearing
 * message hides one level down, and plumbing travels in the same envelope as
 * words. Everything here reads defensively, because those structures change with
 * the wuzapi version. What it can't read comes out as `null`, never as an error.
 */
import { list, object, parseObject, text } from "./guard/events.js";
import type { Json } from "./guard/events.js";

const DAY_MS = 86_400_000;
/** WhatsApp drops a file from its servers after some weeks, so nobody asks for one after this. */
export const MEDIA_TTL_MS = 30 * DAY_MS;

export type ChatMessageType =
  | "text"
  | "image"
  | "video"
  | "audio"
  | "document"
  | "location"
  | "contact"
  | "sticker"
  | "reaction"
  | "poll"
  | "other";

/** One WhatsApp message. A file comes as its details only, never as its bytes. */
export interface ChatMessage {
  /** WhatsApp's id for the message. */
  id: string;
  /** The conversation: a phone for a person, `...@g.us` for a group, `...@lid` for a person whose phone WhatsApp hides. */
  chat: string;
  /** Who wrote it, in the same forms. */
  from: string;
  /** True when this number wrote it: on the phone, in WhatsApp Web or through an app. */
  fromMe: boolean;
  isGroup: boolean;
  /** The name the sender shows on WhatsApp. */
  pushName?: string;
  /** When it was written, as an ISO date. */
  timestamp: string;
  type: ChatMessageType;
  text?: string;
  /** The words under a photo, a video or a document. */
  caption?: string;
  media?: {
    mimeType?: string;
    fileName?: string;
    /** How long an audio or a video lasts. */
    seconds?: number;
    bytes?: number;
    /** A voice note, not an audio file. */
    voice?: true;
    /**
     * WhatsApp still has the file and the event says how to fetch it. Behind the
     * guard, get it with `GET /guard/media/{id}`. Left out after 30 days.
     */
    downloadable?: true;
  };
}

/** A number in wuzapi. `phone` is null until the guard learns it. */
export interface NumberRef {
  /** The wuzapi user id. */
  id: string;
  phone: string | null;
}

/**
 * Why a number stopped working.
 * - `connection_lost`: it dropped and did not come back.
 * - `session_closed`: somebody closed its session in wuzapi. Only a person connects it again.
 * - `wuzapi_unreachable`: wuzapi itself does not answer.
 * - `unlinked`: it left the phone's linked devices.
 * - `session_ended`: the link is gone and WhatsApp's reason never got here.
 * - `temporary_ban`, `locked`, `banned`: WhatsApp closed the account, for now or for good.
 * - `reachout_timelock`: WhatsApp doesn't let it write to new people for now.
 */
export const DOWN_REASONS = [
  "connection_lost",
  "session_closed",
  "wuzapi_unreachable",
  "unlinked",
  "session_ended",
  "temporary_ban",
  "locked",
  "banned",
  "reachout_timelock",
] as const;
export type DownReason = (typeof DOWN_REASONS)[number];

/** What changed about a number's connection. */
export interface NumberChange {
  /** When the trouble started. On `number.connected`, when the outage that just ended began, or null if there was none. */
  downSince: string | null;
  /** Null on `number.connected`. */
  reason: DownReason | null;
  /** When WhatsApp said a restriction ends, if it said. */
  until: string | null;
}

/** What comes in `data`, by event type. */
export interface AppEventData {
  /** Every message of the number's chats, the ones it sent included: look at `fromMe`. */
  "message.received": ChatMessage;
  /**
   * A message that waited in the guard's queue has left. `to` is what your app wrote when
   * it sent it, and `sentFrom` is the number it left from.
   */
  "message.sent": { messageId: string; to: string; sentFrom: NumberRef };
  /**
   * A message that waited in the guard's queue will not leave. `unknown` means it
   * may have arrived: check the chat before you send it again.
   */
  "message.failed": {
    messageId: string;
    to: string;
    sentFrom: NumberRef;
    status: "failed" | "unknown" | "canceled";
    error: string | null;
  };
  /** WhatsApp confirms several messages at once. */
  "message.status": { messageIds: string[]; chat: string; status: "delivered" | "read" | "played" };
  "number.connected": NumberChange;
  "number.disconnected": NumberChange;
  "number.logged_out": NumberChange;
  "number.restricted": NumberChange;
  /** The phone finished sending its old chats after pairing. */
  "number.history_synced": Record<string, never>;
}

export type AppEventType = keyof AppEventData;

/** An event, told apart by `type`: check it and `data` has the right fields. */
export type AppEvent = {
  [T in AppEventType]: {
    /** The same event always has the same id, so keep it and skip the repeats. */
    id: string;
    type: T;
    /** When it happened, as an ISO date. */
    at: string;
    number: NumberRef;
    data: AppEventData[T];
  };
}[AppEventType];

export const APP_EVENTS = [
  "message.received",
  "message.sent",
  "message.failed",
  "message.status",
  "number.connected",
  "number.disconnected",
  "number.logged_out",
  "number.restricted",
  "number.history_synced",
] as const satisfies readonly AppEventType[];

// The envelope

/** What wuzapi posted, whichever way: a form (its default) or JSON, as text or already parsed. */
export interface RawEvent {
  userId: string;
  type: string;
  event: Json;
}

export function parseRawEvent(raw: unknown): RawEvent | null {
  const outer =
    typeof raw === "string"
      ? (parseObject(raw) ?? Object.fromEntries(new globalThis.URLSearchParams(raw)))
      : object(raw);
  const inner = typeof outer.jsonData === "string" ? parseObject(outer.jsonData) : outer;
  const type = text(inner?.type);
  if (!inner || !type) return null;
  return { userId: text(outer.userID), type, event: object(inner.event) };
}

// Values and addresses

const filled = (value: unknown): string | undefined => text(value) || undefined;

/** Go writes some whole numbers as text. */
function amount(value: unknown): number | undefined {
  const read = typeof value === "string" && value !== "" ? Number(value) : value;
  return typeof read === "number" && Number.isFinite(read) ? read : undefined;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** An unreadable time becomes now, rather than an invalid date in the app. */
function isoTime(value: unknown, now: number): string {
  const at = Date.parse(text(value));
  return iso(Number.isNaN(at) ? now : at);
}

const PHONE = /^[1-9]\d{5,14}@s\.whatsapp\.net$/;
const LID = /^\d+@lid$/;

/** `5511...:13@s.whatsapp.net` names one of a person's devices. The person is the rest. */
const withoutDevice = (jid: string): string => jid.replace(/:[^@]*@/, "@");

/** The form an app can send to: digits for a phone, the whole address for a group or a LID. */
export const publicAddress = (jid: string): string =>
  withoutDevice(jid).replace(/@s\.whatsapp\.net$/, "");

/** WhatsApp gives a person's two addresses in no fixed order. The phone wins when there is one. */
function preferPhone(jid: string, ...others: unknown[]): string {
  const first = withoutDevice(jid);
  if (!first.endsWith("@lid")) return first;
  return (
    others.map((other) => withoutDevice(text(other))).find((other) => PHONE.test(other)) ?? first
  );
}

// What a message says

const KINDS: Record<string, ChatMessageType> = {
  conversation: "text",
  extendedTextMessage: "text",
  imageMessage: "image",
  videoMessage: "video",
  // A round video note: a video in every field, drawn as a circle on the phone.
  ptvMessage: "video",
  audioMessage: "audio",
  documentMessage: "document",
  locationMessage: "location",
  liveLocationMessage: "location",
  contactMessage: "contact",
  contactsArrayMessage: "contact",
  stickerMessage: "sticker",
  reactionMessage: "reaction",
  pollCreationMessage: "poll",
  pollCreationMessageV2: "poll",
  pollCreationMessageV3: "poll",
  pollCreationMessageV5: "poll",
  pollCreationMessageV6: "poll",
};

type FileKind = "image" | "video" | "audio" | "document" | "sticker";
const isFile = (type: ChatMessageType): type is FileKind =>
  ["image", "video", "audio", "document", "sticker"].includes(type);

/** Wrappers with the real message one level down, in `message`. */
const WRAPPERS = [
  "deviceSentMessage",
  "botInvokeMessage",
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "spoilerMessage",
  "groupMentionedMessage",
  "audioStickerMessage",
  "lottieStickerMessage",
  "documentWithCaptionMessage",
  "editedMessage",
  "associatedChildMessage",
];

/**
 * Edits, deletions, keys, and the header of an album, whose photos arrive as
 * messages of their own. An edit has an id of its own, so passing it on as a
 * message would show the same text twice.
 */
const PLUMBING = ["protocolMessage", "senderKeyDistributionMessage", "albumMessage"];

function unwrap(message: Json): Json {
  for (const wrapper of WRAPPERS) {
    const inner = object(object(message[wrapper]).message);
    if (Object.keys(inner).length > 0) return unwrap(inner);
  }
  return message;
}

/** Keys can ride along with real words, so a message is dropped only when it has nothing else. */
const carriesContent = (message: Json): boolean =>
  Object.keys(message).some(
    (name) => name in KINDS || (name.endsWith("Message") && !PLUMBING.includes(name))
  );

interface Content {
  type: ChatMessageType;
  /** The part that describes a file on WhatsApp's servers. */
  file?: Json;
  text?: string;
  caption?: string;
}

/** With a file on top, a business's words are its caption. Without one they are the text. */
function headed(words: unknown[], header: Json): Content {
  const said = words.map(text).filter(Boolean).join("\n\n");
  const files = [
    ["DocumentMessage", "document"],
    ["ImageMessage", "image"],
    ["VideoMessage", "video"],
  ] as const;
  for (const [branch, type] of files) {
    const file = object(header[branch]);
    if (Object.keys(file).length > 0) return { type, file, ...(said && { caption: said }) };
  }
  return said ? { type: "text", text: said } : { type: "other" };
}

/**
 * Templates, buttons and interactive messages: the title, the body and the footer
 * people see. Buttons are actions, not words, so they stay out. The capital
 * letters are Go's: it writes these fields under their names in its own code.
 */
function businessContent(message: Json): Content {
  if (message.templateMessage) {
    const template = object(message.templateMessage);
    const hydrated = object(
      template.hydratedTemplate ?? object(template.Format).HydratedFourRowTemplate
    );
    const title = object(hydrated.Title);
    return headed(
      [title.HydratedTitleText, hydrated.hydratedContentText, hydrated.hydratedFooterText],
      title
    );
  }
  if (message.buttonsMessage) {
    const buttons = object(message.buttonsMessage);
    const header = object(buttons.Header);
    return headed([header.Text, buttons.contentText, buttons.footerText], header);
  }
  if (message.interactiveMessage) {
    const interactive = object(message.interactiveMessage);
    const header = object(interactive.header);
    return headed(
      [header.title, object(interactive.body).text, object(interactive.footer).text],
      object(header.Media)
    );
  }
  return { type: "other" };
}

function readContent(message: Json): Content {
  const kind = Object.keys(message).find((name) => name in KINDS);
  const type = kind && KINDS[kind];
  if (!type) return businessContent(message);
  const node = object(message[kind]);
  const said = text(node.text) || text(message.conversation);
  const caption = text(node.caption);
  return {
    type,
    ...(isFile(type) && { file: node }),
    ...(said && { text: said }),
    ...(caption && { caption }),
  };
}

/** Where a file is on WhatsApp's servers, and the keys that open it. It never leaves the guard. */
export interface MediaRef {
  /** Which of wuzapi's download routes has the right keys. A video note uses a video's. */
  kind: FileKind;
  directPath: string;
  mediaKey: string;
  fileEncSha256: string;
  fileSha256: string;
  bytes?: number;
  mimeType?: string;
  fileName?: string;
}

/** The name of a document. Some apps fill in only the title. */
const fileName = (file: Json): string | undefined => filled(file.fileName) ?? filled(file.title);

/** Null unless the message has all four values WhatsApp's download needs. */
function mediaRef({ type, file }: Content): MediaRef | null {
  if (!file || !isFile(type)) return null;
  const directPath = text(file.directPath);
  const mediaKey = text(file.mediaKey);
  const fileEncSha256 = text(file.fileEncSHA256);
  const fileSha256 = text(file.fileSHA256);
  if (!directPath || !mediaKey || !fileEncSha256 || !fileSha256) return null;
  const bytes = amount(file.fileLength);
  const mimeType = filled(file.mimetype);
  const name = fileName(file);
  return {
    kind: type,
    directPath,
    mediaKey,
    fileEncSha256,
    fileSha256,
    ...(bytes !== undefined && { bytes }),
    ...(mimeType && { mimeType }),
    ...(name && { fileName: name }),
  };
}

function mediaDetails(content: Content, canDownload: boolean): ChatMessage["media"] {
  const file = content.file ?? {};
  const mimeType = filled(file.mimetype);
  const name = fileName(file);
  const seconds = amount(file.seconds);
  const bytes = amount(file.fileLength);
  const media: ChatMessage["media"] = {
    ...(mimeType && { mimeType }),
    ...(name && { fileName: name }),
    ...(seconds !== undefined && { seconds }),
    ...(bytes !== undefined && { bytes }),
    ...(file.PTT === true && { voice: true }),
    ...(canDownload && { downloadable: true }),
  };
  return Object.keys(media).length > 0 ? media : undefined;
}

/** Status posts and channels come as messages too, and nobody wrote those to this number. */
const isChat = (jid: string): boolean => jid !== "status@broadcast" && !jid.endsWith("@newsletter");

/** One `Message` event, and what it takes to fetch its file. */
export function readMessage(
  event: Json,
  now: number
): { message: ChatMessage; ref: MediaRef | null } | null {
  const info = object(event.Info);
  const id = text(info.ID);
  const chat = text(info.Chat);
  const body = unwrap(object(event.Message));
  if (!id || !chat || !isChat(chat) || !carriesContent(body)) return null;

  const content = readContent(body);
  const fromMe = info.IsFromMe === true;
  const pushName = text(info.PushName);
  const timestamp = isoTime(info.Timestamp, now);
  const ref = Date.parse(timestamp) > now - MEDIA_TTL_MS ? mediaRef(content) : null;
  const media = mediaDetails(content, ref !== null);
  const message: ChatMessage = {
    id,
    // On a message this number wrote, `SenderAlt` is its own phone. The other person is `RecipientAlt`.
    chat: publicAddress(preferPhone(chat, fromMe ? info.RecipientAlt : info.SenderAlt)),
    from: publicAddress(preferPhone(text(info.Sender) || chat, info.SenderAlt)),
    fromMe,
    isGroup: info.IsGroup === true,
    ...(pushName && { pushName }),
    timestamp,
    type: content.type,
    ...(content.text && { text: content.text }),
    ...(content.caption && { caption: content.caption }),
    ...(media && { media }),
  };
  return { message, ref };
}

/** The files in a pairing sync. After a new pairing, what people sent meanwhile comes only there. */
export function filesInSync(event: Json, now: number): { id: string; at: number; ref: MediaRef }[] {
  return list(object(event.Data).conversations).flatMap((conversation) =>
    list(object(conversation).messages).flatMap((entry) => {
      const info = object(object(entry).message);
      const id = text(object(info.key).ID);
      const at = (amount(info.messageTimestamp) ?? 0) * 1000;
      if (!id || at <= now - MEDIA_TTL_MS) return [];
      const ref = mediaRef(readContent(unwrap(object(info.message))));
      return ref ? [{ id, at, ref }] : [];
    })
  );
}

// Who is behind a LID

export interface Alias {
  lid: string;
  phone: string;
}

function pair(...addresses: unknown[]): Alias[] {
  const jids = addresses.map((address) => withoutDevice(text(address)));
  const lid = jids.find((jid) => LID.test(jid));
  const phone = jids.find((jid) => PHONE.test(jid));
  return lid && phone ? [{ lid, phone: publicAddress(phone) }] : [];
}

/** The two addresses of one person, when an event has both. Never the number's own pair. */
export function readAliases({ type, event }: RawEvent): Alias[] {
  if (type === "Message") {
    const info = object(event.Info);
    return info.IsFromMe === true
      ? pair(info.Chat, info.RecipientAlt)
      : pair(info.Sender, info.SenderAlt, info.Chat);
  }
  if (type !== "HistorySync") return [];
  const data = object(event.Data);
  const phones = new Map(
    list(data.phoneNumberToLidMappings)
      .flatMap((item) => pair(object(item).pnJID, object(item).lidJID))
      .map(({ lid, phone }) => [lid, phone])
  );
  // Only people who wrote to this number. The sync names many more, and they are nobody's business.
  return list(data.conversations).flatMap((item) => {
    const chat = object(item);
    const theyWrote = list(chat.messages).some((entry) => {
      const info = object(object(entry).message);
      return object(info.key).fromMe !== true && carriesContent(unwrap(object(info.message)));
    });
    if (!theyWrote) return [];
    const direct = pair(chat.ID, chat.pnJID, chat.lidJID);
    const phone = phones.get(withoutDevice(text(chat.ID)));
    return direct.length || !phone ? direct : [{ lid: withoutDevice(text(chat.ID)), phone }];
  });
}

// Receipts

/** Null for the number's own reading habits, which wuzapi reports the same way. */
export function readReceipt({ type, event }: RawEvent): AppEventData["message.status"] | null {
  if (type !== "Receipt" && type !== "ReadReceipt") return null;
  const said = text(event.Type);
  const status = said === "" || said === "delivery" ? "delivered" : said;
  if (status !== "delivered" && status !== "read" && status !== "played") return null;
  const source = object(event.MessageSource);
  const chat = text(event.Chat) || text(source.Chat);
  const messageIds = list(event.MessageIDs).map(text).filter(Boolean);
  if (!chat || messageIds.length === 0) return null;
  const others = [event.SenderAlt, source.SenderAlt, event.RecipientAlt, source.RecipientAlt];
  return { messageIds, chat: publicAddress(preferPhone(chat, ...others)), status };
}

// The connection

/** What one event says about a number's connection. */
export type ConnectionSign =
  | { state: "connected" }
  /** The restriction on writing to new people is over. The connection never went away. */
  | { state: "unlocked" }
  | { state: "disconnected" | "logged_out"; reason: DownReason }
  | { state: "restricted"; reason: DownReason; until: number | null };

const later = (at: number, now: number): number | null => (at > now ? at : null);

export function readConnection({ type, event }: RawEvent, now: number): ConnectionSign | null {
  switch (type) {
    case "Connected":
      return { state: "connected" };
    case "Disconnected":
    case "ConnectFailure":
    case "StreamReplaced":
      return { state: "disconnected", reason: "connection_lost" };
    // 403 is a locked account and 406 a banned one. 401 is the phone removing the link.
    case "LoggedOut":
      if (event.Reason === 403) return { state: "restricted", reason: "locked", until: null };
      if (event.Reason === 406) return { state: "restricted", reason: "banned", until: null };
      return { state: "logged_out", reason: "unlinked" };
    // `Expire` is a Go duration, in nanoseconds.
    case "TemporaryBan": {
      const until = later(now + (amount(event.Expire) ?? 0) / 1e6, now);
      return { state: "restricted", reason: "temporary_ban", until };
    }
    // When the restriction ends, whatsmeow leaves `is_active` out instead of writing false.
    case "AccountReachoutTimelock": {
      if (event.is_active !== true && event.IsActive !== true) return { state: "unlocked" };
      const until = later((amount(event.time_enforcement_ends) ?? 0) * 1000, now);
      return { state: "restricted", reason: "reachout_timelock", until };
    }
    default:
      return null;
  }
}

// Events for the app

/** One event for the app. `key` is what makes it this event and no other. */
export function appEvent<T extends AppEventType>(
  type: T,
  number: NumberRef,
  key: string,
  at: number,
  data: AppEventData[T]
): { id: string; type: T; at: string; number: NumberRef; data: AppEventData[T] } {
  return { id: `${type}:${number.id}:${key}`, type, at: iso(at), number, data };
}

/** A batch of receipts is named by its two ends, so the id stays short however many it has. */
export const receiptKey = ({ status, messageIds }: AppEventData["message.status"]): string =>
  [status, messageIds.length, ...new Set([messageIds[0], messageIds.at(-1)])].join(":");

/**
 * Reads one webhook from wuzapi, for an app that has no guard in front of it.
 * `raw` is the request's body as text, or the object your framework made of it.
 *
 * ```ts
 * const event = readEvent(await request.text());
 * if (event?.type === "message.received") console.log(event.data.text);
 * ```
 *
 * Null when nothing in it is news for an app. Two things only the guard can do:
 * `number.disconnected` comes here on every short drop, and most of those end by
 * themselves in seconds, and `message.sent` and `message.failed` don't exist.
 */
export function readEvent(raw: unknown, now = Date.now()): AppEvent | null {
  const parsed = parseRawEvent(raw);
  if (!parsed) return null;
  const { type, event } = parsed;
  const number: NumberRef = { id: parsed.userId, phone: null };

  if (type === "Message") {
    const read = readMessage(event, now);
    if (!read) return null;
    const { message } = read;
    return appEvent("message.received", number, message.id, Date.parse(message.timestamp), message);
  }
  const receipt = readReceipt(parsed);
  if (receipt) {
    const at = Date.parse(isoTime(event.Timestamp, now));
    return appEvent("message.status", number, receiptKey(receipt), at, receipt);
  }
  if (type === "OfflineSyncCompleted")
    return appEvent("number.history_synced", number, String(now), now, {});
  const sign = readConnection(parsed, now);
  if (!sign) return null;
  const state = sign.state === "unlocked" ? "connected" : sign.state;
  return appEvent(`number.${state}`, number, String(now), now, {
    downSince: state === "connected" ? null : iso(now),
    reason: "reason" in sign ? sign.reason : null,
    until: "until" in sign && sign.until !== null ? iso(sign.until) : null,
  });
}

/** A row of `GET /chat/history`. The name of the last field depends on the wuzapi version. */
export interface HistoryRow {
  message_id: string;
  chat_jid: string;
  sender_jid?: string;
  message_type: string;
  text_content: string;
  timestamp: string;
  data_json?: string;
  datajson?: string;
}

/**
 * Reads one row of a chat's history in the same shape as `message.received`, so
 * an app that was down can catch up with the code it already has. `ownPhone` is
 * the number's own phone, for the messages it sent.
 *
 * Null for a row that is not a message, such as a deletion.
 */
export function readHistoryMessage(
  row: HistoryRow,
  ownPhone: string,
  now = Date.now()
): ChatMessage | null {
  if (!row.message_id || !row.chat_jid) return null;
  const mine = row.sender_jid === "me";
  // What the row itself knows. A message sent through wuzapi has little more than this.
  const known = {
    ID: row.message_id,
    Chat: row.chat_jid,
    Timestamp: row.timestamp,
    IsGroup: row.chat_jid.endsWith("@g.us"),
    ...(mine && { IsFromMe: true, Sender: `${ownPhone}@s.whatsapp.net` }),
  };
  const kept = parseObject(row.data_json || row.datajson || "");
  if (kept && kept.Message)
    return readMessage({ ...kept, Info: { ...known, ...object(kept.Info) } }, now)?.message ?? null;

  const type = Object.values(KINDS).find((kind) => kind === row.message_type) ?? "other";
  // wuzapi writes `:image:` where a file has no caption.
  const said = row.text_content === `:${row.message_type}:` ? "" : row.text_content;
  const captioned = type === "image" || type === "video" || type === "document";
  const sender = mine ? ownPhone : publicAddress(row.sender_jid || row.chat_jid);
  return {
    id: row.message_id,
    chat: publicAddress(row.chat_jid),
    from: sender,
    fromMe: mine || sender === ownPhone,
    isGroup: known.IsGroup,
    timestamp: isoTime(row.timestamp, now),
    type,
    ...(said && type === "text" && { text: said }),
    ...(said && captioned && { caption: said }),
  };
}
