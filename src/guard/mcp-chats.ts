/**
 * Reads the chats wuzapi saved, one chat per person.
 *
 * wuzapi files one person in pieces: what you send under their phone, and what they write under the
 * private id WhatsApp gives them, the LID. The guard learns which LID is which phone from the events,
 * so before the first event it knows none. This asks wuzapi too, and then reads the saved messages.
 */
import { list, object, parseObject, text } from "./events.js";
import { Refused } from "./mcp-tools.js";
import { personKey, phoneForms } from "./policy.js";
import type { Json } from "./events.js";
import type { GuardHost } from "./host.js";

export interface ChatSummary {
  /** What the other tools take: a phone, or the address of a group or of someone whose phone is hidden. */
  chat: string;
  name?: string;
  isGroup: boolean;
  lastMessageAt: string;
  lastMessage: string;
}

export interface ChatMessage {
  id: string;
  /** "me", or who wrote it. */
  from: string;
  name?: string;
  at: string;
  /** Anything but "text": image, audio, reaction and so on. */
  type?: string;
  text: string;
}

/** A saved message, and where wuzapi filed it. */
export interface SavedMessage extends ChatMessage {
  filedUnder: string;
  sender: string;
}

export interface History {
  /** Newest first. */
  messages: SavedMessage[];
  /** False when nobody could say whether this person has a LID, so what they wrote may be missing. */
  complete: boolean;
}

export interface Chats {
  recent(limit: number): Promise<ChatSummary[]>;
  history(chat: string, limit: number): Promise<History>;
  find(name: string): Promise<{ chat: string; name: string }[]>;
}

type Wuzapi = (path: string, body?: Json) => Promise<unknown>;

const isLid = (address: string): boolean => address.endsWith("@lid");
/** `5511...:7@s.whatsapp.net` is one device of a person. */
const withoutDevice = (jid: string): string => jid.replace(/:\d+(?=@)/, "");
const plain = (words: string): string => words.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const isGone = (error: unknown): boolean => error instanceof Refused && error.status === 404;

/** The form people dial, for a phone. Anything else is already an address. */
const display = (person: string): string => phoneForms(person).at(-1) ?? person;

/** wuzapi writes ":image:" for a photo without words. The type already says that. */
function wordsOf(row: Json): { type?: string; text: string } {
  const type = text(row.message_type);
  const words = text(row.text_content);
  return {
    ...(type !== "text" && type && { type }),
    text: words === `:${type}:` ? "" : words,
  };
}

const infoOf = (row: Json): Json => object(object(parseObject(text(row.data_json))).Info);
/** `timestamp` is when wuzapi saved it. For the chats a new phone brings along, that is all at once. */
const timeOf = (row: Json): string => text(row.sent_at) || text(row.timestamp);

