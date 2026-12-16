// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off globalDate:off globalTimers:off globalConsole:off - Node's alone, with nothing installed.
// The only program that reads the owner's Apple push key (FORK.md, "Push"). It runs as its zone's push user, from a
// root-owned copy of this one file, and imports nothing but Node. Whoever may write to its socket can have a notification sent: the words, the
// payload, the topic and the two hosts are made here, so that is all they can do.
//
// One JSON line in, one JSON line out, then the connection ends:
//   {"kind":"approval"|"input"|"done"|"failed","token","host","environment","thread","title"?,"collapse"?,"badge"?}
//   {"kind":"activity","token","host","count","rows":[{"phase","environment","thread","title"?}]}
//   {"kind":"badge","token","host","environment","badge"}: the icon's number alone, no words, no sound
//   {"kind":"question","token","host","environment","run","title"?,"collapse"?,"badge"?}: a workflow's, on its run
//   {"kind":"report","token","host","environment","thread","bot","line"?,"collapse"?,"badge"?}: a bot answered there
//   → {"ok":true} | {"ok":false,"gone":boolean,"why":string}
//   {"kind":"takes"} → {"ok":true,"takes":{"badge":true,"question":true,"report":true}}: what it takes beyond the first two;
//   one before it refuses that line, and a server sends it neither.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

export const TOPIC = "sh.invincible.bot";
/** The app's name as it is shown (fork/ids.ts's DISPLAY_NAME, written out: this file imports nothing but Node). */
const SHOWN_NAME = "Invincible Wrangler";
export const APPLE = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
} as const;
export type Host = keyof typeof APPLE;

const ALERTS = {
  approval: ["Needs your approval", "An agent needs your approval"],
  input: ["Asks you something", "An agent asks you something"],
  done: ["Finished", "An agent finished"],
  failed: ["Failed", "An agent failed"],
} as const;
const ASKS = ["Asks you something", "A workflow asks you something"] as const;
/** A bot's name as its record has it (fork/workflows/lib/bot.mjs, NAME). */
const BOT = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
export type AlertKind = keyof typeof ALERTS;
const PHASES = {
  starting: "Connecting",
  running: "Working",
  waiting_for_approval: "Approval",
  waiting_for_input: "Input",
  completed: "Done",
  failed: "Failed",
  stale: "Waiting",
} as const;
export type Phase = keyof typeof PHASES;

/** What is refused, whoever asks. */
export const LIMITS = {
  line: 8_192,
  title: 120,
  id: 200,
  rows: 5,
  count: 99,
  badge: 99_999,
  payload: 4_096,
} as const;

interface Where {
  readonly environment: string;
  readonly thread: string;
  readonly title?: string;
}
export interface Alert extends Where {
  readonly kind: AlertKind;
  readonly token: string;
  readonly host: Host;
  readonly collapse?: string;
  /** The app icon's number with it. */
  readonly badge?: number;
}
/** A workflow's question for a person, who answers it on its run. */
export interface Question {
  readonly kind: "question";
  readonly token: string;
  readonly host: Host;
  readonly environment: string;
  readonly run: string;
  readonly title?: string;
  readonly collapse?: string;
  readonly badge?: number;
}
/** The app icon's number alone: no words, no sound, sent quietly. */
/** A bot's report, posted in its room's thread: said with the bot's name, and its first line only where given. */
export interface Report {
  readonly kind: "report";
  readonly token: string;
  readonly host: Host;
  readonly environment: string;
  readonly thread: string;
  readonly bot: string;
  readonly line?: string;
  readonly collapse?: string;
  readonly badge?: number;
}
export interface Badge {
  readonly kind: "badge";
  readonly token: string;
  readonly host: Host;
  readonly environment: string;
  readonly badge: number;
}
/** What this program takes, asked once by a server: answered here, nothing is sent. */
export interface Takes {
  readonly kind: "takes";
}
export interface Activity {
  readonly kind: "activity";
  readonly token: string;
  readonly host: Host;
  readonly count: number;
  readonly rows: ReadonlyArray<Where & { readonly phase: Phase }>;
}
export type Request = Alert | Question | Report | Activity | Badge;
/** What this program takes beyond alerts and activity: a server sends nothing else. */
export const TAKES = { badge: true, question: true, report: true } as const;
export type Outcome =
  | {
      readonly ok: true;
      readonly takes?: Readonly<Record<keyof typeof TAKES, boolean>>;
    }
  | { readonly ok: false; readonly gone: boolean; readonly why: string };

