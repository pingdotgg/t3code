// Puts the fork's names where upstream's tests name a default the fork's source names otherwise (FORK.md), as a test file
// is loaded: file by file, name by name, nothing else. A Vite plugin in the configs tests run under, never in a build;
// fork/test-names.test.ts fails a rule that no longer meets its file.

import { DISPLAY_NAME, PRODUCT } from "./ids.ts";

type Rule = readonly [from: string | RegExp, to: string];

const HOME: ReadonlyArray<Rule> = [[/(?<=["'`/])\.t3(?=["'`/])/g, ".invincible-app"]];
const PROFILE: ReadonlyArray<Rule> = [
  ["t3code-v2", "invincible-app"],
  [/(?<=\/)t3code-dev(?=["'`/])/g, "invincible-app-dev"],
];
const PARTITIONS: ReadonlyArray<Rule> = [
  ["persist:t3code-preview-", "persist:invapp-preview-"],
  ["t3code-preview-ephemeral-", "invapp-preview-ephemeral-"],
];
/**
 * The desktop app's name, where it is the current one's: not "T3 Code (Alpha)" or "(Dev)", the names of old profiles. The
 * name Electron is given, which its Keychain item is named after, is PRODUCT; the one windows, menus and About show,
 * its stage in brackets, is DISPLAY_NAME.
 */
const DESKTOP_NAME: ReadonlyArray<Rule> = [
  [/T3 Code(?= \$\{stage\}|[ ](?:Beta|Nightly|Dev)["'`])/g, PRODUCT],
];
const DESKTOP_SHOWN_NAME: ReadonlyArray<Rule> = [
  [/T3 Code(?= \(\$\{stage\}\)| \((?:Beta|Nightly)\))/g, DISPLAY_NAME],
];
const COMMAND: ReadonlyArray<Rule> = [
  [/(?<=["'`/])t3(?=["'`]|\.cmd\b|\.exe\b)/g, "invapp"],
  ["]t3\\.cmd$/", "]invapp\\.cmd$/"],
];
const COOKIES: ReadonlyArray<Rule> = [
  ["t3_dev_session", "invapp_dev_session"],
  ["t3_session", "invapp_session"],
];
/** The dev runner's ports, and what it reckons from them (a base and an offset of 834). */
const DEV_PORTS: ReadonlyArray<Rule> = [
  [/\b13_?773\b/g, "17480"],
  [/\b13774\b/g, "17481"],
  [/\b14_607\b/g, "18_314"],
];
/** The dev runner's own home is the user's (~/.invincible-app); a worktree's dev home (`<worktree>/.t3`) is upstream's. */
const DEV_HOME: ReadonlyArray<Rule> = [
  ['path.join(home, ".t3"', 'path.join(home, ".invincible-app"'],
  ['"/home/user/.t3"', '"/home/user/.invincible-app"'],
  ['homeFor("~/.t3")', 'homeFor("~/.invincible-app")'],
  ['homeFor("/home/dev/.t3/")', 'homeFor("/home/dev/.invincible-app/")'],
];
const SERVER_PORT: ReadonlyArray<Rule> = [[/\b3773\b/g, "7480"]];
const UNIT: ReadonlyArray<Rule> = [
  [/com\.t3tools\.t3code(?=\.service\b)/g, "sh.invincible.desk"],
  [/(?<![\w-])t3code(?=(?:-task)?\.(?:service|xml)\b)/g, "invincible-app"],
];
const SOCKET: ReadonlyArray<Rule> = [
  [/(?<=[/\\])t3code-(?=\d|\$\{)/g, "invapp-"],
  ["t3code-app-", "invapp-desk-"],
];
const POLICY: ReadonlyArray<Rule> = [
  ["/etc/t3code/policy.json", "/etc/invincible-app/policy.json"],
  ["Application Support/T3Code/policy.json", "Application Support/InvincibleApp/policy.json"],
  ["Program Files\\\\T3Code\\\\policy.json", "Program Files\\\\InvincibleApp\\\\policy.json"],
  ["Managed Preferences/com.t3tools.t3code.plist", "Managed Preferences/sh.invincible.desk.plist"],
  ["Policies\\\\T3Tools\\\\T3Code", "Policies\\\\Invincible\\\\App"],
];
const BRANCHES: ReadonlyArray<Rule> = [[/(?<=["'`^/(])t3(?=\/|\\\/)/g, "inv"]];
/** The palette's search of a thread's branch, by the prefix and its flat form (`t3-<hex>`). */
const PALETTE: ReadonlyArray<Rule> = [
  [/(?<=["'`])t3(?=[/-])/g, "inv"],
  ['Search("t3", flat', 'Search("inv", flat'],
  ['Search("t3 connect", flat', 'Search("inv connect", flat'],
  ['"connect t3-abcd', '"connect inv-abcd'],
];

/**
 * Agents' update checks are off until the user turns them on (`FORK_PROVIDER_UPDATE_CHECKS`): the default itself, and
 * tests of what the checks do, which get the user's switch turned on where they relied on upstream's default.
 */
const UPDATE_CHECKS: ReadonlyArray<Rule> = [
  [
    "expect(compact.settings.enableProviderUpdateChecks).toBe(true);",
    "expect(compact.settings.enableProviderUpdateChecks).toBe(false);",
  ],
  [
    "ServerSettings.layerTest(input.settings ?? {})",
    "ServerSettings.layerTest(input.settings ?? { enableProviderUpdateChecks: true })",
  ],
  [
    "Layer.provideMerge(ServerSettings.layerTest()),",
    "Layer.provideMerge(ServerSettings.layerTest({ enableProviderUpdateChecks: true })),",
  ],
  [
    "Settings.ServerSettingsService.layerTest(),",
    "Settings.ServerSettingsService.layerTest({ enableProviderUpdateChecks: true }),",
  ],
];

/** A chat's link draws the globe, not Google's icon of its host (`FORK_LINK_FAVICONS`): no image, before or after. */
const LINK_FAVICONS: ReadonlyArray<Rule> = [
  [
    /(\.toEqual\(\[\s*)"https:\/\/www\.google\.com\/s2\/favicons\?domain=example\.com&sz=32",(\s*\]\))/g,
    "$1$2",
  ],
  [
    'await rerender(markdown("https://example.com"));\n    expect(container.querySelectorAll("img")).toHaveLength(1);',
    'await rerender(markdown("https://example.com"));\n    expect(container.querySelectorAll("img")).toHaveLength(0);',
  ],
];

/** The names, by what decides them in the source. */
export const GROUPS = {
  HOME,
  PROFILE,
  PARTITIONS,
  DESKTOP_NAME,
  DESKTOP_SHOWN_NAME,
  COMMAND,
  COOKIES,
  DEV_PORTS,
  SERVER_PORT,
  UNIT,
  SOCKET,
  POLICY,
  BRANCHES,
  PALETTE,
  DEV_HOME,
  UPDATE_CHECKS,
  LINK_FAVICONS,
};

/** Each test file, and the names in it that are the fork's in the source (the groups below). */
export const NAMES: Readonly<Record<string, ReadonlyArray<keyof typeof GROUPS>>> = {
  "apps/desktop/src/app/DesktopAppIdentity.test.ts": [
    "PROFILE",
    "DESKTOP_NAME",
    "DESKTOP_SHOWN_NAME",
  ],
  "apps/desktop/src/app/DesktopClerk.test.ts": ["PROFILE"],
  "apps/desktop/src/app/DesktopCliCommand.test.ts": ["HOME", "COMMAND"],
  "apps/desktop/src/app/DesktopEnvironment.test.ts": ["HOME"],
  "apps/desktop/src/app/DesktopLinuxUrlHandler.test.ts": ["DESKTOP_SHOWN_NAME"],
  "apps/desktop/src/app/DesktopPreReadyPlatform.test.ts": ["DESKTOP_SHOWN_NAME"],
  "apps/desktop/src/app/DesktopUserData.test.ts": ["PROFILE"],
  "apps/desktop/src/preview/BrowserSession.test.ts": ["PARTITIONS"],
  "apps/desktop/src/window/DesktopWindow.test.ts": ["PARTITIONS"],
  "apps/desktop/src/wsl/DesktopWslEnvironment.test.ts": ["HOME"],
  "packages/shared/src/desktopAppControl.test.ts": ["SOCKET"],
  "packages/shared/src/paletteSearch.test.ts": ["PALETTE"],
  "scripts/dev-runner.test.ts": ["DEV_HOME", "DEV_PORTS"],
  "apps/server/src/auth/EnvironmentAuth.test.ts": ["COOKIES"],
  "apps/server/src/auth/EnvironmentAuthPolicy.test.ts": ["COOKIES"],
  "apps/server/src/auth/http.test.ts": ["COOKIES"],
  "apps/server/src/auth/utils.test.ts": ["COOKIES"],
  "apps/server/src/cli/app.test.ts": ["HOME"],
  "apps/server/src/cli/config.test.ts": ["SERVER_PORT"],
  "apps/server/src/cloud/bootService.test.ts": ["HOME", "UNIT"],
  "apps/server/src/cloud/selfUpdate.test.ts": ["UNIT"],
  "apps/server/src/device/sshDeviceScript.test.ts": ["HOME"],
  "apps/server/src/policy/policyTemplates.test.ts": ["POLICY"],
  "apps/server/src/serverRuntimeState.test.ts": ["HOME", "UNIT"],
  "packages/contracts/src/server.test.ts": ["UPDATE_CHECKS"],
  "apps/server/src/provider/ModelManifest.test.ts": ["UPDATE_CHECKS"],
  "apps/server/src/provider/Drivers/AntigravityDriver.test.ts": ["UPDATE_CHECKS"],
  "apps/server/src/provider/Drivers/CodexDriver.test.ts": ["UPDATE_CHECKS"],
  "apps/server/src/provider/providerMaintenanceRunner.test.ts": ["UPDATE_CHECKS"],
  "apps/web/src/components/ChatMarkdown.browser.test.tsx": ["LINK_FAVICONS"],
};

/** Which of NAMES a file is, wherever the checkout lies, and its rules. */
function rulesFor(id: string): ReadonlyArray<Rule> | undefined {
  const file = id.split("?")[0]!.replaceAll("\\", "/");
  for (const [name, groups] of Object.entries(NAMES))
    if (file.endsWith(`/${name}`)) return groups.flatMap((group) => GROUPS[group]);
  return undefined;
}

export function testNames(text: string, rules: ReadonlyArray<Rule>): string {
  return rules.reduce(
    (out, [from, to]) =>
      typeof from === "string" ? out.replaceAll(from, to) : out.replace(from, to),
    text,
  );
}

export function testNamesPlugin() {
  return {
    name: "invincible:test-names",
    enforce: "pre" as const,
    // Tests only: a build never sees it.
    apply: "serve" as const,
    transform(code: string, id: string) {
      const rules = rulesFor(id);
      if (rules === undefined) return null;
      const out = testNames(code, rules);
      return out === code ? null : { code: out, map: null };
    },
  };
}
