// oxlint-disable effecttsgo/node-builtin-import -- a one-off generator script, not app code.
// Writes the Pierre icons that native Android chrome (T3UIKit's menus) draws for SF Symbol names:
// one vector drawable per icon from @pierre/icons' v2 set, or from src/ui/icons/pierre-custom for
// glyphs Pierre doesn't draw yet, and the SF name → drawable table Kotlin reads. Run after the
// table or an icon changes:
//   vp run pierre-symbols
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const app = NodePath.join(import.meta.dirname, "..");
// The package exports only its built modules; its SVG sources sit beside dist/.
const pierreBeta = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.resolve("@pierre/icons"))),
  "../beta/svg",
);
const customDirectory = NodePath.join(app, "src/ui/icons/pierre-custom");
const drawableDirectory = NodePath.join(app, "android/app/src/main/res/drawable");
const svgDirectory = NodePath.join(app, "src/ui/icons/pierre-android");
const jsFile = NodePath.join(app, "src/ui/icons/pierreSymbols.ts");
const kotlinFile = NodePath.join(
  app,
  "Modules/T3UIKit/android/src/main/java/com/margelo/nitro/app/t3uikit/PierreSymbols.kt",
);

// SF Symbol name → Pierre v2 icon. Names Pierre has no glyph for come from pierre-custom.
const SYMBOLS: Record<string, string> = {
  "1.magnifyingglass": "IconMagnifyingGlassReset",
  alarm: "IconAlarm",
  "alarm.fill": "IconAlarm:fill",
  archivebox: "IconArchive",
  "archivebox.fill": "IconArchive:fill",
  "arrow.branch": "IconBranch",
  "arrow.clockwise": "IconArrowsClockwise",
  "arrow.clockwise.circle": "IconArrowsClockwise",
  "arrow.down": "IconArrowDown",
  "arrow.down.circle": "IconSquircleArrowDown",
  "arrow.down.right.and.arrow.up.left": "IconArrowsContract",
  "arrow.left": "IconArrowLeft",
  "arrow.left.arrow.right": "IconSwap",
  "arrow.right": "IconArrowRight",
  "arrow.right.circle": "IconArrowRight",
  "arrow.triangle.2.circlepath": "IconArrowsClockwise",
  "arrow.triangle.branch": "IconBranch",
  "arrow.triangle.merge": "IconMerge",
  "arrow.triangle.pull": "IconPullRequest",
  "arrow.turn.left.up": "IconArrowUturnLeft",
  "arrow.up": "IconArrowUp",
  "arrow.up.arrow.down": "IconArrowUpDown",
  "arrow.up.circle": "IconSquircleArrowUp",
  "arrow.up.left.and.arrow.down.right": "IconArrows",
  "arrow.up.right": "IconArrowUpRight",
  "arrow.up.right.circle": "IconArrowUpRight",
  "arrow.up.right.square": "IconArrowUpRight",
  "arrow.uturn.backward": "IconArrowUturnLeft",
  "arrow.uturn.forward": "IconArrowUturnLeft:flipX",
  at: "IconAt",
  atom: "IconAtom",
  bell: "IconBell",
  "bell.badge": "IconBellUnread",
  "bell.slash": "IconBellSlash",
  bolt: "IconBolt",
  "bolt.circle": "IconBolt",
  "bolt.horizontal.circle": "IconBolt",
  book: "IconBook",
  bookmark: "IconBookmark",
  bot: "IconAgent",
  brain: "IconBrain",
  "browser.app": "IconDesktop",
  "bubble.left": "IconComment",
  "bubble.left.and.bubble.right": "IconComment",
  "bubble.left.and.text.bubble.right": "IconComment",
  "building.2": "IconBuilding",
  "cable.connector": "IconPlug",
  calendar: "IconCalendar",
  "calendar.badge.clock": "IconCalendar",
  camera: "IconCamera",
  "camera.rotate": "IconArrowsClockwise",
  car: "IconCar",
  "chart.bar": "IconBarChart",
  "chart.bar.xaxis": "IconBarChart",
  checkmark: "IconCheck",
  "checkmark.circle": "IconCircleCheck",
  "checkmark.circle.fill": "IconCircleCheck:fill",
  "checkmark.shield": "IconShield",
  "checkmark.square": "IconSquircleCheck",
  "chevron.down": "IconChevron",
  "chevron.left": "IconChevronFlat:flipX",
  "chevron.left.forwardslash.chevron.right": "IconCode",
  "chevron.right": "IconChevronFlat",
  "chevron.up": "IconChevron:flipY",
  "chevron.up.chevron.down": "IconChevrons",
  circle: "IconCircle",
  "circle.dashed": "IconCircleDash",
  "circle.dashed.inset.filled": "IconCircleDash",
  "circle.fill": "IconCircle:fill",
  "circle.inset.filled": "IconIssue",
  clock: "IconCircleClock",
  cloud: "IconCloud",
  command: "IconKeyboard",
  cpu: "IconCpu",
  cube: "IconBox",
  "cursorarrow.click": "IconCursor",
  desktopcomputer: "IconLaptop",
  doc: "IconFile",
  "doc.on.clipboard": "IconCopy",
  "doc.on.doc": "IconCopy",
  "doc.plaintext": "IconFileText",
  "doc.richtext": "IconFileRichText",
  "doc.text": "IconFileText",
  "doc.viewfinder": "IconFileText",
  ellipsis: "IconEllipsis",
  "ellipsis.bubble": "IconCircleEllipsis",
  "ellipsis.circle": "IconEllipsis",
  envelope: "IconEnvelope",
  "envelope.badge": "IconEnvelope",
  exclamationmark: "IconCircleBang",
  "exclamationmark.circle": "IconCircleBang",
  "exclamationmark.circle.fill": "IconCircleBang:fill",
  "exclamationmark.shield": "IconShield",
  "exclamationmark.shield.fill": "IconShield:fill",
  "exclamationmark.triangle": "IconTriangleBang",
  "exclamationmark.triangle.fill": "IconTriangleBang:fill",
  eye: "IconEye",
  "eye.slash": "IconEyeSlash",
  "face.smiling": "IconEmoji",
  "file.diff": "IconFileModified",
  film: "IconFilm",
  flag: "IconFlag",
  flask: "IconFlask",
  flowchart: "IconFileTree",
  folder: "IconFolder",
  "folder.badge.plus": "IconFolderBadgePlus",
  "folder.fill": "IconFolder:fill",
  gearshape: "IconGear",
  "git.commit": "IconCommit",
  "git.issue": "IconIssue",
  "git.pull-request.closed": "IconPullRequestClosed",
  "git.pull-request.draft": "IconPullRequestDraft",
  globe: "IconGlobe",
  hammer: "IconHammer",
  "hand.raised": "IconHandRaised",
  headphones: "IconHeadphones",
  heart: "IconHeart",
  house: "IconHome",
  image: "IconImage",
  "info.circle": "IconCircleInfo",
  internaldrive: "IconServer",
  iphone: "IconPhone",
  key: "IconKey",
  keyboard: "IconKeyboard",
  "keyboard.chevron.compact.down": "IconKeyboardDismiss",
  laptopcomputer: "IconLaptop",
  lightbulb: "IconBulb",
  "line.3.horizontal": "IconMenu",
  "line.3.horizontal.decrease": "IconFilter",
  "line.3.horizontal.decrease.circle": "IconFilter",
  "line.3.horizontal.decrease.circle.fill": "IconFilter:fill",
  link: "IconLink",
  "list.bullet": "IconListBullet",
  "list.bullet.indent": "IconListBullet",
  "list.number": "IconListNumber",
  lock: "IconLock",
  "lock.fill": "IconLock:fill",
  "lock.open": "IconUnlock",
  macmini: "IconServer",
  macstudio: "IconDesktop",
  magnifyingglass: "IconMagnifyingGlass",
  mic: "IconMic",
  "mic.slash": "IconMicSlash",
  minus: "IconMinus",
  "minus.circle": "IconCircleMinus",
  "minus.magnifyingglass": "IconMagnifyingGlassMinus",
  moon: "IconColorModeDark",
  number: "IconHash",
  paintbrush: "IconPaintbrush",
  paperclip: "IconPaperclip",
  pause: "IconPause",
  pencil: "IconPencil",
  person: "IconPerson",
  "person.2": "IconPeople",
  "person.badge.clock": "IconPerson",
  "person.badge.plus": "IconPersonPlus",
  "person.crop.circle": "IconPerson",
  "person.crop.circle.badge.exclamationmark.fill": "IconPerson:fill",
  "person.crop.circle.fill": "IconPerson:fill",
  "person.fill": "IconPerson:fill",
  "person.fill.checkmark": "IconPersonCheck:fill",
  "person.fill.xmark": "IconPersonX:fill",
  photo: "IconImage",
  "photo.on.rectangle.angled": "IconImage",
  pin: "IconPin",
  "pin.slash": "IconPinSlash",
  "pip.enter": "IconArrowsContract",
  "pip.exit": "IconArrows",
  play: "IconPlay",
  "play.fill": "IconPlay:fill",
  plus: "IconPlus",
  "plus.bubble": "IconCommentPlus",
  "plus.magnifyingglass": "IconMagnifyingGlassPlus",
  plusminus: "IconSquircleDiffstat",
  "point.3.connected.trianglepath.dotted": "IconWebhook",
  "point.topleft.down.curvedto.point.bottomright.up": "IconMerge",
  power: "IconPower",
  "pull-request": "IconPullRequest",
  "qrcode.viewfinder": "IconQrCode",
  "questionmark.bubble": "IconCircleQuestion",
  "questionmark.circle": "IconCircleQuestion",
  "questionmark.circle.fill": "IconCircleQuestion:fill",
  "rectangle.portrait.and.arrow.right": "IconArrowTrayOut",
  robot: "IconAgent",
  safari: "IconGlobe",
  server: "IconServer",
  "server.rack": "IconServer",
  shield: "IconShield",
  "sidebar.left": "IconSidebarLeft",
  "sidebar.right": "IconSidebarRight",
  skill: "IconBulb",
  "slash.circle": "IconCircleSlash",
  "slider.horizontal.3": "IconSliders",
  "smallcircle.filled.circle": "IconIssue",
  sparkles: "IconSparkles",
  square: "IconSquircle",
  "square.3.layers.3d": "IconLayers",
  "square.and.arrow.up": "IconShare",
  "square.and.pencil": "IconPencil",
  "square.grid.2x2": "IconGrid",
  "square.on.square": "IconCopy",
  "square.split.2x1": "IconDiffSplit",
  "square.stack.3d.up": "IconLayers",
  star: "IconStar",
  "star.fill": "IconStar:fill",
  stethoscope: "IconStethoscope",
  "stop.fill": "IconStop:fill",
  "sun.max": "IconColorModeLight",
  tag: "IconTag",
  target: "IconTarget",
  terminal: "IconSquircleTerminal",
  "text.alignleft": "IconParagraph",
  "text.badge.plus": "IconCommentPlus",
  "text.bubble": "IconComment",
  "text.bubble.fill": "IconComment:fill",
  "text.word.spacing": "IconTypeWord",
  textformat: "IconType",
  "textformat.size": "IconType",
  "textformat.size.larger": "IconTextIncrease",
  "textformat.size.smaller": "IconTextDecrease",
  ticket: "IconTag",
  timer: "IconCircleClock",
  trash: "IconTrash",
  tray: "IconInbox",
  "tray.and.arrow.down": "IconArrowTrayDown",
  "tray.and.arrow.up": "IconShare",
  "user.exclamation": "IconHandRaised",
  video: "IconFilm",
  waveform: "IconWaveform",
  wifi: "IconWifi",
  "wifi.slash": "IconWifiSlash",
  wrench: "IconWrench",
  "wrench.and.screwdriver": "IconWrench",
  xmark: "IconX",
  "xmark.circle": "IconCircleX",
  "xmark.circle.fill": "IconCircleX:fill",
};

