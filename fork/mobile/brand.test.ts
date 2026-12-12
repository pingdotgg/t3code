// Run: node --test fork/mobile/brand.test.ts
// The phone's brand is the fork's: upstream's brand components resolve to the stand-ins in fork/mobile/stubs, which keep
// upstream's exports and props; every icon, splash and notification image is the I-beam (icons.mjs); and a built bundle
// that still carries T3's name, marks or images is refused (check-bundle.mjs).
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { ATTRIBUTION } from "../attribution.ts";
import * as Ids from "../ids.ts";
import { DISPLAY_NAME, PRODUCT } from "../ids.ts";
import { findings, bundlesAt } from "./check-bundle.mjs";
import { ICON_DIR, withFork as withForkConfig } from "./config.ts";
import { MARK_SCALE } from "../brand/brand.mjs";
import { DIR, ICONS, RECTS, decode, draw } from "./icons.mjs";
import { TRANSLATIONS, withoutT3 } from "./prepare.mjs";

const ROOT = NodePath.resolve(import.meta.dirname, "../..");
/** The outline of the I-beam every icon is drawn from (icons.mjs), and its box, as an SVG draws them. */
const [[LEFT, TOP, RIGHT, CAP], [STEM_LEFT, , STEM_RIGHT, FOOT], [, , , BOTTOM]] = RECTS as Array<
  Array<number>
>;
const I_BEAM = `M${LEFT} ${TOP}H${RIGHT}V${CAP}H${STEM_RIGHT}V${FOOT}H${RIGHT}V${BOTTOM}H${LEFT}V${FOOT}H${STEM_LEFT}V${CAP}H${LEFT}Z`;
const I_BEAM_BOX = `${LEFT} ${TOP} ${RIGHT! - LEFT!} ${BOTTOM! - TOP!}`;
const COMPONENTS = NodePath.join(ROOT, "apps/mobile/src/components");
const STUBS = NodePath.join(import.meta.dirname, "stubs");
const require = NodeModule.createRequire(import.meta.url);
const { BRAND, brandStandIn, withFork } = require("./metro.cjs");

const read = (file: string) => NodeFS.readFileSync(file, "utf8");
const upstreamFile = (name: string) =>
  [".tsx", ".ts"].map((ext) => NodePath.join(COMPONENTS, `${name}${ext}`)).find(NodeFS.existsSync)!;
const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** A module's exports, and each exported function's parameters as written (comments and spacing aside). */
function surface(source: string) {
  const code = withoutComments(source);
  const names = [...code.matchAll(/^export (?:async )?(?:function|const|let|class) (\w+)/gm)].map(
    (found) => found[1]!,
  );
  const params = new Map<string, string>();
  for (const found of code.matchAll(/^export function (\w+)\(/gm)) {
    let depth = 1;
    let at = found.index + found[0].length;
    const start = at;
    for (; depth > 0; at++) depth += code[at] === "(" ? 1 : code[at] === ")" ? -1 : 0;
    params.set(found[1]!, code.slice(start, at - 1).replace(/\s+/g, ""));
  }
  return { names: names.sort(), params };
}

NodeTest.test(
  "upstream's brand resolves to the fork's stand-ins, wherever it is imported from",
  () => {
    for (const [name, stand] of Object.entries(BRAND) as Array<[string, string]>) {
      NodeAssert.ok(NodeFS.existsSync(upstreamFile(name)), `upstream has no ${name} any more`);
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(STUBS, stand)), stand);
      NodeAssert.equal(brandStandIn(upstreamFile(name)), stand);
    }
    NodeAssert.equal(
      brandStandIn("/x/apps/mobile/src/components/CompactBrandTitle.ios.tsx"),
      "CompactBrandTitle.tsx",
    );
    for (const other of [
      "/x/apps/mobile/src/components/ui/AppText.tsx",
      "/x/apps/mobile/src/components/LoadingScreen.tsx",
      "/x/node_modules/y/apps/mobile/src/components/BrandMark.tsx",
    ])
      NodeAssert.equal(brandStandIn(other), undefined, other);

    // As Metro asks: the request is resolved as upstream's own resolver would, then a brand file is swapped.
    const resolver = withFork({
      resolver: {
        resolveRequest: (context: { originModulePath: string }, name: string) =>
          name.endsWith(".png")
            ? { type: "assetFiles", filePaths: [name] }
            : {
                type: "sourceFile",
                filePath: NodePath.resolve(
                  NodePath.dirname(context.originModulePath),
                  `${name}.tsx`,
                ),
              },
      },
    }).resolver;
    const from = (file: string, name: string) =>
      resolver.resolveRequest({ originModulePath: file }, name, "ios");
    const loading = NodePath.join(COMPONENTS, "LoadingScreen.tsx");
    const workLog = NodePath.join(ROOT, "apps/mobile/src/features/threads/thread-work-log.tsx");
    NodeAssert.equal(from(loading, "./BrandMark").filePath, NodePath.join(STUBS, "BrandMark.tsx"));
    NodeAssert.equal(
      from(workLog, "../../components/T3Wordmark").filePath,
      NodePath.join(STUBS, "T3Wordmark.tsx"),
    );
    NodeAssert.equal(
      from(loading, "./ui/AppText").filePath,
      NodePath.join(COMPONENTS, "ui/AppText.tsx"),
    );
    NodeAssert.deepEqual(from(loading, "./x.png"), { type: "assetFiles", filePaths: ["./x.png"] });
  },
);

