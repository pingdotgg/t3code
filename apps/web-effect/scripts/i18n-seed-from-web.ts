#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot catalog script; synchronous Node APIs keep it small.
// Catalog keys hash the English text, so a string written exactly as apps/web writes it has the
// same key there. After `gt generate` adds a key with its English value, take apps/web's
// translation of that key. Values that already differ from English were translated here; keep them.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

type Catalog = Record<string, unknown>;

const appDir = NodePath.resolve(import.meta.dirname, "..");
const webDir = NodePath.resolve(appDir, "../web");
const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const catalogPath = (dir: string, locale: string) =>
  NodePath.join(dir, "src/i18n/translations", `${locale}.json`);

const config = readJson(NodePath.join(appDir, "gt.config.json"));
const english: Catalog = readJson(catalogPath(appDir, config.defaultLocale));

for (const locale of config.locales as ReadonlyArray<string>) {
  const file = catalogPath(appDir, locale);
  const catalog: Catalog = readJson(file);
  const web: Catalog = readJson(catalogPath(webDir, locale));
  let seeded = 0;
  for (const [key, value] of Object.entries(catalog)) {
    const translated = web[key];
    if (translated === undefined || JSON.stringify(value) !== JSON.stringify(english[key]))
      continue;
    if (JSON.stringify(translated) === JSON.stringify(value)) continue;
    catalog[key] = translated;
    seeded += 1;
  }
  NodeFS.writeFileSync(file, `${JSON.stringify(catalog, null, 2)}\n`);
  console.log(`${locale}: ${seeded} translations taken from apps/web`);
}