type Node = {
  readonly name: string;
  readonly attributes: Record<string, string>;
  readonly children: Node[];
};

// Pierre's exports are minimal, regular SVG; a tag scanner reads them without an XML dependency.
function parseSvg(source: string): Node {
  const root: Node = { name: "#root", attributes: {}, children: [] };
  const stack: Node[] = [root];
  for (const match of source.matchAll(/<(\/?)([a-zA-Z][\w:-]*)([^>]*?)(\/?)>/g)) {
    const [, closing, name, rawAttributes, selfClosing] = match;
    if (closing) {
      stack.pop();
      continue;
    }
    const attributes: Record<string, string> = {};
    for (const attribute of rawAttributes!.matchAll(/([\w:-]+)="([^"]*)"/g)) {
      attributes[attribute[1]!] = attribute[2]!;
    }
    const node: Node = { name: name!, attributes, children: [] };
    stack.at(-1)!.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  const svg = root.children.find((child) => child.name === "svg");
  if (svg === undefined) throw new Error("No <svg> element");
  return svg;
}

const number = (value: string | undefined) => Number(value ?? 0);

function shapePath(node: Node): string | undefined {
  const a = node.attributes;
  switch (node.name) {
    case "path":
      return a.d;
    case "circle": {
      const cx = number(a.cx);
      const cy = number(a.cy);
      const r = number(a.r);
      return `M${cx - r},${cy}a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0Z`;
    }
    case "rect": {
      const x = number(a.x);
      const y = number(a.y);
      const w = number(a.width);
      const h = number(a.height);
      const r = Math.min(number(a.rx ?? a.ry), w / 2, h / 2);
      if (r === 0) return `M${x},${y}h${w}v${h}h${-w}Z`;
      return (
        `M${x + r},${y}h${w - 2 * r}a${r},${r} 0 0,1 ${r},${r}v${h - 2 * r}` +
        `a${r},${r} 0 0,1 ${-r},${r}h${-(w - 2 * r)}a${r},${r} 0 0,1 ${-r},${-r}` +
        `v${-(h - 2 * r)}a${r},${r} 0 0,1 ${r},${-r}Z`
      );
    }
    default:
      return undefined;
  }
}