NodeTest.test("each stand-in exports what upstream's does, with upstream's props", () => {
  for (const [name, stand] of Object.entries(BRAND) as Array<[string, string]>) {
    const theirs = surface(read(upstreamFile(name)));
    const ours = surface(read(NodePath.join(STUBS, stand)));
    NodeAssert.deepEqual(ours.names, theirs.names, `${stand}'s exports`);
    NodeAssert.deepEqual(ours.params, theirs.params, `${stand}'s props`);
  }
});

NodeTest.test("the stand-ins say the fork's name and draw its I-beam, and nothing of T3's", () => {
  const mobile = JSON.parse(read(NodePath.join(ROOT, "apps/mobile/package.json")));
  const packages = { ...mobile.dependencies, ...mobile.devDependencies };
  for (const stand of Object.values(BRAND) as Array<string>) {
    const source = read(NodePath.join(STUBS, stand));
    NodeAssert.deepEqual(findings(source), [], stand);
    // What upstream's callers import keeps its name; nothing else of the stand-in says T3.
    const said = withoutComments(source).replaceAll(
      /\bT3Wordmark\b|\bT3_CODE_BRAND_MARK_SOURCE\b/g,
      "",
    );
    NodeAssert.doesNotMatch(said, /T3/, stand);
    for (const [, spec] of source.matchAll(/(?:from |require\()"([^"]+)"/g)) {
      if (spec!.startsWith(".")) {
        const at = NodePath.resolve(STUBS, spec!);
        NodeAssert.ok(
          ["", ".ts", ".tsx"].some((ext) => NodeFS.existsSync(at + ext)),
          `${stand} imports ${spec}, which isn't there`,
        );
      } else {
        const name = spec!
          .split("/")
          .slice(0, spec!.startsWith("@") ? 2 : 1)
          .join("/");
        NodeAssert.ok(
          name in packages,
          `${stand} imports ${name}, which the phone app doesn't have`,
        );
      }
    }
  }
  // Beside the I-beam, and as the I-beam is read out: the app's name as it is shown (fork/ids.ts).
  const title = read(NodePath.join(STUBS, "CompactBrandTitle.tsx"));
  NodeAssert.match(title, /\{DISPLAY_NAME\}/);
  NodeAssert.match(title, /\{ product: DISPLAY_NAME \}/);
  NodeAssert.match(title, /<T3Wordmark /);
  NodeAssert.doesNotMatch(withoutComments(title), /"Code"|>Code<|\bPRODUCT\b/);
  NodeAssert.match(read(NodePath.join(STUBS, "BrandMark.tsx")), /\{DISPLAY_NAME\}/);
  // The wordmark draws the same I-beam as the icons, in its own box.
  const wordmark = read(NodePath.join(STUBS, "T3Wordmark.tsx"));
  NodeAssert.match(wordmark, /accessibilityLabel=\{DISPLAY_NAME\}/);
  NodeAssert.ok(wordmark.includes(`"${I_BEAM}"`), "T3Wordmark.tsx doesn't draw the icons' I-beam");
  NodeAssert.ok(
    wordmark.includes(`viewBox="${I_BEAM_BOX}"`),
    "T3Wordmark.tsx's box isn't the I-beam's",
  );
  // The brand mark is the icon the phone app has (fork/mobile/config.ts).
  const icon = (withForkConfig({ ios: {} }) as any).ios.icon.light as string;
  NodeAssert.match(
    read(NodePath.join(STUBS, "brandAssets.ts")),
    /require\("\.\.\/icon\/light\.png"\)/,
  );
  NodeAssert.equal(icon, "../../fork/mobile/icon/light.png");
  NodeAssert.equal(PRODUCT, "Invincible");
  NodeAssert.equal(DISPLAY_NAME, "Invincible Wrangler");
});

