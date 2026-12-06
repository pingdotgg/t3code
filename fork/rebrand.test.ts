// Run: node --test fork/rebrand.test.ts
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DESKTOP_ID, DISPLAY_NAME, HOME_DIRECTORY, PRODUCT, SCHEME, SERVER_PORT } from "./ids.ts";
import { isRebranded, rebrand, rebrandPlugin, renamed } from "./rebrand.ts";

/** The repository's own sources under apps/ and packages/: git's list, or, in a copy with no git (a build folder), a walk. */
function sources(root: string): ReadonlyArray<string> {
  try {
    return NodeChildProcess.execFileSync("git", ["-C", root, "ls-files", "apps", "packages"], {
      encoding: "utf8",
      maxBuffer: 64e6,
      stdio: ["ignore", "pipe", "ignore"],
    }).split("\n");
  } catch {
    const out: Array<string> = [];
    const walk = (dir: string) => {
      for (const entry of NodeFS.readdirSync(NodePath.join(root, dir), { withFileTypes: true })) {
        if (
          /^(?:node_modules|dist[\w-]*|\.[\w-]+|ios|android|build|release|test-out|gate-out)$/.test(
            entry.name,
          )
        )
          continue;
        const at = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(at);
        else if (entry.isFile()) out.push(at);
      }
    };
    walk("apps");
    walk("packages");
    return out;
  }
}

