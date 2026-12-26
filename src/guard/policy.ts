/**
 * The sending rules, as pure functions: no clock, no database, no network.
 *
 * WhatsApp restricts numbers that behave like software. Two shapes matter most:
 * writing to many people who never wrote to you, and writing to many people
 * within seconds. The daily limit answers the first and the gap the second.
 */

const DAY_MS = 86_400_000;

/** A message to someone who wrote in the last 24 hours is a reply, and never waits. */
export const REPLY_WINDOW_MS = DAY_MS;

/** Messages to one person this close together are one turn: a text and its photo go out together. */
export const TURN_MS = 120_000;

/** whatsmeow brings most dropped connections back by itself in seconds, so this long is not news yet. */
export const GRACE_MS = 5 * 60_000;
/** After this long, asking again won't help. A person has to look at the phone. */
export const GIVE_UP_MS = DAY_MS;
const RETRY_WINDOW_MS = 15 * 60_000;

/** The pause before the next try at a lost connection, by how long ago the first one was. */
export function retryMs(sinceFirstTry: number): number {
  if (sinceFirstTry >= RETRY_WINDOW_MS) return 15 * 60_000;
  return Math.min(Math.max(sinceFirstTry, 30_000), 3 * 60_000);
}

/** How long the number was in use before the guard met it. WhatsApp doesn't tell, so the owner does. */
export type NumberAge = "new" | "weeks" | "established";

const DECLARED_DAYS: Record<NumberAge, number> = { new: 0, weeks: 7, established: 30 };

/** How many people a number may write to for the first time in one day, by its age in days. */
export const RAMP = [
  { fromDay: 0, perDay: 5 },
  { fromDay: 7, perDay: 10 },
  { fromDay: 30, perDay: 20 },
] as const;

/** Hours of the day, from 0 to 23, on the server's clock. From 21 to 8 is the night. */
export interface QuietHours {
  from: number;
  to: number;
}

export interface NumberSettings {
  age: NumberAge;
  /** The owner's own daily limit. `null` follows the ramp. */
  perDay: number | null;
  /** Off sends everything at once. The daily limit still applies. */
  paced: boolean;
  /** The gap between two people, picked at random between these two. */
  minMinutes: number;
  maxMinutes: number;
  /** Show "typing..." before a message that waited. */
  typing: boolean;
  /** Between these hours only replies and urgent messages go out. The rest wait for the end. */
  quiet: QuietHours | null;
  /**
   * The wuzapi user that sends for this one while it has no connection, under its
   * own queue and limit. A backup's own backup is never used.
   */
  backup: string | null;
}

export const DEFAULT_SETTINGS: NumberSettings = {
  age: "established",
  perDay: null,
  paced: true,
  minMinutes: 15,
  maxMinutes: 25,
  typing: true,
  quiet: null,
  backup: null,
};

/**
 * What the ramp allows today. A restriction sends the number back to the first
 * step, and it climbs again from that day.
 */
export function recommendedPerDay(
  number: { settings: { age: NumberAge }; firstSeenAt: number; restrictedAt: number | null },
  now: number
): number {
  const days = (from: number): number => Math.max(0, Math.floor((now - from) / DAY_MS));
  const age = DECLARED_DAYS[number.settings.age] + days(number.firstSeenAt);
  const effective = number.restrictedAt === null ? age : Math.min(age, days(number.restrictedAt));
  let perDay: number = RAMP[0].perDay;
  for (const step of RAMP) if (effective >= step.fromDay) perDay = step.perDay;
  return perDay;
}

export function gapMs(
  settings: Pick<NumberSettings, "minMinutes" | "maxMinutes">,
  random: () => number
): number {
  const { minMinutes, maxMinutes } = settings;
  return Math.round((minMinutes + random() * (maxMinutes - minMinutes)) * 60_000);
}

/** How long a person takes to type this: a fast typist, give or take 15%, from 1 to 12 seconds. */
export function typingMs(text: string, random: () => number): number {
  const natural = (text.trim().length / 2900) * 60_000 * (0.85 + random() * 0.3);
  return Math.round(Math.min(12_000, Math.max(1_000, natural)));
}

/**
 * One name per person, however they were addressed. `null` for a group, a
 * channel or a status broadcast, which the rules don't cover.
 *
 * WhatsApp files some phones under an older form than the one people dial:
 * Brazil without the ninth digit, Mexico with a 1, Argentina with a 9. Without
 * this a reply from `551187654321` would not match a send to `5511987654321`.
 *
 * In Brazil only mobiles that existed before the ninth digit have two forms, and
 * those went on with 6 to 9. Drop the 9 from `11 93333-4444` and what is left is
 * somebody else's landline.
 */