NodeTest.test(
  "the bundle check refuses T3's name, wordmark and brand images, as upstream draws them",
  () => {
    const kinds = (bytes: string | Buffer) => [...new Set(findings(bytes).map((one) => one.kind))];
    NodeAssert.deepEqual(kinds(read(upstreamFile("T3Wordmark"))), ["wordmark"]);
    NodeAssert.deepEqual(
      findings(read(upstreamFile("brandAssets"))).map((one) => one.text),
      ["blueprint-web-apple-touch-180", "nightly-web-apple-touch-180", "black-web-apple-touch-180"],
    );
    // The 1024 icons brandAssets.ts named before the touch icons are still T3's.
    NodeAssert.deepEqual(kinds('require("../../../../assets/prod/black-ios-1024.png")'), [
      "brand image",
    ]);
    NodeAssert.deepEqual(kinds(read(NodePath.join(ROOT, "apps/mobile/assets/widget/T3Mark.svg"))), [
      "wordmark",
    ]);
    NodeAssert.deepEqual(kinds('"Sent by T3 Code"'), ["name"]);
    // Hermes: strings run together, and one that isn't all ASCII is UTF-16, at either byte.
    NodeAssert.deepEqual(kinds("ReadyT3 ConnectSign in"), ["name"]);
    const wide = Buffer.from("Inicia T3 Code en ese equipo: ¿listo?", "utf16le");
    NodeAssert.deepEqual(kinds(wide), ["name"]);
    NodeAssert.deepEqual(kinds(Buffer.concat([Buffer.from([0x41]), wide])), ["name"]);
    NodeAssert.deepEqual(findings('"T3 Code"x"T3 Code"')[0]!.times, 2);
    // The source the app is derived from is named, and the fork's own words pass.
    NodeAssert.deepEqual(findings(ATTRIBUTION), []);
    NodeAssert.deepEqual(findings(`label: "${PRODUCT}", t3code: "invapp", T3Wordmark`), []);
    // Only the name inside that sentence passes, not another one next to it.
    NodeAssert.deepEqual(
      findings('"T3 Chat";"derived from the T3 Code source code"').map((one) => one.text),
      ["T3 Chat"],
    );
  },
);

