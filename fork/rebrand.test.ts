// Run: node --test fork/rebrand.test.ts
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DESKTOP_ID,
  DISPLAY_NAME,
  HOME_DIRECTORY,
  NOWHERE,
  PRODUCT,
  SCHEME,
  SERVER_PORT,
} from "./ids.ts";
import {
  isRebranded,
  isServerStatusFile,
  rebrand,
  rebrandPlugin,
  renamed,
  restyled,
} from "./rebrand.ts";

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
  ["\\x1b[1;36mt3code\\x1b[0m", "\\x1b[1;36minvapp\\x1b[0m"],
  ['"t3code:themes:v1"', '"invapp:themes:v1"'],
  ["mcp__t3-code__t3_thread_read", "mcp__invincible__inv_thread_read"],
  ["mcp__t3-code__t3_mcp_servers_read", "mcp__invincible__inv_mcp_servers_read"],
  ["https://ingest.t3.codes", "https://unset.invalid"],
  ["https://nightly.app.t3.codes/x", "https://unset.invalid/x"],
  ["https://t3.chat/settings", "https://unset.invalid/settings"],
  ["https://github.com/pingdotgg/t3code/issues", "https://unset.invalid/issues"],
  ['"com.t3tools.t3code.dev"', '"sh.invincible.desk.dev"'],
  ["name=T3%20Code&url", "name=Invincible&url"],
  // Never a name somebody else has or could take.
  ['const REPOSITORY = "pingdotgg/t3code";', 'const REPOSITORY = "unset.invalid/app";'],
  [
    'feed.owner === "pingdotgg" && feed.repo === "t3code"',
    'feed.owner === "unset.invalid" && feed.repo === "app"',
  ],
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
    "title={gt`Environment`}\n        inert={readOnly || instanceLocks?.x}",
    "title={gt`Environment variables`}\n        inert={readOnly || instanceLocks?.x}",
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
  "a build keeps the global a workflow file reads T3, as the fork's workflows read it",
  () => {
    const root = NodePath.join(import.meta.dirname, "..");
    for (const [file, text] of [
      // Where the server gives it to each file it loads, and the file the editor's New file starts from.
      ["apps/server/src/workflows/WorkflowRuntime.ts", "T3: { ...t3, workflow },"],
      ["apps/web/src/components/workflows/WorkflowDefinitionEditor.tsx", "} = T3;"],
    ] as const) {
      const path = NodePath.join(root, file);
      const source = NodeFS.readFileSync(path, "utf8");
      NodeAssert.ok(source.includes(text), `${file} no longer says ${text}`);
      NodeAssert.ok(rebrand(source, path).includes(text), `a build of ${file} renames ${text}`);
    }
    for (const file of ["checks-gate.ts", "pr-loop.ts", "lib/team-part.ts"])
      NodeAssert.match(
        NodeFS.readFileSync(NodePath.join(root, "fork/workflows", file), "utf8"),
        /\} = T3;/,
        file,
      );
  },
);