const refused = (why: string): Outcome => ({ ok: false, gone: false, why });

class Refused extends Error {}
const refuse = (what: string): never => {
  throw new Refused(what);
};
function fields(value: unknown, allowed: ReadonlyArray<string>): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return refuse("not an object");
  for (const name of Object.keys(value))
    if (!allowed.includes(name)) refuse("a field it doesn't take");
  return value as Record<string, unknown>;
}
const matching = (value: unknown, pattern: RegExp, what: string): string =>
  typeof value === "string" && pattern.test(value) ? value : refuse(what);
const oneOf = <Name extends string>(
  value: unknown,
  names: Readonly<Record<Name, unknown>>,
  what: string,
): Name =>
  typeof value === "string" && Object.hasOwn(names, value) ? (value as Name) : refuse(what);
const ID = new RegExp(`^[\\x21-\\x7e]{1,${LIMITS.id}}$`);
/** Nothing that is no character, and nothing that turns a line around. */
// Escapes in a string: the formatter writes a regex literal's escapes out as the characters, which can't be seen.
const NOT_WORDS = new RegExp(
  "[\\p{Cc}\\p{Zl}\\p{Zp}\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]",
  "u",
);
function title(value: unknown, what = "title"): { readonly title?: string } {
  if (value === undefined) return {};
  const ok =
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= LIMITS.title &&
    value.isWellFormed() &&
    !NOT_WORDS.test(value);
  return ok ? { title: value.trim() } : refuse(what);
}
const where = (all: Record<string, unknown>): Where => ({
  environment: matching(all.environment, ID, "environment"),
  thread: matching(all.thread, ID, "thread"),
  ...title(all.title),
});

const badge = (value: unknown): number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= LIMITS.badge
    ? (value as number)
    : refuse("badge");
/** An alert's or a question's own two fields, each optional. */
const extras = (all: Record<string, unknown>) => ({
  ...(all.collapse === undefined
    ? {}
    : { collapse: matching(all.collapse, /^[\w.-]{1,64}$/, "collapse") }),
  ...(all.badge === undefined ? {} : { badge: badge(all.badge) }),
});

/** The request a line asks for, or why it asks for none. */
export function parse(line: string): Request | Takes | string {
  try {
    const all = fields(JSON.parse(line), [
      "kind",
      "token",
      "host",
      "environment",
      "thread",
      "run",
      "bot",
      "line",
      "title",
      "collapse",
      "count",
      "rows",
      "badge",
    ]);
    if (all.kind === "takes") {
      fields(all, ["kind"]);
      return { kind: "takes" };
    }
    const to = {
      token: matching(all.token, /^[0-9a-f]{64,512}$/i, "token").toLowerCase(),
      host: oneOf(all.host, APPLE, "host"),
    };
    if (all.kind === "activity") {
      fields(all, ["kind", "token", "host", "count", "rows"]);
      const { count, rows } = all;
      if (!Number.isInteger(count) || (count as number) < 0 || (count as number) > LIMITS.count)
        refuse("count");
      if (!Array.isArray(rows) || rows.length > LIMITS.rows) return refuse("rows");
      return {
        kind: "activity",
        ...to,
        count: count as number,
        rows: rows.map((row: unknown) => {
          const one = fields(row, ["phase", "environment", "thread", "title"]);
          return { phase: oneOf(one.phase, PHASES, "phase"), ...where(one) };
        }),
      };
    }
    if (all.kind === "badge") {
      fields(all, ["kind", "token", "host", "environment", "badge"]);
      return {
        kind: "badge",
        ...to,
        environment: matching(all.environment, ID, "environment"),
        badge: badge(all.badge),
      };
    }
    if (all.kind === "question") {
      fields(all, ["kind", "token", "host", "environment", "run", "title", "collapse", "badge"]);
      return {
        kind: "question",
        ...to,
        environment: matching(all.environment, ID, "environment"),
        run: matching(all.run, ID, "run"),
        ...title(all.title),
        ...extras(all),
      };
    }
    if (all.kind === "report") {
      fields(all, [
        "kind",
        "token",
        "host",
        "environment",
        "thread",
        "bot",
        "line",
        "collapse",
        "badge",
      ]);
      const { title: line } = title(all.line, "line");
      return {
        kind: "report",
        ...to,
        environment: matching(all.environment, ID, "environment"),
        thread: matching(all.thread, ID, "thread"),
        bot: matching(all.bot, BOT, "bot"),
        ...(line === undefined ? {} : { line }),
        ...extras(all),
      };
    }
    fields(all, ["kind", "token", "host", "environment", "thread", "title", "collapse", "badge"]);
    return {
      kind: oneOf(all.kind, ALERTS, "kind"),
      ...to,
      ...where(all),
      ...extras(all),
    };
  } catch (error) {
    return error instanceof Refused ? error.message : "not JSON";
  }
}

