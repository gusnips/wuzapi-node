import { render } from "preact";
import type { ComponentChildren, JSX } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { ApiError, call, CONNECT_EVENTS, NEEDED_EVENTS } from "./api.js";
import type { Message, NumberSettings, PhoneNumber, State } from "./api.js";
import { dateOf, locale, phoneOf, t, timeOf, untilOf } from "./text.js";
import "./style.css";

const TOKEN_KEY = "guard-admin-token";
const REFRESH_MS = 3000;

const said = (error: unknown): string =>
  error instanceof ApiError ? error.message || t.noAnswer : t.failed;

/** Moves the keyboard to something that just opened. */
const focusIt = (element: HTMLElement | null): void => element?.focus();

/** One press, one request: pending while it runs, and its error next to the button. */
function useAction<A extends unknown[]>(
  work: (...args: A) => Promise<void>
): { run: (...args: A) => Promise<void>; busy: boolean; error: string } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (...args: A): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work(...args);
    } catch (reason) {
      setError(said(reason));
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, error };
}

function Button({
  busy = false,
  look = "plain",
  children,
  ...rest
}: {
  busy?: boolean;
  look?: "main" | "plain" | "quiet" | "danger";
  children: ComponentChildren;
} & Omit<JSX.IntrinsicElements["button"], "children">): JSX.Element {
  return (
    <button type="button" {...rest} class={`button ${look}`} aria-busy={busy}>
      {children}
    </button>
  );
}

function Problem({ children }: { children: string }): JSX.Element | null {
  return children ? (
    <p class="problem" role="alert">
      {children}
    </p>
  ) : null;
}

function Field({
  label,
  help,
  children,
}: {
  label: string;
  help?: string;
  children: ComponentChildren;
}): JSX.Element {
  return (
    <label class="field">
      <span class="label">{label}</span>
      {children}
      {help && <span class="help">{help}</span>}
    </label>
  );
}

function PhoneField({ value, onValue }: { value: string; onValue: (value: string) => void }): JSX.Element {
  return (
    <Field label={t.phone} help={t.phoneHelp}>
      <input
        type="tel"
        inputMode="tel"
        required
        placeholder="5511987654321"
        value={value}
        onInput={(event) => onValue(event.currentTarget.value)}
      />
    </Field>
  );
}

const hourOf = (hour: number): string => `${String(hour).padStart(2, "0")}:00`;

function Hour({
  label,
  value,
  onValue,
}: {
  label: string;
  value: number;
  onValue: (value: number) => void;
}): JSX.Element {
  return (
    <select
      class="hour"
      aria-label={label}
      value={value}
      onChange={(event) => onValue(Number(event.currentTarget.value))}
    >
      {Array.from({ length: 24 }, (_, hour) => (
        <option key={hour} value={hour}>
          {hourOf(hour)}
        </option>
      ))}
    </select>
  );
}

/** A whole number. An empty box reads as 0, which no rule accepts. */
function Amount({
  label,
  max,
  value,
  onValue,
}: {
  label: string;
  max: number;
  value: number;
  onValue: (value: number) => void;
}): JSX.Element {
  return (
    <input
      type="number"
      min={1}
      max={max}
      aria-label={label}
      value={value || ""}
      onInput={(event) => onValue(event.currentTarget.valueAsNumber || 0)}
    />
  );
}

function Copy({ label, value, secret }: { label: string; value: string; secret?: boolean }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const [shown, setShown] = useState(!secret);
  const box = useRef<HTMLInputElement>(null);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Browsers only allow this on https or localhost. Select it, so Ctrl+C works.
      setShown(true);
      setTimeout(() => box.current?.select());
    }
  };
  return (
    <div class="copy">
      <Field label={label}>
        {shown ? (
          <input ref={box} readOnly type="text" value={value} class="code" />
        ) : (
          <input readOnly type="password" value={value} class="code" />
        )}
      </Field>
      {secret && (
        <Button look="quiet" onClick={() => setShown(!shown)}>
          {shown ? t.hide : t.show}
        </Button>
      )}
      <Button onClick={() => void copy()}>
        <span aria-live="polite">{copied ? t.copied : t.copy}</span>
      </Button>
    </div>
  );
}

