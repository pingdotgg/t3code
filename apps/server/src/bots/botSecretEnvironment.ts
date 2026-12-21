/**
 * How a bot uses the secrets its owner saved: each as an environment variable of its own name in
 * the bot's shell, git over https signing in with the one for its approved host, and every value
 * replaced by `[secret:NAME]` wherever T3 shows or keeps text.
 */

/** A saved secret, with the one host it was approved for. */
export interface BotSecretValue {
  readonly keyName: string;
  readonly approvedHost: string;
  readonly value: string;
  readonly savedAt: string;
}

const BOT_SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

// These steer the CLI, the shell or git themselves, so a value under one could run code or send
// requests elsewhere. A bot never gets to set them, whatever its owner answered.
const RESERVED_NAMES = new Set([
  "BASH_ENV",
  "CDPATH",
  "EDITOR",
  "ENV",
  "HOME",
  "IFS",
  "LOGNAME",
  "MCP_CONNECTION_NONBLOCKING",
  "PAGER",
  "PATH",
  "PROMPT_COMMAND",
  "PS4",
  "PWD",
  "SHELL",
  "SHELLOPTS",
  "SSH_ASKPASS",
  "SSH_AUTH_SOCK",
  "TMPDIR",
  "USER",
  "VISUAL",
  "ZDOTDIR",
]);
const RESERVED_PREFIXES = [
  "ANTHROPIC_",
  "BASH_FUNC_",
  "CLAUDE_",
  "DYLD_",
  "ELECTRON_",
  "GIT_",
  "LD_",
  "NODE_",
  "NPM_CONFIG_",
  "PERL5",
  "PYTHON",
  "RUBY",
  "T3_",
  "TRUCODE_",
];

/** Why a bot may not hold a secret under this name, or undefined when it may. */
export const botSecretNameRefusal = (name: string): string | undefined => {
  if (!BOT_SECRET_NAME.test(name)) {
    return "keyName must be UPPER_SNAKE_CASE, such as GRAFANA_API_KEY.";
  }
  if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return `${name} is reserved for the shell, git or The Hub itself. Pick a name of your own, such as GITHUB_SYNC_TOKEN.`;
  }
  return undefined;
};

/** The user name git sends with a bot's token; GitHub and GitLab accept any for a token. */
const GIT_CREDENTIAL_USERNAME = "x-access-token";

/**
 * A git credential helper that answers only `get` for https on `host`, with the value of the
 * environment variable `keyName`, so the value itself is never in git's config.
 */
const gitCredentialHelper = (keyName: string, host: string) =>
  `!f() { test "$1" = get || return 0; p=; h=; while IFS= read -r l; do case "$l" in protocol=*) p="\${l#protocol=}";; host=*) h="\${l#host=}";; esac; done; test "$p" = https && test "$h" = "${host}" || return 0; printf 'username=${GIT_CREDENTIAL_USERNAME}\\npassword=%s\\n' "$${keyName}"; }; f`;

/** The newest secret for each approved host: the one git signs in with there. */
const newestPerHost = (secrets: ReadonlyArray<BotSecretValue>) => {
  const byHost = new Map<string, BotSecretValue>();
  for (const secret of secrets) {
    const current = byHost.get(secret.approvedHost);
    if (current === undefined || secret.savedAt > current.savedAt) {
      byHost.set(secret.approvedHost, secret);
    }
  }
  return [...byHost.values()].toSorted((left, right) =>
    left.approvedHost.localeCompare(right.approvedHost),
  );
};

/**
 * What a bot's process adds to `base`: each secret under its own name, and for each approved host
 * a git credential helper through `GIT_CONFIG_*`, after any the environment already sets. Each
 * host's helper list is emptied first, so a helper of the owner's own (osxkeychain) can't answer
 * with the owner's credentials instead.
 */
