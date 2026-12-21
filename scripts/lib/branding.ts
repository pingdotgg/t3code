// oxlint-disable effecttsgo/node-builtin-import -- Branding scripts are plain file passes run before and after upstream merges.
import * as NodeChildProcess from "node:child_process";

/**
 * Cue's thin branding: user-visible copy says Cue, internal
 * names stay upstream's. `scripts/apply-branding.ts` rewrites the copy and
 * `scripts/check-branding.ts` fails when a merge brings T3 copy back.
 * See docs/branding.md.
 */

export interface CopyRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

/**
 * Upstream's `t3 up` (remote access setup) is `remote` here; the command name
 * itself is set by hand in apps/server/src/cli/up.ts and pinned in the registry.
 */
const REMOTE_COMMAND_RULE: CopyRule = { pattern: /\bt3 up\b/g, replacement: "t3 remote" };

const CLI_SUBCOMMANDS =
  "help|serve|start|app|pair|auth|environment|browser|project|thread|remote|status|service|update|uninstall|theme|cutover-v1|tasks|trace|doctor|policy|triage|connect";

/**
 * The `t3` command is `cue` here, the launcher the desktop app installs. Rewritten where it
 * names a subcommand, `--help` or a path, which leaves `npx t3` (upstream's npm package),
 * the `t3` MCP server (`mcp add t3 --url`) and `t3` as an identifier alone.
 */
const CLI_COMMAND_RULE: CopyRule = {
  pattern: new RegExp(
    `(?<![\\w./@$-]|npx |bunx |dlx )t3(?= (?:${CLI_SUBCOMMANDS})\\b| --help\\b| \\./)`,
    "g",
  ),
  replacement: "cue",
};

/**
 * The CLI's own prose names the program too ("Remove t3 from this machine"). Quoted `"t3"`,
 * `t3@channel`, paths, `t3.exe` and object keys are upstream's identifiers and stay.
 */