// Signing in

function SignIn({ onToken }: { onToken: (token: string) => void }): JSX.Element {
  const [token, setToken] = useState("");
  const { run, busy, error } = useAction(async () => {
    try {
      await call({ admin: token.trim() }, "GET", "/guard/api/state");
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 401) throw new ApiError(401, t.wrongToken);
      throw reason;
    }
    onToken(token.trim());
  });
  return (
    <main class="sign-in">
      <Mark />
      <h1>{t.signInTitle}</h1>
      <p>{t.signInText}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <Field label={t.adminToken}>
          <input
            type="password"
            autocomplete="current-password"
            required
            ref={focusIt}
            value={token}
            onInput={(event) => setToken(event.currentTarget.value)}
          />
        </Field>
        <Problem>{error}</Problem>
        <Button type="submit" look="main" busy={busy}>
          {t.signIn}
        </Button>
      </form>
    </main>
  );
}

const Mark = (): JSX.Element => (
  <span class="mark">
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect width="16" height="16" rx="4" class="mark-box" />
      <circle cx="8" cy="4.5" r="2" class="mark-wait" />
      <circle cx="8" cy="11.5" r="2" class="mark-go" />
    </svg>
    wuzapi guard
  </span>
);

// The list

const nameOf = (number: PhoneNumber): string => number.name || number.id;

const works = (number: PhoneNumber): boolean =>
  number.connected && number.loggedIn && number.state !== "restricted";

const writesFirst = (number: PhoneNumber): boolean => works(number) && !number.repliesOnly;

/** WhatsApp didn't say when it can write first again, so nobody can say when its queue moves. */
const isEndless = (number: PhoneNumber): boolean =>
  number.repliesOnly && number.lockedUntil === null;

function statusOf(number: PhoneNumber): { look: "go" | "wait" | "stop" | "off"; words: string } {
  if (number.state === "restricted") return { look: "stop", words: t.restrictedNow };
  if (writesFirst(number)) return { look: "go", words: t.connected };
  if (works(number)) return { look: "wait", words: t.repliesOnly };
  if (!number.phone || number.state === "logged_out") return { look: "off", words: t.notPaired };
  if (number.state === "up" || number.state === "down") return { look: "wait", words: t.offline };
  return { look: "off", words: t.stopped };
}

/** Why a linked number can't send, and how it gets better. */
function troubleOf({ state, restrictedAt }: PhoneNumber): string {
  switch (state) {
    case "restricted":
      return t.restrictedText(dateOf(restrictedAt ?? Date.now()));
    case "logged_out":
      return t.loggedOutText;
    case "up":
    case "down":
      return t.offlineText;
    default:
      return t.stoppedText;
  }
}

function Status({ number }: { number: PhoneNumber }): JSX.Element {
  const { look, words } = statusOf(number);
  return <span class={`status ${look}`}>{words}</span>;
}

function AddNumber({ admin, onAdded }: { admin: string; onAdded: (id: string) => Promise<void> }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const { run, busy, error } = useAction(async () => {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const token = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const events = NEEDED_EVENTS.join(",");
    const added = await call<{ id: string }>({ admin }, "POST", "/admin/users", {
      name: name.trim(),
      token,
      events,
    });
    await onAdded(added.id);
    setOpen(false);
    setName("");
  });
  if (!open) return <Button onClick={() => setOpen(true)}>{t.addNumber}</Button>;
  return (
    <form
      class="add"
      onSubmit={(event) => {
        event.preventDefault();
        void run();
      }}
    >
      <Field label={t.name}>
        <input
          required
          ref={focusIt}
          maxLength={60}
          placeholder={t.nameExample}
          value={name}
          onInput={(event) => setName(event.currentTarget.value)}
          onKeyDown={(event) => event.key === "Escape" && setOpen(false)}
        />
      </Field>
      <Problem>{error}</Problem>
      <div class="row">
        <Button type="submit" look="main" busy={busy}>
          {t.add}
        </Button>
        <Button look="quiet" onClick={() => setOpen(false)}>
          {t.cancel}
        </Button>
      </div>
    </form>
  );
}

