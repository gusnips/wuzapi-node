// The guard's own routes. They exist only behind the guard (`npx wuzapi`), not in WuzAPI itself.
import type { NumberAge } from "../guard/policy.js";
import type { AppEventType } from "../read-event.js";
import type { DownloadMediaResponse } from "./chat.js";

export type { NumberAge };

/**
 * - `none`: no phone was ever linked.
 * - `connected`: ready to send.
 * - `disconnected`: a phone is linked, and the connection dropped.
 * - `restricted`: WhatsApp limits the number. Either it still answers people and can't write first
 *   to anyone, which ends by itself, or it is stopped and its owner has to check WhatsApp on the
 *   phone. `/session/status` tells them apart: only the first one is connected.
 */
export type GuardNumberStatus = "none" | "connected" | "disconnected" | "restricted";

export interface GuardNumber {
  /** The WuzAPI user id. */
  Id: string;
  /** The linked phone. Null when there is none. */
  Phone: string | null;
  Status: GuardNumberStatus;
  /** When it may write first to people again, in Unix seconds. Null when WhatsApp gave no end. */
  RestrictedUntil: number | null;
  /** The number that sends while this one can't. Null when none was chosen. */
  Backup: { Phone: string | null; Status: GuardNumberStatus } | null;
  /**
   * A message to someone new can leave right now, from this number or from its backup. It doesn't
   * look at the daily limit.
   */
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
   * A newer number may write to fewer new people a day. The phone linked now keeps its limit.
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
  /** The first words, only while the message waits. */
  Preview?: string;
  Error?: string;
}

export interface CancelGuardMessageResponse {
  Details: string;
  Id: string;
}

export interface SendCodeRequest {
  /** With its country code. */
  Phone: string;
  /**
   * The message, up to 1000 characters. It must have `{code}`; `{minutes}` becomes how long the
   * code lasts.
   */
  Template?: string;
  /** How many digits the code has, from 4 to 10. Left out, 6. */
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
  Events: AppEventType[];
  /**
   * False once 10 events in a row could not be delivered. The guard then stops keeping events for
   * your app, until you save the webhook again.
   */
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
  /** Left out, it gets every event, even if it had fewer before. */
  Events?: AppEventType[];
  /** Makes a new secret. The answer has it. */
  RotateSecret?: boolean;
}

export interface SetGuardWebhookResponse extends GuardWebhook {
  /** Signs every event. It comes only the first time and when you rotate it, so keep it. */
  Secret?: string;
}

/** For the webhook and for the Supabase hook. */
export interface DeleteGuardHookResponse {
  /** False when there was none. */
  Deleted: boolean;
}

/** The hook that sends a Supabase project's phone sign-in codes over WhatsApp. */
export interface GuardSupabaseHook {
  /** Goes in Supabase, as the address of its Send SMS hook. */
  Url: string;
  /** Says whether a code would go out right now. It takes no token, so a web page can read it. */
  StatusUrl: string;
  Template: string;
}

export interface SetGuardSupabaseHookRequest {
  /**
   * The message, with `{code}` in it. Null goes back to the default, and left out it stays as it
   * is. It can't have `{minutes}`, because Supabase decides how long its code lasts.
   */
  Template?: string | null;
  /** Makes a new secret. The answer has it, and the old one still works for 24 hours. */
  RotateSecret?: boolean;
}

export interface SetGuardSupabaseHookResponse extends GuardSupabaseHook {
  /** Goes in Supabase too. It comes only the first time and when you rotate it, so keep it. */
  Secret?: string;
}

/** Whose phone is behind a LID, the private id WhatsApp uses in place of some phones. */
export interface GuardPhone {
  /** Always with its `@lid`. */
  Lid: string;
  /** Null when this number never saw the two together. */
  Phone: string | null;
}

/** The file comes in `Data`, as a `data:` URI. */
export interface GuardMedia extends DownloadMediaResponse {
  FileName?: string;
}

/**
 * - `bad_request`: a field is missing, wrong or unknown. The message says which.
 * - `bad_phone`: not a phone number with its country code.
 * - `not_on_whatsapp`: that phone has no WhatsApp.
 * - `unauthorized`: WuzAPI doesn't know the token.
 * - `not_found`: there is nothing with that id.
 * - `code_just_sent`: this phone got a code less than a minute ago.
 * - `wrong_code`: the code is wrong, expired or already used.
 * - `daily_limit`: the number wrote to all the new people it can today.
 * - `id_taken`: this `Id` already belongs to another message, of yours or of an app that sends from
 *   the same number. Nothing left. Use a new one.
 * - `being_sent`: the message with this `Id` is leaving right now.
 * - `not_waiting`: too late to cancel.
 * - `not_sent`: the message didn't leave.
 * - `unavailable`: the number can't do it now, or WuzAPI didn't answer.
 * - `may_have_arrived`: nobody knows whether the message left, so look before you send it again.
 * - `bad_address`: the guard can't send events to that URL. The message says why.
 * - `bad_method`: the route doesn't take that HTTP method.
 * - `not_fetched`: WuzAPI didn't hand over the file. Try again in a minute.
 * - `too_large`: the file is over 16 MB.
 * - `gone`: WhatsApp no longer has the file.
 */
export type GuardRefusalCode =
  | "bad_request"
  | "bad_phone"
  | "not_on_whatsapp"
  | "unauthorized"
  | "not_found"
  | "code_just_sent"
  | "wrong_code"
  | "daily_limit"
  | "id_taken"
  | "being_sent"
  | "not_waiting"
  | "not_sent"
  | "unavailable"
  | "may_have_arrived"
  | "bad_address"
  | "bad_method"
  | "not_fetched"
  | "too_large"
  | "gone";

/** Why the guard said no. The names don't change, so an app can branch on them. */
export interface GuardRefusal {
  /** One of the known names, or one that a newer guard added. */
  Code: GuardRefusalCode | (string & {});
  /** Seconds to wait before another try, when waiting helps. */
  RetryAfter?: number;
}