const link = ({ environment, thread }: Where): string =>
  `/threads/${encodeURIComponent(environment)}/${encodeURIComponent(thread)}`;
const runLink = ({ environment, run }: Question): string =>
  `/workflows/${encodeURIComponent(environment)}/${encodeURIComponent(run)}`;

export function payload(request: Request, now: number): object {
  // Read by the app as a remote push's data, as an alert's `body` is.
  if (request.kind === "badge")
    return {
      aps: { badge: request.badge },
      body: { kind: "badge", environmentId: request.environment },
    };
  if (request.kind === "question")
    return {
      aps: {
        alert:
          request.title === undefined
            ? { title: SHOWN_NAME, body: ASKS[1] }
            : { title: request.title, body: ASKS[0] },
        sound: "default",
        "thread-id": `${request.environment}/workflows/${request.run}`,
        ...(request.badge === undefined ? {} : { badge: request.badge }),
      },
      body: { environmentId: request.environment, runId: request.run, deepLink: runLink(request) },
    };
  if (request.kind === "report") {
    const answered = `@${request.bot} answered`;
    return {
      aps: {
        alert:
          request.line === undefined
            ? { title: SHOWN_NAME, body: answered }
            : { title: answered, body: request.line },
        sound: "default",
        "thread-id": `${request.environment}/${request.thread}`,
        ...(request.badge === undefined ? {} : { badge: request.badge }),
      },
      // An app from before reports opens the thread by its link and reads nothing else.
      body: {
        kind: "report",
        environmentId: request.environment,
        threadId: request.thread,
        deepLink: link(request),
      },
    };
  }
  if (request.kind !== "activity") {
    const [named, unnamed] = ALERTS[request.kind];
    return {
      aps: {
        alert:
          request.title === undefined
            ? { title: SHOWN_NAME, body: unnamed }
            : { title: request.title, body: named },
        sound: "default",
        "thread-id": `${request.environment}/${request.thread}`,
        ...(request.badge === undefined ? {} : { badge: request.badge }),
      },
      // Expo's notifications module reads a remote push's `body` as its data.
      body: {
        environmentId: request.environment,
        threadId: request.thread,
        deepLink: link(request),
      },
    };
  }
  const timestamp = Math.floor(now / 1000);
  const active = request.count > 0;
  if (request.rows.length === 0 && !active)
    return { aps: { timestamp, event: "end", "dismissal-date": timestamp + 15 } };
  const updatedAt = new Date(now).toISOString();
  const props = {
    title: SHOWN_NAME,
    subtitle: active
      ? "Agent work in progress"
      : request.rows[0]?.phase === "failed"
        ? "Agent work failed"
        : "Agent work completed",
    activeCount: request.count,
    updatedAt,
    // The app's own Live Activity reads these names; what the owner's server doesn't tell Apple is empty.
    activities: request.rows.map((row) => ({
      environmentId: row.environment,
      threadId: row.thread,
      projectTitle: "",
      threadTitle: row.title ?? "Agent",
      modelTitle: "",
      phase: row.phase,
      status: PHASES[row.phase],
      updatedAt,
      deepLink: link(row),
    })),
  };
  return {
    aps: {
      timestamp,
      event: active ? "update" : "end",
      "content-state": { name: "AgentActivity", props: JSON.stringify(props) },
      ...(active ? { "stale-date": timestamp + 600 } : { "dismissal-date": timestamp + 300 }),
    },
  };
}