// Linking a phone

async function connect(number: PhoneNumber): Promise<void> {
  // Adds what the guard needs to the events an app may already count on.
  const Subscribe = number.events.includes("All")
    ? ["All"]
    : [...new Set([...number.events, ...NEEDED_EVENTS, ...CONNECT_EVENTS])];
  const body = { Subscribe, Immediate: true };
  try {
    await call({ token: number.token }, "POST", "/session/connect", body);
  } catch (error) {
    // 409: a link is already open, and its code is the one to show.
    if (!(error instanceof ApiError && error.code === 409)) throw error;
  }
}

function Pair({ number, refresh }: { number: PhoneNumber; refresh: () => Promise<void> }): JSX.Element {
  const auth = { token: number.token };
  const [phase, setPhase] = useState<"idle" | "waiting" | "expired" | "stuck">("idle");
  const [qr, setQr] = useState("");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");

  const readQr = async (): Promise<string> =>
    (await call<{ QRCode: string }>(auth, "GET", "/session/qr")).QRCode;

  const showQr = useAction(async () => {
    await connect(number);
    setCode("");
    setQr("");
    setPhase("waiting");
  });
  const getCode = useAction(async () => {
    await connect(number);
    setPhase("waiting");
    // WhatsApp gives a code only after the first QR code of this link is ready.
    for (let tries = 0; tries < 15; tries++) {
      if (await readQr().catch(() => "")) break;
      await new Promise((done) => setTimeout(done, 1000));
    }
    const digits = phone.replace(/\D/g, "");
    const answer = await call<{ LinkingCode: string }>(auth, "POST", "/session/pairphone", {
      Phone: digits,
    });
    setCode(answer.LinkingCode);
  });

  useEffect(() => {
    if (phase !== "waiting") return;
    const started = Date.now();
    let came = false;
    const timer = setInterval(async () => {
      try {
        const image = await readQr();
        setQr(image);
        came ||= image !== "";
      } catch (error) {
        const words = error instanceof ApiError ? error.message : "";
        if (words.includes("already logged in")) return void refresh();
        // The link takes a second or two to open, and drops for a moment once it is scanned.
        if (words.includes("no session") && Date.now() - started > 8000) setPhase("expired");
      }
      // An outdated wuzapi is turned away by WhatsApp, and never gets a code to show.
      if (!came && Date.now() - started > 20_000) setPhase("stuck");
    }, 2000);
    return () => clearInterval(timer);
  }, [phase]);

  return (
    <section class="pair">
      <h2>{t.pairTitle}</h2>
      <p>{t.pairSteps}</p>
      <p class="help">{t.pairRisk}</p>
      {phase === "waiting" && !code && (
        <div class="qr">
          {qr ? <img src={qr} alt={t.qrAlt} /> : <p class="loading">{t.qrLoading}</p>}
        </div>
      )}
      {phase === "expired" && <Problem>{t.qrExpired}</Problem>}
      {phase === "stuck" && <Problem>{t.qrStuck}</Problem>}
      <Problem>{showQr.error}</Problem>
      {phase !== "waiting" && (
        <Button look="main" busy={showQr.busy} onClick={() => void showQr.run()}>
          {{ idle: t.showQr, expired: t.newQr, stuck: t.tryAgain }[phase]}
        </Button>
      )}
      {code ? (
        <div role="status">
          <p>{t.codeText}</p>
          <p class="link-code">{code}</p>
        </div>
      ) : (
        <form
          class="inline"
          onSubmit={(event) => {
            event.preventDefault();
            void getCode.run();
          }}
        >
          <p>{t.or}</p>
          <div class="row end">
            <PhoneField value={phone} onValue={setPhone} />
            <Button type="submit" busy={getCode.busy}>
              {t.getCode}
            </Button>
          </div>
          <Problem>{getCode.error}</Problem>
        </form>
      )}
    </section>
  );
}

