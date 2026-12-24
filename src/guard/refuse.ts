/** Refusals only the webhook and the media routes have. The names every route shares are in `codes.ts`. */
const STATUS = {
  bad_address: 400,
  bad_method: 405,
  /** Final: WhatsApp deleted the file. */
  gone: 410,
  /** Final: the file will not get smaller. */
  too_large: 413,
  /** wuzapi answered, and there was no file in it. */
  not_fetched: 502,
} as const;

/** The same envelope as `Refused`: the name goes in `data.Code`. */
export function refuse(name: keyof typeof STATUS, error: string): Response {
  const code = STATUS[name];
  return Response.json({ code, error, data: { Code: name }, success: false }, { status: code });
}