function vectorBody(node: Node, clips: Map<string, Node>, indent: string): string {
  const lines: string[] = [];
  for (const child of node.children) {
    const a = child.attributes;
    if (child.name === "defs" || child.name === "clipPath") continue;
    if (child.name === "g") {
      const translate = a.transform?.match(/translate\(\s*([-\d.]+)[\s,]*([-\d.]+)?\s*\)/);
      if (a.transform !== undefined && translate === null) {
        throw new Error(`Unsupported transform ${a.transform}`);
      }
      const clipId = a["clip-path"]?.match(/url\(#([^)]+)\)/)?.[1];
      const clip = clipId === undefined ? undefined : clips.get(clipId);
      const groupAttributes = [
        translate ? ` android:translateX="${translate[1]}"` : "",
        translate ? ` android:translateY="${translate[2] ?? 0}"` : "",
      ].join("");
      lines.push(`${indent}<group${groupAttributes}>`);
      if (clip !== undefined) {
        const clipData = clip.children.map(shapePath).filter(Boolean).join(" ");
        lines.push(`${indent}  <clip-path android:pathData="${clipData}" />`);
      }
      lines.push(vectorBody(child, clips, `${indent}  `));
      lines.push(`${indent}</group>`);
      continue;
    }
    const data = shapePath(child);
    if (data === undefined) throw new Error(`Unsupported element <${child.name}>`);
    if (a.fill === "none") continue;
    const alpha = a.opacity ?? a["fill-opacity"];
    lines.push(
      `${indent}<path android:pathData="${data}" android:fillColor="#FFFFFFFF"` +
        (a["fill-rule"] === "evenodd" ? ` android:fillType="evenOdd"` : "") +
        (alpha === undefined ? "" : ` android:fillAlpha="${alpha}"`) +
        " />",
    );
  }
  return lines.filter((line) => line.length > 0).join("\n");
}

function vectorDrawable(svgSource: string, flip: Flip, rotate: number, pad = PAD): string {
  const svg = parseSvg(svgSource);
  const [, , width, height] = (svg.attributes.viewBox ?? "0 0 24 24").split(/\s+/).map(Number);
  const clips = new Map<string, Node>();
  const collect = (node: Node) => {
    if (node.name === "clipPath" && node.attributes.id) clips.set(node.attributes.id, node);
    node.children.forEach(collect);
  };
  collect(svg);
  // Pierre lets badges overflow the 24 grid (overflow="visible") and a vector drawable clips to
  // its viewport, so every icon gets the same margin; T3Menu sizes icons for it (ICON_PAD).
  const paddedWidth = width! + 2 * pad;
  const paddedHeight = height! + 2 * pad;
  // Tinted at runtime like the other ic_t3_* drawables, so the paths are drawn white.
  return (
    "<!-- Generated by scripts/pierre-symbols.ts from @pierre/icons (Apache-2.0). -->\n" +
    '<vector xmlns:android="http://schemas.android.com/apk/res/android"\n' +
    `  android:width="${paddedWidth}dp"\n  android:height="${paddedHeight}dp"\n` +
    `  android:viewportWidth="${paddedWidth}"\n  android:viewportHeight="${paddedHeight}">\n` +
    `  <group android:translateX="${pad}" android:translateY="${pad}">\n` +
    `    <group android:pivotX="12" android:pivotY="12" android:rotation="${rotate}"` +
    ` android:scaleX="${flip.x ? -1 : 1}" android:scaleY="${flip.y ? -1 : 1}">\n` +
    vectorBody(svg, clips, "      ") +
    "\n    </group>\n  </group>\n</vector>\n"
  );
}

/** Margin around Pierre's 24 grid; T3Menu's ICON_PAD and Icon.tsx read it as PIERRE_ICON_PAD. */
const PAD = 3;

type Flip = { readonly x: boolean; readonly y: boolean };

// A table value is a Pierre icon name, optionally `:fill` for its solid variant, `:flipX` or
// `:flipY` to mirror it (chevron.left from IconChevronFlat) and `:rotate90` to turn it.
function parseRef(ref: string) {
  const [icon, ...flags] = ref.split(":");
  return {
    icon: icon!,
    fill: flags.includes("fill"),
    flip: { x: flags.includes("flipX"), y: flags.includes("flipY") },
    rotate: flags.includes("rotate90") ? 90 : 0,
  };
}

const assetName = (ref: string) => {
  const { icon, fill, flip } = parseRef(ref);
  return [
    icon
      .replace(/^Icon/, "")
      .replace(/(?<=[a-z0-9])(?=[A-Z])/g, "_")
      .toLowerCase(),
    fill ? "fill" : "",
    flip.x ? "flip_x" : "",
    flip.y ? "flip_y" : "",
  ]
    .filter(Boolean)
    .join("_");
};

function iconSource(ref: string): string | undefined {
  const { icon, fill } = parseRef(ref);
  for (const directory of [customDirectory, pierreBeta]) {
    const file = NodePath.join(directory, icon, `${fill ? "fill" : "outline"}-24px.svg`);
    if (NodeFS.existsSync(file)) return NodeFS.readFileSync(file, "utf8");
  }
  return undefined;
}

// The same artwork for Nitro UI's Image: black (tinted at draw time), padded and mirrored like the
// drawables, since the bundler rasterizes within the viewBox.
function paddedSvg(source: string, flip: Flip): string {
  const inner = source
    .replace(/^[\s\S]*?<svg[^>]*>/, "")
    .replace(/<\/svg>\s*$/, "")
    .replaceAll("currentColor", "#000000");
  const size = 24 + 2 * PAD;
  const mirror = `matrix(${flip.x ? -1 : 1} 0 0 ${flip.y ? -1 : 1} ${flip.x ? 24 : 0} ${flip.y ? 24 : 0})`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" fill="none" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<g transform="translate(${PAD} ${PAD}) ${mirror}">${inner}</g></svg>\n`
  );
}

// The menu's own chrome: the check of a chosen row and the chevrons of submenus and back rows.
const CHROME_ICONS = ["IconCheck", "IconChevronFlat"];

const missing = new Set<string>();
const written = new Map<string, string>();
NodeFS.rmSync(svgDirectory, { recursive: true, force: true });
NodeFS.mkdirSync(svgDirectory, { recursive: true });
for (const ref of new Set([...Object.values(SYMBOLS), ...CHROME_ICONS])) {
  const source = iconSource(ref);
  if (source === undefined) {
    missing.add(parseRef(ref).icon);
    continue;
  }
  const name = assetName(ref);
  const { flip, rotate } = parseRef(ref);
  NodeFS.writeFileSync(
    NodePath.join(drawableDirectory, `ic_pierre_${name}.xml`),
    vectorDrawable(source, flip, rotate),
  );
  NodeFS.writeFileSync(NodePath.join(svgDirectory, `${name}.svg`), paddedSvg(source, flip));
  written.set(ref, name);
}
const writtenNames = new Set(written.values());
for (const file of NodeFS.readdirSync(drawableDirectory)) {
  const name = file.match(/^ic_pierre_(.+)\.xml$/)?.[1];
  if (name !== undefined && !writtenNames.has(name)) {
    NodeFS.rmSync(NodePath.join(drawableDirectory, file));
  }
}

// The app's own native chrome icons (toolbars, the compose button, search) keep their names, so
// every module that draws them by name gets Pierre's artwork. They have no badge to overflow, so
// they keep the plain 24 grid their callers size for.
const NATIVE_CHROME: Record<string, string> = {
  ic_t3_arrow_back: "IconArrowLeft",
  ic_t3_arrow_down: "IconArrowDown",
  ic_t3_check: "IconCheck",
  ic_t3_chevron_down: "IconChevron",
  ic_t3_chevron_left: "IconChevronFlat:flipX",
  ic_t3_close: "IconX",
  ic_t3_cloud: "IconCloud",
  ic_t3_compose: "IconSquirclePencil",
  ic_t3_desktop: "IconDesktop",
  ic_t3_doc_text: "IconFileText",
  ic_t3_expand: "IconArrows",
  ic_t3_filter: "IconFilter",
  ic_t3_filter_filled: "IconFilter:fill",
  ic_t3_folder: "IconFolder",
  ic_t3_git_branch: "IconBranch",
  ic_t3_git_merge: "IconMerge",
  ic_t3_globe: "IconGlobe",
  ic_t3_info: "IconCircleInfo",
  ic_t3_iphone: "IconPhone",
  ic_t3_keyboard: "IconKeyboard",
  ic_t3_laptop: "IconLaptop",
  ic_t3_list: "IconListBullet",
  ic_t3_menu: "IconMenu",
  ic_t3_more: "IconEllipsis:rotate90",
  ic_t3_plus: "IconPlus",
  ic_t3_refresh: "IconArrowsClockwise",
  ic_t3_search: "IconMagnifyingGlass",
  ic_t3_server: "IconServer",
  ic_t3_sidebar_left: "IconSidebarLeft",
  ic_t3_sidebar_right: "IconSidebarRight",
  ic_t3_terminal: "IconSquircleTerminal",
  ic_t3_users: "IconPeople",
  ic_t3_warning: "IconTriangleBang",
};
for (const [drawable, ref] of Object.entries(NATIVE_CHROME)) {
  const source = iconSource(ref);
  if (source === undefined) {
    missing.add(parseRef(ref).icon);
    continue;
  }
  const { flip, rotate } = parseRef(ref);
  NodeFS.writeFileSync(
    NodePath.join(drawableDirectory, `${drawable}.xml`),
    vectorDrawable(source, flip, rotate, 0),
  );
}

const mapped = Object.entries(SYMBOLS)
  .filter(([, ref]) => written.has(ref))
  .toSorted(([a], [b]) => a.localeCompare(b));
NodeFS.writeFileSync(
  kotlinFile,
  "// Generated by scripts/pierre-symbols.ts.\n" +
    "package com.margelo.nitro.app.t3uikit\n\n" +
    "/** The Pierre drawable native Android chrome draws for an SF Symbol name. */\n" +
    "internal val PIERRE_SYMBOLS: Map<String, String> = mapOf(\n" +
    mapped
      .map(([symbol, ref]) => `  ${JSON.stringify(symbol)} to "ic_pierre_${written.get(ref)}",`)
      .join("\n") +
    "\n)\n",
);

const identifier = (name: string) => `pierre_${name}`;
NodeFS.writeFileSync(
  jsFile,
  "// Generated by scripts/pierre-symbols.ts.\n" +
    'import type { ImageLoader } from "nitro-ui-renderer/hybrids";\n\n' +
    [...writtenNames]
      .toSorted()
      .map((name) => `import ${identifier(name)} from "./pierre-android/${name}.svg";`)
      .join("\n") +
    "\n\n/** Units of margin around each icon's 24 grid, for badges Pierre draws past it. */\n" +
    `export const PIERRE_ICON_PAD = ${PAD};\n\n` +
    "/** Android's Pierre icons for SF Symbol names, drawn in a (24 + 2 × pad) box. */\n" +
    "export const pierreSymbolIcons: Record<string, ImageLoader> = {\n" +
    mapped
      .map(([symbol, ref]) => `  ${JSON.stringify(symbol)}: ${identifier(written.get(ref)!)},`)
      .join("\n") +
    "\n};\n",
);

console.log(`Wrote ${written.size} icons for ${mapped.length} symbol names.`);
if (missing.size > 0) console.log(`Not drawn yet: ${[...missing].join(", ")}`);