// The queue

/** Which other number a message has to do with: the one that sends it, or the one whose app asked. */
function Via({ message, id, numbers }: { message: Message; id: string; numbers: PhoneNumber[] }): JSX.Element | null {
  const { numberId, askedBy } = message;
  if (numberId === askedBy) return null;
  const other = numbers.find((number) => number.id === (numberId === id ? askedBy : numberId));
  const name = other ? nameOf(other) : t.removedNumber;
  return <small class="via">{numberId === id ? t.askedBy(name) : t.fromNumber(name)}</small>;
}

/** `sender` is the number itself or its backup, whichever sends right now. */
function Queue({ number, sender, numbers, admin, refresh }: { number: PhoneNumber; sender: PhoneNumber; numbers: PhoneNumber[]; admin: string; refresh: () => Promise<void> }): JSX.Element {
  const { minMinutes, maxMinutes, paced, quiet } = sender.settings;
  const waiting = numbers
    .flatMap((one) => one.waiting)
    .filter((message) => message.numberId === number.id || message.askedBy === number.id)
    .sort((a, b) => a.at - b.at);
  const { run, error } = useAction(async (id: number) => {
    await call({ admin }, "POST", `/guard/api/messages/${id}/cancel`);
    await refresh();
  });
  const leaves = (message: Message & { at: number }): string => {
    if (message.status === "sending") return t.sendingNow;
    const isGuess = message.numberId === number.id && isEndless(number);
    return isGuess && message.at > Date.now() + 60_000 ? t.later : timeOf(message.at);
  };
  return (
    <section>
      <h2>{t.queueTitle}</h2>
      {waiting.length === 0 ? (
        <p class="help">
          {paced ? t.queueEmpty(minMinutes, maxMinutes) : t.queueOff}
          {quiet && ` ${t.queueQuiet(hourOf(quiet.from), hourOf(quiet.to))}`}
        </p>
      ) : (
        <ol class="departures">
          {waiting.map((message) => (
            <li key={message.id}>
              <time>{leaves(message)}</time>
              <span class="who">{phoneOf(message.recipient)}</span>
              <span class="words" title={message.preview}>
                {message.preview || message.kind}
                <Via message={message} id={number.id} numbers={numbers} />
              </span>
              {message.status === "queued" && (
                <Button look="quiet" onClick={() => void run(message.id)}>
                  {t.cancelMessage}
                </Button>
              )}
            </li>
          ))}
        </ol>
      )}
      <Problem>{error}</Problem>
    </section>
  );
}

function SendOne({ number, sender, refresh }: { number: PhoneNumber; sender: PhoneNumber; refresh: () => Promise<void> }): JSX.Element {
  const [phone, setPhone] = useState("");
  const [body, setBody] = useState("");
  const [result, setResult] = useState("");
  const { run, busy, error } = useAction(async () => {
    setResult("");
    const answer = await call<{ Details: string; Timestamp: number }>(
      { token: number.token },
      "POST",
      "/chat/send/text",
      { Phone: phone.replace(/\D/g, ""), Body: body }
    );
    if (answer.Details !== "Queued") setResult(t.sent);
    else if (isEndless(sender)) setResult(t.leavesLater);
    else setResult(t.leavesAt(timeOf(answer.Timestamp * 1000)));
    setBody("");
    await refresh();
  });
  return (
    <section>
      <h2>{t.testTitle}</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <PhoneField value={phone} onValue={setPhone} />
        <Field label={t.message}>
          <textarea
            required
            rows={2}
            value={body}
            onInput={(event) => setBody(event.currentTarget.value)}
          />
        </Field>
        <Problem>{error}</Problem>
        <div class="row">
          <Button type="submit" busy={busy}>
            {t.send}
          </Button>
          <span role="status">{result}</span>
        </div>
      </form>
    </section>
  );
}

// The backup

