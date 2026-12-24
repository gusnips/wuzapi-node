/** Did a message leave? What wuzapi's answer, or its silence, proves about a send. */
import { parseObject, text } from "./events.js";

export interface Outcome {
  status: "sent" | "failed" | "unknown";
  error: string | null;
  /** The number has no live connection, so nothing left. */
  offline: boolean;
  /** WhatsApp itself said no. The attempt counts, or the next one would follow at once. */
  refused: boolean;
}

/** No connection, or it dropped while whatsmeow was still looking the person up. */
const OFFLINE =
  /no session|websocket not connected|not logged in|contain a device JID|disconnected before info query/i;
/** How wuzapi words an error that came from the send itself. Any other error is from before it. */
const ATTEMPTED = /^(error sending|failed to send)\b|\bdelivery unconfirmed\b/i;
/** What whatsmeow raises inside a send while it still prepares the message. */
const NEVER_LEFT =
  /no LID found|failed to (get|fetch|prefetch|marshal)\b|encryption failed|unknown server|must be a user JID/i;
/** WhatsApp got the message and refused it. 463 is the common one: this number may not write first to that person. */
const REFUSED = /server returned error \d+/i;

/** WhatsApp has no account for this phone. */
export const NOT_ON_WHATSAPP = /no LID found/i;

/** The name an app branches on when a send failed, the same ones the login codes use. */
export function nameOf(outcome: Outcome, status: number): string {
  if (outcome.status === "unknown") return "may_have_arrived";
  if (outcome.offline) return "unavailable";
  if (status === 400) return "bad_request";
  if (status === 401) return "unauthorized";
  return NOT_ON_WHATSAPP.test(outcome.error ?? "") ? "not_on_whatsapp" : "not_sent";
}

/**
 * Did the message leave? Only an error that proves it didn't counts as `failed`.
 * Anything vaguer may have arrived, and is never sent twice.
 */
export function readOutcome(code: number, raw: string): Outcome {
  const envelope = parseObject(raw);
  if (code < 300 && envelope?.success !== false)
    return { status: "sent", error: null, offline: false, refused: false };
  const said = text(envelope?.error);
  const error = said || `wuzapi answered ${code}`;
  const offline = OFFLINE.test(error);
  const refused = REFUSED.test(error);
  const early = said !== "" && !ATTEMPTED.test(said);
  const failed = code < 500 || early || offline || refused || NEVER_LEFT.test(error);
  return { status: failed ? "failed" : "unknown", error, offline, refused };
}

/** The connection never opened, so nothing left. A connection that drops later proves nothing. */
export function neverOpened(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return [error, cause].some(
    (reason) =>
      typeof reason === "object" &&
      reason !== null &&
      "code" in reason &&
      /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ConnectionRefused)$/.test(text(reason.code))
  );
}

/** What became of a message when wuzapi gave no answer to read. */
export function unanswered(error: unknown): Outcome {
  const offline = neverOpened(error);
  return {
    status: offline ? "failed" : "unknown",
    error: `wuzapi did not answer: ${String(error)}`,
    offline,
    refused: false,
  };
}