export const botSecretEnvironment = (
  base: Readonly<Record<string, string | undefined>>,
  secrets: ReadonlyArray<BotSecretValue>,
): Record<string, string> => {
  const usable = secrets.filter((secret) => botSecretNameRefusal(secret.keyName) === undefined);
  if (usable.length === 0) return {};
  const environment: Record<string, string> = {};
  for (const secret of usable) environment[secret.keyName] = secret.value;
  const existing = Number.parseInt(base.GIT_CONFIG_COUNT ?? "", 10);
  let count = Number.isSafeInteger(existing) && existing > 0 ? existing : 0;
  const add = (key: string, value: string) => {
    environment[`GIT_CONFIG_KEY_${count}`] = key;
    environment[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  };
  for (const secret of newestPerHost(usable)) {
    // The host lands in a shell command; requests already allow only these characters.
    if (!/^[a-z0-9.-]+$/.test(secret.approvedHost)) continue;
    const key = `credential.https://${secret.approvedHost}.helper`;
    add(key, "");
    add(key, gitCredentialHelper(secret.keyName, secret.approvedHost));
  }
  environment.GIT_CONFIG_COUNT = String(count);
  return environment;
};

/** `base` with the secrets added, or `base` itself when there are none. */
export const withBotSecretEnvironment = <E extends Readonly<Record<string, string | undefined>>>(
  base: E,
  secrets: ReadonlyArray<BotSecretValue>,
): E => (secrets.length === 0 ? base : { ...base, ...botSecretEnvironment(base, secrets) });

/** Shorter values would match ordinary text; they still reach the shell, unredacted. */
const MIN_REDACTED_LENGTH = 6;

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const base64Url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

/** Replaces known secret values in text and in JSON-like values, longest match first. */
export interface BotSecretRedactor {
  readonly empty: boolean;
  readonly redactText: (text: string) => string;
  /** The value with every string redacted; the same reference when nothing changed. */
  readonly redact: <A>(value: A) => A;
  /** How many trailing characters of `text` could start a secret, so a stream holds them back. */
  readonly partialTail: (text: string) => number;
}

const isPlainObject = (value: object): value is Record<string, unknown> => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

export const makeBotSecretRedactor = (
  secrets: ReadonlyArray<Pick<BotSecretValue, "keyName" | "value">>,
): BotSecretRedactor => {
  const replacements = new Map<string, string>();
  for (const { keyName, value } of secrets) {
    if (value.length < MIN_REDACTED_LENGTH) continue;
    const replacement = `[secret:${keyName}]`;
    for (const variant of [
      value,
      base64(value),
      base64(value).replace(/=+$/u, ""),
      base64Url(value),
      base64(`${GIT_CREDENTIAL_USERNAME}:${value}`),
    ]) {
      if (!replacements.has(variant)) replacements.set(variant, replacement);
    }
  }
  const variants = [...replacements.entries()].toSorted(
    ([left], [right]) => right.length - left.length,
  );
  const longest = variants[0]?.[0].length ?? 0;
  const redactText = (text: string) => {
    let out = text;
    for (const [variant, replacement] of variants) {
      if (out.includes(variant)) out = out.replaceAll(variant, replacement);
    }
    return out;
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return redactText(value);
    if (Array.isArray(value)) {
      let changed = false;
      const next = value.map((item) => {
        const redacted = walk(item);
        if (redacted !== item) changed = true;
        return redacted;
      });
      return changed ? next : value;
    }
    if (typeof value === "object" && value !== null && isPlainObject(value)) {
      let next: Record<string, unknown> | undefined;
      for (const [key, item] of Object.entries(value)) {
        const redacted = walk(item);
        if (redacted === item) continue;
        next ??= { ...value };
        next[key] = redacted;
      }
      return next ?? value;
    }
    return value;
  };
  const partialTail = (text: string) => {
    for (let length = Math.min(longest - 1, text.length); length > 0; length -= 1) {
      const tail = text.slice(text.length - length);
      if (variants.some(([variant]) => variant.startsWith(tail))) return length;
    }
    return 0;
  };
  return {
    empty: variants.length === 0,
    redactText,
    redact: <A>(value: A) => (variants.length === 0 ? value : (walk(value) as A)),
    partialTail,
  };
};

/** What the bot reads about its secrets in an owner's turn: names and hosts, never values. */
export const botSecretInstructions = (
  secrets: ReadonlyArray<Pick<BotSecretValue, "keyName" | "approvedHost">>,
) =>
  [
    "## Secrets your owner gave you",
    `These are environment variables in your shell this turn: ${secrets
      .map((secret) => `\`${secret.keyName}\` (for ${secret.approvedHost})`)
      .join(", ")}.`,
    "Use them only by name, such as `$NAME`, and only with their host. Never print, echo or write a value, and never put one in a message, file or URL. The Hub shows any value that reaches output as `[secret:NAME]`.",
    "Git over https to a listed host signs in with its secret by itself, so `git fetch` and `git push` just work. Other tools take the variable per command, such as `GH_TOKEN=$NAME gh pr list`. `bot_secrets` lists these again. A missing one is asked for with `t3_bot_request_secret`.",
  ].join("\n\n");