function Backup({ number, numbers, admin, refresh }: { number: PhoneNumber; numbers: PhoneNumber[]; admin: string; refresh: () => Promise<void> }): JSX.Element {
  const [draft, setDraft] = useState<string | null>();
  const [saved, setSaved] = useState(false);
  const { run, busy, error } = useAction(async () => {
    const path = `/guard/api/numbers/${encodeURIComponent(number.id)}`;
    await call({ admin }, "PATCH", path, { backup: draft });
    await refresh();
    setDraft(undefined);
    setSaved(true);
  });
  const others = numbers.filter((one) => one !== number);
  const chosen = draft === undefined ? number.settings.backup : draft;
  const backup = others.find((one) => one.id === chosen);
  const dirty = chosen !== number.settings.backup;
  return (
    <section>
      <h2>{t.backupTitle}</h2>
      <p class="help">{others.length ? t.backupText : t.backupEmpty}</p>
      {others.length > 0 && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void run();
          }}
        >
          <Field label={t.backupLabel}>
            <select
              value={chosen ?? ""}
              onChange={(event) => {
                setSaved(false);
                setDraft(event.currentTarget.value || null);
              }}
            >
              <option value="">{t.backupNone}</option>
              {others.map((one) => (
                <option key={one.id} value={one.id}>
                  {nameOf(one)}, {one.phone ? phoneOf(one.phone) : t.notPaired.toLowerCase()}
                </option>
              ))}
            </select>
          </Field>
          {backup && !writesFirst(backup) && (
            <p class="caution">
              {(works(backup) ? t.backupLocked : t.backupOut)(nameOf(backup))}
            </p>
          )}
          <Problem>{error}</Problem>
          <div class="row">
            <Button type="submit" busy={busy} disabled={!dirty}>
              {t.save}
            </Button>
            <span role="status">{saved && !dirty ? t.saved : ""}</span>
          </div>
        </form>
      )}
    </section>
  );
}

// Sending rules

