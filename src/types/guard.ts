// The guard's own routes. They exist only behind the guard (`npx wuzapi`), not in WuzAPI itself.
import type { NumberAge } from "../guard/policy.js";

export type { NumberAge };

/**
 * - `none`: no phone was ever linked.
 * - `connected`: ready to send.
 * - `disconnected`: a phone is linked, and the connection dropped.
 * - `restricted`: WhatsApp stopped the number. Its owner has to check WhatsApp on the phone.
 */
export type GuardNumberStatus = "none" | "connected" | "disconnected" | "restricted";

export interface GuardNumber {
  /** The WuzAPI user id. */
  Id: string;
  /** The linked phone. Null when there is none. */
  Phone: string | null;
  Status: GuardNumberStatus;
  /** The number that sends while this one can't. Null when none was chosen. */
  Backup: { Phone: string | null; Status: GuardNumberStatus } | null;
  /** A message can leave right now, from this number or from its backup. */
  CanSend: boolean;
  /** How many new people the number that sends may write to in a day. */
  Limit: number;
  UsedToday: number;
  /** How many messages wait in the queue. */
  Waiting: number;
}

export interface UpdateGuardNumberRequest {
  /**
   * How long the phone that links next has used WhatsApp: just activated, a few weeks, or months.
   * A newer number may write to fewer new people a day.
   */
  Age: NumberAge;
}

/**
 * - `queued`: it is waiting.
 * - `sending`: it is leaving right now.
 * - `sent`: WhatsApp took it.
 * - `failed`: it didn't leave. `Error` says why.
 * - `unknown`: it may have arrived, so it is not sent again.
 * - `canceled`: someone canceled it, or another phone was linked.
 */
export type GuardMessageStatus =
  | "queued"
  | "sending"
  | "sent"
  | "failed"
  | "unknown"
  | "canceled";

export interface GuardMessage {
  Id: string;
  Status: GuardMessageStatus;
  /** Unix time in seconds: when it left, or about when it should. */
  Timestamp: number;
  /** Who it is for: a phone, or a group's address. */
  Phone: string;
  /** The kind of message, such as `text` or `image`. */
  Type: string;
  /** The WuzAPI user id of the number that sends it: this one, or its backup. */
  From: string;
  Error?: string;
}

export interface CancelGuardMessageResponse {
  Details: string;
  Id: string;
}

export interface SendCodeRequest {
  /** With its country code. */
  Phone: string;
  /** The message. It must have `{code}`; `{minutes}` becomes how long the code lasts. */
  Template?: string;
  /** How many digits the code has. */
  Length?: number;
  /** Return the code too, for an app that checks it by itself. */
  Reveal?: boolean;
}

export interface SendCodeResponse {
  /** The form of the phone that WhatsApp uses. */
  Phone: string;
  /** Seconds. */
  ExpiresIn: number;
  /** The id of the message that took the code. */
  Id: string;
  /** Only when the request has `Reveal: true`. */
  Code?: string;
}

export interface CheckCodeResponse {
  /** The form of the phone that WhatsApp uses. */
  Phone: string;
  /** A wrong code is an error, so this is never false. */
  Valid: true;
}

export interface GuardWebhook {
  Url: string;
  /** The events it gets, such as `message.received`. */
  Events: string[];
  /** False once your app failed for so long that the guard stopped trying. Saving it starts again. */
  Enabled: boolean;
  /** How many events wait to be delivered. */
  Waiting: number;
  /** Why the last delivery failed. Null after one that worked. */
  LastError: string | null;
  /** Unix time in seconds. */
  LastDeliveredAt: number | null;
}

export interface SetGuardWebhookRequest {
  Url: string;
  /** Left out, it gets every event. */
  Events?: string[];
  /** Makes a new secret. The answer has it. */
  RotateSecret?: boolean;
}

export interface SetGuardWebhookResponse extends GuardWebhook {
  /** Signs every event. It comes only the first time and when you rotate it, so keep it. */
  Secret?: string;
}

export interface DeleteGuardWebhookResponse {
  Details: string;
}

export interface GuardMedia {
  /** The id of the message the file came in. */
  Id: string;
  MimeType: string;
  FileName: string | null;
  /** The size of the file. */
  Bytes: number;
  Base64: string;
}

/** Why the guard said no. The names don't change, so an app can branch on them. */
export interface GuardRefusal {
  /** For example `daily_limit`, `code_just_sent`, `wrong_code` or `not_on_whatsapp`. */
  Code: string;
  /** Seconds to wait before another try, when waiting helps. */
  RetryAfter?: number;
}