NodeTest.test(
  "the bundle check looks through a bundle, an app's folder, or says there is none",
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-bundle-"));
    try {
      const app = NodePath.join(dir, "Invincible.app");
      const config = NodePath.join(app, "EXConstants.bundle", "app.config");
      NodeFS.mkdirSync(NodePath.join(app, "assets"), { recursive: true });
      NodeFS.mkdirSync(NodePath.dirname(config));
      // An image's bytes aren't a bundle's.
      NodeFS.writeFileSync(NodePath.join(app, "assets", "photo.png"), "T3 Code");
      NodeFS.writeFileSync(NodePath.join(app, "main.jsbundle"), `x("${PRODUCT}")`);
      NodeFS.writeFileSync(config, JSON.stringify({ icon: `${ICON_DIR}light.png` }));
      NodeFS.symlinkSync(NodePath.join(dir, "elsewhere.js"), NodePath.join(app, "linked.js"));
      NodeAssert.deepEqual(
        bundlesAt(app).sort(),
        [config, NodePath.join(app, "main.jsbundle")].sort(),
      );
      const run = (...paths: Array<string>) =>
        NodeChildProcess.spawnSync(
          process.execPath,
          [NodePath.join(import.meta.dirname, "check-bundle.mjs"), ...paths],
          { encoding: "utf8", timeout: 30_000 },
        );
      NodeAssert.equal(run(app).status, 0);
      NodeFS.writeFileSync(NodePath.join(app, "main.jsbundle"), 'x("Sent by T3 Code")');
      const refused = run(app);
      NodeAssert.equal(refused.status, 1);
      NodeAssert.match(refused.stdout, /^name\t.*main\.jsbundle\t"T3 Code" ×1/m);
      NodeFS.writeFileSync(NodePath.join(app, "main.jsbundle"), `x("${PRODUCT}")`);
      // T3's launcher icon, in the config Expo puts in the app, or an image of T3's Metro copied in by its name.
      const foreground = {
        android: { adaptiveIcon: { foregroundImage: "./assets/android-icon-foreground.png" } },
      };
      NodeFS.writeFileSync(config, JSON.stringify(foreground));
      NodeAssert.match(
        run(app).stdout,
        /^brand image\t.*app\.config\t"android-icon-foreground" ×1/m,
      );
      NodeFS.writeFileSync(config, "{}");
      const apk = NodePath.join(dir, "apk");
      NodeFS.mkdirSync(NodePath.join(apk, "assets"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(apk, "res", "drawable-mdpi"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(apk, "assets", "index.android.bundle"), `x("${PRODUCT}")`);
      NodeAssert.equal(run(apk).status, 0);
      NodeFS.writeFileSync(
        NodePath.join(apk, "res", "drawable-mdpi", "____assets_prod_blackios1024.png"),
        "",
      );
      const named = run(apk);
      NodeAssert.equal(named.status, 1);
      NodeAssert.match(named.stdout, /^brand image \(a file's name\)\t.*apk\t"blackios1024" ×1/m);
      NodeFS.mkdirSync(NodePath.join(dir, "empty"));
      NodeAssert.equal(run(NodePath.join(dir, "empty")).status, 2);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "the phone's translations leave out what names T3, and keep the rest as it is",
  () => {
    const folder = NodePath.join(ROOT, TRANSLATIONS);
    const files = NodeFS.readdirSync(folder).filter((name) => name.endsWith(".json"));
    NodeAssert.ok(files.length > 1);
    for (const name of files) {
      const before = JSON.parse(read(NodePath.join(folder, name)));
      const out = withoutT3(read(NodePath.join(folder, name)));
      const after = JSON.parse(out);
      NodeAssert.doesNotMatch(out, /\bT3/, name);
      NodeAssert.deepEqual(findings(out), [], name);
      for (const [key, value] of Object.entries(before))
        if (!/\bT3/.test(JSON.stringify(value)))
          NodeAssert.deepEqual(after[key], value, `${name} ${key}`);
      NodeAssert.equal(withoutT3(out), out);
    }
  },
);

NodeTest.test(
  "the widgets' and Live Activity's mark is the I-beam, where upstream copies T3's in",
  () => {
    const theirs = read(NodePath.join(ROOT, "apps/mobile/plugins/withWidgetLogoAsset.cjs"));
    const constant = (name: string) => new RegExp(`const ${name} = "([^"]+)"`).exec(theirs)![1];
    NodeAssert.match(
      theirs,
      /path\.join\(cfg\.modRequest\.platformProjectRoot, TARGET_NAME, CATALOG_NAME\)/,
    );
    NodeAssert.match(theirs, /path\.join\(catalogDir, IMAGE_SET\)/);
    NodeAssert.match(theirs, /copyFileSync\(source, path\.join\(imageSetDir, SVG_NAME\)\)/);
    const ours = /const WIDGET_MARK = \[([^\]]+)\]/.exec(
      read(NodePath.join(import.meta.dirname, "plugin.cjs")),
    )!;
    NodeAssert.deepEqual(
      [...ours[1]!.matchAll(/"([^"]+)"/g)].map((found) => found[1]),
      ["TARGET_NAME", "CATALOG_NAME", "IMAGE_SET", "SVG_NAME"].map(constant),
    );
    const svg = read(NodePath.join(import.meta.dirname, "icon/widget.svg"));
    NodeAssert.deepEqual(findings(svg), []);
    NodeAssert.ok(svg.includes(`d="${I_BEAM}"`), "widget.svg doesn't draw the icons' I-beam");
    // Both stretch it over a frame half again as wide as it is high: so is its box, around the I-beam's centre (50, 50).
    for (const widget of ["AgentActivityWidget.tsx", "AgentActivity.tsx"])
      NodeAssert.match(
        read(NodePath.join(ROOT, "apps/mobile/src/widgets", widget)),
        /frame\(\{ width: height \* 1\.5, height \}\)[\s\S]{0,200}<Image assetName="T3Mark" modifiers=\{\[resizable\(\)\]\} \/>/,
      );
    const [x, y, width, height] = /viewBox="([^"]+)"/.exec(svg)![1]!.split(" ").map(Number);
    NodeAssert.deepEqual([width! / height!, x! + width! / 2, y! + height! / 2], [1.5, 50, 50]);
  },
);

/** Upstream's phone config as Expo reads it: app.config.ts takes its variant as it loads, so one process each. */
function upstreamConfig(variant: string) {
  const run = NodeChildProcess.spawnSync(
    process.execPath,
    [
      "--no-warnings",
      "--input-type=module",
      "-e",
      'process.stdout.write(JSON.stringify((await import("./apps/mobile/app.config.ts")).default))',
    ],
    { cwd: ROOT, encoding: "utf8", env: { ...process.env, APP_VARIANT: variant }, timeout: 30_000 },
  );
  NodeAssert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}
const strings = (value: unknown): Array<string> =>
  typeof value === "string"
    ? [value]
    : value !== null && typeof value === "object"
      ? Object.values(value).flatMap(strings)
      : [];
const IMAGE = /\.(?:png|jpe?g|webp|gif|svg|ico|icon)$/i;
const optionsOf = (config: any, name: string) =>
  config.plugins.find((one: unknown) => Array.isArray(one) && one[0] === name)?.[1];
const icon = (name: string) => `${ICON_DIR}${name}`;

for (const variant of ["production", "preview", "development"])
  NodeTest.test(
    `the ${variant} app's every icon, splash and notification image is the fork's`,
    () => {
      const theirs = upstreamConfig(variant);
      const upstreamImages = new Set(strings(theirs).filter((one) => IMAGE.test(one)));
      for (const name of [
        "android-icon-foreground",
        "android-icon-mark",
        "android-notification-icon",
      ])
        NodeAssert.ok(
          [...upstreamImages].some((one) => one.includes(name)),
          `upstream names no ${name} any more`,
        );
      // The bundle check knows each of them by name (the Mac's Icon Composer project aside, which is the fork's in a build).
      for (const image of upstreamImages)
        if (!image.endsWith("/app-icon.icon"))
          NodeAssert.ok(
            findings(image).some((one) => one.kind === "brand image"),
            `check-bundle.mjs doesn't know ${image}`,
          );

      const config = withForkConfig(theirs) as any;
      const images = new Set(strings(config).filter((one) => IMAGE.test(one)));
      for (const image of images)
        NodeAssert.ok(image.startsWith(ICON_DIR), `${image} isn't the fork's`);
      const said = JSON.stringify(config);
      for (const image of upstreamImages)
        NodeAssert.ok(!said.includes(NodePath.basename(image)), `${image} is still named`);
      // What Expo puts in the app as its config passes the bundle check.
      NodeAssert.deepEqual(findings(said), []);

      NodeAssert.equal(config.icon, icon("light.png"));
      NodeAssert.deepEqual(config.ios.icon, {
        light: icon("light.png"),
        dark: icon("dark.png"),
        tinted: icon("tinted.png"),
      });
      NodeAssert.equal(config.android.icon, icon("light.png"));
      NodeAssert.deepEqual(config.android.adaptiveIcon, {
        foregroundImage: icon("android-foreground.png"),
        backgroundImage: icon("android-background.png"),
        monochromeImage: icon("android-monochrome.png"),
        backgroundColor: "#18191C",
      });
      NodeAssert.equal(config.web.favicon, icon("light.png"));
      const splash = optionsOf(config, "expo-splash-screen");
      NodeAssert.deepEqual(
        [splash.image, splash.dark.image],
        [icon("blank.png"), icon("blank.png")],
      );
      NodeAssert.deepEqual(splash.android, {
        image: icon("android-splash-light.png"),
        imageWidth: 288,
        dark: { image: icon("android-splash-dark.png") },
      });
      const notifications = optionsOf(config, "expo-notifications");
      NodeAssert.equal(notifications.icon, icon("notification.png"));
      NodeAssert.equal(notifications.color, undefined);
      NodeAssert.deepEqual(optionsOf(config, "expo-quick-actions").androidIcons, {
        shortcut_icon: {
          foregroundImage: icon("android-foreground.png"),
          backgroundColor: "#18191C",
        },
      });
      // Each is there, as large as icons.mjs draws it (a PNG says its width and height at bytes 16 and 20).
      for (const image of images) {
        const spec = (ICONS as Record<string, { size: number }>)[image.slice(ICON_DIR.length)];
        NodeAssert.ok(spec, `fork/mobile/icons.mjs draws no ${image}`);
        const bytes = NodeFS.readFileSync(NodePath.join(ROOT, "apps/mobile", image));
        NodeAssert.deepEqual(
          [bytes.readUInt32BE(16), bytes.readUInt32BE(20)],
          [spec.size, spec.size],
          image,
        );
      }
    },
  );

NodeTest.test(
  "the phone's images are the I-beam as fork/mobile/icons.mjs draws it, where each system shows them",
  () => {
    const open = (name: string) => decode(NodeFS.readFileSync(NodePath.join(DIR, name)));
    for (const [name, spec] of Object.entries(ICONS))
      NodeAssert.ok(
        open(name).px.equals(draw(spec)),
        `${name}: node fork/mobile/icons.mjs draws it otherwise`,
      );
    // iOS refuses an app icon with alpha.
    NodeAssert.equal(open("light.png").alpha, false);
    /** How tall what's drawn is, and its farthest point from the centre, as shares of the side (by alpha). */
    const marks = (name: string) => {
      const { width, px } = open(name);
      let [height, reach] = [0, 0];
      for (let y = 0; y < width; y++) {
        let row = 0;
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          const share = px[i + 3]! / 255;
          if (share === 0) continue;
          row = Math.max(row, share);
          const [dx, dy] = [
            Math.abs(x + 0.5 - width / 2) + 0.5,
            Math.abs(y + 0.5 - width / 2) + 0.5,
          ];
          reach = Math.max(reach, Math.hypot(dx, dy));
        }
        height += row;
      }
      return { height: height / width, reach: reach / width };
    };
    // The I stands 60% of the tile's side (MARK_SCALE), within the owner's 55-65%.
    NodeAssert.ok(
      Math.abs(marks("tinted.png").height - MARK_SCALE) < 0.005,
      "the I isn't 60% of the tile",
    );
    // A launcher shows the middle 72 dp of the adaptive icon's 108, cut to its shape, and keeps a 66 dp circle whatever it is.
    // The I is as tall a share of what shows as of the iPhone's tile: the glass as the dark icon's, the silhouette as the
    // tinted one's, to within one of the layer's 432 pixels.
    for (const [name, iphone] of [
      ["android-foreground.png", "dark.png"],
      ["android-monochrome.png", "tinted.png"],
    ] as const) {
      const layer = marks(name);
      NodeAssert.ok(
        Math.abs(layer.height / (72 / 108) - marks(iphone).height) < 1 / 432 / (72 / 108),
        `${name} isn't the iPhone's`,
      );
      NodeAssert.ok(layer.reach <= 33 / 108, `${name} goes past the 66 dp circle`);
    }
    // Android 12 cuts a splash icon's 288 dp canvas to a 192 dp circle.
    for (const name of ["android-splash-light.png", "android-splash-dark.png"])
      NodeAssert.ok(marks(name).reach <= 96 / 288, `${name} goes past the 192 dp circle`);
    NodeAssert.equal(marks("blank.png").reach, 0);
    // A themed icon's layer and a notification's small icon are one colour on nothing, which the system tints.
    for (const name of ["android-monochrome.png", "notification.png", "tinted.png"]) {
      const { px } = open(name);
      const other = px.findIndex((v, i) => i % 4 !== 3 && px[i - (i % 4) + 3]! > 0 && v !== 255);
      NodeAssert.equal(other, -1, `${name} isn't white on nothing`);
    }
  },
);

/** Babel as the phone's build has it (babel-preset-expo's), where it is installed: it turns a stand-in into code to render. */
const babel = (() => {
  try {
    const mobile = NodePath.join(ROOT, "apps/mobile");
    const from = [
      NodePath.dirname(require.resolve("babel-preset-expo", { paths: [mobile] })),
      mobile,
    ];
    const at = (name: string) => require.resolve(name, { paths: from });
    return {
      core: require(at("@babel/core")),
      plugins: [
        [at("@babel/plugin-transform-typescript"), { isTSX: true }],
        [at("@babel/plugin-transform-react-jsx"), { runtime: "automatic" }],
        at("@babel/plugin-transform-modules-commonjs"),
      ],
    };
  } catch {
    return undefined;
  }
})();

type Element = { readonly type: unknown; readonly props: Record<string, any> };
/**
 * One render of a stand-in's component, as its element tree: React's state is what `state` gives each useState in turn,
 * React Native's parts are names, and the stand-in's other imports are `modules`.
 */
function rendered(
  stand: string,
  name: string,
  props: object,
  state: ReadonlyArray<unknown>,
  modules: Record<string, unknown>,
): Element {
  const { code } = babel!.core.transformSync(read(NodePath.join(STUBS, stand)), {
    filename: stand,
    babelrc: false,
    configFile: false,
    plugins: babel!.plugins,
  });
  const queue = [...state];
  const element = (type: unknown, elementProps: Record<string, any>) => ({
    type,
    props: elementProps,
  });
  const known: Record<string, unknown> = {
    ...modules,
    react: { useState: () => [queue.shift(), () => {}] },
    "react/jsx-runtime": { jsx: element, jsxs: element },
  };
  const exports: Record<string, any> = {};
  new Function("require", "module", "exports", code)(
    (spec: string) => {
      if (!(spec in known))
        throw new Error(`${stand} imports ${spec}, which this render has no part for`);
      return known[spec];
    },
    { exports },
    exports,
  );
  return exports[name](props);
}
const flat = (style: unknown): Record<string, unknown> =>
  Object.assign({}, ...[style].flat(Infinity).filter(Boolean));

NodeTest.test(
  "on a narrow phone the header's title keeps to its row: the badge goes first, then the name shrinks to one line",
  { skip: babel === undefined ? "Babel isn't installed" : false },
  () => {
    const title = (
      fit: boolean,
      available: number | null,
      whole: number | null,
      stage: string | null = "Beta",
    ) =>
      rendered("CompactBrandTitle.tsx", "CompactBrandTitle", { fit }, [available, whole], {
        "react-native": { Platform: { OS: "ios", isPad: false }, View: "View" },
        "expo-constants": { __esModule: true, default: { expoConfig: { extra: {} } } },
        "gt-react-native": {
          useGT:
            () =>
            (strings: ReadonlyArray<string>, ...values: Array<object>) =>
              strings.reduce(
                (out, text, i) => out + text + (Object.values(values[i] ?? {})[0] ?? ""),
                "",
              ),
        },
        "../../../apps/mobile/src/native/NativeWorkspaceColumns": {
          NATIVE_WORKSPACE_COLUMNS_SUPPORTED: false,
        },
        "../../../apps/mobile/src/components/ui/AppText": { AppText: "Text" },
        "./T3Wordmark": { T3Wordmark: "Mark" },
        "../../../apps/mobile/src/lib/layoutMetrics": { IPAD_HOME_TITLE_OFFSET: 0 },
        "../../../apps/mobile/src/lib/mobileBranding": { resolveMobileStageLabel: () => stage },
        "../../../apps/mobile/src/components/ui/useAndroidControlSizing": {
          useAndroidControlSizing: () => ({ scale: 1 }),
        },
        "../../ids.ts": Ids,
      });
    // The row the title fills is the header's to give: it grows into what is left beside the actions, and no further.
    const row = title(true, 160, 230);
    NodeAssert.match(row.props.className, /(?=.*\bflex-1\b)(?=.*\bmin-w-0\b)/);
    // Not measured yet, or it fits: the badge shows, and the title keeps its whole width, which is what is measured.
    // Nothing in it may shrink then either: a name that could would make a title too wide look as if it fit, and keep the
    // badge (as an iPhone SE showed at the largest text size).
    for (const [available, whole] of [
      [null, null],
      [300, 230],
    ] as const) {
      const shown = title(true, available, whole).props.children as Element;
      NodeAssert.equal(flat(shown.props.style).flexShrink, 0);
      NodeAssert.notEqual(shown.props.children[2], null);
      const measured = (shown.props.children as Array<Element>)[1]!;
      NodeAssert.deepEqual(
        [measured.props.numberOfLines, flat(measured.props.style).flexShrink ?? 0],
        [undefined, 0],
      );
    }
    // Too narrow for all of it: no badge; the title shrinks within the row, and the name keeps to one line, cut short.
    const narrow = row.props.children as Element;
    NodeAssert.deepEqual(
      [flat(narrow.props.style).flexShrink, flat(narrow.props.style).minWidth],
      [1, 0],
    );
    const [mark, name, badge] = narrow.props.children as [Element, Element, Element | null];
    NodeAssert.equal(mark.type, "Mark");
    NodeAssert.equal(badge, null);
    NodeAssert.deepEqual(
      [name.props.children, name.props.numberOfLines, flat(name.props.style).flexShrink],
      [DISPLAY_NAME, 1, 1],
    );
    // In a native header (no `fit`), the name keeps to one line too.
    const header = title(false, null, null);
    NodeAssert.equal((header.props.children as Array<Element>)[1]!.props.numberOfLines, 1);
    // The production app has no stage (upstream's resolveMobileStageLabel gives none): no badge, not even an empty one.
    const unstaged = (title(true, null, null, null).props.children as Element).props.children;
    NodeAssert.equal((unstaged as Array<Element | null>)[2], null);
    NodeAssert.equal(
      (title(false, null, null, null).props.children as Array<Element | null>)[2],
      null,
    );
  },
);
