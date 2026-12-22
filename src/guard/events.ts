/**
 * What the guard reads in wuzapi's events: who wrote, which phone hides behind
 * a LID, and whether WhatsApp restricted the number. It keeps no text and no names.
 */
import { personKey } from "./policy.js";

export type Json = Record<string, unknown>;

export interface GuardEvent {
  userId: string;
  type: string;
  /** People who wrote to the number, and when. */
  heard: { person: string; at: number }[];
  /** People the number already talks to, from the pairing sync or a message sent by hand. */
  known: string[];
  /** WhatsApp's private ids (LIDs) and the phones they stand for. */
  aliases: { lid: string; phone: string }[];
  /** The phone that just paired. */
  paired?: string;
  /** WhatsApp locked or banned the number, for now or for good. */
  restricted: boolean;
}

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Readers for JSON from outside: a missing or odd value reads as an empty one.
export const object = (value: unknown): Json => (isObject(value) ? value : {});
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const text = (value: unknown): string => (typeof value === "string" ? value : "");

export function parseObject(raw: string): Json | null {
  try {
    const value: unknown = JSON.parse(raw);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** The phone and the LID among several addresses of one person, whichever came first. */
function identify(addresses: unknown[]): { person: string | null; lid?: string; phone?: string } {
  const keys = addresses
    .map((address) => (text(address) ? personKey(text(address)) : null))
    .filter((key): key is string => key !== null);
  const lid = keys.find((key) => key.endsWith("@lid"));
  const phone = keys.find((key) => !key.endsWith("@lid"));
  return { person: phone ?? lid ?? null, ...(lid && { lid }), ...(phone && { phone }) };
}

/** A reaction or an edit is an event, but nobody wrote a message. */
function carriesContent(message: Json): boolean {
  const silent = new Set([
    "messageContextInfo",
    "senderKeyDistributionMessage",
    "protocolMessage",
    "reactionMessage",
    "encReactionMessage",
    "pollUpdateMessage",
  ]);
  return Object.entries(message).some(([name, value]) => value != null && !silent.has(name));
}

/** wuzapi posts a form by default, and plain JSON when WEBHOOK_FORMAT is "json". */
export function parseEvent(contentType: string, raw: string, now: number): GuardEvent | null {
  let envelope: Json | null;
  let userId: string;
  if (contentType.includes("json")) {
    envelope = parseObject(raw);
    userId = text(envelope?.userID);
  } else {
    const form = new URLSearchParams(raw);
    envelope = parseObject(form.get("jsonData") ?? "");
    userId = form.get("userID") ?? "";
  }
  const type = text(envelope?.type);
  if (!envelope || !type || !userId) return null;

  const event = object(envelope.event);
  const read: GuardEvent = { userId, type, heard: [], known: [], aliases: [], restricted: false };
  const alias = (who: { lid?: string; phone?: string }): void => {
    if (who.lid && who.phone) read.aliases.push({ lid: who.lid, phone: who.phone });
  };

  switch (type) {
    case "Message": {
      const info = object(event.Info);
      const mine = info.IsFromMe === true;
      if (info.IsGroup === true || personKey(text(info.Chat)) === null) break;
      const who = identify([info.Chat, mine ? info.RecipientAlt : info.SenderAlt]);
      if (!who.person) break;
      alias(who);
      if (mine) read.known.push(who.person);
      else if (carriesContent(object(event.Message))) {
        const at = Date.parse(text(info.Timestamp));
        read.heard.push({ person: who.person, at: Number.isNaN(at) ? now : Math.min(at, now) });
      }
      break;
    }
    case "HistorySync": {
      const data = object(event.Data);
      const phones = new Map<string, string>();
      for (const pair of list(data.phoneNumberToLidMappings)) {
        const who = identify([object(pair).pnJID, object(pair).lidJID]);
        if (who.lid && who.phone) phones.set(who.lid, who.phone);
      }
      for (const item of list(data.conversations)) {
        const chat = object(item);
        if (personKey(text(chat.ID)) === null) continue;
        const theyWrote = list(chat.messages).some((entry) => {
          const message = object(object(entry).message);
          return object(message.key).fromMe !== true && carriesContent(object(message.message));
        });
        if (!theyWrote) continue;
        const who = identify([chat.ID, chat.pnJID, chat.lidJID]);
        const phone = who.phone ?? (who.lid && phones.get(who.lid));
        alias({ ...who, ...(phone && { phone }) });
        const person = phone ?? who.lid;
        if (person) read.known.push(person);
      }
      break;
    }
    case "PairSuccess": {
      const phone = personKey(text(event.ID));
      if (phone) read.paired = phone;
      break;
    }
    // 403 is a locked account and 406 a banned one. 401 is an ordinary logout.
    case "LoggedOut":
      read.restricted = event.Reason === 403 || event.Reason === 406;
      break;
    case "TemporaryBan":
      read.restricted = true;
      break;
  }
  return read;
}