const CHANGED: ReadonlyArray<readonly [string, string]> = [
  ["T3 Code could not start", "Invincible could not start"],
  ["Use T3\n            Code on your phone", "Use Invincible on your phone"],
  ["Resume conversations as T3 threads.", "Resume conversations as Invincible threads."],
  ['"Updated\\nT3 thread metadata"', '"Updated\\nInvincible thread metadata"'],
  ["Run `t3 pair` on the host", "Run `invapp pair` on the host"],
  ["env.T3CODE_HOME", "env.INVAPP_HOME"],
  ["t3code://pair?x", "invapp://pair?x"],
  ['"t3code:themes:v1"', '"invapp:themes:v1"'],
  ["mcp__t3-code__t3_thread_read", "mcp__invincible__inv_thread_read"],
  ["https://ingest.t3.codes", "https://unset.invalid"],
  ["https://nightly.app.t3.codes/x", "https://unset.invalid/x"],
  ["https://t3.chat/settings", "https://unset.invalid/settings"],
  ["https://github.com/pingdotgg/t3code/issues", "https://unset.invalid/issues"],
  ['"com.t3tools.t3code.dev"', '"sh.invincible.desk.dev"'],
  ["name=T3%20Code&url", "name=Invincible&url"],
  // Never a name somebody else has or could take.
  ['const REPOSITORY = "pingdotgg/t3code";', 'const REPOSITORY = "unset.invalid/app";'],
  ['"sudo npx t3 browser setup"', '"sudo invapp browser setup"'],
  ["return `t3 ${input.subcommand}`;", "return `invapp ${input.subcommand}`;"],
  ["if (command !== `t3 ${subcommand}`)", "if (command !== `invapp ${subcommand}`)"],
  ['resolveCommandPath("t3")', 'resolveCommandPath("invapp")'],
  ['"npx t3 triage"', '"invapp triage"'],
  ["`npx t3@${version} pair`", "`invapp pair`"],
  ["npx t3@latest serve", "invapp serve"],
  ["use \\`npx t3@latest\\` if", "use \\`invapp\\` if"],
  ["Keep using npx t3.", "Keep using invapp."],
  [
    'gt("Pair another environment to this client.")',
    'gt("Run invapp pair on the server, then paste the link it prints, or type its address and code.")',
  ],
  [
    'msg("Invalid pairing token. Check the token and try again.")',
    'msg("That pairing code is wrong, already used or expired. Make a new one with invapp pair on the server.")',
  ],
  ['msg("Enter a pairing token to continue.")', 'msg("Enter a pairing code to continue.")'],
  ["<T>Pairing token</T>", "<T>Pairing code</T>"],
  ['title: gt("Could not add backend")', 'title: gt("Couldn\'t connect")'],
  ['title: gt("Backend added")', 'title: gt("Connected")'],
  ['gt("Add the backend at {origin}?", { origin })', 'gt("Connect to {origin}?", { origin })'],
  [
    'expect("Add the backend at https://vps.example.com?")',
    'expect("Connect to https://vps.example.com?")',
  ],
  ["<T>Add backend</T>", "<T>Connect</T>"],
  [
    'new Error("The guest page has no environment connection.")',
    'new Error("The guest page has no server connection.")',
  ],
  [
    "To reach it from your other devices, run `t3 up`, or re-run with --tailscale.",
    "To reach it from your other devices, re-run with --tailscale.",
  ],
  [
    "From elsewhere, re-run with --tailscale or use T3 Connect.",
    "From elsewhere, re-run with --tailscale.",
  ],
  [
    'gt("See your agents, import projects, and set up your phone.")',
    'gt("See your agents and import projects.")',
  ],
  [
    "`Claude could not authenticate. For subscription login, run \\`claude auth login\\` on this environment's machine${configuration}, then start a new thread. For API-key authentication, check this instance's configured credentials.`",
    "`Claude's sign-in was refused. Sign in again (claude auth login${configuration}) and send your message again, or start a new thread if that fails. With an API key, check this agent's settings.`",
  ],
  [
    '"Codex CLI is not authenticated. Run `codex login` and try again."',
    '"Codex isn\'t signed in. Sign in with codex login."',
  ],
  [
    'msg("Retrying provider ({progress})", { progress })',
    'msg("Trying again ({progress})", { progress })',
  ],
  [
    'msg("{attempt, plural, one {Provider error after {progress} retries} other {x}}")',
    'msg("{attempt, plural, one {Stopped after {progress} tries} other {x}}")',
  ],
  // An environment is a server, where it is read.
  ['gt("Add environment")', 'gt("Add server")'],
  ['msg("Environments")', 'msg("Servers")'],
  [
    'searchTerms: [msg("add pair backend host code environment")]',
    'searchTerms: [msg("linked environments add pair backend host code environment")]',
  ],
  ['gt("Could not remove backend")', 'gt("Could not remove server")'],
  ['gt("Run only the WSL backend.")', 'gt("Run only the WSL backend.")'],
  ['gt("Connect an environment to see usage.")', 'gt("Connect a server to see usage.")'],
  ["<T>Add an\n  environment</T>", "<T>Add a\n  server</T>"],
  [
    'gt("Connect an execution environment before configuring providers.")',
    'gt("Connect a server before configuring providers.")',
  ],
  [
    'gt("Update this provider on the environment\'s machine.")',
    'gt("Update this provider on the server.")',
  ],
  ['gt("They run on this environment\'s machine.")', 'gt("They run on this server.")'],
  [
    'gt("{amount} on {environment} of {count} environments", { environment: environment.label })',
    'gt("{amount} on {environment} of {count} servers", { environment: environment.label })',
  ],
  [
    "<T>\n  Ask on <Var>{environment.label}</Var>: the environment\n</T>",
    "<T>\n  Ask on <Var>{environment.label}</Var>: the server\n</T>",
  ],
  [
    'withDescription("The linked environment\'s id, from `t3 environment list`.")',
    'withDescription("The linked server\'s id, from `invapp environment list`.")',
  ],
  [
    'title={gt("Environment")}\n        inert={readOnly || instanceLocks?.x}',
    'title={gt("Environment variables")}\n        inert={readOnly || instanceLocks?.x}',
  ],
  [
    '<T context="names an environment">Add an environment</T>',
    '<T context="names an environment">Add a server</T>',
  ],
  [
    "<T key={environment.id}>\n  {labels[environment]}, an environment\n</T>",
    "<T key={environment.id}>\n  {labels[environment]}, a server\n</T>",
  ],
];
NodeTest.test("a provider is an agent, where it is one", () => {
  const web = "/x/apps/web/src/components/settings/ProviderSettingsPanel.tsx";
  for (const [from, to] of [
    ['msg("Providers")', 'msg("Agents")'],
    ['gt("Could not add provider instance")', 'gt("Could not add agent")'],
    ['gt("Enable a provider in Settings")', 'gt("Enable an agent in Settings")'],
    [
      'gt("{provider} provider is unavailable.", { provider: provider.label })',
      'gt("{provider} agent is unavailable.", { provider: provider.label })',
    ],
    [
      'msg("{providers, plural, one {{providers} provider} other {{providers} providers}}")',
      'msg("{providers, plural, one {{providers} agent} other {{providers} agents}}")',
    ],
    [
      "<T>Open <Var>{provider}</Var> provider setup</T>",
      "<T>Open <Var>{provider}</Var> agent setup</T>",
    ],
    ['gt("Source control providers")', 'gt("Source control providers")'],
    ['gt("Add a 1Password provider")', 'gt("Add a 1Password provider")'],
  ] as const)
    NodeAssert.equal(rebrand(from, web), to);
  NodeAssert.equal(
    rebrand('gt("Add provider")', "/x/apps/web/src/components/settings/SecretsSettings.tsx"),
    'gt("Add provider")',
  );
  NodeAssert.equal(rebrand('msg("Providers")'), 'msg("Providers")');
  // Who hosts Git is none, whatever its file is called, or where on the disk the checkout is.
  const merge = 'msg("This provider does not support merging here.")';
  for (const file of [
    "features/pull-requests/pullRequestActions.ts",
    "components/GitActionsControl.logic.ts",
    "sourceControl/hosts.ts",
  ])
    for (const root of ["/x", "/srv/server/apps/x", "C:\\work"])
      NodeAssert.equal(rebrand(merge, `${root}/apps/mobile/src/${file}`), merge);
  NodeAssert.equal(
    rebrand('msg("Providers")', "/srv/server/checkout/apps/web/src/a.ts"),
    'msg("Agents")',
  );
  for (const text of [
    'SettingsSourceControlProvider: msg("Provider", {',
    'gt("Provider", { $context: "settings page of one source control provider" })',
    'gt("Provider-managed agent")',
    'new Error("Settings server filter provider is missing.")',
    'msg("Return to the provider and try again.")',
  ])
    NodeAssert.equal(rebrand(text, web), text);
});
for (const [from, to] of CHANGED)
  NodeTest.test(`rewrites ${JSON.stringify(from)}`, () => NodeAssert.equal(rebrand(from), to));

