// This fork runs beside the official T3 Code install on one machine, so every name the two
// would otherwise share (home, app identity, URL scheme, service, CLI, port, releases) lives here.
export const INSTALL_IDENTITY = {
  /** The name people see since 2026-12; LEGACY_INSTALL_IDENTITY has the ids from before. */
  productName: "The Hub",
  /** Publisher on installers and executables (Windows Installed apps, file Company and Copyright). */
  publisherName: "Truly Free, Inc.",
  publisherEmail: "developers@trulyfreehome.com",
  /** Release file names, which must not contain spaces. */
  artifactBaseName: "TheHub",
  /** Upstream's remote-access service, as people see it. */
  connectProductName: "The Hub Connect",
  homeDirName: ".thehub",
  cliBinName: "thehub",
  appId: "com.trulyfree.thehub",
  urlScheme: "thehub",
  devUrlScheme: "thehub-dev",
  userDataDirName: "thehub",
  devUserDataDirName: "thehub-dev",
  /**
   * Still trucode: macOS and Linux key the keychain item on the packaged app's package name, so
   * saved connections stay readable. Windows names its service folders after it too.
   */
  serviceName: "trucode",
  launchdLabel: "com.trulyfree.thehub.service",
  defaultPort: 4773,
  releaseRepository: "Truly-Free-Inc/t3code",
  /** The Hub isn't on npm, so servers update with the app from releaseRepository, never npm's `t3`. */
  npmPackage: null as string | null,
  /** Telemetry needs T3CODE_TELEMETRY_KEY, which The Hub's builds don't ship, so its notices stay hidden. */
  collectsUsageData: false,
} as const;

/**
 * Install ids from before The Hub. The desktop app moves their data on first launch and keeps
 * answering their links and CLI name for one release cycle.
 */
export const LEGACY_INSTALL_IDENTITY = {
  homeDirName: ".trucode",
  cliBinName: "trucode",
  appId: "com.trulyfree.trucode",
  /** Also the desktop page's origin scheme: it keys the page's Local Storage and IndexedDB. */
  urlScheme: "trucode",
  devUrlScheme: "trucode-dev",
  userDataDirName: "trucode",
  launchdLabel: "com.trulyfree.trucode.service",
} as const;

/** Schemes whose links the desktop app opens: The Hub's and the legacy one. */
export const APP_LINK_SCHEMES = [INSTALL_IDENTITY.urlScheme, LEGACY_INSTALL_IDENTITY.urlScheme];

/** The phone app is The Hub too; it shipped to the stores as TruHub first, so its store ids and scheme are permanent. */
export const MOBILE_IDENTITY = {
  productName: "The Hub",
  appId: "com.trulyfree.truhub",
  urlScheme: LEGACY_INSTALL_IDENTITY.urlScheme,
  devUrlScheme: LEGACY_INSTALL_IDENTITY.devUrlScheme,
} as const;

/** Where this fork's users go instead of upstream's site. */
export const FORK_LINKS = {
  repository: `https://github.com/${INSTALL_IDENTITY.releaseRepository}`,
  download: `https://github.com/${INSTALL_IDENTITY.releaseRepository}/releases/latest`,
  installSh: `https://raw.githubusercontent.com/${INSTALL_IDENTITY.releaseRepository}/main/scripts/install.sh`,
  installPs1: `https://raw.githubusercontent.com/${INSTALL_IDENTITY.releaseRepository}/main/scripts/install.ps1`,
  // The MIT license holds the fork's warranty and liability terms.
  license: `https://github.com/${INSTALL_IDENTITY.releaseRepository}/blob/main/LICENSE`,
  // The Hub has no public store listing and, as it sends no telemetry, no privacy policy page, so the app hides the links that would lead to upstream's.
  mobileApp: null as string | null,
  privacyPolicy: null as string | null,
} as const;

/**
 * The one place the fork names upstream on purpose (TRADEMARK.md allows a factual, plain-text
 * attribution). `brandText` leaves it as written and the brand check allows it.
 */
export const FORK_ATTRIBUTION =
  "The Hub is an unofficial fork of T3 Code. Not affiliated with T3 Tools, Inc.";

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let brandPatterns:
  | {
      readonly rename: RegExp;
      readonly leak: RegExp;
      readonly allowedLeaks: ReadonlySet<string>;
    }
  | undefined;

