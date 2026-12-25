import { BaseClient, WuzapiError } from "../client.js";
import { neverOpened } from "../guard/outcome.js";
import type { RequestOptions } from "../types/common.js";
import type {
  CancelGuardMessageResponse,
  CheckCodeResponse,
  DeleteGuardHookResponse,
  GuardMedia,
  GuardMessage,
  GuardMessageStatus,
  GuardNumber,
  GuardPhone,
  GuardRefusal,
  GuardSupabaseHook,
  GuardWebhook,
  SendCodeRequest,
  SendCodeResponse,
  SetGuardSupabaseHookRequest,
  SetGuardSupabaseHookResponse,
  SetGuardWebhookRequest,
  SetGuardWebhookResponse,
  UpdateGuardNumberRequest,
} from "../types/guard.js";

/**
 * Why the guard said no, from the error a call threw. Null when it is another kind of error.
 *
 * No answer counts too: `unavailable` when the call never reached the server, and
 * `may_have_arrived` when it did and nothing came back.
 */
export function guardRefusal(error: unknown): GuardRefusal | null {
  if (!(error instanceof WuzapiError)) return null;
  if (error.code === 0 && error.cause)
    return { Code: neverOpened(error) ? "unavailable" : "may_have_arrived" };
  const { data } = (error.details ?? {}) as { data?: Partial<GuardRefusal> | null };
  const { Code, RetryAfter } = data ?? {};
  if (typeof Code !== "string") return null;
  return { Code, ...(typeof RetryAfter === "number" && { RetryAfter }) };
}

/**
 * The guard's own routes. Point `apiUrl` at the guard: WuzAPI by itself answers them with a 404.
 *
 * A refusal is a `WuzapiError`. `guardRefusal(error)` says which one it is, and how long to wait.
 */
export class GuardModule extends BaseClient {
  /**
   * The number behind the token: its phone, whether it can send now, and what it sent today
   */
  async number(options?: RequestOptions): Promise<GuardNumber> {
    return this.get<GuardNumber>("/guard/number", options);
  }

  /**
   * Say how long the phone you link next has used WhatsApp
   */
  async updateNumber(
    request: UpdateGuardNumberRequest,
    options?: RequestOptions
  ): Promise<GuardNumber> {
    return this.patch<GuardNumber>("/guard/number", request, options);
  }

  /**
   * The messages this app sent, the newest first. With `queued`, the ones that wait, the next to
   * leave first
   */
  async messages(status?: GuardMessageStatus, options?: RequestOptions): Promise<GuardMessage[]> {
    const query = status ? `?status=${status}` : "";
    return this.get<GuardMessage[]>(`/guard/messages${query}`, options);
  }

  /**
   * What became of a message, by the `Id` its send answered
   */
  async message(messageId: string, options?: RequestOptions): Promise<GuardMessage> {
    return this.get<GuardMessage>(`/guard/messages/${encodeURIComponent(messageId)}`, options);
  }

  /**
   * Take a waiting message out of the queue
   */
  async cancel(messageId: string, options?: RequestOptions): Promise<CancelGuardMessageResponse> {
    return this.delete<CancelGuardMessageResponse>(
      `/guard/messages/${encodeURIComponent(messageId)}`,
      options
    );
  }

  /**
   * Send a one-time code over WhatsApp. It never waits in the queue
   */
  async sendCode(request: SendCodeRequest, options?: RequestOptions): Promise<SendCodeResponse> {
    return this.post<SendCodeResponse>("/guard/codes", request, options);
  }

  /**
   * Check the code a person typed. A right one works once. A wrong or expired one throws a
   * `WuzapiError` with code 422
   */
  async checkCode(
    phone: string,
    code: string,
    options?: RequestOptions
  ): Promise<CheckCodeResponse> {
    return this.post<CheckCodeResponse>(
      "/guard/codes/check",
      { Phone: phone, Code: code },
      options
    );
  }

  /**
   * Where this number's events go. Null when there is no webhook
   */
  async getWebhook(options?: RequestOptions): Promise<GuardWebhook | null> {
    return this.get<GuardWebhook | null>("/guard/webhook", options);
  }

  /**
   * Send this number's events to a URL of yours, signed
   */
  async setWebhook(
    request: SetGuardWebhookRequest,
    options?: RequestOptions
  ): Promise<SetGuardWebhookResponse> {
    return this.put<SetGuardWebhookResponse>("/guard/webhook", request, options);
  }

  /**
   * Stop sending events
   */
  async deleteWebhook(options?: RequestOptions): Promise<DeleteGuardHookResponse> {
    return this.delete<DeleteGuardHookResponse>("/guard/webhook", options);
  }

  /**
   * The hook that sends a Supabase project's phone sign-in codes. Null when there is none
   */
  async getSupabaseHook(options?: RequestOptions): Promise<GuardSupabaseHook | null> {
    return this.get<GuardSupabaseHook | null>("/guard/supabase", options);
  }

  /**
   * Create or change the Supabase hook. A field left out keeps its value
   */
  async setSupabaseHook(
    request: SetGuardSupabaseHookRequest = {},
    options?: RequestOptions
  ): Promise<SetGuardSupabaseHookResponse> {
    return this.put<SetGuardSupabaseHookResponse>("/guard/supabase", request, options);
  }

  /**
   * Remove the Supabase hook
   */
  async deleteSupabaseHook(options?: RequestOptions): Promise<DeleteGuardHookResponse> {
    return this.delete<DeleteGuardHookResponse>("/guard/supabase", options);
  }

  /**
   * The file of a message, by the message's id. Up to 16 MB, for 30 days after it arrived
   */
  async media(messageId: string, options?: RequestOptions): Promise<GuardMedia> {
    return this.get<GuardMedia>(`/guard/media/${encodeURIComponent(messageId)}`, options);
  }

  /**
   * The phone behind a LID such as `123@lid`, which is how some chats and senders come in
   * `/chat/history`. Null when this number never learned it
   */
  async phoneOf(lid: string, options?: RequestOptions): Promise<string | null> {
    const { Phone } = await this.get<GuardPhone>(
      `/guard/phone/${encodeURIComponent(lid)}`,
      options
    );
    return Phone;
  }
}
