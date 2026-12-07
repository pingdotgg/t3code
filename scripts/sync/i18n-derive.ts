#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a one-shot sync step; synchronous Node APIs keep it small.
// Regenerates the GT catalogs of an assembled upstream sync and restores their translations.
// Usage: node scripts/sync/i18n-derive.ts --base <rev> --previous <rev> --overlay <rev>
//          [--conflicts <file>] [--root <dir>] [--skip-generate]
//   --base       the new codemod commit; its locale catalogs are keyed by the hash of the T3 English.
//   --previous   the stack's codemod commit (the last sync's upstream); the merge base per key.
//   --overlay    the main ref; supplies L3-only translations and fork corrections.
//   --conflicts  write one "<catalog> <key>" line per key both sides changed (main's value kept).
// Run from the assembled tree root after dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { loadCodemod, rekeyCatalog } from "../rebrand/l3-codemod.ts";

type Catalog = Record<string, unknown>;

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

const isSeed = (english: Catalog, locale: Catalog, key: string) =>
  !Object.hasOwn(locale, key) || same(locale[key], english[key]);

/** git show reports a path absent from a revision this way; any other failure is real. */
export const isMissingPath = (stderr: string) =>
  /does not exist in|exists on disk, but not in/.test(stderr);

/**
 * Merges each key of `english` three ways. `locale` is upstream's rekeyed catalog (theirs),
 * `overlay` is main's (ours) and `previous` is the last sync's upstream, rekeyed (base).
 * A side still holding the English seed, or lacking the key, yields to the other side. When
 * both hold real translations, the side that changed from base wins; when both changed and
 * differ, main wins and the key is listed in `conflicts`.
 */
export const overlayCatalog = (input: {
  readonly english: Catalog;
  readonly locale: Catalog;
  readonly overlay: Catalog;
  readonly previous: Catalog;
}) => {
  const locale: Catalog = { ...input.locale };
  let overlaid = 0;
  let seeded = 0;
  const conflicts: Array<string> = [];
  for (const key of Object.keys(input.english)) {
    if (isSeed(input.english, input.overlay, key)) {
      if (isSeed(input.english, locale, key)) seeded += 1;
      continue;
    }
    const ours = input.overlay[key];
    if (!isSeed(input.english, locale, key)) {
      const theirs = locale[key];
      if (same(ours, theirs)) continue;
      const base = input.previous[key];
      if (same(ours, base)) continue;
      if (!same(theirs, base)) conflicts.push(key);
    }
    locale[key] = ours;
    overlaid += 1;
  }
  return { locale, overlaid, seeded, conflicts };
};

const main = () => {
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  };
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: node scripts/sync/i18n-derive.ts --base <rev> --previous <rev> --overlay <rev> [--conflicts <file>] [--root <dir>] [--skip-generate]",
    );
    return;
  }
  const base = option("--base");
  const previousRev = option("--previous");
  const overlayRev = option("--overlay");
  const conflictsFile = option("--conflicts");
  if (base === undefined || previousRev === undefined || overlayRev === undefined) {
    console.error("i18n-derive: --base, --previous and --overlay are required");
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
    let text: string;
    try {
      text = NodeChildProcess.execFileSync("git", ["show", `${rev}:${path}`], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      if (isMissingPath(String((error as { stderr?: unknown }).stderr ?? ""))) return {};
      throw error;
    }
    return JSON.parse(text) as Catalog;
  };
  const read = (path: string) =>
    JSON.parse(NodeFS.readFileSync(NodePath.join(root, path), "utf8")) as Catalog;

  const conflicts: Array<string> = [];
  for (const app of APPS) {
    const directory = `${app}/src/i18n/translations`;
    const english = read(`${directory}/en.json`);
    const oldEnglish = show(base, `${directory}/en.json`);
    const previousEnglish = show(previousRev, `${directory}/en.json`);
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
      const previousLocale = show(previousRev, path);
      const previous = rekeyCatalog({
        oldEnglish: previousEnglish,
        newEnglish: english,
        oldLocale: previousLocale,
        newLocale: previousLocale,
        rename: (text) => codemod.rewriteContent(path, text).text,
      });
      const result = overlayCatalog({
        english,
        locale: rekeyed.locale,
        overlay: show(overlayRev, path),
        previous: previous.locale,
      });
      for (const key of result.conflicts) {
        conflicts.push(`${path} ${key}`);
        console.log(`${path}: conflict on ${key}; kept main's translation`);
      }
      NodeFS.writeFileSync(
        NodePath.join(root, path),
        `${JSON.stringify(result.locale, null, 2)}\n`,
      );
      console.log(
        `${path}: ${rekeyed.carried} carried, ${result.overlaid} from main (${result.conflicts.length} conflicts), ${result.seeded} still seeded`,
      );
    }
  }
  if (conflictsFile !== undefined) {
    NodeFS.writeFileSync(conflictsFile, conflicts.map((line) => `${line}\n`).join(""));
  }
};

if (import.meta.main) main();