/** Inside Apple's 4 KB: an activity's last rows go before its words do. */
function fit(request: Request, now: number): string | null {
  for (let rows = request.kind === "activity" ? request.rows.length : 0; rows >= 0; rows -= 1) {
    const body = JSON.stringify(
      payload(
        request.kind === "activity" ? { ...request, rows: request.rows.slice(0, rows) } : request,
        now,
      ),
    );
    if (Buffer.byteLength(body) <= LIMITS.payload) return body;
  }
  return null;
}

export interface Key {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKey: NodeCrypto.KeyObject;
}

/** A file of root's that its group may read at most: one that anybody else could have written or read is not used. */
function readRoots(file: string, owner: number): string {
  const at = NodeFS.openSync(file, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    const { uid, mode, size } = NodeFS.fstatSync(at);
    if ((mode & NodeFS.constants.S_IFMT) !== NodeFS.constants.S_IFREG)
      throw new Error(`${file} is no plain file`);
    if (uid !== owner || (mode & 0o027) !== 0)
      throw new Error(`${file} must be root's, 0640 at most`);
    if (size > 8_192) throw new Error(`${file} is too big`);
    return NodeFS.readFileSync(at, "utf8");
  } finally {
    NodeFS.closeSync(at);
  }
}

/**
 * A zone's key folder, from where root installed this program (fork/push/setup.sh): `/opt/invz-<zone>/push` reads
 * `/etc/invz-<zone>-push`. Nothing else names it, so no caller can point it at another key. Null anywhere else.
 */
export function keyFolder(installedAt: string): string | null {
  const zone = /^\/opt\/invz-([a-z0-9]{2,12})\/push$/.exec(installedAt)?.[1];
  return zone === undefined ? null : `/etc/invz-${zone}-push`;
}

