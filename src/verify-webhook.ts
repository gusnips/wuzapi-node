/**
 * Checks that a webhook came from your guard. Its address is public, so anyone
 * can post to it, and the signature is what tells the guard from the rest.
 */
import type { AppEvent } from "./read-event.js";

// This file runs in any runtime with Web Crypto, so it takes everything from there.
const { TextDecoder, TextEncoder, crypto } = globalThis;

export interface VerifyWebhookInput {
  /** The request's body exactly as it arrived. A body that was parsed and written again won't match. */
  payload: string | Uint8Array;
  /** The `x-guard-signature` header. */
  signature: string | null | undefined;
  /** The secret `PUT /guard/webhook` answered with. It starts with `whsec_`. */
  secret: string;
  /** How old a delivery may be, in seconds. Default 300. */
  toleranceSeconds?: number;
  /** For tests: the current time in milliseconds. */
  now?: number;
}

/** The webhook is not from your guard, or it is too old. Answer 401 and don't read it. */
export class WebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookSignatureError";
  }
}

/** Takes the same time however much of the guess was right. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * The event, once its signature checks out. Throws `WebhookSignatureError` when it doesn't.
 *
 * ```ts
 * const event = await verifyWebhook({
 *   payload: await request.text(),
 *   signature: request.headers.get("x-guard-signature"),
 *   secret: process.env.GUARD_WEBHOOK_SECRET,
 * });
 * if (event.type === "message.received") console.log(event.data.text);
 * ```
 *
 * The same event can arrive twice, when your answer got lost. Its `id` is the
 * same both times, so keep the ids you handled and skip the repeats.
 */
export async function verifyWebhook(input: VerifyWebhookInput): Promise<AppEvent> {
  const { payload, signature, secret, toleranceSeconds = 300, now = Date.now() } = input;
  // An empty secret would accept anything signed with an empty secret.
  if (!secret) throw new WebhookSignatureError("The webhook secret is empty.");
  if (!signature) throw new WebhookSignatureError("The x-guard-signature header is missing.");

  const parts = new Map(
    signature.split(",").map((part) => {
      const [name = "", value = ""] = part.trim().split("=", 2);
      return [name, value];
    })
  );
  const signedAt = parts.get("t") ?? "";
  const given = parts.get("v1") ?? "";
  if (!/^\d+$/.test(signedAt) || !given)
    throw new WebhookSignatureError("The x-guard-signature header can't be read.");
  const age = Math.abs(now / 1000 - Number(signedAt));
  if (age > toleranceSeconds)
    throw new WebhookSignatureError(
      `This delivery was signed ${Math.round(age)} seconds from now. The limit is ${toleranceSeconds}.`
    );

  const body = typeof payload === "string" ? payload : new TextDecoder().decode(payload);
  const encoder = new TextEncoder();
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), algorithm, false, [
    "sign",
  ]);
  const expected = hex(
    await crypto.subtle.sign("HMAC", key, encoder.encode(`${signedAt}.${body}`))
  );
  if (!sameText(expected, given))
    throw new WebhookSignatureError(
      "The signature doesn't match. Check the secret, and pass the body unchanged."
    );

  try {
    const event: AppEvent = JSON.parse(body);
    return event;
  } catch {
    throw new WebhookSignatureError("The body is not JSON.");
  }
}