NodeTest.test(
  'in every source, "server" and "agent" are only ever put into words: not a tag, a placeholder, code, a command, an address or a name',
  () => {
    // What a line says besides its words, in order. (A string or a template in a tag is words again, a gt, msg or
    // part template is words, and a server-status template literal is words: any code span inside one is kept.)
    const KEPT_COMMON = [
      /<[^<>"`]*>/g,
      /\{[\w.$?!()]+[,}]/g,
      /\b[a-z-]+=(?:"[^"]*"|\{)/g,
      /\b[a-z]+:\/\/[^\s"'`)]+/g,
      /\b(?:invapp|git|gh|codex|claude|ssh|npx|wsl|tailscale)(?: [a-z][a-z-]*)+/g,
      /[\w$]*[a-z$_](?:Environment|Backend|Server|Provider|Agent)s?[\w$]*|\b(?:environment|backend|server|provider|agent)s?(?!-wide|-managed)[A-Z_$.:/?=[-][\w$]+/g,
      /\b(?:environment|backend) variables?\b/gi,
    ];
    const KEPT_BACKTICK = /(?<!\b(?:gt|msg|part)(?:\([^()]*\))?)\\?`[^`"]*`/g;
    const KEPT_SERVER_CODE_SPAN = /\\`[^`"]*\\`|(?<="[^"\n]*)`[^`"]*`(?=[^"\n]*")/g;
    const root = NodePath.join(import.meta.dirname, "..");
    let lines = 0;
    for (const file of sources(root)) {
      if (file === "" || !isRebranded(`/${file}`)) continue;
      const fullPath = NodePath.join(root, file);
      const source = NodeFS.readFileSync(fullPath, "utf8");
      const before = renamed(source, fullPath).split("\n");
      const after = rebrand(source, fullPath).split("\n");
      const keptPatterns = [
        ...KEPT_COMMON,
        isServerStatusFile(fullPath) ? KEPT_SERVER_CODE_SPAN : KEPT_BACKTICK,
      ];
      NodeAssert.equal(after.length, before.length, file);
      for (const [index, line] of before.entries()) {
        if (line === after[index]) continue;
        lines += 1;
        for (const kept of keptPatterns)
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

NodeTest.test(
  "a package.json of our own that code imports keeps its names and loses upstream's address",
  () => {
    // The server imports its whole package.json for its version (binMain.ts), so the bundle carries its repository field.
    const plugin = rebrandPlugin();
    const json = JSON.stringify(
      {
        name: "t3",
        version: "0.1.14",
        repository: {
          type: "git",
          url: "https://github.com/pingdotgg/t3code",
          directory: "apps/server",
        },
        bin: { t3: "./dist/bin.mjs" },
      },
      null,
      2,
    );
    const out = plugin.transform.handler(json, "/r/apps/server/package.json");
    NodeAssert.ok(out, "upstream's address is rewritten in our own package.json");
    const parsed = JSON.parse(out.code);
    NodeAssert.equal(parsed.repository.url, `https://${NOWHERE}`);
    NodeAssert.deepEqual(
      {
        name: parsed.name,
        version: parsed.version,
        bin: parsed.bin,
        directory: parsed.repository.directory,
      },
      { name: "t3", version: "0.1.14", bin: { t3: "./dist/bin.mjs" }, directory: "apps/server" },
      "names, versions and paths stay: tools resolve by them",
    );
    NodeAssert.doesNotMatch(out.code, /pingdotgg/);
    NodeAssert.equal(
      plugin.transform.handler(json, "/r/node_modules/.pnpm/t3/package.json"),
      null,
      "a dependency's stays",
    );
    NodeAssert.equal(
      plugin.transform.handler(json, "/r/fork/x/package.json"),
      null,
      "the fork's own stays",
    );
  },
);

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

NodeTest.test(
  "upstream's audio.cpp releases are found nowhere: no voice's library, model data or clip is fetched from them",
  () => {
    NodeAssert.equal(
      rebrand("url: `https://github.com/pingdotgg/audio.cpp/releases/download/${version}/${file}`"),
      "url: `https://unset.invalid/releases/download/${version}/${file}`",
    );
    NodeAssert.equal(rebrand('id: "pingdotgg/audio.cpp",'), `id: "${NOWHERE}/audio.cpp",`);
    for (const file of [
      "packages/audio-cpp/src/runtime.ts",
      "apps/server/src/speech/LocalSpeechSynthesis.ts",
    ]) {
      const at = NodePath.join(import.meta.dirname, "..", file);
      NodeAssert.ok(isRebranded(at), file);
      NodeAssert.doesNotMatch(rebrand(NodeFS.readFileSync(at, "utf8"), at), /pingdotgg/, file);
    }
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
  "the web build words a message before GT's compiler hashes it, as the phone's does",
  () => {
    // GT's compiler is a transform of order "pre", which runs before every plain one, and makes gt`…` a call whose text
    // the words no longer find. Ours is "pre" too, and listed before it (the build imports the compiler where it lists it).
    NodeAssert.equal(rebrandPlugin().transform.order, "pre");
    const config = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "..", "apps", "web", "vite.config.ts"),
      "utf8",
    );
    const ours = config.indexOf("rebrandPlugin()");
    const theirs = config.indexOf('import("@generaltranslation/compiler")');
    NodeAssert.ok(theirs !== -1, "the web build lists GT's compiler");
    NodeAssert.ok(ours !== -1 && ours < theirs, "the rebrand is listed before GT's compiler");
  },
);

NodeTest.test(
  "the product takes the article its name begins with: an Invincible, not a Invincible",
  () => {
    NodeAssert.equal(
      rebrand("A T3 Code server is already running."),
      `An ${PRODUCT} server is already running.`,
    );
    NodeAssert.equal(rebrand("is not a T3 Code policy key"), `is not an ${PRODUCT} policy key`);
    NodeAssert.equal(
      rebrand("not running inside a T3 thread."),
      `not running inside an ${PRODUCT} thread.`,
    );
    NodeAssert.equal(rebrand("Investigate a T3 Code problem"), `Investigate an ${PRODUCT} problem`);
    // A word that merely ends in "a" keeps what follows.
    NodeAssert.equal(rebrand("via T3 Code"), `via ${PRODUCT}`);
  },
);

NodeTest.test(
  "the English a-to-an rule never corrupts non-English translation catalogs (Spanish, Polish)",
  () => {
    const root = NodePath.join(import.meta.dirname, "..");
    const esPath = NodePath.join(root, "apps/web/src/i18n/translations/es.json");
    const plPath = NodePath.join(root, "apps/web/src/i18n/translations/pl.json");
    const esBuilt = rebrand(NodeFS.readFileSync(esPath, "utf8"), esPath);
    const plBuilt = rebrand(NodeFS.readFileSync(plPath, "utf8"), plPath);
    NodeAssert.doesNotMatch(esBuilt, /\b[Aa]n Invincible\b/);
    NodeAssert.match(esBuilt, /Concede a Invincible acceso total al disco/);
    NodeAssert.doesNotMatch(plBuilt, /działan Invincible|\b[Aa]n Invincible\b/);
    NodeAssert.match(plBuilt, /działa Invincible/);
    // Polish "a" ("and") before the name stays "a". Upstream's catalog no longer has a line that shows it, so the line
    // is held here.
    NodeAssert.match(
      rebrand(
        '  "b8754f7527d78d38": "Agenci przestają go dostawać od T3 Code, a T3 Code się z niego wylogowuje.",\n',
        plPath,
      ),
      /, a Invincible się z niego wylogowuje/,
    );
    // Applies across mobile and desktop non-English catalogs too.
    for (const rel of [
      "apps/mobile/src/i18n/translations/es.json",
      "apps/desktop/src/i18n/translations/es.json",
    ]) {
      const full = NodePath.join(root, rel);
      NodeAssert.doesNotMatch(
        rebrand(NodeFS.readFileSync(full, "utf8"), full),
        /\b[Aa]n Invincible\b/,
        rel,
      );
    }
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

NodeTest.test(
  "a title rebuilt for a server on another stage keeps the shown name, not the one Electron is named by",
  async () => {
    const file = "apps/web/src/appInit.tsx";
    const at = NodePath.join(import.meta.dirname, "..", file);
    const built = rebrand(NodeFS.readFileSync(at, "utf8"), at);
    // The desktop app's branding.baseName stays PRODUCT: Electron is named from it, and its Keychain item.
    const bases = [
      ...built.matchAll(/resolveServerBackedAppDisplayName\(\{\s*baseName: ([^,\n]+),/g),
    ];
    NodeAssert.deepEqual(
      bases.map((found) => found[1]),
      [JSON.stringify(DISPLAY_NAME)],
    );
    const { resolveServerBackedAppDisplayName } = await import("../apps/web/src/branding.logic.ts");
    // A Beta desktop app whose primary server is a nightly, with no thread open.
    NodeAssert.equal(
      resolveServerBackedAppDisplayName({
        baseName: JSON.parse(bases[0]![1]!),
        fallbackDisplayName: `${DISPLAY_NAME} (Beta)`,
        fallbackStageLabel: "Beta",
        primaryServerVersion: "0.2.0-nightly.20261206.1",
      }),
      `${DISPLAY_NAME} (Nightly)`,
    );
  },
);

NodeTest.test(
  "a built web draws the I-beam where upstream draws T3's mark, and its brand says the name as it is shown",
  () => {
    const root = NodePath.join(import.meta.dirname, "..");
    const upstream = NodePath.join(root, "apps/web/src/components/T3Wordmark.tsx");
    const loaded = rebrandPlugin().load(`${upstream}?v=1`);
    NodeAssert.equal(
      loaded,
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "web/T3Wordmark.tsx"), "utf8"),
    );
    NodeAssert.equal(rebrandPlugin().load(NodePath.join(root, "apps/web/src/main.tsx")), null);
    // A build that watches (dev --share --built) is told the stand-in is the module's file, so an edit to it rebuilds.
    const watched: Array<string> = [];
    rebrandPlugin().load.call({ addWatchFile: (file: string) => watched.push(file) }, upstream);
    NodeAssert.deepEqual(watched, [NodePath.join(import.meta.dirname, "web/T3Wordmark.tsx")]);
    // The phone's mark, with upstream's export and props, so every caller of upstream's draws the fork's.
    const phone = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "mobile/stubs/T3Wordmark.tsx"),
      "utf8",
    );
    const mark = (source: string) => /const I_BEAM = "([^"]+)";/.exec(source)?.[1];
    NodeAssert.equal(mark(loaded!), mark(phone));
    const signature = (source: string) => /^export function T3Wordmark\([^)]*\)/m.exec(source)?.[0];
    NodeAssert.equal(signature(loaded!), signature(NodeFS.readFileSync(upstream, "utf8")));

    const built = (file: string) =>
      rebrand(NodeFS.readFileSync(NodePath.join(root, file), "utf8"), NodePath.join(root, file));
    const sidebar = built("apps/web/src/components/sidebar/SidebarChrome.tsx");
    for (const shown of [`{"${DISPLAY_NAME}"}`, "<T3Wordmark aria-hidden"])
      NodeAssert.ok(sidebar.includes(shown), shown);
    const page = built("apps/web/src/components/ui/standalone-page.tsx");
    for (const shown of [`role="img" aria-label="${DISPLAY_NAME}"`, `>${DISPLAY_NAME}</span>`])
      NodeAssert.ok(page.includes(shown), shown);
    for (const source of [sidebar, page])
      NodeAssert.doesNotMatch(source, /\{"Code"\}|>Code<\/span>|aria-label="T3"/);
  },
);

