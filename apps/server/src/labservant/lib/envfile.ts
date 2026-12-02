import { LabServantRefusal } from "@t3tools/contracts";

import { shortName } from "./names.ts";

const LINE = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)?\s*$/;

/**
 * Parses .env text the way dotenv does for the files LabServant reads: `KEY=value`,
 * optional `export`, single, double or backtick quotes, `\n` escapes inside double
 * quotes, inline `#` comments after unquoted values, later assignments winning.
 */
export function parseEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let index = 0; index < lines.length; index++) {
    const match = LINE.exec(lines[index]!);
    if (!match) continue;
    const key = match[1]!;
    let value = (match[2] ?? "").trim();
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === "`") {
      // A quoted value may continue over several lines until its closing quote.
      let body = value.slice(1);
      while (!closes(body, quote) && index + 1 < lines.length) body += `\n${lines[++index]}`;
      const end = closingIndex(body, quote);
      value = end === -1 ? body : body.slice(0, end);
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    } else {
      const comment = value.search(/\s#/);
      if (comment !== -1) value = value.slice(0, comment);
      value = value.trim();
    }
    values[key] = value;
  }
  return values;
}

const closingIndex = (body: string, quote: string) => body.lastIndexOf(quote);
const closes = (body: string, quote: string) => closingIndex(body, quote) !== -1;

/** Sets keys in .env text, keeping comments, order and every other line. */
export function updateEnv(text: string, entries: Record<string, string>): string {
  let result = text;
  for (const [key, value] of Object.entries(entries)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new LabServantRefusal({ reason: "invalid-input" });
    const line = `${key}=${JSON.stringify(value)}`;
    const pattern = new RegExp(`^${key}=.*$`, "gm");
    const count = [...result.matchAll(pattern)].length;
    // Two assignments would leave it unclear which one the app reads.
    if (count > 1) throw new LabServantRefusal({ reason: "database-config-changed" });
    result = count ? result.replace(pattern, () => line) : `${result.trimEnd()}\n${line}\n`;
  }
  return result;
}

/**
 * Client name → CONFIG_KEY. Inactive clients are kept as comments in the source
 * .env (`#CONFIG_KEY=… # TUD`); the active one is a real assignment.
 */
export function clientMappings(text: string): Map<string, string> {
  const mappings = new Map<string, string>();
  for (const match of text.matchAll(/^#CONFIG_KEY=([^\s#]+)\s+#\s*([^\r\n]+?)\s*$/gm))
    mappings.set(match[2]!.trim(), match[1]!);
  const active = parseEnv(text);
  if (active.LABSERVANT_CUSTOMER && active.CONFIG_KEY)
    mappings.set(active.LABSERVANT_CUSTOMER, active.CONFIG_KEY);
  return mappings;
}

/** Configuration that keeps an environment's sessions, caches, queues and mail separate. */
export function isolatedEnv(
  text: string,
  options: {
    readonly name: string;
    readonly client: string;
    readonly key: string;
    readonly database: string;
    readonly testing?: boolean;
  },
): string {
  const prefix = options.database;
  const city = shortName(options.name).replace(/[.-]/g, "_");
  return updateEnv(text, {
    APP_ENV: options.testing ? "testing" : "local",
    APP_SERVER_ENV: "local",
    APP_URL: `https://${options.name}.test`,
    APP_HTTP_HOST: `${options.name}.test`,
    LABSERVANT_CUSTOMER: options.client,
    CONFIG_KEY: options.key,
    DB_DATABASE: options.database,
    DATABASE_URL: "",
    DB_CONNECTION: "mysql",
    DB_SOCKET: "",
    SESSION_COOKIE: `${prefix}_session`,
    SESSION_DOMAIN: "null",
    CACHE_PREFIX: `${prefix}_cache_`,
    REDIS_PREFIX: `${prefix}_redis_`,
    REDIS_QUEUE: prefix,
    CACHE_STORE: "file",
    CACHE_DRIVER: "file",
    SESSION_DRIVER: "file",
    QUEUE_CONNECTION: "sync",
    MAIL_MAILER: "log",
    SCOUT_DRIVER: "collection",
    // Keeps search indexes apart when an environment switches to the shared Meilisearch.
    SCOUT_PREFIX: options.testing ? `${city}_test_` : `${city}_`,
    LOG_CHANNEL: "single",
    TELESCOPE_ENABLED: "false",
    NIGHTWATCH_ENABLED: "false",
    COMPOSE_PROJECT_NAME: prefix,
  });
}

/** Keys present in the template but missing from a checkout's .env. */
export function missingKeys(template: string, actual: string): string[] {
  const have = parseEnv(actual);
  return Object.keys(parseEnv(template)).filter((key) => !(key in have));
}

/** Normalizes a checkout's APP_URL for display and opening; rejects non-HTTP(S) values. */
export function normalizeSiteUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.pathname === "/" && parsed.search === "" && parsed.hash === ""
      ? parsed.origin
      : parsed.href;
  } catch {
    return null;
  }
}