export function createChats(host: GuardHost): (numberId: string, wuzapi: Wuzapi) => Chats {
  /** LID to phone, per number: one app never learns who is behind a LID from another. */
  const learned = new Map<string, Map<string, string>>();

  function phonesOf(numberId: string): Map<string, string> {
    const phones = learned.get(numberId) ?? new Map<string, string>();
    learned.set(numberId, phones);
    for (const { lid, phone } of host.db
      .prepare("SELECT lid, phone FROM aliases WHERE number_id = ?")
      .all(numberId))
      phones.set(text(lid), text(phone));
    return phones;
  }

  return (numberId, wuzapi) => {
    const phones = phonesOf(numberId);
    const personOf = (address: string): string => {
      const key = personKey(address);
      return key === null ? address : (phones.get(key) ?? key);
    };

    async function saved(path: string): Promise<Json> {
      try {
        return object(await wuzapi(path));
      } catch (error) {
        if (error instanceof Refused && error.status === 501)
          throw new Refused(
            501,
            "This number doesn't save its chats. Whoever runs it can turn that on with " +
              'POST /session/history {"history": 100}, which keeps the last 100 messages of each chat.'
          );
        if (isGone(error))
          throw new Refused(404, "This wuzapi is too old to read chats. Update it and try again.");
        throw error;
      }
    }
    async function messagesAt(address: string, limit: number): Promise<Json[]> {
      const chat = encodeURIComponent(address);
      const { messages } = await saved(`/chat/messages?limit=${limit}&chat_jid=${chat}`);
      return list(messages).map(object);
    }

    /** Asks wuzapi for the LID of a phone. Throws when wuzapi can't look, as with no session. */
    async function askLid(person: string): Promise<void> {
      for (const form of phoneForms(person)) {
        const found = await wuzapi(`/user/lid/${form}`).catch((error: unknown) => {
          if (isGone(error)) return null;
          throw error;
        });
        const lid = personKey(text(object(found).lid));
        if (lid && isLid(lid)) return void phones.set(lid, person);
      }
    }

    /** The phone behind a LID, from the messages that came with both. */
    async function askPhone(lid: string): Promise<void> {
      for (const row of await messagesAt(lid, 20)) {
        const { IsFromMe, RecipientAlt, SenderAlt } = infoOf(row);
        const phone = personKey(text(IsFromMe === true ? RecipientAlt : SenderAlt));
        if (phone && !isLid(phone)) return void phones.set(lid, phone);
      }
    }

    /** Joins the LIDs in this list to their phones. What can't be joined stays apart. */
    async function join(addresses: string[]): Promise<void> {
      const people = (): string[] => [...new Set(addresses.map(personOf))];
      const strangers = (): string[] => people().filter(isLid);
      if (!strangers().length) return;
      const met = new Set(phones.values());
      const unmet = people().filter((person) => phoneForms(person).length && !met.has(person));
      await Promise.all(unmet.map((person) => askLid(person).catch(() => {})));
      await Promise.all(strangers().map((lid) => askPhone(lid).catch(() => {})));
    }

    /** Names the owner gave come last, so they win over the ones people chose for themselves. */
    async function names(): Promise<{ address: string; name: string }[]> {
      return Object.entries(object(await wuzapi("/user/contacts")))
        .map(([address, contact]) => ({ address, ...object(contact) }) as Json)
        .sort((a, b) => Number(!!a.FullName) - Number(!!b.FullName))
        .flatMap(({ address, FullName, PushName, BusinessName }) => {
          const name = text(FullName) || text(PushName) || text(BusinessName);
          return name ? [{ address: text(address), name }] : [];
        });
    }

    return {
      async recent(limit) {
        const rows: Json[] = [];
        const people = new Map<string, Json>();
        // One person can take three rows: two forms of the phone, and the LID.
        const size = Math.min(200, limit * 3);
        let page: Json = { has_more: true, next_offset: 0 };
        while (people.size < limit && page.has_more === true) {
          const path = `/chat/conversations?limit=${size}&offset=${Number(page.next_offset)}`;
          page = await saved(path);
          rows.push(...list(page.chats).map(object));
          await join(rows.map((row) => text(row.chat_jid)));
          // A LID on this page can turn out to be somebody from an earlier one.
          people.clear();
          for (const row of rows) {
            const person = personOf(text(row.chat_jid));
            if (!people.has(person)) people.set(person, row);
          }
        }
        const known = new Map(
          (await names().catch(() => [])).map(({ address, name }) => [personOf(address), name])
        );
        return [...people].slice(0, limit).map(([person, row]) => {
          const { type, text: words } = wordsOf(row);
          const name = known.get(person);
          return {
            chat: display(person),
            ...(name && { name }),
            isGroup: person.endsWith("@g.us"),
            lastMessageAt: text(row.timestamp),
            lastMessage: words || `[${type ?? "text"}]`,
          };
        });
      },

      async history(chat, limit) {
        const key = personKey(chat);
        let addresses = [chat];
        let complete = true;
        if (key) {
          if (isLid(key) && !phones.has(key)) await askPhone(key);
          const person = personOf(chat);
          const lids = (): string[] => [...phones].flatMap(([lid, phone]) => (phone === person ? lid : []));
          if (!isLid(person) && !lids().length)
            await askLid(person).catch(() => {
              complete = false;
            });
          const forms = phoneForms(person).map((form) => `${form}@s.whatsapp.net`);
          addresses = [...new Set([...forms, ...lids(), ...(isLid(key) ? [key] : [])])];
        }
        const pages = await Promise.all(addresses.map((address) => messagesAt(address, limit)));
        const theirs = new Set(addresses.map(personOf));
        const messages = pages.flat().map((row): SavedMessage => {
          const info = infoOf(row);
          const sender = withoutDevice(text(row.sender_jid));
          // In a chat with one person, whoever isn't that person is you.
          const mine =
            info.IsFromMe === true || sender === "me" || (key !== null && !theirs.has(personOf(sender)));
          const name = text(info.PushName);
          return {
            id: text(row.message_id),
            from: mine ? "me" : display(personOf(sender)),
            ...(!mine && name && { name }),
            at: timeOf(row),
            ...wordsOf(row),
            filedUnder: text(row.chat_jid),
            sender,
          };
        });
        messages.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
        return { messages: messages.slice(0, limit), complete };
      },

      async find(name) {
        const found = (await names()).filter((contact) => plain(contact.name).includes(plain(name)));
        await join(found.slice(0, 60).map(({ address }) => address));
        const people = new Map(
          found.map((contact) => [display(personOf(contact.address)), contact.name])
        );
        return [...people].slice(0, 20).map(([chat, who]) => ({ chat, name: who }));
      },
    };
  };
}