NodeTest.test(
  "the home link the brand makes is called by the name as it is shown, in English and in every catalog",
  async () => {
    const root = NodePath.join(import.meta.dirname, "..");
    const built = (file: string, text = NodeFS.readFileSync(NodePath.join(root, file), "utf8")) =>
      rebrand(text, NodePath.join(root, file));
    // GT looks the label up by the hash of upstream's English, in each language's catalog.
    const HOME = "18600b36873c0a35";
    const catalogs = "apps/web/src/i18n/translations";
    const label = (text: string) => (JSON.parse(text) as Record<string, string>)[HOME];
    NodeAssert.equal(
      label(NodeFS.readFileSync(NodePath.join(root, catalogs, "en.json"), "utf8")),
      "T3 Code home",
    );
    for (const file of NodeFS.readdirSync(NodePath.join(root, catalogs)))
      NodeAssert.ok(label(built(`${catalogs}/${file}`))?.includes(DISPLAY_NAME) === true, file);
    // English is the text GT compiles into the call, before the wording runs, as a web build does it.
    const sidebar = "apps/web/src/components/sidebar/SidebarChrome.tsx";
    const at = NodePath.join(root, sidebar);
    const { vite } = (await import(
      NodeModule.createRequire(NodePath.join(root, "apps/web/package.json")).resolve(
        "@generaltranslation/compiler",
      )
    )) as { vite: () => { transform: { handler: (code: string, id: string) => unknown } } };
    const compiled = (await vite().transform.handler.call(
      { warn() {}, error: (cause: unknown) => NodeAssert.fail(String(cause)) },
      NodeFS.readFileSync(at, "utf8"),
      at,
    )) as { code: string } | string;
    const code = typeof compiled === "string" ? compiled : compiled.code;
    NodeAssert.ok(code.includes(`$_hash: "${HOME}", $_tree: "T3 Code home"`), "GT's call");
    NodeAssert.ok(built(sidebar, code).includes(`$_tree: "${DISPLAY_NAME} home"`));
  },
);

NodeTest.test("a bundle that still draws T3's mark fails the dist check; the I-beam passes", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-dist-"));
  const check = (path: string) => {
    NodeFS.writeFileSync(NodePath.join(dir, "index.js"), `jsx("path",{d:"${path}"})`);
    return NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "check-dist.mjs"), dir],
      { encoding: "utf8" },
    );
  };
  try {
    const drawn = (file: string) =>
      /<path\s+d="([^"]+)"/.exec(NodeFS.readFileSync(file, "utf8"))?.[1] ??
      /const I_BEAM =\s*"([^"]+)";/.exec(NodeFS.readFileSync(file, "utf8"))![1]!;
    const t3 = check(
      drawn(NodePath.join(import.meta.dirname, "../apps/web/src/components/T3Wordmark.tsx")),
    );
    NodeAssert.equal(t3.status, 1, t3.stdout);
    NodeAssert.match(t3.stdout, /^mark\t/m);
    const ours = check(drawn(NodePath.join(import.meta.dirname, "web/T3Wordmark.tsx")));
    NodeAssert.equal(ours.status, 0, ours.stdout);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

