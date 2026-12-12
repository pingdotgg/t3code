// In a copy that is built, never a checkout: upstream's phone config ends in the fork's (fork/mobile/config.ts), its
// Metro config takes the fork's wording and stand-ins (metro.cjs), Android links no Expo observation, and translations
// and native strings leave T3 out. A line it looks for that isn't there once, or native code still naming T3, stops it.
// usage: node fork/mobile/prepare.mjs
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { DISPLAY_NAME, PRODUCT } from "../ids.ts";
import { rekeyCatalog, rekeyMapFor } from "../rebrand.ts";
import { leftIn, readInside } from "./check-native.mjs";

const require = NodeModule.createRequire(import.meta.url);
const { phoneCatalogRename, phoneWords, phoneWordsKeepingMeaning } = require("./words.cjs");

const ROOT = NodePath.resolve(import.meta.dirname, "../..");
const COMPOSER =
  "apps/mobile/modules/t3-composer-editor/android/src/main/java/expo/modules/t3composereditor/T3ComposerEditorModule.kt";
const CONTROLS = "apps/mobile/modules/t3-native-controls";

/** An edit of native code, whose strings ship past the wording (FORK.md 10): `from`, with T3 Code said as `name`. */
const naming = (file, from, name) => ({ file, from, to: from.replace("T3 Code", name) });

export const EDITS = [
  {
    file: "apps/mobile/app.config.ts",
    from: "\nexport default config;\n",
    to: '\nimport { withFork } from "../../fork/mobile/config.ts";\nexport default withFork(config);\n',
  },
  {
    file: "apps/mobile/metro.config.js",
    from: "    withUniwindConfig(config, {",
    to: '    withUniwindConfig(require("../../fork/mobile/metro.cjs").withFork(config), {',
  },
  // The stock theme's accent is the glass I's ice, as the web's (fork/rebrand.ts, ACCENT): focus, the primary action, its
  // text, a switch that's on and an update's badge. Light, a steel ice that takes white text; dark, a pale ice that takes dark text. Other themes keep theirs.
  ...[
    ["      --color-focus: #1b4ed8;\n", "      --color-focus: #3b6987;\n"],
    ["      --color-primary: #1b4ed8;\n", "      --color-primary: #3b6987;\n"],
    ["      --color-primary-text: #1b4ed8;\n", "      --color-primary-text: #3b6987;\n"],
    ["      --color-focus: #346bf1;\n", "      --color-focus: #99c5df;\n"],
    [
      "      --color-primary: #346bf1;\n      --color-prominent-action: #f5f5f5;\n      --color-prominent-action-foreground: #0a0a0a;\n      --color-primary-foreground: #ffffff;\n",
      "      --color-primary: #99c5df;\n      --color-prominent-action: #f5f5f5;\n      --color-prominent-action-foreground: #0a0a0a;\n      --color-primary-foreground: #0e171e;\n",
    ],
    ["      --color-primary-text: #4b7cf3;\n", "      --color-primary-text: #99c5df;\n"],
    // A switch that's on, and an update's badge, are the accent too, as the web's (both follow --primary there).
    [
      "      --color-switch-active-track: #1b4ed8;\n",
      "      --color-switch-active-track: #3b6987;\n",
    ],
    [
      "      --color-switch-active-track: #346bf1;\n",
      "      --color-switch-active-track: #99c5df;\n",
    ],
    [
      "      --color-update: #e0e6f7;\n      --color-update-foreground: #1b4ed8;\n",
      "      --color-update: #e3edf4;\n      --color-update-foreground: #3b6987;\n",
    ],
    [
      "      --color-update: #121b34;\n      --color-update-foreground: #51a2ff;\n",
      "      --color-update: #13202a;\n      --color-update-foreground: #99c5df;\n",
    ],
  ].map(([from, to]) => ({ file: "apps/mobile/generated-uniwind-themes.css", from, to })),
  // expo-image asks for ExpoObserve wherever it is linked, and on Android it throws with no Expo project (the fork has
  // none), before the app is registered. Its JavaScript is a stand-in already (metro.cjs).
  {
    file: "apps/mobile/package.json",
    from: '    "autolinking": {\n',
    to: '    "autolinking": {\n      "android": { "exclude": ["expo-observe"] },\n',
  },
  // Nor does the iPhone link the native halves of T3's account service (ClerkExpo, with Clerk's iOS SDK) and of Expo's
  // observation (ExpoObserve, and ExpoAppMetrics, which only it depends on), whose JavaScript are stand-ins: their privacy
  // manifests say they collect what this app never does, and expo-image would report to a linked ExpoObserve itself.
  {
    file: "apps/mobile/package.json",
    from: '          "react-native-pdf-jsi"\n        ]',
    to: '          "react-native-pdf-jsi",\n          "@clerk/expo-native-components",\n          "expo-observe",\n          "expo-app-metrics"\n        ]',
  },
  // A clipboard entry's label is the app's name as it is shown; a sentence, or the folder saved photos and videos are
  // kept in, says the product's word.
  naming(COMPOSER, 'ClipData.newPlainText("T3 Code", text)', DISPLAY_NAME),
  naming(
    COMPOSER,
    '"T3 Code",\n        text,\n        htmlWithFragment(null, text, encoded)',
    DISPLAY_NAME,
  ),
  naming(
    COMPOSER,
    '"T3 Code",\n        text,\n        htmlWithFragment(item.htmlText, text, encoded)',
    DISPLAY_NAME,
  ),
  naming(
    `${CONTROLS}/android/src/main/java/expo/modules/t3nativecontrols/T3NativeControlsModule.kt`,
    'DIRECTORY_PICTURES}/T3 Code"',
    PRODUCT,
  ),
  naming(
    `${CONTROLS}/ios/T3NativeControlsModule.swift`,
    '"Allow T3 Code to add photos in Settings."',
    PRODUCT,
  ),
  naming(
    `${CONTROLS}/ios/T3NativeImageViewer.swift`,
    '"Allow T3 Code to add photos in Settings."',
    PRODUCT,
  ),
];

