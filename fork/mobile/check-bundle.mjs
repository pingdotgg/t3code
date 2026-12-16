// Fails a built phone bundle that still carries T3's name, its wordmark or its brand images: Metro's JavaScript or Hermes'
// bytecode, alone or in a folder (an Invincible.app, an unzipped APK), with the config Expo puts in the app and the names
// of the folder's files. usage: node fork/mobile/check-bundle.mjs <path>...
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * T3's app icons, splashes and notification icon as upstream names them (apps/mobile/app.config.ts; the iPhone's splash,
 * T3's mark, is splash/welcome-light and -dark), its brand mark (brandAssets.ts: once the 1024 icons, now the smaller 180
 * touch icons), and as Android names a resource made from one (dashes dropped, folders joined by `_`).
 */
export const BRAND_IMAGES =
  /(?:black|blueprint|nightly)-?(?:ios-?1024|web-?apple-?touch-?180)|android-?(?:icon-?(?:foreground|mark|background)|splash-?icon|notification-?icon)|splash[/_]welcome-?(?:light|dark)/gi;
// Hermes keeps strings one after another, unseparated, so no rule asks for a word's boundary.
export const RULES = [
  ["name", /T3(?: |%20)(?:Code|Connect|Chat)/g],
  // T3's marks as upstream draws them: T3Wordmark.tsx (the widget's T3Mark.svg too), and brandAssets.ts's images.
  ["wordmark", /M33\.4509 93V47\.56H15\.5309V37H64\.3309|15\.5309 37 94\.3941 56\.96/g],
  ["brand image", BRAND_IMAGES],
];
/** The sentence that must name the source the app is derived from (fork/attribution.ts). */
export const ALLOWED = [/derived from the T3 Code source code/];
/** Metro's and Hermes' bundles, and the config Expo puts in an app (EXConstants.bundle/app.config, assets/app.config). */
const BUNDLE = /\.(?:jsbundle|bundle|hbc|[cm]?js)$|^app\.config$/;

/** What of T3's a bundle's bytes carry: each kind and text once, with how often and where it was first. */
export function findings(bytes) {
  const buffer = typeof bytes === "string" ? Buffer.from(bytes) : bytes;
  const seen = new Map();
  // Hermes keeps a string that isn't all ASCII as UTF-16, at either byte.
  for (const text of [
    buffer.toString("latin1"),
    buffer.toString("utf16le"),
    buffer.subarray(1).toString("utf16le"),
  ]) {
    // Where the allowed sentences are: only a match inside one passes, not one beside it.
    const spans = ALLOWED.flatMap((allowed) =>
      [...text.matchAll(new RegExp(allowed.source, "g"))].map((found) => [
        found.index,
        found.index + found[0].length,
      ]),
    );
    for (const [kind, pattern] of RULES)
      for (const match of text.matchAll(pattern)) {
        const end = match.index + match[0].length;
        const around = text.slice(Math.max(0, match.index - 40), end + 40);
        if (spans.some(([from, to]) => from <= match.index && end <= to)) continue;
        const key = `${kind}\t${match[0]}`;
        const one = seen.get(key) ?? { kind, text: match[0], times: 0, around };
        one.times++;
        seen.set(key, one);
      }
  }
  return [...seen.values()];
}

/** The files in a folder, by their path in it (links aren't followed). */
export function filesIn(target) {
  if (NodeFS.lstatSync(target).isSymbolicLink() || !NodeFS.statSync(target).isDirectory())
    return [];
  return NodeFS.readdirSync(target).flatMap((name) => {
    const inner = NodePath.join(target, name);
    if (NodeFS.lstatSync(inner).isSymbolicLink()) return [];
    return NodeFS.statSync(inner).isDirectory()
      ? filesIn(inner).map((one) => NodePath.join(name, one))
      : [name];
  });
}

/** The bundles at a path: the file itself, or every bundle in a folder (links aren't followed). */
export function bundlesAt(target) {
  if (NodeFS.lstatSync(target).isSymbolicLink()) return [];
  if (!NodeFS.statSync(target).isDirectory()) return [target];
  return NodeFS.readdirSync(target).flatMap((name) => {
    const inner = NodePath.join(target, name);
    return NodeFS.lstatSync(inner).isDirectory() || BUNDLE.test(name) ? bundlesAt(inner) : [];
  });
}

if (import.meta.main) {
  const files = process.argv.slice(2).flatMap(bundlesAt);
  if (files.length === 0) {
    console.error("no bundle to look through: give a bundle, an .app or an unzipped APK");
    process.exit(2);
  }
  let left = 0;
  const report = (kind, where, one) => {
    left++;
    const around = one.around.replace(/[^\x20-\x7e]+/g, "·");
    console.log(`${kind}\t${where}\t${JSON.stringify(one.text)} ×${one.times}\t${around}`);
  };
  for (const file of files)
    for (const one of findings(NodeFS.readFileSync(file))) report(one.kind, file, one);
  // A brand image Metro copied in keeps its name: an .app's assets/, an APK's res/drawable-*/.
  for (const target of process.argv.slice(2))
    for (const one of findings(filesIn(target).join("\n")))
      report(`${one.kind} (a file's name)`, target, one);
  console.log(left === 0 ? `clean: ${files.length} bundle(s)` : `${left} left`);
  process.exit(left === 0 ? 0 : 1);
}
