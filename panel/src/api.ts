import type { MessageView, NumberState } from "../../src/guard/store.js";
import type { NumberSettings } from "../../src/guard/policy.js";

export type { NumberSettings };
export type Message = MessageView;

export interface PhoneNumber {
  id: string;
  name: string;
  token: string;
  phone: string | null;
  connected: boolean;
  loggedIn: boolean;
  state: NumberState | null;
  /** WhatsApp lets it answer, but not write first to people. */
  repliesOnly: boolean;
  /** When that ends. Null when WhatsApp didn't say. */
  lockedUntil: number | null;
  events: string[];
  settings: NumberSettings;
  recommended: number;
  limit: number;
  usedToday: number;
  restrictedAt: number | null;
  waiting: (Message & { at: number })[];
  lastEventAt: number | null;
}

export interface State {
  now: number;
  eventsPath: string;
  numbers: PhoneNumber[];
  recent: Message[];
}

export class ApiError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
  }
}

type Auth = { admin: string } | { token: string };

export async function call<T>(auth: Auth, method: string, path: string, body?: object): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: {
        ...("admin" in auth ? { authorization: auth.admin } : { token: auth.token }),
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, "");
  }
  const answer: { code?: number; data?: T; error?: string; success?: boolean } = await response
    .json()
    .catch(() => ({}));
  if (!response.ok || answer.success === false)
    throw new ApiError(answer.code ?? response.status, answer.error ?? "");
  return answer.data as T;
}

/** What the guard needs to hear to know who wrote and when a number is in trouble. */
export const NEEDED_EVENTS = [
  "Message",
  "HistorySync",
  "Connected",
  "Disconnected",
  "ConnectFailure",
  "PairSuccess",
  "LoggedOut",
  "TemporaryBan",
  "QR",
];
/**
 * Asked for only when a number connects. There wuzapi skips the names it doesn't know, but
 * it refuses to create a user with one. The last three are for the webhooks of the apps.
 */
export const CONNECT_EVENTS = [
  "AccountReachoutTimelock",
  "ReadReceipt",
  "StreamReplaced",
  "OfflineSyncCompleted",
];