for (const text of [
  "environmentId: environment.id",
  'gt("Environment variable value {number}")',
  'gt("Mark environment variable {name}")',
  'gt("{environment} is not connected.")',
  'gt("Remove it from this provider\'s environment.")',
  "@t3tools/contracts",
  "t3-file",
  "__T3CODE_BUILD_RELAY_URL__",
  "T3-Mode-Limit",
  "t3_write_pty: (terminal)",
  "t3codeCommitHash",
  "t3code.preparedServerCache",
  "import.meta.env.VITE_T3CODE_RELAY_URL",
  "ANT3 x",
])
  NodeTest.test(`leaves ${text}`, () => NodeAssert.equal(rebrand(text), text));

for (const text of [
  "const all = pick<T>(environment);\nreturn <T>Add</T>",
  "function of<T>(environment: T) {}\nconst x = <T>Add</T>",
  "const all = (<A extends T>(environment: A) => environment)\n</T>",
])
  NodeTest.test(`leaves code that names a type T: ${JSON.stringify(text)}`, () =>
    NodeAssert.equal(rebrand(text), text),
  );

NodeTest.test(
  'in every source, "server" and "agent" are only ever put into words: not a tag, a placeholder, code, a command, an address or a name',
  () => {
    // What a line says besides its words, in order. (A string in a tag is words again.)
    const KEPT = [
      /<[^<>"]*>/g,
      /\{[\w.$?!()]+[,}]/g,
      /\b[a-z-]+=(?:"[^"]*"|\{)/g,
      /\\?`[^`"]*`/g,
      /\b[a-z]+:\/\/[^\s"'`)]+/g,
      /\b(?:invapp|git|gh|codex|claude|ssh|npx|wsl|tailscale)(?: [a-z][a-z-]*)+/g,
      /[\w$]*[a-z$_](?:Environment|Backend|Server|Provider|Agent)s?[\w$]*|\b(?:environment|backend|server|provider|agent)s?(?!-wide|-managed)[A-Z_$.:/?=[-][\w$]+/g,
      /\b(?:environment|backend) variables?\b/gi,
    ];
    const root = NodePath.join(import.meta.dirname, "..");
    let lines = 0;
    for (const file of sources(root)) {
      if (file === "" || !isRebranded(`/${file}`)) continue;
      const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
      const before = renamed(source, NodePath.join(root, file)).split("\n");
      const after = rebrand(source, NodePath.join(root, file)).split("\n");
      NodeAssert.equal(after.length, before.length, file);
      for (const [index, line] of before.entries()) {
        if (line === after[index]) continue;
        lines += 1;
        for (const kept of KEPT)
          NodeAssert.deepEqual(
            after[index]!.match(kept) ?? [],
            line.match(kept) ?? [],
            `${file}:${index + 1}`,
          );
      }
    }
    NodeAssert.ok(lines > 400, String(lines));
  },
);

NodeTest.test("touches our own sources only", () => {
  NodeAssert.equal(isRebranded("/r/apps/web/src/main.tsx"), true);
  NodeAssert.equal(isRebranded("/r/packages/shared/src/a.ts?x"), true);
  NodeAssert.equal(isRebranded("/r/node_modules/.pnpm/x/packages/a.js"), false);
  NodeAssert.equal(isRebranded("/r/apps/server/package.json"), false);
  NodeAssert.equal(isRebranded("/r/apps/web/third-party-licenses.json"), false);
});

const HOLDS: ReadonlyArray<readonly [string, string]> = [
  ["apps/server/src/os-jank.ts", `"${HOME_DIRECTORY}"`],
  ["apps/server/src/cli/browser.ts", `"${HOME_DIRECTORY}"`],
  ["apps/desktop/src/app/DesktopStatePaths.ts", `"${HOME_DIRECTORY}"`],
  ["scripts/dev-runner.ts", `"${HOME_DIRECTORY}"`],
  ["scripts/dev-runner.ts", "const BASE_SERVER_PORT = 17480;"],
  ["apps/server/src/config.ts", `DEFAULT_PORT = ${SERVER_PORT};`],
  ["apps/desktop/src/app/DesktopApp.ts", `DEFAULT_DESKTOP_BACKEND_PORT = ${SERVER_PORT};`],
  ["apps/desktop/scripts/electron-launcher.mjs", `: "${DESKTOP_ID}";`],
  ["apps/desktop/src/app/DesktopEnvironment.ts", `"${DESKTOP_ID}"`],
  ["apps/desktop/src/app/DesktopEnvironment.ts", 'APP_BASE_NAME = "Invincible";'],
  // Electron is named from the base name and the stage ("Invincible Beta"), and its Keychain item with it; windows,
  // menus and About show the displayed one.
  ["apps/desktop/src/app/DesktopEnvironment.ts", "baseName: APP_BASE_NAME,"],
  [
    "apps/desktop/src/app/DesktopAppIdentity.ts",
    "`${environment.branding.baseName} ${environment.branding.stageLabel}`",
  ],
  ["apps/desktop/src/app/DesktopEnvironment.ts", `APP_DISPLAY_BASE_NAME = "${DISPLAY_NAME}";`],
  [
    "apps/desktop/src/app/DesktopEnvironment.ts",
    "displayName: `${APP_DISPLAY_BASE_NAME} (${stageLabel})`",
  ],
  [
    "apps/desktop/src/app/DesktopUserData.ts",
    '{ current: "invincible-app", legacy: "T3 Code (Alpha)" }',
  ],
  ["apps/desktop/src/app/DesktopApp.ts", "FORK_FIRST_LAUNCH_COMMAND: boolean = false;"],
  ["apps/desktop/src/app/DesktopCliShim.ts", '"invapp.cmd" : "invapp"'],
  ["apps/desktop/package.json", '"productName": "Invincible"'],
  ["apps/server/src/cloud/bootService.ts", `"${DESKTOP_ID}.service"`],
  ["apps/server/src/auth/utils.ts", 'SESSION_COOKIE_NAME = "invapp_session";'],
  ["apps/desktop/src/preview/BrowserSession.ts", '"persist:invapp-preview-"'],
  ["packages/shared/src/desktopAppControl.ts", "`invapp-${userKey}`"],
  ["packages/shared/src/managedPolicyFile.ts", '"/etc/invincible-app/policy.json"'],
  ["packages/shared/src/git.ts", 'WORKTREE_BRANCH_PREFIX = "inv";'],
  ["apps/server/src/telemetry/AnalyticsService.ts", "FORK_USAGE_DATA_BY_DEFAULT: boolean = false;"],
  ["apps/web/src/components/chat/useComposerSend.ts", "FORK_STAR_PROMPT: boolean = false;"],
  ["apps/web/src/components/settings/SettingsPanels.tsx", "FORK_STORE_LINKS: boolean = false;"],
  [
    "apps/web/src/components/settings/SettingsPanels.tsx",
    "title={ATTRIBUTION_TITLE} description={ATTRIBUTION}",
  ],
];
for (const [file, text] of HOLDS)
  NodeTest.test(`${file} says ${text}`, () =>
    NodeAssert.ok(
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8").includes(text),
    ),
  );

NodeTest.test("no source default names T3 Code's home, and no bundle an SSH host's", () => {
  const read = (file: string) =>
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8");
  for (const file of [
    "apps/server/src/os-jank.ts",
    "apps/server/src/cli/browser.ts",
    "apps/desktop/src/app/DesktopStatePaths.ts",
    "apps/server/src/device/sshDeviceScript.ts",
  ])
    NodeAssert.doesNotMatch(read(file), /["/']\.t3["/']/, file);
  NodeAssert.doesNotMatch(
    rebrand(read("packages/ssh/src/tunnel.ts")),
    /\$HOME\/\.t3\b|readlink \.t3\b/,
  );
});

NodeTest.test("no word of a Git host's, a secret's or a voice's says agent", () => {
  const root = NodePath.join(import.meta.dirname, "..");
  const theirs =
    /pull-?request|source-?control|gitactions|merge|secret|voice|speech|transcri|\/clone/i;
  let files = 0;
  for (const file of sources(root)) {
    if (!theirs.test(file) || !isRebranded(`/${file}`) || /\.test\./.test(file)) continue;
    const source = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    const told = source
      .split("\n")
      .filter(
        (line) =>
          /[Pp]rovider/.test(line) &&
          /[Pp]ull request|merge request|\b[Rr]eviewer|[Rr]epository|[Cc]lone|[Dd]ictation|[Mm]icrophone/.test(
            line,
          ),
      );
    if (told.length === 0) continue;
    files += 1;
    const said = new Set(rebrand(source, NodePath.join(root, file)).split("\n"));
    const plain = rebrand(source).split("\n");
    for (const line of source
      .split("\n")
      .flatMap((line, index) => (told.includes(line) ? [plain[index]!] : [])))
      NodeAssert.ok(said.has(line), `${file}: ${line.trim()}`);
  }
  NodeAssert.ok(files > 10, String(files));
});

NodeTest.test(
  "upstream's releases are found nowhere: npm's package and GitHub's repository",
  () => {
    NodeAssert.equal(
      rebrand("http.get(`https://registry.npmjs.org/t3/${spec}`)"),
      "http.get(`https://unset.invalid/${spec}`)",
    );
    NodeAssert.equal(
      rebrand('const CLI_RELEASE_REPOSITORY = "pingdotgg/t3code";'),
      'const CLI_RELEASE_REPOSITORY = "unset.invalid/app";',
    );
    NodeAssert.equal(
      rebrand('const RELEASES_URL = "https://github.com/pingdotgg/t3code/releases";'),
      'const RELEASES_URL = "https://unset.invalid/releases";',
    );
  },
);

NodeTest.test("an SSH host's home is this one's", () => {
  NodeAssert.equal(
    rebrand('T3_RUNTIME_DIR="$HOME/.t3/runtime/versions/$V"\nDEFAULT_SERVER_HOME="$HOME/.t3"'),
    'T3_RUNTIME_DIR="$HOME/.invincible-app/runtime/versions/$V"\nDEFAULT_SERVER_HOME="$HOME/.invincible-app"',
  );
  NodeAssert.equal(
    rebrand('(cd "$HOME" && mkdir -p "$(readlink .t3)")'),
    '(cd "$HOME" && mkdir -p "$(readlink .invincible-app)")',
  );
});

NodeTest.test(
  "the wording is a build's: upstream's tests and its dev server read upstream's words",
  () => {
    const plugin = rebrandPlugin();
    NodeAssert.equal(plugin.apply, "build");
    NodeAssert.equal(plugin.transformIndexHtml.order, "post");
    NodeAssert.equal(
      plugin.transformIndexHtml.handler("<title>T3 Code (Beta)</title>"),
      `<title>${DISPLAY_NAME} (Beta)</title>`,
    );
  },
);

NodeTest.test(
  "the web app's page and the name its tabs are titled with are the app's as it is shown, and only they",
  () => {
    const root = NodePath.join(import.meta.dirname, "..");
    const built = (file: string) =>
      rebrand(NodeFS.readFileSync(NodePath.join(root, file), "utf8"), NodePath.join(root, file));
    const page = built("apps/web/index.html");
    for (const shown of [
      `<title>${DISPLAY_NAME}</title>`,
      `aria-label="${DISPLAY_NAME} splash screen"`,
      `alt="${DISPLAY_NAME}"`,
    ])
      NodeAssert.ok(page.includes(shown), shown);
    NodeAssert.doesNotMatch(page.replaceAll(DISPLAY_NAME, ""), new RegExp(`\\b${PRODUCT}\\b`));
    NodeAssert.match(built("apps/web/src/branding.ts"), /\?\? "Invincible Wrangler";\n/);
    NodeAssert.equal(DISPLAY_NAME, "Invincible Wrangler");
    // A module's id may carry Vite's query; any other file says the fork's word, the name things are kept under.
    NodeAssert.equal(
      rebrand('x("T3 Code")', "/r/apps/web/src/branding.ts?v=1"),
      'x("Invincible Wrangler")',
    );
    NodeAssert.equal(rebrand('x("T3 Code")', "/r/apps/web/src/main.tsx"), 'x("Invincible")');
    NodeAssert.equal(rebrand('x("T3 Code")', "/r/apps/mobile/src/branding.ts"), 'x("Invincible")');
    NodeAssert.equal(rebrand('x("T3 Code")'), 'x("Invincible")');
  },
);

NodeTest.test("the web app installs under the name it shows (fork/icons.mjs, in a copy)", () => {
  const fork = NodePath.join(import.meta.dirname);
  const copy = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-icons-"));
  try {
    for (const file of ["icons.mjs", "ids.ts"])
      NodeFS.cpSync(NodePath.join(fork, file), NodePath.join(copy, "fork", file));
    NodeFS.cpSync(
      NodePath.join(fork, "mac/app-icon.icon"),
      NodePath.join(copy, "fork/mac/app-icon.icon"),
      { recursive: true },
    );
    NodeChildProcess.execFileSync(process.execPath, [NodePath.join(copy, "fork/icons.mjs")], {
      stdio: "ignore",
    });
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(copy, "apps/web/public/manifest.webmanifest"), "utf8"),
    );
    NodeAssert.deepEqual([manifest.name, manifest.short_name], [DISPLAY_NAME, DISPLAY_NAME]);
  } finally {
    NodeFS.rmSync(copy, { recursive: true });
  }
});

NodeTest.test(
  "no triage, release lookup, feedback or hosted approval is offered to clients",
  () => {
    const source = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "..", "apps/server/src/environment/ServerEnvironment.ts"),
      "utf8",
    );
    for (const capability of ["triage", "npmReleaseLookup", "agentFeedback", "mcpHostedApproval"])
      NodeAssert.doesNotMatch(source, new RegExp(`^\\s+${capability}: true,$`, "m"), capability);
  },
);

NodeTest.test(
  "no T3 Code profile is taken over by what is built: its names are the fork's own there",
  () => {
    const read = (file: string) =>
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8");
    for (const file of [
      "apps/desktop/src/app/DesktopUserData.ts",
      "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
    ])
      NodeAssert.doesNotMatch(rebrand(read(file), file), /T3 Code|"t3code"/, file);
  },
);

NodeTest.test(
  "the URL scheme is the fork's in what is built, everywhere upstream spells it",
  () => {
    const read = (file: string) =>
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8");
    for (const file of [
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "apps/server/src/httpCors.ts",
      "packages/shared/src/remote.ts",
      "packages/shared/src/promptLinks.ts",
      "packages/shared/src/codexAuthHandoff.ts",
      "packages/shared/src/providerAuthReturnUrl.ts",
    ]) {
      const built = rebrand(read(file), file);
      NodeAssert.doesNotMatch(built, /\bt3code(?:-dev)?:/, file);
      NodeAssert.match(built, new RegExp(`\\b${SCHEME}\\b`), file);
    }
  },
);