export function personKey(address: string): string | null {
  const [user = "", server = "s.whatsapp.net"] = address.trim().split("@");
  const id = user.split(/[:.]/)[0]!.replace(/\D/g, "");
  if (!id) return null;
  if (server === "lid") return `${id}@lid`;
  if (server !== "s.whatsapp.net" && server !== "c.us") return null;
  return id
    .replace(/^55(\d{2})9([6-9]\d{7})$/, "55$1$2")
    .replace(/^521(\d{10})$/, "52$1")
    .replace(/^549(\d{10})$/, "54$1");
}

/**
 * The forms WhatsApp may know this phone by, the one that was dialed first:
 * two for the countries above, one for the rest, none for a LID or a group.
 */
export function phoneForms(address: string): string[] {
  const key = personKey(address);
  if (!key || key.endsWith("@lid")) return [];
  const dialed = address.split(/[@:]/)[0]!.replace(/\D/g, "");
  const longer = key
    .replace(/^55(\d{2})([6-9]\d{7})$/, "55$19$2")
    .replace(/^52(\d{10})$/, "521$1")
    .replace(/^54(\d{10})$/, "549$1");
  return [...new Set([dialed, key, longer])];
}

/** The phone in an address, as WhatsApp files it. `null` for a LID, which hides it. */
export function phoneIn(address: string): string | null {
  if (address.endsWith("@lid")) return null;
  return address.split(/[.:@]/)[0]!.replace(/\D/g, "") || null;
}

/** The day a first message counts against, in the server's own time zone. */
export function localDay(now: number): string {
  const date = new Date(now);
  const pad = (part: number): string => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function msToMidnight(now: number): number {
  const date = new Date(now);
  date.setHours(24, 0, 0, 0);
  return date.getTime() - now;
}

/** When the quiet hours around this moment end. `null` when it is not in them. */
export function quietEnd(quiet: QuietHours | null, at: number): number | null {
  if (!quiet) return null;
  const { from, to } = quiet;
  const end = new Date(at);
  const hour = end.getHours();
  const isQuiet = from < to ? hour >= from && hour < to : hour >= from || hour < to;
  if (!isQuiet) return null;
  end.setHours(hour < to ? to : to + 24, 0, 0, 0);
  return end.getTime();
}

export const isProxy = (address: string): boolean =>
  /^(http|socks5):\/\//.test(address) && URL.canParse(address);

/**
 * The proxy with a session of its own in the user name, which is how residential
 * proxies hold one address per customer. Two numbers never share an address, so a
 * block on one says nothing about the other. A proxy without a user name stays as it is.
 */
export function proxyWithSession(proxy: string, session: string): string {
  const { protocol, username, password, host } = new URL(proxy);
  if (!username) return proxy;
  const user = username.replace(/-session-[A-Za-z0-9]+$/, "");
  return `${protocol}//${user}-session-${session}:${password}@${host}`;
}

export const isAge = (value: unknown): value is NumberAge =>
  typeof value === "string" && Object.hasOwn(DECLARED_DAYS, value);

/** Checks settings that came from outside. Returns the clean ones, or what is wrong with them. */
export function parseSettings(
  input: Record<string, unknown>
): { settings: Partial<NumberSettings> } | { error: string } {
  const settings: Partial<NumberSettings> = {};
  const whole = (value: unknown, min: number, max: number): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

  for (const [name, value] of Object.entries(input)) {
    switch (name) {
      case "age":
        if (!isAge(value))
          return { error: 'age must be "new", "weeks" or "established"' };
        settings.age = value;
        break;
      case "perDay":
        if (value !== null && !whole(value, 1, 1000))
          return { error: "perDay must be a whole number from 1 to 1000, or null" };
        settings.perDay = value;
        break;
      case "minMinutes":
      case "maxMinutes":
        if (!whole(value, 1, 720))
          return { error: `${name} must be a whole number of minutes from 1 to 720` };
        settings[name] = value;
        break;
      case "paced":
      case "typing":
        if (typeof value !== "boolean") return { error: `${name} must be true or false` };
        settings[name] = value;
        break;
      case "quiet": {
        if (value === null) {
          settings.quiet = null;
          break;
        }
        const { from, to, ...rest }: Record<string, unknown> =
          typeof value === "object" ? { ...value } : {};
        if (!whole(from, 0, 23) || !whole(to, 0, 23) || from === to || Object.keys(rest).length)
          return {
            error: 'quiet must be null or two different hours from 0 to 23, like {"from":21,"to":8}',
          };
        settings.quiet = { from, to };
        break;
      }
      case "backup":
        if (value !== null && (typeof value !== "string" || !value))
          return { error: "backup must be the id of another wuzapi user, or null" };
        settings.backup = value;
        break;
      default:
        return { error: `Unknown setting: ${name}` };
    }
  }
  return { settings };
}
