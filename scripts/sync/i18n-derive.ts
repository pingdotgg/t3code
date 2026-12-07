#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a one-shot sync step; synchronous Node APIs keep it small.
// Regenerates the GT catalogs of an assembled upstream sync and restores their translations.
// Usage: node scripts/sync/i18n-derive.ts --base <rev> --overlay <rev> [--root <dir>] [--skip-generate]
//   --base     the codemod commit; its locale catalogs are keyed by the hash of the T3 English.
//   --overlay  the main ref; supplies L3-only translations the base does not have.
// Run from the assembled tree root after dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { loadCodemod, rekeyCatalog } from "../rebrand/l3-codemod.ts";

type Catalog = Record<string, unknown>;

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];

const isSeed = (english: Catalog, locale: Catalog, key: string) =>
  !Object.hasOwn(locale, key) || JSON.stringify(locale[key]) === JSON.stringify(english[key]);

/**
 * Fills each key of `english` that `locale` lacks or still holds as the English seed with
 * `overlay`'s translation, when the overlay has a real one.
 */
export const overlayCatalog = (input: {
  readonly english: Catalog;
  readonly locale: Catalog;
  readonly overlay: Catalog;
}) => {
  const locale: Catalog = { ...input.locale };
  let overlaid = 0;
  let seeded = 0;
  for (const key of Object.keys(input.english)) {
    if (!isSeed(input.english, locale, key)) continue;
    if (!isSeed(input.english, input.overlay, key)) {
      locale[key] = input.overlay[key];
      overlaid += 1;
    } else {
      seeded += 1;
    }
  }
  return { locale, overlaid, seeded };
};

const main = () => {
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  };
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: node scripts/sync/i18n-derive.ts --base <rev> --overlay <rev> [--root <dir>] [--skip-generate]",
    );
    return;
  }
  const base = option("--base");
  const overlayRev = option("--overlay");
  if (base === undefined || overlayRev === undefined) {
    console.error("i18n-derive: --base and --overlay are required");
    process.exit(2);
  }
  const root = NodePath.resolve(option("--root") ?? process.cwd());

  if (!args.includes("--skip-generate")) {
    for (const app of APPS) {
      console.log(`${app}: vp run i18n:generate`);
      NodeChildProcess.execFileSync("vp", ["run", "i18n:generate"], {
        cwd: NodePath.join(root, app),
        stdio: "inherit",
      });
    }
  }

  const codemod = loadCodemod(root);
  const show = (rev: string, path: string): Catalog => {
    try {
      return JSON.parse(
        NodeChildProcess.execFileSync("git", ["show", `${rev}:${path}`], {
          cwd: root,
          encoding: "utf8",
          maxBuffer: 256 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"],
        }),
      ) as Catalog;
    } catch {
      return {};
    }
  };
  const read = (path: string) =>
    JSON.parse(NodeFS.readFileSync(NodePath.join(root, path), "utf8")) as Catalog;

  for (const app of APPS) {
    const directory = `${app}/src/i18n/translations`;
    const english = read(`${directory}/en.json`);
    const oldEnglish = show(base, `${directory}/en.json`);
    const locales = NodeFS.readdirSync(NodePath.join(root, directory)).filter(
      (name) => name.endsWith(".json") && name !== "en.json",
    );
    for (const name of locales) {
      const path = `${directory}/${name}`;
      const rekeyed = rekeyCatalog({
        oldEnglish,
        newEnglish: english,
        oldLocale: show(base, path),
        newLocale: read(path),
        rename: (text) => codemod.rewriteContent(path, text).text,
      });
      const result = overlayCatalog({
        english,
        locale: rekeyed.locale,
        overlay: show(overlayRev, path),
      });
      NodeFS.writeFileSync(
        NodePath.join(root, path),
        `${JSON.stringify(result.locale, null, 2)}\n`,
      );
      console.log(
        `${path}: ${rekeyed.carried} carried, ${result.overlaid} overlaid, ${result.seeded} still seeded`,
      );
    }
  }
};

if (import.meta.main) main();