NodeTest.test(
  "the dist check lets the two .t3 folders it allows through as the server's minified bundle spells them, and no other",
  () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "check-dist-"));
    const check = (code: string) => {
      NodeFS.writeFileSync(NodePath.join(dir, "index.mjs"), code);
      return NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "check-dist.mjs"), dir],
        { encoding: "utf8" },
      );
    };
    try {
      for (const allowed of [
        // packages/shared/src/devHome.ts, resolveWorktreeT3Home: a linked worktree's own dev home.
        'return path.join(worktreePath, ".t3");',
        "let t=yield*Zm(e);if(t!==void 0)return(yield*$).join(t,`.t3`)});var Rp=1;",
        // apps/server/src/project/AgentSessionScanner.ts: T3 Code's worktrees, left out of imports as the fork's own are.
        'normalized.includes("/.t3/worktrees/") ||',
        "return r.startsWith(normalizeForWorktreeMatch(t,n))||r.includes(`/.t3/worktrees/`)||r.includes(`/.invincible-app/worktrees/`)}",
      ]) {
        const result = check(allowed);
        NodeAssert.equal(result.status, 0, result.stdout);
      }
      for (const refused of [
        "let n=e.homedir();return(yield*$).join(n,`.t3`)",
        "if(t!==void 0)return(yield*$).join(n,`.t3`)",
        "r.includes(`/.t3/userdata/`)",
      ]) {
        const result = check(refused);
        NodeAssert.equal(result.status, 1, refused);
        NodeAssert.match(result.stdout, /^home\t/m, refused);
      }
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  },
);

