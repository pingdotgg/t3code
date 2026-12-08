import { describe, expect, it } from "vite-plus/test";

import {
  addedLinesFromDiff,
  baselineEntriesMissingReason,
  collectBaselineEntries,
  findUncoveredT3References,
  findViolations,
} from "./check-rebrand.ts";

const EMPTY_BASELINE = new Set<string>();

const LEGACY_USER_DATA_LINE = `const legacyUserDataDirName = isDevelopment ? "T3 Code (Dev)" : "T3 Code (Alpha)";`;
const REAL_BASELINE = new Set<string>([
  `apps/desktop/src/app/DesktopEnvironment.ts\u0000${LEGACY_USER_DATA_LINE}`,
]);

describe("check-rebrand", () => {
  it("rejects old Connect display copy while preserving compatibility identifiers", () => {
    const violations = findViolations(
      [
        { file: "apps/web/src/example.tsx", line: "<h2>T3 Connect</h2>" },
        { file: "apps/mobile/src/example.tsx", line: 'title: "T3 Connect"' },
        {
          file: "packages/client-runtime/src/example.ts",
          line: 'message: "Sign in to T3 Connect"',
        },
        { file: "docs/user/remote-access.md", line: "## T3 Connect" },
        { file: "apps/web/src/example.tsx", line: "<h2>T2 Connect</h2>" },
        {
          file: "apps/web/src/example.tsx",
          line: 'import { T3ConnectUserProfilePage } from "./T3ConnectUserProfilePage";',
        },
        {
          file: "packages/shared/src/example.ts",
          line: 'const tokenType = "t2-link-challenge+jwt";',
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(Array(4).fill("t2-connect-copy"));
  });

  it("rejects Connect copy outside the client surfaces too", () => {
    const violations = findViolations(
      [
        { file: "packages/contracts/src/relay.ts", line: "// T3 Connect relay link" },
        { file: "AGENTS.md", line: "leaning in fully with T3 Connect" },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-connect-copy", "t2-connect-copy"]);
  });

  it("flags the invented @t3 package scope", () => {
    const violations = findViolations(
      [{ file: "apps/web/src/example.ts", line: `import { x } from "@t3/util";` }],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-scope"]);
  });

  it("flags an unqualified T3 context identity", () => {
    const violations = findViolations(
      [
        {
          file: "apps/server/src/provider/CodexInstallation.ts",
          line: '>()("t3/provider/CodexInstallation") {',
        },
        {
          file: "apps/server/src/sourceControl/GitHubCli.ts",
          line: '  "t3/sourceControl/AllowGitHubReserve",',
        },
        {
          file: "apps/server/src/sourceControl/GitHubCli.ts",
          line: '>()("@t2code/cli/sourceControl/AllowGitHubReserve", {',
        },
        {
          file: "apps/mobile/src/lib/runtime.test.ts",
          line: '  "t3/mobile/test/RuntimeValue",',
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(Array(3).fill("t2-context-identity"));
  });

  it("flags a stale connect route id, not just stale connect copy", () => {
    const violations = findViolations(
      [
        {
          file: "apps/web/src/components/clerk/T2ConnectAccountPages.tsx",
          line: '      __experimental_startPath: "/t3-connect",',
        },
        {
          file: "apps/web/src/components/settings/settingsSearch.ts",
          line: '    id: "t2-connect",',
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-connect-id"]);
  });

  it("rejects a stale setup-script completion sentinel", () => {
    const violations = findViolations(
      [
        {
          file: "apps/server/src/project/ProjectSetupScriptRunner.test.ts",
          line: "const sentinel = /__T3_SETUP_DONE___[0-9a-f]{32}:/.exec(written)?.[0];",
        },
        {
          file: "apps/server/src/project/ProjectSetupScriptRunner.ts",
          line: 'const COMPLETION_SENTINEL_PREFIX = "__T2_SETUP_DONE__";',
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-sentinel"]);
  });

  it("decodes git's C-quoted diff paths, octal bytes included", () => {
    const diff = [
      'diff --git a/x b/"p\\342\\231\\253 dir/x.ts"',
      "index 0000000..1111111 100644",
      "--- /dev/null",
      '+++ "b/p\\342\\231\\253 dir/x.ts"',
      '+const brand = "T2 Code";',
    ].join("\n");
    expect(addedLinesFromDiff(diff)).toEqual([
      { file: "p♫ dir/x.ts", line: 'const brand = "T2 Code";' },
    ]);
  });

  it("flags T3-named paths once per file, including binary assets", () => {
    const violations = findViolations(
      [
        { file: "apps/web/src/components/T3Sidebar.tsx", line: "export function T3Sidebar()" },
        {
          file: "apps/web/src/components/T3Sidebar.tsx",
          line: "export const T3SidebarProps = {};",
        },
        { file: "apps/marketing/public/t3-hero.png", line: "" },
        { file: "packages/shared/src/bit31-ordering.ts", line: "const order = 31;" },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.filter((v) => v.rule.id === "t2-named-path").map((v) => v.file)).toEqual([
      "apps/web/src/components/T3Sidebar.tsx",
      "apps/marketing/public/t3-hero.png",
    ]);
  });

  it("honors baseline path entries and exempt dirs for t3-named paths", () => {
    const entries = [
      { file: "apps/server/scripts/t3-sqlite-state.ts", line: "const x = 1;" },
      { file: ".repos/vendor/t3-note/SKILL.md", line: "let x = 1" },
    ];
    const baseline = new Set<string>([
      ".repos/vendor/t3-note/SKILL.md\u0000",
      "apps/server/scripts/t3-sqlite-state.ts\u0000",
    ]);
    expect(findViolations(entries, baseline)).toEqual([]);
    expect(
      findViolations(entries, EMPTY_BASELINE)
        .filter((v) => v.rule.id === "t2-named-path")
        .map((v) => v.file),
    ).toEqual(["apps/server/scripts/t3-sqlite-state.ts"]);
  });

  it("flags retired wordmark and widget mark references without matching similar module names", () => {
    const violations = findViolations(
      [
        {
          file: "apps/web/src/components/SidebarChrome.tsx",
          line: `import { T3Wordmark } from "../T3Wordmark";`,
        },
        {
          file: "apps/mobile/src/widgets/AgentActivity.tsx",
          line: `<Image assetName="T3Mark" modifiers={[resizable()]} />`,
        },
        {
          file: "packages/shared/src/example.ts",
          line: `import T3MarkdownText from "./T3MarkdownText";`,
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-wordmark-ref", "t2-mark-ref"]);
  });

  it("flags the bare legacy wordmark accessibility labels only", () => {
    const violations = findViolations(
      [
        { file: "apps/web/src/example.tsx", line: `<svg aria-label="T3" />` },
        { file: "apps/mobile/src/example.tsx", line: `<Svg accessibilityLabel='T3' />` },
        { file: "apps/web/src/example.tsx", line: `<svg aria-label="T3 badge" />` },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-wordmark-label", "t2-wordmark-label"]);
  });

  it("flags the retired wordmark path fingerprint without matching a different path", () => {
    const violations = findViolations(
      [
        {
          file: "assets/prod/logo.svg",
          line: `<path d="M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509 M86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44" />`,
        },
        {
          file: "assets/prod/t2-logo.svg",
          line: `<path d="M33.4509 93V47.56H15.5309V37H64.3309 M65.3653 93.96V86.04" />`,
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-wordmark-path"]);
  });

  it("leaves compatibility values and guard fixtures outside the narrow rules", () => {
    const entries = [
      { file: "apps/server/src/runtime.ts", line: `const protocolName = "T3";` },
      { file: "scripts/check-rebrand.ts", line: `const guarded = "T3Wordmark";` },
      { file: "scripts/check-rebrand.test.ts", line: `const fixture = "T3Mark";` },
    ];
    expect(findViolations(entries, EMPTY_BASELINE)).toEqual([]);
  });

  it("flags the upstream root project file", () => {
    const violations = findViolations(
      [
        { file: "t3.json", line: "{" },
        { file: "t3.json", line: '  "scripts": []' },
      ],
      EMPTY_BASELINE,
    );

    expect(violations.map((v) => v.rule.id)).toEqual(["t2-project-file"]);
  });

  it("flags T3 home and T3 server copy in any casing", () => {
    const violations = findViolations(
      [
        {
          file: "apps/server/src/cli/example.ts",
          line: `"  A background service is installed for this T3 home."`,
        },
        { file: "docs/user/example.md", line: "The connected T3 server manages the device hub." },
        { file: "apps/web/src/example.tsx", line: `"not a child of the T3 Server"` },
        { file: "apps/web/src/example.ts", line: "The T2 server chooses tool versions." },
        { file: "packages/shared/src/example.ts", line: `const legacy = "~/.t3";` },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual([
      "t2-home-copy",
      "t2-server-copy",
      "t2-server-copy",
    ]);
  });

  it("flags T3 noun and possessive copy in any casing", () => {
    const violations = findViolations(
      [
        { file: "apps/server/src/example.ts", line: `const fallback = "T3 environment";` },
        {
          file: "packages/client-runtime/src/example.ts",
          line: `create_threads: ["Create", "Creating", "Created", "T3 threads"],`,
        },
        { file: "apps/desktop/src/example.ts", line: "// through the T3 proxy" },
        {
          file: "apps/desktop/gnome-extension/example.js",
          line: "console.warn(`T3 capture unavailable`);",
        },
        { file: "apps/mobile/example.kt", line: "The icon is always the T3 mark" },
        { file: "packages/shared/src/example.ts", line: "A standalone T3 binary runs its CLI" },
        { file: "apps/desktop/src/example.ts", line: "// multiple T3 windows" },
        { file: "apps/web/src/example.ts", line: `return "T3 process";` },
        { file: "apps/server/src/example.ts", line: "// bypasses T3's commands" },
        { file: "apps/web/src/example.ts", line: "The T2 environment label" },
        { file: "apps/server/src/example.ts", line: "// bypasses T2's commands" },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual([
      "t2-noun-copy",
      "t2-noun-copy",
      "t2-noun-copy",
      "t2-noun-copy",
      "t2-noun-copy",
      "t2-noun-copy",
      "t2-noun-copy",
      "t2-noun-copy",
      "t2-possessive-copy",
    ]);
  });

  it("audits bare T3 references that no rule names", () => {
    const entries = [
      { file: "apps/web/src/example.ts", line: `const x = "T3 Connect";`, num: 1 },
      { file: "apps/web/src/example.ts", line: `const x = "a T3 environment";`, num: 2 },
      { file: "apps/web/src/example.ts", line: `const label = "T3 Chat";`, num: 3 },
      { file: "apps/web/src/example.ts", line: `const home = "T3CODE_HOME";`, num: 4 },
      { file: "apps/web/src/example.ts", line: `const scheme = "t3code";`, num: 5 },
      { file: "apps/web/src/example.ts", line: `const name = "T3 Tools Inc.";`, num: 6 },
    ];
    expect(findUncoveredT3References(entries).map((entry) => entry.num)).toEqual([3, 6]);
  });

  it("flags T3 Code copy on added lines", () => {
    const violations = findViolations(
      [{ file: "apps/web/src/example.ts", line: `const TITLE = "T3 Code";` }],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-copy"]);
  });

  it("flags upstream first-party domains while leaving repo URLs and lookalikes alone", () => {
    const violations = findViolations(
      [
        { file: "README.md", line: "Download the desktop app from https://t3.codes/download." },
        { file: "apps/mobile/src/legal.ts", line: `const site = "https://app.t3.codes";` },
        {
          file: "scripts/install.sh",
          line: "curl -fsSL https://nightly.app.t3.codes/install.sh | sh",
        },
        { file: ".agents/skills/rebase-with-upstream/SKILL.md", line: "see https://t3.codes" },
        {
          file: "README.md",
          line: "Releases live at https://github.com/pingdotgg/t3code/releases",
        },
        { file: "docs/example.md", line: `const domain = "not3.codes";` },
        { file: "README.md", line: "The hosted app is https://app.t2.codes" },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(Array(3).fill("t2-first-party-url"));
  });

  it("flags T3Code only outside URLs, owners, and identifiers", () => {
    const entries = [
      { file: "packages/shared/src/example.ts", line: `const NAME = "T3Code";` },
      {
        file: "packages/shared/src/example.ts",
        line: `normalizeGitRemoteUrl("git@github.com:T3Tools/T3Code.git")`,
      },
      { file: "infra/relay/alchemy.run.ts", line: `const relay = "T3CodeRelay";` },
    ];
    expect(findViolations(entries, EMPTY_BASELINE).map((v) => v.line)).toEqual([
      `const NAME = "T3Code";`,
    ]);
  });

  it("flags the upstream CLI scope", () => {
    const violations = findViolations(
      [{ file: "apps/web/src/example.ts", line: `import cli from "@t3code/cli";` }],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-cli-scope"]);
  });

  it("flags the upstream wire protocol ids", () => {
    const violations = findViolations(
      [
        {
          file: "packages/shared/src/example.ts",
          line: `issuer: "t3-env:env_123"`,
        },
        {
          file: "packages/shared/src/example.ts",
          line: `AND payload_json LIKE '%t3-citation://%'`,
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-protocol-id", "t2-protocol-id"]);
  });

  it("flags the upstream internal package scope", () => {
    const violations = findViolations(
      [
        { file: "apps/web/src/example.ts", line: `import { Overview } from "@t3tools/contracts";` },
        {
          file: "packages/shared/src/example.ts",
          line: `import { hostProcess } from "@t3tools/shared/hostProcess";`,
        },
        { file: "apps/web/src/example.ts", line: `appId: "com.t3tools.t3code"` },
        { file: "apps/web/src/example.ts", line: `git@github.com:T3Tools/T3Code.git` },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual([
      "t3tools-scope",
      "t3tools-scope",
      "t3tools-brand",
    ]);
  });

  it("flags half-renamed references but not real owner and repo combinations", () => {
    const violations = findViolations(
      [
        { file: "README.md", line: "https://github.com/pingdotgg/t2code/discussions" },
        { file: "docs/example.md", line: "git@github.com:ashutoshpw/t3code.git" },
        { file: "apps/mobile/src/example.ts", line: `const bundleId = "com.t2tools.t2code";` },
        { file: "apps/web/src/sidebar.test.ts", line: `repository: "pingdotgg/t2code"` },
        { file: "README.md", line: "https://github.com/pingdotgg/t3code/releases" },
        { file: "README.md", line: "https://github.com/ashutoshpw/t2code/releases" },
        {
          file: "apps/mobile/modules/t2-terminal/android/build.gradle",
          line: "group = 'com.t2tools.terminal'",
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(Array(4).fill("t2-half-rename"));
  });

  it("flags repository-owned t3tools metadata while retaining upstream repository fixtures", () => {
    const violations = findViolations(
      [
        { file: "apps/mobile/src/example.ts", line: `const homepage = "https://t3tools.com";` },
        { file: "apps/web/src/example.ts", line: `namespace: "t3tools-composer-editor"` },
        {
          file: "packages/shared/src/git.test.ts",
          line: `git@github.com:T3Tools/T3Code.git`,
        },
        {
          file: "apps/web/src/example.ts",
          line: `const metadata = "https://github.com/t3tools/t3code (com.t3tools.t3code)";`,
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual([
      "t3tools-brand",
      "t3tools-brand",
      "t3tools-brand",
    ]);
  });

  it("flags the upstream port including separator literals", () => {
    const violations = findViolations(
      [
        { file: "apps/server/src/example.ts", line: `const PORT = 3773;` },
        { file: "apps/server/src/example.test.ts", line: `assert.equal(offset, 13_773)` },
        { file: "apps/server/src/example.ts", line: `const PORT = 3772;` },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-port", "t2-port"]);
  });

  it("flags every quoted legacy scheme line, including dual registrations", () => {
    const violations = findViolations(
      [
        { file: "apps/desktop/src/app/NewWindow.ts", line: `scheme: "t3code",` },
        {
          file: "apps/desktop/src/electron/ElectronProtocol.ts",
          line: `export const DESKTOP_PRODUCTION_SCHEME = "t3code";`,
        },
        {
          file: "scripts/build-desktop-artifact.ts",
          line: `schemes: ["t2code", "t2code-dev", "t3code", "t3code-dev"],`,
        },
        { file: "apps/mobile/src/example.test.ts", line: `title: "t3code",` },
      ],
      EMPTY_BASELINE,
    );
    expect(violations).toHaveLength(3);
    expect(new Set(violations.map((v) => v.rule.id))).toEqual(new Set(["t2-scheme"]));
  });

  it("flags the legacy preview scheme except storage partition names", () => {
    const violations = findViolations(
      [
        { file: "apps/mobile/src/App.tsx", line: `"t3code-preview://",` },
        {
          file: "apps/desktop/src/preview/Partition.ts",
          line: `partition: "persist:t3code-preview-abc123",`,
        },
        { file: "apps/web/src/example.ts", line: `scheme: "t3code-preview"` },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.file)).toEqual([
      "apps/mobile/src/App.tsx",
      "apps/web/src/example.ts",
    ]);
  });

  it("flags storage keys that kept the upstream namespace", () => {
    const violations = findViolations(
      [
        { file: "apps/web/src/store.ts", line: 'const KEY = "t3code:sidebar:expanded";' },
        {
          file: "apps/web/src/onboarding/welcomeState.ts",
          line: "  `t3code:welcome-import-selection:${environmentId}`;",
        },
        { file: "apps/web/src/Panel.tsx", line: 'widthStorageKey="t3code:workflow-pane-width"' },
        {
          file: "apps/web/src/example.ts",
          line: 'localStorage.setItem("t3code:theme", "dark");',
        },
        {
          file: "scripts/scenarios/a.e2e.ts",
          line: 'if (key !== "t3code:closed-views:v2") return;',
        },
        { file: "infra/task-cache/src/Cache.ts", line: "  key: `t3code:${operation}`," },
        { file: "apps/web/src/store.ts", line: 'const KEY = "t2code:sidebar:expanded";' },
        {
          file: "apps/web/src/upstream.ts",
          line: 'const url = "https://github.com/pingdotgg/t3code/blob/main/docs";',
        },
        {
          file: "apps/desktop/src/preview/Partition.ts",
          line: `partition: "persist:t3code-preview-abc123",`,
        },
        {
          file: "apps/desktop/src/legacyLocalStorageMerge.ts",
          line: 'const PROMPT_STASH_KEY = "t3code:prompt-stash:v2";',
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations).toHaveLength(6);
    expect(new Set(violations.map((v) => v.rule.id))).toEqual(new Set(["t2-key-namespace"]));
  });

  it("honors baseline entries for known legacy-compat strings", () => {
    const entries = [
      { file: "apps/desktop/src/app/DesktopEnvironment.ts", line: LEGACY_USER_DATA_LINE },
    ];
    expect(findViolations(entries, REAL_BASELINE)).toEqual([]);
    expect(findViolations(entries, EMPTY_BASELINE).map((v) => v.rule.id)).toEqual(["t2-copy"]);
  });

  it("exempts fork tooling describing upstream and upstream-owned modules", () => {
    const violations = findViolations(
      [
        {
          file: ".agents/skills/rebase-with-upstream/SKILL.md",
          line: "onto upstream T3 Code (pingdotgg/t3code)",
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations).toEqual([]);
  });

  it("flags legacy env names outside the compat surfaces", () => {
    const violations = findViolations(
      [
        { file: "apps/server/src/cli/config.ts", line: 'Config.String("T3CODE_HOME")' },
        { file: "packages/ssh/src/tunnel.ts", line: "T3_ARCHIVE_VERSION=@@T3_ARCHIVE_VERSION@@" },
        { file: "apps/web/src/example.ts", line: "process.env.T3_RELEASE_BASE_URL" },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(Array(3).fill("t2-env-name"));
  });

  it("flags former retained T3 identifiers after the migration removed them", () => {
    const violations = findViolations(
      [
        {
          file: "packages/shared/src/themePalettes.ts",
          line: "export const T3_CHAT_THEME: ThemeDefinition = {",
        },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(["t2-env-name"]);
  });

  it("keeps only current violations in a refreshed baseline", () => {
    const entries = collectBaselineEntries(
      [
        { file: "README.md", line: "See https://t3.codes", num: 1 },
        { file: "README.md", line: "The hosted app is https://app.t2.codes", num: 2 },
        { file: "docs/guide.md", line: "plain T2 copy", num: 1 },
      ],
      ["README.md", "docs/guide.md", "apps/web/src/T3Sidebar.tsx"],
    );
    const expected = [
      { file: "README.md", line: "See https://t3.codes", reason: "" },
      { file: "apps/web/src/T3Sidebar.tsx", line: "", reason: "" },
    ].sort((a, b) => a.file.localeCompare(b.file) || a.line.localeCompare(b.line));
    expect(entries).toEqual(expected);
  });

  it("honors baseline entries for legacy env fallback lines", () => {
    const legacyFallbackLine = '["T2CODE_HOME", firstSet("T2CODE_HOME", "T3CODE_HOME")],';
    const entries = [
      { file: "apps/desktop/scripts/electron-launcher.mjs", line: legacyFallbackLine },
    ];
    expect(findViolations(entries, EMPTY_BASELINE).map((v) => v.rule.id)).toEqual(["t2-env-name"]);
    expect(
      findViolations(
        entries,
        new Set([`apps/desktop/scripts/electron-launcher.mjs\u0000${legacyFallbackLine}`]),
      ),
    ).toEqual([]);
  });

  it("flags upstream's npm identity but not the fork's package or manifest key", () => {
    const violations = findViolations(
      [
        { file: "docs/a.md", line: "run `npm view t3 version`" },
        { file: "apps/server/src/a.ts", line: "const spec = `t3@${version}`;" },
        {
          file: "apps/server/src/a.ts",
          line: 'const url = "https://registry.npmjs.org/t3/latest";',
        },
        { file: "apps/server/src/a.ts", line: "const head = manifest.t3code?.databaseMigration;" },
        { file: "apps/server/src/b.ts", line: "  t3code: Schema.optionalKey(Schema.Unknown)," },
        { file: "apps/server/src/a.ts", line: "const spec = `@t2code/cli@${version}`;" },
        { file: "apps/server/src/a.ts", line: "const head = manifest.t2code?.databaseMigration;" },
        { file: "packages/shared/src/cliRelease.ts", line: "decoded?.t3code" },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(Array(5).fill("t2-npm-identity"));
  });

  it("flags upstream hosts and ids, and decodes Clerk publishable keys", () => {
    const violations = findViolations(
      [
        { file: "a.ts", line: 'Config.withDefault("https://ingest.t3.codes")' },
        { file: "a.ts", line: "url: https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454" },
        { file: "a.ts", line: 'appleTeamId: "ARK85ZXQ4Z"' },
        { file: "app.config.ts", line: '  owner: "pingdotgg",' },
        { file: ".task-cache.json", line: "https://t3-task-cache.pinglabs.workers.dev/p" },
        { file: ".env.example", line: "KEY=pk_live_Y2xlcmsudDMuY29kZXMk" },
        { file: ".env.example", line: "KEY=pk_live_Y2xlcmsudDIuY29kZXMk" },
        { file: "a.ts", line: 'const POSTHOG_KEY = "phc_XOWci4oZabc";' },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => [v.rule.id, v.rule.level])).toEqual([
      ["t2-first-party-url", undefined],
      ["t2-upstream-host", undefined],
      ["t2-upstream-host", undefined],
      ["t2-upstream-host", undefined],
      ["t2-upstream-host", undefined],
      ["t2-clerk-key", undefined],
      ["t2-upstream-posthog-key", "warn"],
    ]);
  });

  it("flags workflow conditions on an upstream repository", () => {
    const violations = findViolations(
      [
        { file: ".github/workflows/a.yml", line: "if: github.repository == 'pingdotgg/t3code'" },
        { file: ".github/actions/a.yml", line: "if: github.repository_owner == 'pingdotgg'" },
        { file: ".github/workflows/a.yml", line: "if: github.repository == 'ashutoshpw/t2code'" },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual(Array(2).fill("t2-repository-condition"));
  });

  it("flags half-renamed repos and upstream PR links in tests and .agents too", () => {
    const violations = findViolations(
      [
        { file: "a.test.ts", line: "https://github.com/pingdotgg/t2code/actions" },
        { file: ".agents/skills/x/SKILL.md", line: "see github.com/pingdotgg/t2code/compare" },
        {
          file: ".agents/skills/x/SKILL.md",
          line: "see https://github.com/someone/t2code/pull/42",
        },
        { file: "a.test.ts", line: "https://github.com/ashutoshpw/t2code/pull/9" },
      ],
      EMPTY_BASELINE,
    );
    expect(violations.map((v) => v.rule.id)).toEqual([
      "t2-half-rename",
      "t2-half-rename",
      "t2-upstream-pr-link",
    ]);
  });

  it("exempts only the named legacy modules, and scans .agents and tests", () => {
    const line = 'const home = path.join(os.homedir(), ".t3"); // T3CODE_HOME';
    expect(
      findViolations(
        [
          { file: "packages/shared/src/legacyT3Identity.ts", line },
          { file: "apps/desktop/src/legacyLocalStorageMerge.ts", line: "T3 Code (Alpha)" },
        ],
        EMPTY_BASELINE,
      ),
    ).toEqual([]);
    expect(
      findViolations(
        [
          { file: "packages/shared/src/other.ts", line },
          { file: ".agents/skills/contribution-triage/SKILL.md", line: "Welcome to T3 Code" },
          { file: "apps/web/src/a.test.ts", line: "Welcome to T3 Code" },
        ],
        EMPTY_BASELINE,
      ).map((v) => v.file),
    ).toEqual([
      "packages/shared/src/other.ts",
      ".agents/skills/contribution-triage/SKILL.md",
      "apps/web/src/a.test.ts",
    ]);
  });

  it("requires a written reason on every baseline entry", () => {
    const entries = [
      { file: "a", line: "x", reason: "" },
      { file: "b", line: "y", reason: "   " },
      { file: "c", line: "z", reason: "recorded fixture, not the upstream port" },
    ];
    expect(baselineEntriesMissingReason(entries).map((e) => e.file)).toEqual(["a", "b"]);
  });
});