/**
 * Built on first use, inside a function, so a bundle that never brands text drops them: a
 * minifier folds the joins back into the very names the brand check looks for. Joined, not
 * written out, so this module carries nothing for the build transform to rewrite.
 */
function patterns() {
  if (brandPatterns) return brandPatterns;
  const product = escapeRegExp(["T3", "Code"].join(" "));
  const connect = escapeRegExp(["T3", "Connect"].join(" "));
  // Only the bare site: app., nightly.app. and ingest. are functional endpoints, not pages.
  const siteUrl = `https?://(?:www\\.)?${escapeRegExp(["t3", "codes"].join("."))}(?![\\w.-]*\\w)`;
  // This fork's former names. Legacy install ids keep TruCode in lower case (~/.trucode,
  // trucode://, com.trulyfree.trucode); identifiers such as configureTruHub follow a letter.
  // The old app's prompt to move to The Hub (DesktopTheHubBridge) names it on purpose; it never
  // runs in The Hub, whose app id differs.
  const formerName = `(?<![\\w.])(?:${["Tru", "Code"].join("")}|${["Tru", "Hub"].join("")}(?! is now The Hub\\b))(?!\\w)`;
  brandPatterns = {
    rename: new RegExp(
      [
        `(?<product>${product})`,
        `(?<connect>${connect})`,
        `${siteUrl}(?:/install\\.(?<install>sh|ps1)|(?<download>/download(?![\\w-]))|/docs/(?<doc>[\\w-]+)|(?<terms>/terms-of-service(?:#[\\w-]*)?)|(?<home>(?![/\\w:?#@])))`,
      ].join("|"),
      "g",
    ),
    leak: new RegExp([product, connect, `${siteUrl}[^\\s"'\`)<>\\\\]*`, formerName].join("|"), "g"),
    // t3.json is shared with upstream on purpose, and its JSON Schema $id names upstream's copy.
    allowedLeaks: new Set([`https://${["t3", "codes"].join(".")}/schema/t3.json`]),
  };
  return brandPatterns;
}

function brandReplacement(groups: Record<string, string | undefined>): string {
  if (groups.product !== undefined) return INSTALL_IDENTITY.productName;
  if (groups.connect !== undefined) return INSTALL_IDENTITY.connectProductName;
  if (groups.install === "sh") return FORK_LINKS.installSh;
  if (groups.install === "ps1") return FORK_LINKS.installPs1;
  if (groups.download !== undefined) return FORK_LINKS.download;
  if (groups.doc !== undefined)
    return `${FORK_LINKS.repository}/blob/main/docs/user/${groups.doc}.md`;
  if (groups.terms !== undefined) return FORK_LINKS.license;
  return FORK_LINKS.repository;
}

export interface BrandEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * Where `brandText` would rename upstream's product names or point its site links at this fork,
 * so a build transform can rewrite them and still emit an exact source map.
 */
export function brandEdits(text: string): BrandEdit[] {
  const { rename } = patterns();
  const edits: BrandEdit[] = [];
  let offset = 0;
  for (const segment of text.split(FORK_ATTRIBUTION)) {
    for (const found of segment.matchAll(rename)) {
      const start = offset + found.index;
      edits.push({
        start,
        end: start + found[0].length,
        text: brandReplacement(found.groups ?? {}),
      });
    }
    offset += segment.length + FORK_ATTRIBUTION.length;
  }
  return edits;
}

/**
 * Upstream's copy names T3 Code and links to its site; builds and the desktop's message resolver
 * swap in this fork's names and links.
 */
export function brandText(text: string): string {
  let branded = "";
  let last = 0;
  for (const edit of brandEdits(text)) {
    branded += text.slice(last, edit.start) + edit.text;
    last = edit.end;
  }
  return last === 0 ? text : branded + text.slice(last);
}

export interface UpstreamBrandLeak {
  readonly match: string;
  readonly index: number;
}

/** Upstream names and site links, and this fork's former name, left in shipped text. */
export function findUpstreamBrandLeaks(text: string): UpstreamBrandLeak[] {
  const { leak, allowedLeaks } = patterns();
  const leaks: UpstreamBrandLeak[] = [];
  let offset = 0;
  for (const segment of text.split(FORK_ATTRIBUTION)) {
    for (const found of segment.matchAll(leak)) {
      if (!allowedLeaks.has(found[0])) {
        leaks.push({ match: found[0], index: offset + found.index });
      }
    }
    offset += segment.length + FORK_ATTRIBUTION.length;
  }
  return leaks;
}