/** The phone's translations, which Metro bundles as JSON, past the wording's Babel step (fork/mobile/transformer.cjs). */
export const TRANSLATIONS = "apps/mobile/src/i18n/translations";

/** Drops entries that still name T3; used for `en.json` and as a fallback guard. */
export function withoutT3(text) {
  const kept = Object.entries(JSON.parse(text)).filter(
    ([, value]) => !/\bT3/.test(JSON.stringify(value)),
  );
  return `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`;
}

/**
 * Re-keys every non-English phone catalog to the hashes produced after `phoneWords`, cleans brand names, prunes dead
 * keys, and drops any entry still mentioning T3; `en.json` drops T3 entries as before.
 */
export async function preparedTranslations(root, read) {
  const map = await rekeyMapFor(NodePath.join(root, "apps/mobile"), {
    reword: phoneWords,
    withoutRewritten: phoneWordsKeepingMeaning,
  });
  return NodeFS.readdirSync(NodePath.join(root, TRANSLATIONS))
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const rel = NodePath.join(TRANSLATIONS, name);
      const text = read(rel);
      return [
        rel,
        name === "en.json"
          ? withoutT3(text)
          : rekeyCatalog(text, map, {
              id: NodePath.join(root, rel),
              rename: phoneCatalogRename,
              dropAllT3: true,
              pretty: true,
            }),
      ];
    });
}

export function prepared(text, { file, from, to }) {
  const parts = text.split(from);
  if (parts.length !== 2)
    throw new Error(
      `${file}: ${JSON.stringify(from)} is there ${parts.length - 1} times, not once`,
    );
  return parts.join(to);
}

/**
 * Each file the edits change, as they leave it, made from `read` before anything is written: a line that isn't there
 * throws with no file changed, so a copy is never left half prepared (the build skips this once app.config.ts is done).
 */
export function preparedFiles(read) {
  const files = new Map();
  for (const edit of EDITS)
    files.set(edit.file, prepared(files.get(edit.file) ?? read(edit.file), edit));
  return files;
}

/** The file whose edit marks a copy as prepared: the build prepares a copy whose app.config.ts isn't the fork's yet. */
export const PREPARED_MARK = "apps/mobile/app.config.ts";

/** `writes` as they are written: the mark last, so a copy that carries it has every other write done. */
export function inWriteOrder(writes) {
  return [
    ...writes.filter(([file]) => file !== PREPARED_MARK),
    ...writes.filter(([file]) => file === PREPARED_MARK),
  ];
}

/**
 * Writes `writes` into `root`, or none of them if one isn't a regular file at its own path there: never through a link,
 * which could lead out of the copy.
 */
export function writeInside(root, writes) {
  const real = NodeFS.realpathSync(root);
  const linked = writes
    .map(([file]) => file)
    .filter((file) => {
      const path = NodePath.join(root, file);
      try {
        return (
          NodeFS.realpathSync(path) !== NodePath.join(real, file) ||
          !NodeFS.lstatSync(path).isFile()
        );
      } catch {
        return true;
      }
    });
  if (linked.length > 0)
    throw new Error(`not regular files in the copy, so nothing is written: ${linked.join(", ")}`);
  for (const [file, text] of writes) NodeFS.writeFileSync(NodePath.join(root, file), text);
}

if (import.meta.main) {
  if (NodeFS.existsSync(NodePath.join(ROOT, ".git"))) {
    console.error(
      "prepare.mjs rewrites upstream's files: run it in a copy that is built, not in a checkout",
    );
    process.exit(1);
  }
  const read = (file) => {
    const text = readInside(ROOT, file);
    if (text === undefined) throw new Error(`${file}: no file inside the copy, so it isn't read`);
    return text;
  };
  const files = preparedFiles(read);
  // The translations are made before anything is written too, and the native code is checked as it will be built.
  const translations = await preparedTranslations(ROOT, read);
  const left = leftIn(ROOT, files);
  if (left.length > 0) {
    console.error(
      `native code that still names T3, and check-native.mjs doesn't allow:\n${left.join("\n")}`,
    );
    process.exit(1);
  }
  writeInside(ROOT, inWriteOrder([...files, ...translations]));
  for (const file of files.keys()) console.log(`${file}: the fork's`);
  console.log(`${TRANSLATIONS}: no T3`);
}
