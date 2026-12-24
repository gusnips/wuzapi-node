/** wuzapi's envelope, and the token check every route of an app starts with. */
import type { GuardHost } from "./host.js";

export const done = (data: unknown): Response => Response.json({ code: 200, data, success: true });

/** `name` never changes, so an app can branch on it. It goes in `data.Code`, away from wuzapi's own `code`. */
export const refuse = (code: number, name: string, error: string): Response =>
  Response.json({ code, error, data: { Code: name }, success: false }, { status: code });

/** The number behind the `token` header, or the answer that says why there is none. */
export async function callerOf(
  host: GuardHost,
  request: Request
): Promise<{ id: string; token: string } | Response> {
  const token = request.headers.get("token") ?? "";
  try {
    const who = token ? await host.whoIs(token) : null;
    if (who) return { id: who.id, token };
  } catch {
    return refuse(502, "unavailable", "The guard can't reach wuzapi. Check that it is running.");
  }
  return refuse(401, "unauthorized", "Send the number's wuzapi token in the `token` header.");
}
