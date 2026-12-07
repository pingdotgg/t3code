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

// Three-way merge per key: upstream `locale` (theirs), main `overlay` (ours), `previous` (base).
// A side that changed from base beats one that did not, even when it now holds the English seed.
// Without a deciding base, a seeded or missing side yields. Both changed: main wins, key in conflicts.
export const overlayCatalog = (input: {
  readonly english: Catalog;
  readonly locale: Catalog;
  readonly overlay: Catalog;
  readonly previous: Catalog;
}) => {
  const locale: Catalog = { ...input.locale };
  let overlaid = 0;
  const conflicts: Array<string> = [];
  const pick = (key: string): "ours" | "theirs" | "conflict" => {
    if (!Object.hasOwn(input.overlay, key)) return "theirs";
    const ours = input.overlay[key];
    const oursSeed = isSeed(input.english, input.overlay, key);
    if (!Object.hasOwn(locale, key)) return oursSeed ? "theirs" : "ours";
    const theirs = locale[key];
    if (same(ours, theirs)) return "theirs";
    const hasBase = Object.hasOwn(input.previous, key);
    if (hasBase && same(ours, input.previous[key])) return "theirs";
    if (hasBase && same(theirs, input.previous[key])) return "ours";
    if (isSeed(input.english, locale, key)) return "ours";
    if (oursSeed && !hasBase) return "theirs";
    return "conflict";
  };
  for (const key of Object.keys(input.english)) {
    const side = pick(key);
    if (side === "theirs") continue;
    if (side === "conflict") conflicts.push(key);
    locale[key] = input.overlay[key];
    overlaid += 1;
  }
  const seeded = Object.keys(input.english).filter((key) =>
    isSeed(input.english, locale, key),
  ).length;
  return { locale, overlaid, seeded, conflicts };
};

interface Snapshot {
  readonly english: Catalog;
  readonly locale: Catalog;
}

// Rekeys upstream, base and main onto the regenerated English, each from its own en.json, so a
// main correction follows its key when the hash moves. Main's English is already L3 text: no rename.
export const deriveLocale = (input: {
  readonly english: Catalog;
  readonly generated: Catalog;
  readonly base: Snapshot;
  readonly previous: Snapshot;
  readonly main: Snapshot;
  readonly rename: (text: string) => string;
}) => {
  const rekey = (side: Snapshot, newLocale: Catalog, rename: (text: string) => string) =>
    rekeyCatalog({
      oldEnglish: side.english,
      newEnglish: input.english,
      oldLocale: side.locale,
      newLocale,
      rename,
    });
  const upstream = rekey(input.base, input.generated, input.rename);
  const result = overlayCatalog({
    english: input.english,
    locale: upstream.locale,
    overlay: rekey(input.main, input.main.locale, (text) => text).locale,
    previous: rekey(input.previous, input.previous.locale, input.rename).locale,
  });
  return { ...result, carried: upstream.carried };
};

const git = (root: string, args: Array<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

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
  const baseRev = option("--base");
  const previousRev = option("--previous");
  const overlayRev = option("--overlay");
  const conflictsFile = option("--conflicts");
  if (baseRev === undefined || previousRev === undefined || overlayRev === undefined) {
    console.error("i18n-derive: --base, --previous and --overlay are required");
    process.exit(2);
  }
  const root = NodePath.resolve(option("--root") ?? process.cwd());
  // An unknown revision throws here, so a failed lookup below can only mean an absent path.
  const resolve = (rev: string) => git(root, ["rev-parse", "--verify", `${rev}^{commit}`]).trim();
  const base = resolve(baseRev);
  const previousSha = resolve(previousRev);
  const overlaySha = resolve(overlayRev);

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
  const show = (sha: string, path: string): Catalog => {
    try {
      git(root, ["cat-file", "-e", `${sha}:${path}`]);
    } catch {
      return {};
    }
    return JSON.parse(git(root, ["show", `${sha}:${path}`])) as Catalog;
  };
  const read = (path: string) =>
    JSON.parse(NodeFS.readFileSync(NodePath.join(root, path), "utf8")) as Catalog;

  const conflicts: Array<string> = [];
  for (const app of APPS) {
    const directory = `${app}/src/i18n/translations`;
    const snapshot = (sha: string, path: string): Snapshot => ({
      english: show(sha, `${directory}/en.json`),
      locale: show(sha, path),
    });
    const english = read(`${directory}/en.json`);
    const locales = NodeFS.readdirSync(NodePath.join(root, directory)).filter(
      (name) => name.endsWith(".json") && name !== "en.json",
    );
    for (const name of locales) {
      const path = `${directory}/${name}`;
      const result = deriveLocale({
        english,
        generated: read(path),
        base: snapshot(base, path),
        previous: snapshot(previousSha, path),
        main: snapshot(overlaySha, path),
        rename: (text) => codemod.rewriteContent(path, text).text,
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
        `${path}: ${result.carried} carried, ${result.overlaid} from main (${result.conflicts.length} conflicts), ${result.seeded} still seeded`,
      );
    }
  }
  if (conflictsFile !== undefined) {
    NodeFS.writeFileSync(conflictsFile, conflicts.map((line) => `${line}\n`).join(""));
  }
};

if (import.meta.main) main();