const CLI_PROSE_RULE: CopyRule = {
  pattern: /(?<![\w./@$'"-]|-g |npx |bunx |dlx )t3(?![\w.@/:'"`-])/g,
  replacement: "cue",
};

/** T3 standing alone for the app in the CLI's prose ("Start T3", "your T3 account"); T3 Chat is another product. */
const CLI_PRODUCT_RULE: CopyRule = {
  pattern: /(?<![\w./@$'"`-])T3(?=[\s,;:!?]|'s\b|\.(?!\w))(?! Chat\b)/g,
  replacement: "Cue",
};

/**
 * Help names the documented `CUE_*` alias of a variable the user sets
 * (`applyCueEnvAliases`). service.env keeps the `T3CODE_*` names it stores.
 */
const CLI_ENV_ALIAS_RULE: CopyRule = {
  pattern: /\b(equivalent to|set) T3CODE_(?=[A-Z])/g,
  replacement: "$1 CUE_",
};

const isCliFile = (path: string): boolean =>
  path.startsWith("apps/server/src/cli/") && !path.endsWith(".test.ts");

export const COPY_RULES: ReadonlyArray<CopyRule> = [
  REMOTE_COMMAND_RULE,
  CLI_COMMAND_RULE,
  { pattern: /\bT3 Code\b/g, replacement: "Cue" },
  { pattern: /\ba T3 thread\b/g, replacement: "a Cue thread" },
  {
    pattern: /\bT3 (thread|threads|server|home|process|system footprint)\b/g,
    replacement: "Cue $1",
  },
  { pattern: /\bT3 Server\b/g, replacement: "Cue server" },
  { pattern: /\bT3 Connect\b/g, replacement: "Cue Connect" },
  // URL-encoded, as in links that prefill the name in another app.
  { pattern: /\bT3%20Code\b/g, replacement: "Cue" },
  // After the phrase rules, which can leave "a Cue home".
  { pattern: /\b(a|A) Up\.computer\b/g, replacement: "$1n Cue" },
  // The HTML render tools and the device hosts' errors, which agents read and repeat to the user.
  {
    pattern:
      /\bT3('s (?:headless browser|browser|home directory)| (?:is (?:still )?installing|could not (?:install|read)|fits the frame|injects its)\b)/g,
    replacement: "Cue$1",
  },
  // Markdown links to the site. Other t3.codes URLs are upstream's schemas,
  // install scripts and test data.
  { pattern: /\]\(https:\/\/t3\.codes\)/g, replacement: "](https://heyparley.app)" },
];

const COPY_ROOTS = [
  "docs/user/",
  "apps/web/src/",
  "apps/web/index.html",
  "apps/desktop/src/",
  "apps/desktop/scripts/",
  "apps/server/src/",
  "packages/",
  // Push notification and Live Activity text from the Connect relay. The rest
  // of infra/relay runs as upstream ships it.
  "infra/relay/src/agentActivity/",
] as const;

const COPY_EXTENSIONS = /\.(ts|tsx|mjs|cjs|js|html|md)$/;

/** The web app's UI translations (gt-react catalogs), in every language. */
const TRANSLATION_FILE = /^apps\/web\/src\/i18n\/translations\/[\w-]+\.json$/;

/**
 * User docs, on top of the copy rules: the home directory, the hosted app, the
 * `cue` command the desktop app installs, and T3 standing alone for the app.
 * Upstream's install scripts, package managers and release links need a manual
 * edit; check-branding does not catch those.
 */
const DOC_RULES: ReadonlyArray<CopyRule> = [
  REMOTE_COMMAND_RULE,
  {
    // T3 Chat is another product; its account link stays hidden in ours.
    pattern: /\bT3(?! Code\b| Connect\b| Chat\b)(?='s\b|-owned\b|-managed\b|\s|$)/g,
    replacement: "Cue",
  },
  { pattern: /~\/\.t3(?=[/\s`)]|$)/g, replacement: "~/.cue" },
  { pattern: /\bapp\.t3\.codes\b/g, replacement: "cue.heyparley.app" },
  { pattern: /`t3(?=[ `])/g, replacement: "`cue" },
  { pattern: /\$\(t3 /g, replacement: "$(cue " },
  { pattern: /\bnpx t3(?= )/g, replacement: "cue" },
  { pattern: /\*\*t3 command\*\*/g, replacement: "**cue command**" },
  // Commands at the start of a line, in code blocks.
  { pattern: /^(\s*(?:sudo )?)t3(?=\s|$)/g, replacement: "$1cue" },
];

const isDocFile = (path: string): boolean => path.endsWith(".md");

/**
 * Files whose T3 text is not ours to rebrand: the relay contract follows
 * upstream's relay, which Cue runs as is.
 */
const COPY_EXCLUDED = [
  /^packages\/contracts\/src\/relay\.ts$/,
  /^apps\/web\/src\/components\/settings\/CueConnectSettings\.tsx$/,
  /^apps\/web\/src\/components\/onboarding\/CueIntroSplashDialog\.tsx$/,
  /\/fixtures\//,
  /\/node_modules\//,
] as const;

export function isCopyFile(path: string): boolean {
  if (TRANSLATION_FILE.test(path)) return true;
  return (
    COPY_ROOTS.some((root) => path === root || path.startsWith(root)) &&
    COPY_EXTENSIONS.test(path) &&
    !COPY_EXCLUDED.some((pattern) => pattern.test(path))
  );
}

// Comments describe upstream code and stay as upstream wrote them, which also
// keeps them out of merge conflicts.
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;

/** Lines that carry protocol identity rather than copy. */
const KEEP_LINES: ReadonlyArray<{ readonly path: RegExp; readonly line: RegExp }> = [
  // Codex app-server `clientInfo`; the Codex replay fixtures pin it.
  {
    path: /^apps\/server\/src\/provider\/CodexProvider\.ts$/,
    line: /^const CODEX_CLIENT_NAME = "T3 Code";$/,
  },
  {
    path: /^apps\/server\/src\/orchestration-v2\/Adapters\/CodexAdapterV2\.test\.ts$/,
    line: /clientInfo: \{ name: "T3 Code"|userAgent: "T3 Code\//,
  },
  // `codex exec` sends the same name as its originator.
  {
    path: /^apps\/server\/src\/textGeneration\/CodexTextGeneration\.test\.ts$/,
    line: /requireOriginator: "T3 Code"/,
  },
  // Muse MSP `initialize` clientInfo, which the Muse replay fixtures pin, and
  // the replay helper that renames upstream's product in those fixtures.
  {
    path: /^packages\/provider-muse\/src\/server\/sdk\.ts$/,
    line: /clientInfo: \{ name: "t3_code", title: "T3 Code"/,
  },
  {
    path: /^apps\/server\/src\/orchestration-v2\/testkit\/ReplayRuntimeInstructions\.ts$/,
    line: /replaceAll\("T3 Code", CUE_PRODUCT_NAME\)/,
  },
  // Output of the ACP mock agent (apps/server/scripts), which is test data.
  {
    path: /^apps\/server\/src\/orchestration-v2\/Adapters\/AcpAdapterV2\.test\.ts$/,
    line: /snippet: "T3 Code page"/,
  },
  // Suite titles of upstream's `t3 up` tests; renaming them reflows the whole suite.
  {
    path: /^apps\/server\/src\/cli\/up(\.connect)?\.test\.ts$/,
    line: /^it\.layer\(.*\("t3 up", |^  "t3 up with /,
  },
  // A WSL distro has no `cue` launcher; the hint names upstream's npm `t3` there.
  { path: /^apps\/desktop\/src\/wsl\/DesktopWslBackend\.ts$/, line: /npx t3@latest/ },
  // Comments in the shell script the SSH tunnel runs on the remote host.
  { path: /^packages\/ssh\/src\/tunnel\.ts$/, line: /^#/ },
  // The upstream recording's sender note, which the replay test rewrites to ours.
  {
    path: /^apps\/server\/src\/mcp\/OrchestratorMcpToolkit\.integration\.test\.ts$/,
    line: /^\s*"\[T3 Code: the agent in T3 thread ",$/,
  },
  // What the remote host's own `t3` binary prints in the tunnel tests; it is upstream's command there.
  { path: /^packages\/ssh\/src\/tunnel\.test\.ts$/, line: /"host t3 serve\\n"/ },
  // Its headings are the anchors clients link to (T3_CONNECT_TROUBLESHOOTING_SECTIONS in
  // packages/contracts/src/environmentHttp.ts), so they keep upstream's wording.
  { path: /^docs\/user\/t3-connect-troubleshooting\.md$/, line: /^#{2,3} / },
  {
    path: /^packages\/shared\/src\/t3McpToolPresentation\.test\.ts$/,
    line: /^\s*"T3 Code( delegate_task)? ?",$/,
  },
  // The normalized form of the test's "  T3   Code " vocabulary hint, not copy.
  {
    path: /^packages\/shared\/src\/speech\.test\.ts$/,
    line: /^\s*\{ term: "T3 Code", aliases: \[\] \},$/,
  },
  // Intentional factual attribution and mobile-compatibility notices in Cue's onboarding and Connect settings.
  {
    path: /^apps\/web\/src\/i18n\/translations\/[\w-]+\.json$/,
    line: /"(?:2eafbbf487ae158e|9fefa082cf81849c|d6501d31e206e7ef|5205848c5446009e|920abf0ff7b3f494)"|T3 Code|T3 Tools/,
  },
];

export function rebrandLine(line: string, path = ""): string {
  if (KEEP_LINES.some((keep) => keep.path.test(path) && keep.line.test(line))) return line;
  if (isDocFile(path)) {
    return [...DOC_RULES, ...COPY_RULES].reduce(
      (text, rule) => text.replace(rule.pattern, rule.replacement),
      line,
    );
  }
  if (COMMENT_LINE.test(line)) return line;
  return [
    ...COPY_RULES,
    ...(isCliFile(path) ? [CLI_PROSE_RULE, CLI_PRODUCT_RULE, CLI_ENV_ALIAS_RULE] : []),
  ].reduce((text, rule) => text.replace(rule.pattern, rule.replacement), line);
}

export function rebrandText(text: string, path = ""): string {
  return text
    .split("\n")
    .map((line) => rebrandLine(line, path))
    .join("\n");
}

export function listTrackedFiles(repoRoot: string): ReadonlyArray<string> {
  return NodeChildProcess.execFileSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((path) => path.length > 0);
}

/**
 * Every place that sets the Cue identity, with the text that must be
 * there and the upstream text that must not come back. docs/branding.md
 * explains each entry; `scripts/check-branding.ts` enforces them.
 */
export interface BrandingRegistryEntry {
  readonly path: string;
  readonly requires?: ReadonlyArray<string>;
  readonly forbids?: ReadonlyArray<string>;
}

export const BRANDING_REGISTRY: ReadonlyArray<BrandingRegistryEntry> = [
  // Identity values, all from V1.
  {
    path: "packages/shared/src/cueIdentity.ts",
    requires: [
      'CUE_PRODUCT_NAME = "Cue"',
      'CUE_APP_ID = "app.cue.desktop"',
      'CUE_DESKTOP_PRODUCT_NAME = "Cue"',
      'CUE_NIGHTLY_DESKTOP_PRODUCT_NAME = "Cue (Nightly)"',
      'CUE_USER_DATA_DIR_NAME = "Cue"',
      'CUE_DEVELOPMENT_USER_DATA_DIR_NAME = "Cue (Dev)"',
      'CUE_PROTOCOL_SCHEME = "cue"',
      'CUE_DEVELOPMENT_PROTOCOL_SCHEME = "cue-dev"',
      'CUE_EXECUTABLE_NAME = "cue"',
      'CUE_HOME_DIRECTORY_NAME = ".cue"',
      'CUE_UPDATE_REPOSITORY = "ImLukeF/cue"',
      'CUE_SITE_URL = "https://github.com/ImLukeF/cue"',
      'CUE_HOSTED_APP_URL = "https://cue.heyparley.app"',
      'CUE_LOCAL_TEST_APP_NAME = "Cue Local Test"',
      'CUE_LOCAL_TEST_APP_ID = "app.cue.desktop.localtest"',
      'CUE_LOCAL_TEST_HOME_DIRECTORY_NAME = ".cue-local-test"',
      'CUE_DEMO_APP_ID = "app.cue.desktop.demo"',
      'CUE_DEMO_HOME_DIRECTORY_NAME = ".cue-demo"',
    ],
  },
  { path: "apps/desktop/package.json", requires: ['"productName": "Cue"'] },
  {
    path: "apps/desktop/src/app/DesktopEnvironment.ts",
    requires: ["APP_BASE_NAME = CUE_PRODUCT_NAME", "CUE_APP_ID"],
    // Cue stays Alpha (upstream moved to Beta in 81493efb71).
    forbids: ['"com.t3tools.t3code', '"T3 Code"', '"Nightly" : "Beta"'],
  },
  {
    path: "apps/desktop/src/app/DesktopEarlyElectronStartup.ts",
    requires: ["CUE_APP_ID"],
    forbids: ["com.t3tools.T3Code", '"t3code"'],
  },
  {
    path: "apps/desktop/src/app/DesktopStatePaths.ts",
    requires: ["CUE_HOME_DIRECTORY_NAME"],
    forbids: ['".t3"'],
  },
  {
    path: "apps/desktop/src/app/DesktopUserData.ts",
    requires: ["CUE_USER_DATA_DIR_NAME", "CUE_DEVELOPMENT_USER_DATA_DIR_NAME"],
    forbids: ['"t3code-v2"', '"t3code-dev"', '"T3 Code (Alpha)"'],
  },
  {
    path: "apps/desktop/src/app/CueStartupEnvironment.ts",
    requires: ["applyCueEnvAliases(env)", "resolveCueLocalBuildIdentity"],
  },
  {
    path: "apps/desktop/src/main.ts",
    requires: ['import "./app/CueStartupEnvironmentEffect.ts";'],
  },
  {
    path: "apps/desktop/src/electron/ElectronProtocol.ts",
    requires: ["CUE_PROTOCOL_SCHEME", "CUE_DEVELOPMENT_PROTOCOL_SCHEME"],
    forbids: ['"t3code"', '"t3code-dev"'],
  },
  {
    path: "apps/desktop/src/app/DesktopAssets.ts",
    requires: ['"cue-windows.ico"', '"cue-blueprint-windows.ico"'],
    forbids: ['"t3-black-windows.ico"'],
  },
  {
    path: "apps/desktop/scripts/electron-launcher.mjs",
    requires: ['"app.cue.desktop"', '["cue"]'],
    forbids: ["com.t3tools", '["t3code"]', '"black-macos-1024.png"'],
  },
  {
    path: "scripts/build-desktop-artifact.ts",
    requires: [
      "DESKTOP_APP_ID = CUE_APP_ID",
      "resolveDesktopAppId(version)",
      '"Cue-${version}-${arch}.${ext}"',
      "name: CUE_EXECUTABLE_NAME",
      "executableName: CUE_EXECUTABLE_NAME",
      "protocols: resolveDesktopProtocols(version)",
      "hasMacPasskeySigningConfiguration(releaseEnv)",
      "applyCueEnvAliases(process.env)",
    ],
    forbids: ['"com.t3tools.t3code"', '"T3-Code-', 'schemes: ["t3code"', '"T3 Tools"'],
  },
  {
    path: "scripts/lib/brand-assets.ts",
    requires: ["assets/prod/cue-macos-1024.png", "assets/dev/cue-blueprint-"],
    forbids: ['"assets/prod/black-', '"assets/prod/t3-black-', '"assets/nightly/nightly-'],
  },
  {
    path: "scripts/resolve-nightly-release.ts",
    requires: ["${CUE_PRODUCT_NAME} ${CHANNEL_RELEASE_LABELS[channel]}"],
    forbids: ["`T3 Code ${"],
  },
  {
    path: "scripts/resolve-previous-release-tag.ts",
    requires: ["(core-)?v", 'namespace: corePrefix ? "core" : "official"'],
  },
  { path: "scripts/dev-runner.ts", requires: ["CUE_HOME_DIRECTORY_NAME"] },
  // Schemes, home, hosted URL and branch names shared by server and clients.
  {
    path: "apps/server/src/httpCors.ts",
    requires: ["CUE_PROTOCOL_SCHEME", "CUE_DEVELOPMENT_PROTOCOL_SCHEME"],
    forbids: ['"t3code://app"', '"t3code-dev://app"'],
  },
  {
    path: "apps/server/src/os-jank.ts",
    requires: ["CUE_HOME_DIRECTORY_NAME"],
    forbids: ['homedir(), ".t3")'],
  },
  {
    path: "packages/shared/src/devHome.ts",
    requires: ["CUE_HOME_DIRECTORY_NAME"],
    forbids: ['worktreePath, ".t3")'],
  },
  {
    path: "packages/shared/src/codexAuthHandoff.ts",
    requires: ["CUE_PROTOCOL_SCHEME"],
    forbids: ['"t3code:"', '"t3code-dev"'],
  },
  {
    path: "packages/shared/src/providerAuthReturnUrl.ts",
    requires: ["CUE_PROTOCOL_SCHEME"],
    forbids: ['"t3code:"', '"https://app.t3.codes"'],
  },
  {
    path: "packages/shared/src/connectAuth.ts",
    requires: ["DEFAULT_HOSTED_APP_URL = CUE_HOSTED_APP_URL"],
  },
  {
    path: "packages/shared/src/cliRelease.ts",
    requires: ["CLI_RELEASE_REPOSITORY = CUE_UPDATE_REPOSITORY"],
  },
  { path: "packages/shared/src/git.ts", requires: ['WORKTREE_BRANCH_PREFIX = "cue"'] },
  {
    path: "packages/contracts/src/settings.ts",
    requires: [
      'branchNamePrefix: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed("cue")))',
    ],
  },
  // CUE_* environment aliases at the entry points.
  { path: "apps/server/src/bin.ts", requires: ["applyCueEnvAliases(process.env)"] },
  // The CLI's own name, which help and usage lines print; the desktop app installs it as `cue`.
  {
    path: "apps/server/src/binCli.ts",
    requires: [
      "applyCueEnvAliases(process.env)",
      'Command.make("cue", { ...sharedServerCommandFlags })',
    ],
    forbids: ['Command.make("t3", {', 'commandPath: ["t3"'],
  },
  {
    path: "apps/server/src/cli/invocation.ts",
    requires: ['resolveCommandPath("cue")'],
    forbids: ['resolveCommandPath("t3")'],
  },
  {
    path: "apps/server/src/cli/up.ts",
    requires: ['Command.make("remote", {', 'command("remote")'],
    forbids: ['Command.make("up", {', 'command("up")'],
  },
  { path: "scripts/lib/public-config.ts", requires: ["applyCueEnvAliases("] },
  // Links that send users to a repository: stars, issues and help must reach ours.
  {
    path: "packages/client-runtime/src/githubStarPrompt.ts",
    requires: ['GITHUB_STAR_PROMPT_REPOSITORY = "ImLukeF/cue"'],
    forbids: ["pingdotgg/t3code"],
  },
  {
    path: "apps/web/src/lib/bootError.ts",
    requires: [
      "https://github.com/ImLukeF/cue/issues/new",
      'DOWNLOAD_URL = "https://github.com/ImLukeF/cue/releases"',
      'FALLBACK_TRIAGE_COMMAND = "cue triage"',
    ],
    forbids: ["pingdotgg/t3code", "t3.codes", "npx t3"],
  },
  {
    path: "apps/web/src/hooks/useStartTriage.ts",
    requires: ['TRIAGE_CLI_COMMAND = "cue triage"'],
  },
  {
    path: "docs/user/t3-connect-troubleshooting.md",
    requires: ["https://github.com/ImLukeF/cue/issues"],
    forbids: ["pingdotgg/t3code"],
  },
  { path: "apps/server/src/policy/policyTemplates.ts", forbids: ["app.t3.codes"] },
  // Triage clones, searches and files issues in our repository at our release tags.
  {
    path: "apps/server/src/triage/TriageService.ts",
    requires: ['"https://github.com/ImLukeF/cue"', "`core-v${version}`"],
    forbids: ["app.t3.codes", "pingdotgg/t3code"],
  },
  ...["apps/server/src/triage/triagePrompt.ts", ".github/triage/PLAYBOOK.md"].map((path) => ({
    path,
    requires: [
      "https://raw.githubusercontent.com/ImLukeF/cue/main/.github/triage/PLAYBOOK.md",
      "core-v",
      "repos/ImLukeF/cue --jq .node_id",
      "https://github.com/ImLukeF/cue/issues/new?template=via-triage.yml",
    ],
    forbids: ["pingdotgg/t3code", "app.t3.codes", "npx t3"],
  })),
  {
    path: ".github/ISSUE_TEMPLATE/via-triage.yml",
    requires: ["cue triage"],
    forbids: ["t3 triage"],
  },
  {
    path: "apps/server/src/cloud/servicePreflight.ts",
    requires: ["update the Cue desktop app", "cue service install"],
    forbids: ["t3.codes/install.sh", "~/.local/bin/t3"],
  },
  {
    path: "packages/contracts/src/environmentHttp.ts",
    requires: ["https://github.com/ImLukeF/cue/blob/main/docs/user/t3-connect-troubleshooting.md"],
    forbids: ["github.com/pingdotgg/t3code"],
  },
  // Web shell.
  {
    path: "apps/web/src/branding.ts",
    requires: ["CUE_PRODUCT_NAME"],
    forbids: ['"Dev" : "Beta"'],
  },
  { path: "apps/web/index.html", requires: ["<title>Cue</title>"] },
  { path: "apps/web/public/manifest.webmanifest", requires: ['"name": "Cue"'] },
  {
    path: "apps/web/src/components/T3Wordmark.tsx",
    requires: ['href="/apple-touch-icon.png"'],
  },
  { path: "apps/web/src/components/sidebar/SidebarChrome.tsx", requires: ["{APP_BASE_NAME}"] },
  { path: "apps/web/src/components/onboarding/WelcomePage.tsx", requires: ["{APP_BASE_NAME}"] },
  {
    path: "apps/web/src/components/desktopUpdate.logic.ts",
    requires: ["CUE_UPDATE_REPOSITORY", '"core-v"'],
    forbids: ["pingdotgg/t3code"],
  },
  // Packaging artwork and copy outside the codemod's scope.
  { path: "apps/desktop/resources/dmg/dmg-background-latest.svg", forbids: ["T3 Code"] },
  { path: "apps/desktop/resources/dmg/dmg-background-nightly.svg", forbids: ["T3 Code"] },
  { path: ".gitignore", requires: [".cue"] },
  { path: ".env.example", forbids: ["relay.t3.codes", "T3CODE_CLERK_PUBLISHABLE_KEY=pk_"] },
  {
    path: "apps/mobile-nitro/src/cloud/config.ts",
    requires: ['"https://connect.heyparley.app"'],
    forbids: ["relay.t3.codes", "Y2xlcmsudDMuY29kZXMk"],
  },
  { path: "apps/web/vercel.ts", requires: ['"cue.heyparley.app"'], forbids: ["t3.codes"] },
  {
    path: "apps/web/wrangler.jsonc",
    requires: ['"cue.heyparley.app"', '"single-page-application"'],
  },
  // Prompt links open the Cue desktop app and the hosted app at cue.heyparley.app.
  {
    path: "packages/shared/src/promptLinks.ts",
    requires: ["CUE_PROTOCOL_SCHEME", "CUE_HOSTED_APP_URL"],
    forbids: ["/^t3code", 'scheme = "t3code"', "DEFAULT_HOSTED_APP_URL"],
  },
  {
    path: "apps/web/src/components/promptLinks/HostedPromptLinkLanding.tsx",
    forbids: ["t3.codes"],
  },
  // Connect workflow.
  {
    path: ".github/workflows/deploy-relay.yml",
    requires: ["vars.RELAY_DOMAIN != ''", "name: Deploy Cue Connect relay"],
    forbids: ["runs-on: blacksmith-"],
  },
];