/** `config.json` ({"teamId","keyId"}) and `AuthKey.p8` in the folder. Throws, naming the file and never its words. */
export function readKey(folder: string, owner = 0): Key {
  const config = NodePath.join(folder, "config.json");
  const file = NodePath.join(folder, "AuthKey.p8");
  let named: { readonly teamId?: unknown; readonly keyId?: unknown };
  const text = readRoots(config, owner);
  const pem = readRoots(file, owner);
  try {
    named = JSON.parse(text) as typeof named;
  } catch {
    throw new Error(`${config} is not JSON`);
  }
  const id = /^[A-Z0-9]{10}$/;
  const { teamId, keyId } = named ?? {};
  if (
    typeof teamId !== "string" ||
    !id.test(teamId) ||
    typeof keyId !== "string" ||
    !id.test(keyId)
  )
    throw new Error(`${config} needs teamId and keyId, ten capitals and digits each`);
  let privateKey: NodeCrypto.KeyObject;
  try {
    privateKey = NodeCrypto.createPrivateKey(pem);
  } catch {
    throw new Error(`${file} is no private key`);
  }
  if (privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1")
    throw new Error(`${file} is no P-256 key`);
  return { teamId, keyId, privateKey };
}

export function bearer(key: Key, issuedAt: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = `${part({ alg: "ES256", kid: key.keyId })}.${part({ iss: key.teamId, iat: issuedAt })}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(head), {
    key: key.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${head}.${signature.toString("base64url")}`;
}

/** So many at once, and so many a second after that. */
class Bucket {
  private left: number;
  private at: number;
  private readonly size: number;
  private readonly every: number;
  constructor(size: number, everyMs: number, now: number) {
    this.size = size;
    this.every = everyMs;
    this.left = size;
    this.at = now;
  }
  private fill(now: number): void {
    this.left = Math.min(this.size, this.left + Math.max(0, now - this.at) / this.every);
    this.at = now;
  }
  full(now: number): boolean {
    this.fill(now);
    return this.left >= this.size;
  }
  has(now: number): boolean {
    this.fill(now);
    return this.left >= 1;
  }
  take(): void {
    this.left -= 1;
  }
}

/** Per phone: notifications, and a Live Activity's updates. In all; and of phones Apple hasn't taken one for yet. */
export const RATES = {
  alert: [12, 20_000],
  activity: [20, 5_000],
  all: [60, 1_000],
  strangers: [40, 60_000],
} as const;
const PHONES = 256;

class Rates {
  private readonly phones = new Map<string, Bucket>();
  private readonly known = new Set<string>();
  private readonly all: Bucket;
  private readonly strangers: Bucket;
  constructor(now: number) {
    this.all = new Bucket(...RATES.all, now);
    this.strangers = new Bucket(...RATES.strangers, now);
  }
  admit(phone: string, kind: "alert" | "activity", now: number): boolean {
    const key = `${kind} ${phone}`;
    let own = this.phones.get(key);
    if (own === undefined) {
      if (this.phones.size >= PHONES)
        for (const [other, bucket] of this.phones) if (bucket.full(now)) this.phones.delete(other);
      const [size, every] = RATES[kind];
      own = new Bucket(size, every, now);
      this.phones.set(key, own);
    }
    const buckets = this.known.has(phone) ? [own, this.all] : [own, this.all, this.strangers];
    if (!buckets.every((bucket) => bucket.has(now))) return false;
    for (const bucket of buckets) bucket.take();
    return true;
  }
  took(phone: string): void {
    if (this.known.size >= PHONES) this.known.clear();
    this.known.add(phone);
  }
  gone(phone: string): void {
    this.known.delete(phone);
  }
}

/** Apple takes a token of ours for an hour and refuses one made too often: made again at 50 minutes. */
const BEARER_MS = 50 * 60_000;
const ANSWER_MS = 10_000;
const AT_ONCE = 8;
const GONE = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered", "ExpiredToken"]);

export interface Options {
  readonly key: () => Key;
  readonly hosts?: Readonly<Record<Host, string>>;
  readonly now?: () => number;
  readonly answerMs?: number;
  readonly log?: (line: string) => void;
}

export class Sender {
  private readonly sessions = new Map<string, NodeHttp2.ClientHttp2Session>();
  private readonly rates: Rates;
  private readonly hosts: Readonly<Record<Host, string>>;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly key: () => Key;
  private readonly answerMs: number;
  private made: { readonly value: string; readonly at: number } | null = null;
  private refusedAt = Number.NEGATIVE_INFINITY;
  private inHand = 0;
  constructor(options: Options) {
    this.key = options.key;
    this.hosts = options.hosts ?? APPLE;
    this.now = options.now ?? Date.now;
    this.answerMs = options.answerMs ?? ANSWER_MS;
    this.log = options.log ?? (() => {});
    this.rates = new Rates(this.now());
  }

  async send(request: Request): Promise<Outcome> {
    const now = this.now();
    const phone = NodeCrypto.createHash("sha256").update(request.token).digest("base64url");
    const outcome = await this.admitted(request, phone, now);
    if (outcome.ok) this.rates.took(phone);
    else if (outcome.gone) this.rates.gone(phone);
    // Never the token, a title or an id.
    this.log(`${request.kind} to ${phone.slice(0, 8)}: ${outcome.ok ? "sent" : outcome.why}`);
    return outcome;
  }

  private async admitted(request: Request, phone: string, now: number): Promise<Outcome> {
    const body = fit(request, now);
    if (body === null) return refused("too big");
    if (this.inHand >= AT_ONCE) return refused("busy");
    if (!this.rates.admit(phone, request.kind === "activity" ? "activity" : "alert", now))
      return refused("too many");
    if (this.made === null || now - this.made.at >= BEARER_MS || now < this.made.at) {
      // Apple minds tokens made one after another.
      if (now - this.refusedAt < 60_000) return refused("Apple refused the key");
      try {
        this.made = { value: bearer(this.key(), Math.floor(now / 1000)), at: now };
      } catch (error) {
        this.made = null;
        this.log(`no key: ${error instanceof Error ? error.message : "unreadable"}`);
        return refused("no key");
      }
    }
    this.inHand += 1;
    try {
      return await this.post(request, body, this.made.value);
    } finally {
      this.inHand -= 1;
    }
  }

  private session(host: string): NodeHttp2.ClientHttp2Session {
    const open = this.sessions.get(host);
    if (open && !open.closed && !open.destroyed) return open;
    const session = NodeHttp2.connect(host);
    // A connection that fails fails its request; the next message connects again. It never keeps the program running.
    session.on("error", () => {});
    session.unref();
    this.sessions.set(host, session);
    return session;
  }

  private post(request: Request, body: string, authorization: string): Promise<Outcome> {
    const activity = request.kind === "activity";
    // A number on the icon alone is a quiet alert: Apple has no other type for it.
    const quiet = request.kind === "badge" || (activity && request.count > 0);
    const headers = {
      ":method": "POST",
      ":path": `/3/device/${request.token}`,
      authorization: `bearer ${authorization}`,
      "apns-topic": activity ? `${TOPIC}.push-type.liveactivity` : TOPIC,
      "apns-push-type": activity ? "liveactivity" : "alert",
      "apns-priority": quiet ? "5" : "10",
      ...(request.kind !== "activity" && request.kind !== "badge" && request.collapse !== undefined
        ? { "apns-collapse-id": request.collapse }
        : {}),
      "content-type": "application/json",
    };
    const { promise, resolve } = Promise.withResolvers<Outcome>();
    let stream;
    try {
      stream = this.session(this.hosts[request.host]).request(headers);
    } catch {
      return Promise.resolve(refused("could not connect"));
    }
    const timer = setTimeout(() => {
      resolve(refused("timed out"));
      stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
      // A connection that has gone quiet is not used again.
      this.sessions.get(this.hosts[request.host])?.destroy();
    }, this.answerMs);
    let status = 0;
    let text = "";
    stream.setEncoding("utf8");
    stream.on("response", (answer) => (status = Number(answer[":status"])));
    stream.on("data", (chunk: string) => (text = (text + chunk).slice(0, 4_096)));
    stream.on("error", () => resolve(refused("the connection failed")));
    stream.on("close", () => {
      clearTimeout(timer);
      if (status === 200) return resolve({ ok: true });
      if (status === 0) return resolve(refused("the connection failed"));
      let reason = "";
      try {
        const said = (JSON.parse(text) as { readonly reason?: unknown }).reason;
        if (typeof said === "string" && /^[A-Za-z]{1,64}$/.test(said)) reason = said;
      } catch {}
      if (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken") {
        this.made = null;
        this.refusedAt = this.now();
      }
      resolve({
        ok: false,
        gone: status === 410 || GONE.has(reason),
        why: `${status} ${reason}`.trim(),
      });
    });
    stream.end(body);
    return promise;
  }

  close(): void {
    for (const session of this.sessions.values()) session.destroy();
    this.sessions.clear();
  }
}

/** The socket's half: a line each, whoever may connect. */
export function serve(
  sender: Pick<Sender, "send">,
  options: NodeNet.ListenOptions | { readonly fd: number },
  idleMs = 5_000,
): NodeNet.Server {
  const server = NodeNet.createServer((socket) => {
    let line = "";
    let asked = false;
    const answer = (outcome: Outcome) =>
      socket.end(`${JSON.stringify(outcome)}\n`, () => socket.destroy());
    socket.setEncoding("utf8");
    socket.setTimeout(idleMs, () => (asked ? undefined : socket.destroy()));
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: string) => {
      if (asked) return socket.destroy();
      line += chunk;
      const end = line.indexOf("\n");
      if (end === -1 ? line.length <= LIMITS.line : end <= LIMITS.line && end === line.length - 1) {
        if (end === -1) return;
        asked = true;
        const request = parse(line.slice(0, end));
        if (typeof request === "string") return answer(refused(`refused: ${request}`));
        if (request.kind === "takes") return answer({ ok: true, takes: TAKES });
        sender.send(request).then(answer, () => answer(refused("failed")));
        return;
      }
      asked = true;
      answer(refused("refused: not one short line"));
    });
  });
  server.maxConnections = 32;
  return server.listen(options as NodeNet.ListenOptions);
}

// systemd opened the socket (invz-<zone>-push.socket) and passes it as the first descriptor after the standard three.
if (import.meta.main) {
  const folder = keyFolder(import.meta.dirname);
  if (
    process.env.LISTEN_FDS !== "1" ||
    process.env.LISTEN_PID !== String(process.pid) ||
    folder === null
  ) {
    console.error("run from /opt/invz-<zone>/push by invz-<zone>-push.service, given its socket");
    process.exit(1);
  }
  const sender = new Sender({
    key: () => readKey(folder),
    log: (line) => console.log(line),
  });
  const server = serve(sender, { fd: 3 });
  process.once("SIGTERM", () => {
    server.close();
    sender.close();
  });
}
