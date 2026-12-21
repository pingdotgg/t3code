// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a synchronous wrapper around one lint run.
// Report unwrapped source copy and untranslated web catalog entries.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { vitePlusCommand } from "./check-changed-command.ts";

import web from "../apps/web/gt.config.json" with { type: "json" };

const ROOTS = [
  "apps/web/src",
  "apps/mobile/src",
  "apps/mobile-nitro/src",
  "packages/client-runtime/src",
];
const RULE = "no-untranslated-copy";
// Split these one level deeper; they hold most of each app.
const SPLIT = new Set([
  "apps/web/src/components",
  "apps/mobile/src/features",
  "apps/mobile-nitro/src/features",
]);

const bucket = (file: string) => {
  const relative = NodePath.relative(process.cwd(), NodePath.resolve(file)).split(NodePath.sep);
  const depth = SPLIT.has(relative.slice(0, 4).join("/")) ? 5 : 4;
  return relative.length > depth
    ? relative.slice(0, depth).join("/")
    : `${relative.slice(0, -1).join("/")}/*`;
};

const exceptions = new Set([
  // Existing verbatim merge options and multilingual settings search keywords.
  "6cc017d9a8cb9ab3",
  "04d5b11def8ab0fe",
  "f64cfb78d6194173",
  "5ac8ffe5a0115823",
]);

const sharedTerms = new Set([
  "CPU",
  "Linux/WSL",
  "PID",
  "PR",
  "Slack",
  "T3 Code",
  "T3 Connect",
  "Tailscale HTTPS",
  "TruSphere",
  "TruSphere Always-On",
  "URL",
]);

async function webCatalog(locale: string) {
  const catalog: { default: Record<string, unknown> } = await import(
    `../apps/web/src/i18n/translations/${locale}.json`,
    { with: { type: "json" } }
  );
  return catalog.default;
}

function isVariableOnly(value: unknown) {
  return (
    Array.isArray(value) &&
    value.every((part) =>
      typeof part === "string" ? !/[a-z]{2}/i.test(part) : Array.isArray(part) && part.length === 1,
    )
  );
}

export async function untranslatedWebMessages() {
  const source = await webCatalog(web.defaultLocale);
  const catalogs = await Promise.all(
    web.locales.map(async (locale) => ({ locale, entries: await webCatalog(locale) })),
  );
  const messages: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    if (exceptions.has(key) || (typeof value === "string" && sharedTerms.has(value))) continue;
    const seed = JSON.stringify(value);
    const matches = catalogs.filter(({ entries }) => JSON.stringify(entries[key]) === seed);
    if (matches.length === 0) continue;

    // Short labels like "Bot" can match English in some languages. Flag a phrase of
    // three or more words even in one locale, and shorter copy if GT seeded every locale.
    if (matches.length < catalogs.length && !/[a-z]+ [a-z]+ [a-z]+/i.test(seed)) continue;
    if (isVariableOnly(value)) continue;
    messages.push(`${key} [${matches.map(({ locale }) => locale).join(", ")}] ${seed}`);
  }
  return messages;
}

if (import.meta.main) {
  const [command, args] = vitePlusCommand([
    "lint",
    "--config",
    "vite.i18n-audit.config.ts",
    "--format=json",
    ...ROOTS,
  ]);
  const lint = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  const report: { diagnostics: ReadonlyArray<{ code?: string; filename: string }> } = JSON.parse(
    lint.stdout,
  );

  const counts = new Map<string, number>();
  for (const diagnostic of report.diagnostics) {
    if (!diagnostic.code?.includes(RULE)) continue;
    const key = bucket(diagnostic.filename);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const rows = [...counts].toSorted((left, right) => right[1] - left[1]);
  const width = Math.max(...rows.map(([key]) => key.length), 5);
  for (const [key, count] of rows)
    console.log(`${String(count).padStart(6)}  ${key.padEnd(width)}`);
  for (const root of ROOTS) {
    const total = rows.filter(([key]) => key.startsWith(root)).reduce((sum, [, n]) => sum + n, 0);
    console.log(`${String(total).padStart(6)}  ${root} total`);
  }
  console.log(`${String(rows.reduce((sum, [, n]) => sum + n, 0)).padStart(6)}  all`);

  const messages = await untranslatedWebMessages();
  for (const message of messages) console.log(message);
  console.log(`${messages.length} untranslated web messages`);
}