NodeTest.test("the web app installs under the name it shows (fork/icons.mjs, in a copy)", () => {
  const fork = NodePath.join(import.meta.dirname);
  const copy = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-icons-"));
  try {
    for (const file of ["icons.mjs", "ids.ts"])
      NodeFS.cpSync(NodePath.join(fork, file), NodePath.join(copy, "fork", file));
    // The drawing and the glass I-beam it draws from (brand.mjs).
    NodeFS.cpSync(NodePath.join(fork, "brand"), NodePath.join(copy, "fork/brand"), {
      recursive: true,
    });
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
  "read aloud offers no on-device model and no word timing: both run on audio.cpp, whose downloads go nowhere",
  () => {
    const read = (file: string) =>
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8");
    /** `offer` is drawn only between `guard` and the `end` that follows it. */
    const guarded = (file: string, guard: string, end: string, offer: string) => {
      const source = read(file);
      const from = source.indexOf(guard);
      NodeAssert.ok(from >= 0, `${file}: ${guard}`);
      const to = source.indexOf(end, from);
      NodeAssert.ok(source.indexOf(offer) > from, `${file}: ${offer}`);
      NodeAssert.ok(source.lastIndexOf(offer) < to, `${file}: ${offer}`);
    };
    const web = "apps/web/src/components/settings/ReadAloudSettingsSection.tsx";
    const phone = "apps/mobile/src/features/settings/ReadAloudSection.tsx";
    for (const file of [web, phone]) {
      const source = read(file);
      NodeAssert.match(source, /^const FORK_LOCAL_READ_ALOUD: boolean = false;$/m, file);
      NodeAssert.doesNotMatch(
        source,
        /(?<!FORK_LOCAL_READ_ALOUD && )\b(?:environments\.length > 0|prepared && catalog\.wordTimingModel|wordTiming && prepared) && /,
        file,
      );
    }
    // The web's choice of an environment's model, then its Word timing row.
    guarded(
      web,
      "{FORK_LOCAL_READ_ALOUD && environments.length > 0 && (",
      "</SelectGroup>",
      "value={`local:${environment.environmentId}`}",
    );
    guarded(
      web,
      "{FORK_LOCAL_READ_ALOUD && prepared && catalog.wordTimingModel && (",
      ")}",
      "<WordTimingRow",
    );
    // The phone's: its On an environment list, then its Word timing section.
    guarded(
      phone,
      "{FORK_LOCAL_READ_ALOUD && environments.length > 0 && (",
      "</ListSection>",
      'provider: "local"',
    );
    guarded(
      phone,
      "{FORK_LOCAL_READ_ALOUD && wordTiming && prepared && ",
      "</ListSection>",
      "{ id: WORD_TIMING_MODEL_ID, key: wordTimingKey }",
    );
  },
);

NodeTest.test(
  "no page says the app collects usage data, nor links T3 Code's privacy policy: this one collects none",
  () => {
    const read = (file: string) =>
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8");
    const welcome = read("apps/web/src/components/onboarding/WelcomePage.tsx");
    const about = read("apps/web/src/components/settings/SettingsPanels.tsx");
    const search = read("apps/web/src/components/settings/settingsSearch.ts");
    for (const source of [welcome, about, search])
      NodeAssert.match(source, /^const FORK_USAGE_NOTICE: boolean = false;$/m);
    // The welcome page's notice, About's privacy row and its settings search entry, each behind the guard alone.
    NodeAssert.deepEqual(
      welcome.match(/.*<TelemetryNotice .*/g)?.map((line) => line.trim()),
      ["{FORK_USAGE_NOTICE && <TelemetryNotice environmentId={environmentId} />}"],
    );
    NodeAssert.equal(about.match(/setting\("privacy-policy"\)/g)?.length, 1);
    NodeAssert.match(
      about,
      /\{FORK_USAGE_NOTICE && \(\s*<SettingsRow\s+\{\.\.\.setting\("privacy-policy"\)\}/,
    );
    const filter = search.slice(
      search.indexOf("export function filterAvailableSettingsSearchItems("),
    );
    NodeAssert.ok(
      filter
        .slice(0, filter.indexOf("\nexport function "))
        .includes('(FORK_USAGE_NOTICE || item.id !== "privacy-policy")'),
    );
  },
);

NodeTest.test(
  "About offers no update check and Labs no guest links: the fork has no update feed and no T3 Connect",
  () => {
    const read = (file: string) =>
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8");
    const about = read("apps/web/src/components/settings/SettingsPanels.tsx");
    const labs = read("apps/web/src/components/settings/LabsSettingsPanel.tsx");
    const search = read("apps/web/src/components/settings/settingsSearch.ts");
    NodeAssert.match(about, /^const FORK_UPDATE_FEED: boolean = false;$/m);
    for (const source of [labs, search])
      NodeAssert.match(source, /^const FORK_GUEST_LINKS: boolean = false;$/m);
    // About's version row: the one button that checks for, downloads or installs an update is behind the guard.
    NodeAssert.equal(about.match(/onClick=\{handleButtonClick\}/g)?.length, 1);
    NodeAssert.match(
      about,
      /control=\{\s*FORK_UPDATE_FEED \? \(\s*<Tooltip>\s*<TooltipTrigger\s+render=\{\s*<Button[^>]*onClick=\{handleButtonClick\}/,
    );
    // Labs: never the T3 Connect sign-in row, and the switch only while a server has it on, so it can be turned off.
    NodeAssert.match(
      labs,
      /\{hasCloudPublicConfig\(\) && FORK_GUEST_LINKS \? \(\s*<GuestLinksRowWithSignIn \/>\s*\) : \(\s*<GuestLinksRow \/>\s*\)\}/,
    );
    const row = labs.slice(labs.indexOf("function GuestLinksRow() {"));
    NodeAssert.match(
      row.slice(0, row.indexOf("  return (")),
      /\n {2}if \(!FORK_GUEST_LINKS && !settings\.guestSharingEnabled && !mixed\) return null;\n/,
    );
    // Settings search doesn't find the row it hides.
    const filter = search.slice(
      search.indexOf("export function filterAvailableSettingsSearchItems("),
    );
    NodeAssert.ok(
      filter
        .slice(0, filter.indexOf("\nexport function "))
        .includes('(FORK_GUEST_LINKS || item.id !== "guest-links")'),
    );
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

NodeTest.test("the font preview's terminal prompt says the fork's name in what is built", () => {
  const file = NodePath.join(
    import.meta.dirname,
    "..",
    "apps/web/src/components/settings/SettingsFontPreviews.tsx",
  );
  const prompt = /const TERMINAL_PROMPT =\s*"[^"]*";/.exec(
    rebrand(NodeFS.readFileSync(file, "utf8"), file),
  )?.[0];
  NodeAssert.ok(prompt, "SettingsFontPreviews.tsx no longer has its TERMINAL_PROMPT");
  NodeAssert.doesNotMatch(prompt, /t3code/);
  NodeAssert.match(prompt, new RegExp(`m${SCHEME}\\\\x1b`));
});

const ROOT = NodePath.join(import.meta.dirname, "..");
// The sources a build rewrites, as the tree holds them: in a checkout, or in a copy with no git.
const builtSources = () =>
  sources(ROOT)
    .filter((file) => file !== "" && isRebranded(NodePath.join(ROOT, file)))
    .map((file) => {
      const path = NodePath.join(ROOT, file);
      return { file, path, text: NodeFS.readFileSync(path, "utf8") };
    });

NodeTest.test("the tree's own templates get the words, each of these in one at least", () => {
  const sources = builtSources();
  for (const [upstream, built] of [
    ["gt`Environments`", "gt`Servers`"],
    ["gt`All providers`", "gt`All agents`"],
    ["gt`Add environment`", "gt`Add server`"],
    ["?? gt`This environment` }} has no", "?? gt`This server` }} has no"],
  ] as const) {
    const holding = sources.filter((one) => one.text.includes(upstream));
    NodeAssert.ok(holding.length > 0, `no source holds ${upstream}`);
    for (const one of holding) {
      const out = rebrand(one.text, one.path);
      NodeAssert.ok(out.includes(built) && !out.includes(upstream), `${one.file}: ${upstream}`);
    }
  }
});

// TypeScript's own parser, not the scanner rebrand.ts finds templates with: apps/marketing is the package that lists it.
// A run with nothing installed, as the upstream sync's, has none.
const typescript = (): any => {
  try {
    return NodeModule.createRequire(NodePath.join(ROOT, "apps", "marketing", "package.json"))(
      "typescript",
    );
  } catch {
    return undefined;
  }
};
// What rebrand.ts's PROSE reads as text when it's a call's first argument, as a template's text is.
const PROSE_CALLS = new Set(["gt", "msg", "withDescription", "withShortDescription", "Error"]);
// Each `${…}` of a source's templates, in order, as its code: their text, and the text nested in them, left out.
const placeholdersOf = (ts: any, file: string, text: string): Array<string> => {
  const textKinds = new Set([
    ts.SyntaxKind.TemplateHead,
    ts.SyntaxKind.TemplateMiddle,
    ts.SyntaxKind.TemplateTail,
    ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ]);
  const isText = (node: any): boolean =>
    textKinds.has(node.kind) ||
    (ts.isStringLiteral(node) &&
      ts.isCallExpression(node.parent) &&
      node.parent.arguments[0] === node &&
      ts.isIdentifier(node.parent.expression) &&
      PROSE_CALLS.has(node.parent.expression.text));
  const kind = file.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : file.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : /\.[cm]?js$/.test(file)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const code = (node: any): string => {
    if (isText(node)) return "`…`";
    let out = "";
    let at = node.getStart(source);
    const cut = (child: any): void => {
      if (!isText(child)) return void ts.forEachChild(child, cut);
      out += `${text.slice(at, child.getStart(source))}\`…\``;
      at = child.getEnd();
    };
    ts.forEachChild(node, cut);
    return out + text.slice(at, node.getEnd());
  };
  const found: Array<string> = [];
  const walk = (node: any): void => {
    if (ts.isTemplateExpression(node)) {
      for (const span of node.templateSpans) found.push(code(span.expression));
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return found;
};

NodeTest.test(
  "the words leave each template's placeholders as they were, in order, as TypeScript reads them",
  (t) => {
    const ts = typescript();
    if (ts === undefined) {
      return t.skip(
        "TypeScript isn't installed here, as in the upstream sync, which runs on Node alone",
      );
    }
    let read = 0;
    for (const one of builtSources()) {
      if (!/\.[cm]?[jt]sx?$/.test(one.file)) continue;
      const before = renamed(one.text, one.path);
      const after = rebrand(one.text, one.path);
      if (after === before) continue;
      read += 1;
      NodeAssert.deepEqual(
        placeholdersOf(ts, one.file, after),
        placeholdersOf(ts, one.file, before),
        one.file,
      );
    }
    NodeAssert.ok(read > 0);
  },
);

NodeTest.test(
  "rekeyCatalog preserves existing keys, keeps live splits, prunes dead old keys, and drops residual T3",
  async () => {
    const mod = (await import("./rebrand.ts")) as Record<string, unknown>;
    const rekeyCatalog = mod.rekeyCatalog as
      | ((
          text: string,
          map: {
            readonly pairs: ReadonlyMap<string, string>;
            readonly deadOlds: ReadonlySet<string>;
          },
          options?: {
            readonly id?: string;
            readonly dropAllT3?: boolean;
            readonly pretty?: boolean;
          },
        ) => string)
      | undefined;
    NodeAssert.equal(typeof rekeyCatalog, "function", "rekeyCatalog must be exported");
    const input = JSON.stringify({
      // Normal reworded key: dead old -> new
      old_env: "Umgebung entfernen",
      // Existing target key must never be overwritten; dead old gets pruned
      old_server: "Umgebung",
      new_server: "Server",
      // Split key: old is NOT in deadOlds, so both old and new stay
      split_old: "Anbieter hinzufügen",
      // Cleanly renamed T3 entry: re-keyed cleanly
      t3_clean: "T3 Code konnte nicht gestartet werden",
      // Residual T3 after brand rules: dropped on re-key (not copied to new hash)
      t3_residual: "Dieses T3-Home ist nicht verfügbar",
      // Spanish preposition "a" before T3 Code must stay "a Invincible", never "an Invincible"
      es_prep: "Concede a T3 Code acceso",
      // Unchanged entry stays
      untouched: "Abbrechen",
    });
    const map = {
      pairs: new Map([
        ["new_env", "old_env"],
        ["new_server", "old_server"],
        ["split_new", "split_old"],
        ["t3_clean_new", "t3_clean"],
        ["t3_residual_new", "t3_residual"],
        ["es_prep_new", "es_prep"],
      ]),
      deadOlds: new Set(["old_env", "old_server", "t3_clean", "t3_residual", "es_prep"]),
    };
    const out = JSON.parse(
      rekeyCatalog!(input, map, { id: "/r/apps/web/src/i18n/translations/es.json" }),
    ) as Record<string, string>;
    NodeAssert.equal(out.new_env, "Umgebung entfernen");
    NodeAssert.equal(out.old_env, undefined, "dead old key is pruned");
    NodeAssert.equal(out.new_server, "Server", "existing target key is never overwritten");
    NodeAssert.equal(out.old_server, undefined, "dead old key behind existing target is pruned");
    NodeAssert.equal(out.split_old, "Anbieter hinzufügen", "live split old key stays");
    NodeAssert.equal(out.split_new, "Anbieter hinzufügen", "live split new key added");
    NodeAssert.equal(out.t3_clean_new, "Invincible konnte nicht gestartet werden");
    NodeAssert.equal(out.t3_clean, undefined);
    NodeAssert.equal(out.t3_residual_new, undefined, "residual T3 entry is dropped");
    NodeAssert.equal(out.t3_residual, undefined, "dead residual T3 old key is pruned");
    NodeAssert.equal(out.es_prep_new, "Concede a Invincible acceso");
    NodeAssert.equal(out.untouched, "Abbrechen");
  },
);

NodeTest.test(
  "rekeyMapFor fails loudly when gt's internal extractor modules are missing",
  async () => {
    const mod = (await import("./rebrand.ts")) as Record<string, unknown>;
    const rekeyMapFor = mod.rekeyMapFor as
      | ((appDir: string) => Promise<{ readonly pairs: ReadonlyMap<string, string> }>)
      | undefined;
    NodeAssert.equal(typeof rekeyMapFor, "function", "rekeyMapFor must be exported");
    const fakeApp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rekey-missing-gt-"));
    try {
      NodeFS.mkdirSync(NodePath.join(fakeApp, "node_modules", "gt"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(fakeApp, "node_modules", "gt", "package.json"),
        JSON.stringify({ name: "gt", version: "0.0.0-broken" }),
      );
      await NodeAssert.rejects(
        () => rekeyMapFor!(fakeApp),
        /gt|extractor|ENOENT|Cannot find/i,
        "broken gt install must fail loudly, never return an empty map",
      );
    } finally {
      NodeFS.rmSync(fakeApp, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "rebrandPlugin re-keys web and desktop catalogs at build time without touching source catalogs",
  async (t) => {
    const gtPkg = NodePath.join(ROOT, "apps", "web", "node_modules", "gt", "package.json");
    if (!NodeFS.existsSync(gtPkg)) {
      return t.skip("gt isn't installed here, as in the upstream sync, which runs on Node alone");
    }
    const plugin = rebrandPlugin();
    // Web German catalog
    const webDePath = NodePath.join(ROOT, "apps/web/src/i18n/translations/de.json");
    const webDeRaw = NodeFS.readFileSync(webDePath, "utf8");
    const webResult = (await plugin.transform.handler(webDeRaw, webDePath)) as {
      code: string;
    } | null;
    NodeAssert.ok(webResult, "web de.json must be transformed");
    const webDe = JSON.parse(webResult.code) as Record<string, unknown>;
    // Split key: "Add provider" stays live AND "Add agent" is restored
    NodeAssert.equal(webDe["df0b1926f0b24578"], "Anbieter hinzufügen");
    NodeAssert.equal(webDe["6270a9c7b8e33d4b"], "Anbieter hinzufügen");
    // Existing target key "Server" keeps upstream's "Server"; dead "Environment" key is pruned
    NodeAssert.equal(webDe["c147bd28217fd690"], "Server");
    NodeAssert.equal(webDe["276c164b589875ce"], undefined);
    // Home link moved from 18600b36873c0a35 to 56ca83d7e00799fe with DISPLAY_NAME
    NodeAssert.equal(webDe["56ca83d7e00799fe"], `${DISPLAY_NAME}-Startseite`);
    NodeAssert.equal(webDe["18600b36873c0a35"], undefined);
    // Meaning-changed REWRITTEN_COPY instructions are NOT re-keyed
    NodeAssert.equal(webDe["684c6b4c51431f02"], undefined, "pairing instruction rewrite excluded");
    NodeAssert.equal(webDe["b8202934a70c3f04"], undefined, "dead pairing old key pruned");
    NodeAssert.equal(webDe["797e1de9bb2deae5"], undefined, "phone setup removal rewrite excluded");
    NodeAssert.equal(webDe["f21837892a7c1322"], undefined, "dead phone setup old key pruned");
    // Residual T3 entry ("T3-Connect-Anmeldung") is NOT re-keyed and its dead old key is pruned
    NodeAssert.equal(webDe["b3772ecbf8a53977"], undefined, "residual T3-Connect-Anmeldung dropped");
    NodeAssert.equal(webDe["7ada273df5553bca"], undefined, "dead T3-Connect old key pruned");

    // Desktop German catalog
    const deskDePath = NodePath.join(ROOT, "apps/desktop/src/i18n/translations/de.json");
    const deskDeRaw = NodeFS.readFileSync(deskDePath, "utf8");
    const deskResult = (await plugin.transform.handler(deskDeRaw, deskDePath)) as {
      code: string;
    } | null;
    NodeAssert.ok(deskResult, "desktop de.json must be transformed");
    const deskDe = JSON.parse(deskResult.code) as Record<string, unknown>;
    // "T3 Code failed to start" -> "Invincible failed to start"
    NodeAssert.equal(deskDe["c762352ecc198ee2"], "Invincible konnte nicht gestartet werden");
    NodeAssert.equal(deskDe["eb8939d7f18bd058"], undefined, "dead old desktop key pruned");
    // "This T3 home is unavailable" has residual "T3-Home" -> dropped
    NodeAssert.equal(deskDe["ece34fdca0133f31"], undefined, "residual T3-Home dropped");
    NodeAssert.equal(deskDe["eb7a98801da6a8d7"], undefined, "dead T3-Home old key pruned");
  },
);

NodeTest.test(
  "server-side status wording applies only to scoped server/provider files, keeps renamed() clean, and preserves guards",
  () => {
    const serverFile = "/r/apps/server/src/provider/CodexProvider.ts";
    const providerPkgFile = "/r/packages/provider-core/src/server/failure.ts";

    // Scoping: server/provider status modules match; prompts, logs, MCP, client sources, and non-English catalogs do not.
    for (const included of [
      serverFile,
      "/r/apps/server/src/textGeneration/TextGeneration.ts",
      "/r/apps/server/src/usage/UsageService.ts",
      "/r/apps/server/src/ws.ts",
      "/r/apps/server/src/orchestration-v2/Orchestrator.ts",
      providerPkgFile,
      "/r/packages/provider-cursor/src/server/status.ts",
    ]) {
      NodeAssert.equal(isServerStatusFile(included), true, included);
    }
    for (const excluded of [
      "/r/packages/provider-core/src/server/orchestrationInstructions.ts",
      "/r/apps/server/src/provider/EventNdjsonLogger.ts",
      "/r/apps/server/src/provider/providerStatusCache.ts",
      "/r/apps/server/src/mcp/toolkits/environment/tools.ts",
      "/r/apps/server/src/mcpApps/McpSignIn.ts",
      "/r/apps/web/src/components/Foo.tsx",
      "/r/apps/mobile/src/Foo.tsx",
      "/r/apps/desktop/src/main.ts",
      "/r/apps/web/src/i18n/translations/de.json",
    ]) {
      NodeAssert.equal(isServerStatusFile(excluded), false, excluded);
    }

    // renamed() leaves server status copy untouched so repo-wide KEPT and AST placeholder checks audit every change.
    const codexSignIn =
      '"Codex CLI is not signed in. Sign in from Codex\'s provider settings, or run `codex login`."';
    NodeAssert.equal(renamed(codexSignIn, serverFile), codexSignIn);
    NodeAssert.equal(
      rebrand(codexSignIn, serverFile),
      '"Codex CLI is not signed in. Sign in from Codex\'s agent settings, or run `codex login`."',
    );

    // Representative Tier A + Tier B rewrites.
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        '"Check Settings → Providers → Codex → Binary path."',
        '"Check Settings → Agents → Codex → Binary path."',
      ],
      [
        '"Install it in this environment\'s provider settings."',
        '"Install it in this server\'s agent settings."',
      ],
      [
        '"Run brew update on this environment\'s host, then refresh provider status."',
        '"Run brew update on this server, then refresh agent status."',
      ],
      [
        '"Check this environment\'s server logs for startup errors."',
        '"Check this server\'s logs for startup errors."',
      ],
      [
        '"The login terminal runs on this environment. Detect on the next provider refresh."',
        '"The login terminal runs on this server. Detect on the next agent refresh."',
      ],
      [
        '"The provider needs you to sign in. Sign in from its provider settings."',
        '"The agent needs you to sign in. Sign in from its agent settings."',
      ],
      [
        '"This provider version is incompatible. Use another provider."',
        '"This agent version is incompatible. Use another agent."',
      ],
      ['"Provider sign-in changed."', '"Agent sign-in changed."'],
    ];
    for (const [input, expected] of cases) {
      NodeAssert.equal(renamed(input, providerPkgFile), input);
      NodeAssert.equal(rebrand(input, providerPkgFile), expected);
    }

    // Negative guards: non-agent providers, exact-tested strings, logs, env vars, prompts, and client files stay intact.
    const unchanged: ReadonlyArray<readonly [string, string]> = [
      [serverFile, '"Could not read the management key from its secret provider."'],
      [serverFile, '"Connected, but it did not report any connected upstream providers."'],
      [serverFile, '"The model provider failed the request (HTTP 500)."'],
      [serverFile, '"Provider updated."'],
      [serverFile, '"provider status cache identity mismatch, ignoring"'],
      [serverFile, 'Effect.logWarning("Provider version verification failed", {})'],
      [serverFile, '"Set KEY under environment variables."'],
      [
        "/r/packages/provider-core/src/server/orchestrationInstructions.ts",
        '"Use your native tool when the child uses your provider. Linked environments."',
      ],
      [
        "/r/apps/server/src/mcpApps/McpSignIn.ts",
        "\"docs isn't one of this environment's servers.\"",
      ],
      [
        "/r/apps/web/src/components/Foo.tsx",
        'const note = "Check provider settings in Settings → Providers";',
      ],
      ["/r/apps/web/src/i18n/translations/de.json", '{"k":"provider settings"}'],
    ];
    for (const [file, sample] of unchanged) {
      NodeAssert.equal(rebrand(sample, file), sample, `${file}: ${sample}`);
    }
  },
);

NodeTest.test("every t3_* MCP tool and presentation entry rebrands to inv_*", () => {
  const toolkitsRoot = NodePath.join(ROOT, "apps/server/src/mcp/toolkits");
  const declaredTools: Array<{ readonly file: string; readonly name: string }> = [];
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const at = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(at);
      else if (entry.name.endsWith(".ts") && !entry.name.includes(".test.")) {
        const source = NodeFS.readFileSync(at, "utf8");
        for (const match of source.matchAll(/Tool\.make\("(t3_[a-z0-9_]+)"/g)) {
          declaredTools.push({ file: at, name: match[1]! });
        }
      }
    }
  };
  walk(toolkitsRoot);
  NodeAssert.ok(declaredTools.length > 0, "expected t3_* tools under apps/server/src/mcp/toolkits");
  for (const { file, name } of declaredTools) {
    NodeAssert.equal(
      rebrand(name, file),
      `inv_${name.slice(3)}`,
      `MCP tool ${name} in ${NodePath.relative(ROOT, file)} must rebrand to inv_*`,
    );
  }

  const presentationPath = NodePath.join(ROOT, "packages/shared/src/t3McpToolPresentation.ts");
  const presentationSource = NodeFS.readFileSync(presentationPath, "utf8");
  // The table is T3_MCP_TOOL_DEFINITIONS; T3_MCP_TOOLS only names it.
  const tableMatch = /const T3_MCP_TOOL_DEFINITIONS = \{[\s\S]*?\} satisfies /.exec(
    presentationSource,
  );
  NodeAssert.ok(tableMatch, "T3_MCP_TOOL_DEFINITIONS table must exist");
  const presentedTools = [...tableMatch[0].matchAll(/^\s+(t3_[a-z0-9_]+):/gm)].map(
    (match) => match[1]!,
  );
  NodeAssert.ok(presentedTools.length > 0, "expected t3_* entries in T3_MCP_TOOLS");
  for (const name of presentedTools) {
    NodeAssert.equal(
      rebrand(name, presentationPath),
      `inv_${name.slice(3)}`,
      `T3_MCP_TOOLS key ${name} must rebrand to inv_*`,
    );
  }
});

NodeTest.test(
  "the stock palette's accent is the glass I's ice in what is built, and a theme a user picks keeps its own",
  () => {
    const file = NodePath.join(import.meta.dirname, "..", "apps/web/src/index.css");
    const css = NodeFS.readFileSync(file, "utf8");
    const out = restyled(css, file);
    // Light: a steel ice that takes white text (5.9:1); dark: a pale ice that takes dark text (9.8:1).
    NodeAssert.match(out, /^  --primary: oklch\(0\.5 0\.07 240\);$/m);
    NodeAssert.match(
      out,
      /^    --primary: oklch\(0\.8 0\.06 235\);\n    --primary-foreground: oklch\(0\.2 0\.02 240\);$/m,
    );
    NodeAssert.doesNotMatch(out, /oklch\(0\.488 0\.217 264\)|oklch\(0\.571 0\.21 264\)/);
    // With no theme picked (data-theme-id absent or empty, as the theme layer reads it) the brand mark takes the accent
    // and selected text the focus colour, and nowhere else: a picked theme's mark keeps the text colour, its selection the
    // browser's.
    const stockOnly = [
      ':root:not([data-theme-id]),\n:root[data-theme-id=""] {\n  --brand-mark: var(--primary);\n}\n',
      ':root:not([data-theme-id]) ::selection,\n:root[data-theme-id=""] ::selection {\n',
      "  background-color: color-mix(in oklab, var(--ring) 30%, transparent);\n}\n",
    ].join("");
    NodeAssert.ok(out.endsWith(stockOnly), "the stock palette's own block ends the stylesheet");
    NodeAssert.equal(out.split("--brand-mark").length, 2, "--brand-mark is set in one place");
    NodeAssert.equal(out.split("::selection").length, 3, "::selection only for the stock palette");
    // The theme layer's mapping (a picked theme's colours) is upstream's, byte for byte.
    const themed = (text: string) => text.slice(text.indexOf("html[data-theme-id]"));
    NodeAssert.equal(themed(out.slice(0, out.length - stockOnly.length)), themed(css));
    // The web's mark fills with it, failing over to the text colour, by an inline style: Tailwind scans apps/web, not
    // fork/, so a class in the stand-in would never be generated and the mark would draw in SVG's default black.
    const mark = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "web/T3Wordmark.tsx"),
      "utf8",
    );
    NodeAssert.match(mark, /style=\{\{ fill: "var\(--brand-mark, currentColor\)" \}\}/);
    NodeAssert.doesNotMatch(mark, /className=/);
    // Any other file is left alone; an index.css whose stock accent upstream changed stops the build.
    NodeAssert.equal(restyled(css, "/x/apps/web/src/other.css"), css);
    NodeAssert.throws(
      () => restyled(css.replace("oklch(0.488 0.217 264)", "red"), file),
      /stock palette/,
    );
  },
);