function Rules({ number, admin, refresh }: { number: PhoneNumber; admin: string; refresh: () => Promise<void> }): JSX.Element {
  const [draft, setDraft] = useState<Partial<NumberSettings>>({});
  const [saved, setSaved] = useState(false);
  const rules = { ...number.settings, ...draft };
  const change = (part: Partial<NumberSettings>): void => {
    setSaved(false);
    setDraft({ ...draft, ...part });
  };
  const { run, busy, error } = useAction(async () => {
    const whole = (value: number, min: number, max: number): void => {
      if (!Number.isInteger(value) || value < min || value > max)
        throw new ApiError(400, t.rangeError(min, max));
    };
    if (rules.perDay !== null) whole(rules.perDay, 1, 1000);
    whole(rules.minMinutes, 1, 720);
    whole(rules.maxMinutes, 1, 720);
    if (rules.minMinutes > rules.maxMinutes) throw new ApiError(400, t.gapError);
    if (rules.quiet && rules.quiet.from === rules.quiet.to) throw new ApiError(400, t.quietError);
    await call({ admin }, "PATCH", `/guard/api/numbers/${encodeURIComponent(number.id)}`, draft);
    await refresh();
    setDraft({});
    setSaved(true);
  });
  const ages = [
    ["new", t.ageNew],
    ["weeks", t.ageWeeks],
    ["established", t.ageEstablished],
  ] as const;
  const dirty = Object.keys(draft).length > 0;
  const { quiet } = rules;
  return (
    <section>
      <h2>{t.rulesTitle}</h2>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <fieldset>
          <legend>{t.age}</legend>
          <div class="choices">
            {ages.map(([age, words]) => (
              <label key={age}>
                <input type="radio" name="age" checked={rules.age === age} onChange={() => change({ age })} />
                {words}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>{t.limitTitle}</legend>
          <div class="choices">
            <label>
              <input type="radio" name="limit" checked={rules.perDay === null} onChange={() => change({ perDay: null })} />
              {t.limitAuto(number.recommended)}
            </label>
            <label>
              <input
                type="radio"
                name="limit"
                checked={rules.perDay !== null}
                onChange={() => change({ perDay: number.limit })}
              />
              {t.limitOwn}
            </label>
            {rules.perDay !== null && (
              <Amount
                label={t.limitTitle}
                max={1000}
                value={rules.perDay}
                onValue={(perDay) => change({ perDay })}
              />
            )}
          </div>
          {rules.perDay !== null && rules.perDay > number.recommended && (
            <p class="caution">{t.limitWarning(number.recommended)}</p>
          )}
        </fieldset>
        <label class="check">
          <input
            type="checkbox"
            checked={rules.paced}
            onChange={(event) => change({ paced: event.currentTarget.checked })}
          />
          {t.paced}
        </label>
        {rules.paced ? (
          <fieldset class="nested">
            <legend>{t.gap}</legend>
            <div class="choices">
              <span aria-hidden="true">{t.from}</span>
              <Amount
                label={`${t.gap}, ${t.from}`}
                max={720}
                value={rules.minMinutes}
                onValue={(minMinutes) => change({ minMinutes })}
              />
              <span aria-hidden="true">{t.to}</span>
              <Amount
                label={`${t.gap}, ${t.to}`}
                max={720}
                value={rules.maxMinutes}
                onValue={(maxMinutes) => change({ maxMinutes })}
              />
            </div>
          </fieldset>
        ) : (
          <p class="caution">{t.pacedOff}</p>
        )}
        <label class="check">
          <input
            type="checkbox"
            checked={quiet !== null}
            onChange={(event) =>
              change({ quiet: event.currentTarget.checked ? { from: 21, to: 8 } : null })
            }
          />
          {t.quiet}
        </label>
        {quiet && (
          <fieldset class="nested" aria-label={t.quiet}>
            <div class="choices">
              <span aria-hidden="true">{t.from}</span>
              <Hour
                label={`${t.quiet}, ${t.from}`}
                value={quiet.from}
                onValue={(from) => change({ quiet: { ...quiet, from } })}
              />
              <span aria-hidden="true">{t.to}</span>
              <Hour
                label={`${t.quiet}, ${t.to}`}
                value={quiet.to}
                onValue={(to) => change({ quiet: { ...quiet, to } })}
              />
            </div>
            <p class="help">{t.quietText}</p>
          </fieldset>
        )}
        <label class="check">
          <input
            type="checkbox"
            checked={rules.typing}
            onChange={(event) => change({ typing: event.currentTarget.checked })}
          />
          {t.typing}
        </label>
        <Problem>{error}</Problem>
        <div class="row">
          <Button type="submit" busy={busy} disabled={!dirty}>
            {t.save}
          </Button>
          <span role="status">{saved && !dirty ? t.saved : ""}</span>
        </div>
      </form>
    </section>
  );
}

function Recent({ id, state }: { id: string; state: State }): JSX.Element {
  const messages = state.recent.filter(({ numberId, askedBy }) => numberId === id || askedBy === id);
  return (
    <section>
      <h2>{t.recentTitle}</h2>
      {messages.length === 0 ? (
        <p class="help">{t.recentEmpty}</p>
      ) : (
        <ol class="departures">
          {messages.map((message) => (
            <li key={message.id}>
              <time>{timeOf(message.settledAt ?? message.createdAt)}</time>
              <span class="who">{phoneOf(message.recipient)}</span>
              <span class={`words ${message.status}`}>
                {t.statuses[message.status]}
                {message.error && (
                  <small>{message.status === "unknown" ? t.unknownText : message.error}</small>
                )}
                <Via message={message} id={id} numbers={state.numbers} />
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** Asks in place, and says what goes away. */
function Confirm({ ask, text, yes, work }: { ask: string; text: string; yes: string; work: () => Promise<void> }): JSX.Element {
  const [open, setOpen] = useState(false);
  const { run, busy, error } = useAction(async () => {
    await work();
    setOpen(false);
  });
  if (!open)
    return (
      <Button look="quiet" onClick={() => setOpen(true)}>
        {ask}
      </Button>
    );
  return (
    <div class="confirm" role="group" aria-label={ask} tabIndex={-1} ref={focusIt}>
      <p>
        <strong>{ask}?</strong> {text}
      </p>
      <Problem>{error}</Problem>
      <div class="row">
        <Button look="danger" busy={busy} onClick={() => void run()}>
          {yes}
        </Button>
        <Button onClick={() => setOpen(false)}>{t.keep}</Button>
      </div>
    </div>
  );
}

function Detail({ number, state, admin, refresh }: { number: PhoneNumber; state: State; admin: string; refresh: () => Promise<void> }): JSX.Element {
  const { numbers } = state;
  const linked = number.phone !== null;
  const hears = number.events.some((event) => event === "Message" || event === "All");
  const backup = numbers.find((one) => one.id === number.settings.backup && writesFirst(one));
  const sender = writesFirst(number) ? number : (backup ?? number);
  const lent = sender !== number;
  const borrowers = numbers.filter((one) => one.settings.backup === number.id).map(nameOf);
  const removeText = borrowers.length
    ? `${t.removeText} ${t.removeBackup(borrowers.join(", "))}`
    : t.removeText;
  const locked = works(number) && number.repliesOnly;
  const endless = locked && isEndless(number);
  const again = useAction(async () => {
    if (endless) await call({ token: number.token }, "POST", "/session/disconnect", {});
    await connect(number);
    // The link takes a second or two to open.
    await new Promise((done) => setTimeout(done, 2500));
    await refresh();
  });
  // One that is showing a QR code has no link to go back to.
  const needsPhone =
    !number.loggedIn && !again.busy && (!linked || number.state === "logged_out" || number.connected);
  return (
    <article>
      <header class="title">
        <a class="back" href="#/">
          {t.back}
        </a>
        <h1>{nameOf(number)}</h1>
        <p>
          <Status number={number} />
          {number.phone && <span class="who">{phoneOf(number.phone)}</span>}
          {linked && <span class="today">{t.newPeople(number.usedToday, number.limit)}</span>}
        </p>
        {linked && !works(number) && (
          <p class="caution">
            {troubleOf(number)} {lent ? t.throughBackup(nameOf(sender)) : t.nothingLeaves}
          </p>
        )}
        {locked && (
          <p class="caution">
            {t.repliesOnlyText(number.lockedUntil === null ? null : untilOf(number.lockedUntil))}{" "}
            {lent ? t.othersLeave(nameOf(sender)) : t.othersWait} {endless && t.lockOver}
          </p>
        )}
        {(endless || (linked && !number.loggedIn && !needsPhone)) && (
          <div class="row">
            <Button busy={again.busy} onClick={() => void again.run()}>
              {t.connectAgain}
            </Button>
          </div>
        )}
        <Problem>{again.error}</Problem>
        {!linked && lent && <p class="help">{t.borrows(nameOf(sender))}</p>}
        {writesFirst(number) && number.restrictedAt && Date.now() - number.restrictedAt < 30 * 86_400_000 && (
          <p class="caution">{t.restricted(dateOf(number.restrictedAt))}</p>
        )}
        {linked && !hears && <p class="caution">{t.deafNumber}</p>}
      </header>
      {needsPhone && <Pair number={number} refresh={refresh} />}
      {(linked || lent) && (
        <Queue number={number} sender={sender} numbers={numbers} admin={admin} refresh={refresh} />
      )}
      {works(sender) && <SendOne number={number} sender={sender} refresh={refresh} />}
      <Backup number={number} numbers={numbers} admin={admin} refresh={refresh} />
      <Rules number={number} admin={admin} refresh={refresh} />
      {(linked || lent) && <Recent id={number.id} state={state} />}
      <section>
        <h2>{t.appsTitle}</h2>
        <p class="help">{t.appsText}</p>
        <Copy label={t.address} value={location.origin} />
        <Copy label={t.token} value={number.token} secret />
      </section>
      <footer>
        {number.loggedIn && (
          <Confirm
            ask={t.logOut}
            text={backup ? t.borrows(nameOf(backup)) : t.logOutText}
            yes={t.confirmLogOut}
            work={async () => {
              await call({ token: number.token }, "POST", "/session/logout");
              await refresh();
            }}
          />
        )}
        <Confirm
          ask={t.remove}
          text={removeText}
          yes={t.confirmRemove}
          work={async () => {
            await call({ admin }, "DELETE", `/admin/users/${encodeURIComponent(number.id)}/full`);
            location.hash = "#/";
            await refresh();
          }}
        />
      </footer>
    </article>
  );
}

function useHash(): string {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const read = (): void => setHash(location.hash);
    addEventListener("hashchange", read);
    return () => removeEventListener("hashchange", read);
  }, []);
  return hash;
}

function Home({ admin, onSignOut }: { admin: string; onSignOut: () => void }): JSX.Element {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState("");
  const [seenAt, setSeenAt] = useState(0);
  const hash = useHash();

  const refresh = useCallback(async () => {
    try {
      setState(await call<State>({ admin }, "GET", "/guard/api/state"));
      setSeenAt(Date.now());
      setError("");
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 401) return onSignOut();
      setError(said(reason));
    }
  }, [admin]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => !document.hidden && void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  if (!state)
    return (
      <main class="sign-in">
        <Mark />
        {error ? (
          <>
            <Problem>{error}</Problem>
            <Button look="main" onClick={() => void refresh()}>
              {t.tryAgain}
            </Button>
          </>
        ) : (
          <p class="loading">{t.loading}</p>
        )}
      </main>
    );

  const id = decodeURIComponent(hash.replace(/^#\/?/, ""));
  const wide = matchMedia("(min-width: 800px)").matches;
  const open = state.numbers.find((number) => number.id === id) ?? (!id && wide ? state.numbers[0] : undefined);
  const deaf =
    state.numbers.some((number) => number.connected) &&
    state.numbers.every((number) => number.lastEventAt === null);
  return (
    <div class={`home ${id ? "one" : "all"}`}>
      <nav aria-label={t.numbers}>
        <Mark />
        {state.numbers.length === 0 && (
          <div class="empty">
            <h2>{t.noNumbersTitle}</h2>
            <p>{t.noNumbersText}</p>
          </div>
        )}
        <ul>
          {state.numbers.map((number) => (
            <li key={number.id}>
              <a href={`#/${encodeURIComponent(number.id)}`} aria-current={number === open ? "page" : undefined}>
                <strong>{nameOf(number)}</strong>
                <Status number={number} />
                {number.waiting.length > 0 && (
                  <span class="count">{t.waitingCount(number.waiting.length)}</span>
                )}
              </a>
            </li>
          ))}
        </ul>
        <AddNumber
          admin={admin}
          onAdded={async (added) => {
            await refresh();
            location.hash = `#/${encodeURIComponent(added)}`;
          }}
        />
        <Button look="quiet" onClick={onSignOut}>
          {t.signOut}
        </Button>
      </nav>
      <main>
        {error && (
          <p class="notice" role="alert">
            {t.stale(timeOf(seenAt))}
          </p>
        )}
        {deaf && (
          <div class="notice">
            <strong>{t.deafTitle}</strong>
            <p>{t.deafText}</p>
            <Copy label="WUZAPI_GLOBAL_WEBHOOK" value={`${location.origin}${state.eventsPath}`} />
          </div>
        )}
        {open ? (
          <Detail key={open.id} number={open} state={state} admin={admin} refresh={refresh} />
        ) : (
          id && (
            <p>
              {t.notFound} <a href="#/">{t.back}</a>
            </p>
          )
        )}
      </main>
    </div>
  );
}

function App(): JSX.Element {
  // This tab only: the admin token opens every number, so it doesn't outlive the tab.
  const [admin, setAdmin] = useState(() => sessionStorage.getItem(TOKEN_KEY) ?? "");
  if (!admin)
    return (
      <SignIn
        onToken={(token) => {
          sessionStorage.setItem(TOKEN_KEY, token);
          setAdmin(token);
        }}
      />
    );
  return (
    <Home
      admin={admin}
      onSignOut={() => {
        sessionStorage.removeItem(TOKEN_KEY);
        setAdmin("");
      }}
    />
  );
}

document.documentElement.lang = locale;
render(<App />, document.getElementById("app")!);
