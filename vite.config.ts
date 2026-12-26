import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import * as NodeURL from "node:url";
import { remoteCacheUrl } from "./infra/task-cache/src/remoteCache.ts";
import { cachedTestInclude, cachedTestTasks } from "./scripts/lib/cached-tests.ts";
import { cliTestFiles } from "./scripts/lib/cli-test-files.ts";
import { testWorkerLimit } from "./packages/shared/src/testing/workerLimit.ts";
import legacyMockSoupAllowlist from "./oxlint-plugin-t3code/legacy-mock-soup-allowlist.json" with { type: "json" };
import cueLintBurnDown from "./scripts/cue-lint-burndown.json" with { type: "json" };
import { mobileDepsInstalled } from "./scripts/lib/mobile-app.ts";

// Cue tests written for jsdom and react-test-renderer before upstream
// moved web DOM tests to the browser project. Move each to
// *.browser.test.{ts,tsx} and drop it here.
const CUE_LEGACY_DOM_TESTS: Array<string> = [
  "apps/web/src/composerFooter/compactComposer.test.tsx",
  "apps/web/src/uiAnalytics.test.ts",
  "apps/web/src/components/ProviderUpdateLaunchNotification.lifecycle.test.tsx",
  "apps/web/src/components/settings/CodexSetupSection.test.tsx",
  "apps/web/src/components/settings/ProviderAuthenticationSection.test.tsx",
  "apps/web/src/composerContextRow/ThreadHeaderProjects.test.tsx",
  "apps/web/src/composerContextRow/CueComposerContextRow.test.tsx",
  "apps/web/src/composerContextRow/chatHeader.test.tsx",
  "apps/web/src/composerContextRow/draftHeroProjectPicker.test.tsx",
  "apps/web/src/composerFooter/CueComposerFooter.test.tsx",
  "apps/web/src/composerFooter/composerLookChromium.test.tsx",
  "apps/web/src/onboardingSurface/FirstRunAgent.test.tsx",
  "apps/web/src/onboardingSurface/CueOnboarding.test.tsx",
  "apps/web/src/product/tasksSurface.test.tsx",
  "apps/web/src/product/terminalSurface.test.tsx",
  "apps/web/src/product/terminalSurfaceTab.test.tsx",
  "apps/web/src/sidebarMetrics/sidebarAlignment.test.tsx",
  "apps/web/src/sidebarProjects/SidebarProjectsSection.test.tsx",
  "apps/web/src/sidebarProjects/newThreadShortcut.test.tsx",
  "apps/web/src/sidebarThreadRow/SidebarCompactThreadRow.test.tsx",
  "apps/web/src/sidebarThreadRow/SidebarThreadProjectIcons.test.tsx",
  "apps/web/src/sidebarThreadRow/ThreadStatusLabel.test.tsx",
  "packages/tasks-web/src/markdown/markdownEditorSession.test.ts",
];

const DOM_TEST_ENVIRONMENT_ALLOWLIST: Array<string> = [...CUE_LEGACY_DOM_TESTS];

const TEST_EXCLUDE = [
  "**/.repos/**",
  "**/.t3/**",
  "**/node_modules/**",
  "**/dist/**",
  "**/dist-electron/**",
  "**/.{idea,git,cache,output,temp}/**",
];

// Directories whose tests belong to a package's own test config. desktop also
// owns the kde-snap-shot tests through its `include`.
const TEST_CONFIG_PACKAGES = [
  "apps/desktop",
  "apps/mobile",
  "apps/mobile-nitro",
  "apps/server",
  "apps/web",
  "packages/client-runtime",
  "packages/tasks-web",
];

// `vp test run <file>` from the repo root hands each file to its package's
// config. Packages that borrow this config (`--config ../../vite.config.ts`) run
// from their own directory, as CI does, so they keep one plain project.
const isRepoRootTestRun = process.cwd() === import.meta.dirname;

// Setting up every package's project costs 5-20 s; a run that names test files
// only needs the projects that own them.
const ownedTestProjects = await (async () => {
  const files = isRepoRootTestRun ? await cliTestFiles() : undefined;
  if (!files) return undefined;
  const owner = (file: string) => {
    if (file.startsWith("native/kde-snap-shot/")) return "apps/desktop";
    return TEST_CONFIG_PACKAGES.find((dir) => file.startsWith(`${dir}/`)) ?? "root";
  };
  return new Set(files.map(owner));
})();
const includesTestProject = (project: string) => ownedTestProjects?.has(project) ?? true;
const cachedInclude = await cachedTestInclude();

const RESTRICTED_IMPORT_PATHS = [
  {
    name: "react-native",
    importNames: ["FlatList"],
    message:
      "Use LegendList from @legendapp/list/react-native, with renderScrollComponent={NativeScrollView} in a screen. Pass whatever renderItem reads through extraData: rows only re-render when their item or extraData changes.",
  },
  {
    name: "@t3tools/client-runtime",
    message:
      "Import from an explicit @t3tools/client-runtime/* subpath. The package has no root export.",
  },
  {
    name: "@t3tools/contracts",
    message:
      "Import from an explicit @t3tools/contracts/* subpath. The package has no root export: a barrel loads every schema.",
  },
  {
    name: "@pierre/diffs/react",
    importNames: ["CodeView"],
    message: "Use StyledDiffCodeView so web diff surfaces share styling and virtualized geometry.",
  },
  {
    name: "react-native-screens",
    importNames: ["ScrollViewMarker"],
    message:
      "Use NativeScrollViewMarker or NativeScrollView (src/native/NativeScrollViewMarker.tsx): they carry the header's scroll-edge blur under the Duo's vertical bar.",
  },
  {
    name: "react-native",
    importNames: ["RefreshControl"],
    message:
      "Use RefreshControl from src/components/ui/RefreshControl: Android bottom sheets own the pull at the top, so it steps aside there.",
  },
];

const RESTRICTED_UI_VARIANT_PATTERNS = [
  {
    group: ["**/components/ui/*", "**/ui/*", "./ui/*"],
    importNames: ["buttonVariants", "toggleVariants", "badgeVariants", "selectTriggerVariants"],
    message:
      "Render the components/ui export instead of borrowing its class recipe (render={<Button …/>}, SelectButton, ToggleGroup).",
  },
];

const RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS = {
  name: "lucide-react",
  importNames: [
    "GitMerge",
    "GitMergeIcon",
    "GitPullRequest",
    "GitPullRequestIcon",
    "GitPullRequestArrow",
    "GitPullRequestArrowIcon",
    "GitPullRequestClosed",
    "GitPullRequestClosedIcon",
    "GitPullRequestDraft",
    "GitPullRequestDraftIcon",
    "GitPullRequestCreate",
    "GitPullRequestCreateIcon",
    "GitPullRequestCreateArrow",
    "GitPullRequestCreateArrowIcon",
  ],
  message:
    "Pick a glyph by meaning from PullRequestGlyph in apps/web/src/components/pullRequest/pullRequestIcons.tsx so every surface draws the same pull request the same way.",
};

// Vite+ supports remote configuration before its published types include it.
const cacheUrl = remoteCacheUrl(import.meta.dirname);
const taskCacheConfig = {
  scripts: false,
  ...(cacheUrl ? { remote: { url: cacheUrl } } : {}),
};

// Every Effect diagnostic is listed: an unlisted one runs at its upstream default.
const EFFECT_RULES = {
  "effecttsgo/abort-controller-in-effect": "error",
  "effecttsgo/acquire-release-disposable": "error",
  "effecttsgo/all-of-map-to-for-each": "error",
  "effecttsgo/any-unknown-in-error-context": "error",
  "effecttsgo/api-stability-leak": "off",
  "effecttsgo/async-function": "off",
  "effecttsgo/catch-all-tag-dispatch-to-catch-tag": "error",
  "effecttsgo/catch-all-to-map-error": "error",
  "effecttsgo/catch-chain-to-first-success-of": "error",
  "effecttsgo/catch-conditional-refail-to-catch-if": "error",
  "effecttsgo/catch-die-to-or-die": "error",
  "effecttsgo/catch-if-tag-to-catch-tag": "error",
  "effecttsgo/catch-refail-to-tap-error": "error",
  "effecttsgo/catch-tag-to-catch-reason": "error",
  "effecttsgo/catch-to-ignore": "error",
  "effecttsgo/catch-to-or-else-succeed": "error",
  "effecttsgo/catch-unfailable-effect": "error",
  "effecttsgo/class-self-mismatch": "error",
  "effecttsgo/crypto-random-uuid": "error",
  "effecttsgo/crypto-random-uuid-in-effect": "error",
  "effecttsgo/deterministic-keys": "error",
  "effecttsgo/duplicate-package": "error",
  "effecttsgo/effect-do-notation": "off",
  "effecttsgo/effect-fn-iife": "error",
  "effecttsgo/effect-fn-implicit-any": "error",
  "effecttsgo/effect-fn-opportunity": "error",
  "effecttsgo/effect-gen-uses-adapter": "error",
  "effecttsgo/effect-in-failure": "error",
  "effecttsgo/effect-in-void-success": "error",
  "effecttsgo/effect-map-flatten": "error",
  "effecttsgo/effect-map-void": "error",
  "effecttsgo/effect-sleep-zero-to-yield-now": "error",
  "effecttsgo/effect-succeed-with-undefined": "error",
  "effecttsgo/effect-succeed-with-void": "error",
  "effecttsgo/effect-try-without-catch": "error",
  "effecttsgo/error-payload-shadows-name": "error",
  "effecttsgo/experimental-api-usage": "off",
  "effecttsgo/extends-native-error": "error",
  "effecttsgo/fail-cause-to-constructor": "error",
  "effecttsgo/flat-map-conditional-to-filter-or-fail": "error",
  "effecttsgo/flat-map-identity-to-flatten": "error",
  "effecttsgo/flat-map-ignored-param-to-and-then": "error",
  "effecttsgo/flat-map-map-to-zip-with": "error",
  "effecttsgo/flat-map-provide-service-to-provide-service-effect": "error",
  "effecttsgo/flat-map-to-map": "error",
  "effecttsgo/flat-map-to-tap": "error",
  "effecttsgo/floating-effect": "error",
  "effecttsgo/floating-effect-in-vitest": "error",
  "effecttsgo/for-loop-push-to-for-each": "error",
  "effecttsgo/generic-effect-services": "error",
  "effecttsgo/global-console": "error",
  "effecttsgo/global-console-in-effect": "error",
  "effecttsgo/global-date": "error",
  "effecttsgo/global-date-in-effect": "error",
  "effecttsgo/global-error-in-effect-catch": "error",
  "effecttsgo/global-error-in-effect-failure": "error",
  "effecttsgo/global-fetch": "error",
  "effecttsgo/global-fetch-in-effect": "error",
  "effecttsgo/global-json": "off",
  "effecttsgo/global-json-in-effect": "error",
  "effecttsgo/global-random": "error",
  "effecttsgo/global-random-in-effect": "error",
  "effecttsgo/global-timers": "error",
  "effecttsgo/global-timers-in-effect": "error",
  "effecttsgo/instance-of-schema": "error",
  "effecttsgo/layer-merge-all-with-dependencies": "error",
  "effecttsgo/lazy-effect": "off",
  "effecttsgo/lazy-promise-in-effect-sync": "error",
  "effecttsgo/leaking-requirements": "error",
  "effecttsgo/manual-metric-tap-to-track": "error",
  "effecttsgo/map-const-to-as": "error",
  "effecttsgo/map-map-error-to-map-both": "off",
  "effecttsgo/map-some-catch-no-such-element": "error",
  "effecttsgo/map-some-to-as-some": "error",
  "effecttsgo/match-boolean-to-is-success": "error",
  "effecttsgo/match-effect-to-map-both": "error",
  "effecttsgo/match-effect-to-match": "error",
  "effecttsgo/match-to-result-or-option": "error",
  "effecttsgo/missed-pipeable-opportunity": "off",
  "effecttsgo/missing-concurrency-option": "off",
  "effecttsgo/missing-effect-context": "error",
  "effecttsgo/missing-effect-error": "error",
  "effecttsgo/missing-effect-service-dependency": "error",
  "effecttsgo/missing-layer-context": "error",
  "effecttsgo/missing-pipeable-signature": "off",
  "effecttsgo/missing-return-yield-star": "error",
  "effecttsgo/missing-star-in-yield-effect-gen": "error",
  "effecttsgo/multiple-catch-tag": "error",
  "effecttsgo/multiple-effect-provide": "error",
  "effecttsgo/nested-effect-gen-yield": "error",
  "effecttsgo/new-promise": "off",
  "effecttsgo/new-schema-class": "off",
  "effecttsgo/node-builtin-import": "error",
  "effecttsgo/non-object-effect-service-type": "error",
  "effecttsgo/obsolete-match-import": "error",
  "effecttsgo/obsolete-schema-import": "error",
  "effecttsgo/on-exit-failure-to-on-error": "error",
  "effecttsgo/option-match-to-from-option": "error",
  "effecttsgo/outdated-api": "error",
  "effecttsgo/overridden-schema-constructor": "error",
  "effecttsgo/prefer-barrel-import": "off",
  "effecttsgo/prefer-effect-array": "off",
  "effecttsgo/prefer-effect-number": "off",
  "effecttsgo/prefer-effect-record": "off",
  "effecttsgo/prefer-effect-string": "off",
  "effecttsgo/prefer-namespace-import": "error",
  "effecttsgo/prefer-schema-over-json": "off",
  "effecttsgo/prefer-schema-tagged-error": "error",
  "effecttsgo/prefer-schema-type-property": "error",
  "effecttsgo/prefer-succeed-some-or-none": "error",
  "effecttsgo/prefer-typed-schema-decoder": "error",
  "effecttsgo/prefer-unsafe-constructor": "error",
  "effecttsgo/process-env": "off",
  "effecttsgo/process-env-in-effect": "error",
  "effecttsgo/promise-all-in-effect": "error",
  "effecttsgo/promise-in-effect-success": "error",
  "effecttsgo/promise-race-in-effect": "error",
  "effecttsgo/provide-layer-succeed-to-provide-service": "error",
  "effecttsgo/provide-merge-all-to-array": "off",
  "effecttsgo/race-first-with-sleep-to-timeout": "error",
  "effecttsgo/redundant-map-error": "error",
  "effecttsgo/redundant-or-die": "error",
  "effecttsgo/redundant-schema-tag-identifier": "error",
  "effecttsgo/result-match-to-from-result": "error",
  "effecttsgo/return-effect-in-gen": "off",
  "effecttsgo/run-effect-inside-effect": "error",
  "effecttsgo/run-of-exit-to-run-exit": "error",
  "effecttsgo/schema-class-missing-brand": "off",
  "effecttsgo/schema-class-object-literal": "error",
  "effecttsgo/schema-literal-non-finite": "error",
  "effecttsgo/schema-number": "off",
  "effecttsgo/schema-opaque-instance-member": "error",
  "effecttsgo/schema-struct-with-tag": "error",
  "effecttsgo/schema-sync": "off",
  "effecttsgo/schema-sync-in-effect": "error",
  "effecttsgo/schema-union-of-literals": "off",
  "effecttsgo/scope-in-layer-effect": "error",
  "effecttsgo/service-not-as-class": "off",
  "effecttsgo/sql-tagged-row-type-to-sql-schema": "off",
  "effecttsgo/strict-boolean-expressions": "off",
  "effecttsgo/strict-effect-provide": "off",
  "effecttsgo/suspend-fail-to-fail-sync": "error",
  "effecttsgo/sync-to-succeed": "error",
  "effecttsgo/timeout-catch-tag-to-timeout-or-else": "error",
  "effecttsgo/try-catch-in-effect-gen": "error",
  "effecttsgo/type-union-to-schema-union": "off",
  "effecttsgo/unknown-in-effect-catch": "error",
  "effecttsgo/unnecessary-arrow-block": "off",
  "effecttsgo/unnecessary-effect-gen": "error",
  "effecttsgo/unnecessary-fail-yieldable-error": "error",
  "effecttsgo/unnecessary-pipe": "error",
  "effecttsgo/unnecessary-pipe-chain": "error",
  "effecttsgo/unnecessary-typeof-type": "error",
  "effecttsgo/unsafe-effect-type-assertion": "error",
  "effecttsgo/unstable-api-usage": "off",
  "effecttsgo/yield-in-call-argument": "off",
} as const;

export const lintIgnorePatterns = [
  ".repos",
  ".repos/**",
  "infra/task-cache/vendor/**",
  "dist",
  "dist-electron",
  "node_modules",
  "pnpm-lock.yaml",
  "*.tsbuildinfo",
  "**/routeTree.gen.ts",
  "**/*.graphql.ts",
  "packages/source-control-github/schema/**",
  "apps/server/schema/**",
  "apps/mobile/android/**",
  "apps/mobile/ios/**",
  "apps/mobile/uniwind-types.d.ts",
  // These re-export nitrogen output, which exists only after a native prepare.
  "apps/mobile-nitro/Modules/**/*.nitro.ts",
];

// Registered always so a disable comment for intentional English counts as used.
// `vp run i18n:untranslated` runs it alone through vite.i18n-audit.config.ts.
export const untranslatedCopy = {
  files: [
    "apps/web/src/**",
    "apps/mobile/src/**",
    "apps/mobile-nitro/src/**",
    "packages/client-runtime/src/**",
  ],
  excludeFiles: [
    "**/*.{test,spec,story,bench}.{ts,tsx}",
    "**/{test,testkit,testing,fixtures}/**",
    "**/*.test-fixtures.ts",
    "**/{test-fixtures,*TestFixtures}.ts",
    "apps/mobile/src/features/development/**",
    "packages/client-runtime/src/rpc/**",
    // Cue: fixture states for UI captures and browser tests.
    "apps/web/src/uiStates/**",
  ],
  rules: { "t3code/no-untranslated-copy": "error" as const },
};

export default defineConfig({
  run: {
    cache: taskCacheConfig,
    tasks: {
      ...cachedTestTasks(process.env.T3_CACHED_TESTS_FILE),
    },
  },
  resolve: {
    alias: {
      "~": NodeURL.fileURLToPath(new URL("./apps/web/src", import.meta.url)),
    },
  },
  test: {
    ...testWorkerLimit(),
    environment: "node",
    // Fixture subprocesses must not inherit the outer task runner’s cache policy.
    env: { VP_REMOTE_CACHE: "off", VP_REMOTE_CACHE_URL: "", T3_CACHED_TEST_INCLUDE: "" },
    include: cachedInclude ?? ["**/*.{test,spec,story}.?(c|m)[jt]s?(x)"],
    exclude: TEST_EXCLUDE,
    hookTimeout: 60_000,
    testTimeout: 60_000,
    allowOnly: !process.env.CI,
    // Flaky tests are fixed, not retried.
    retry: 0,
    fakeTimers: {
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "clearImmediate",
        "Date",
        "performance",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
      ],
    },
    setupFiles: [
      NodeURL.fileURLToPath(
        new URL("./packages/shared/src/testing/longTempDir.ts", import.meta.url),
      ),
      NodeURL.fileURLToPath(
        new URL("./packages/shared/src/testing/providerEnv.ts", import.meta.url),
      ),
      NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/gitEnv.ts", import.meta.url)),
      NodeURL.fileURLToPath(new URL("./packages/shared/src/testing/i18n.ts", import.meta.url)),
    ],
    ...(isRepoRootTestRun
      ? {
          projects: [
            ...TEST_CONFIG_PACKAGES.filter(
              (dir) =>
                includesTestProject(dir) &&
                (dir !== "apps/mobile" || mobileDepsInstalled(import.meta.dirname)),
            ),
            ...(includesTestProject("root")
              ? [
                  {
                    extends: true,
                    test: {
                      name: "root",
                      exclude: [
                        ...TEST_EXCLUDE,
                        ...TEST_CONFIG_PACKAGES.map((dir) => `${dir}/**`),
                        "native/kde-snap-shot/**",
                      ],
                    },
                  },
                ]
              : []),
          ],
        }
      : {}),
  },
  staged: {
    // In order, so lint reads the formatted file. CI lint failures cost a full round trip.
    "*": ["vp fmt --no-error-on-unmatched-pattern", "node scripts/lint-staged.ts"],
  },
  fmt: {
    ignorePatterns: [
      ".repos/**",
      "infra/task-cache/vendor/**",
      // Macroscope requires one glob per line; Markdown formatting corrupts it.
      ".macroscope/ignore.md",
      ".alchemy",
      "dist",
      "dist-electron",
      "node_modules",
      "pnpm-lock.yaml",
      "*.tsbuildinfo",
      "**/routeTree.gen.ts",
      "**/*.graphql.ts",
      "packages/source-control-github/schema/**",
      "apps/server/schema/**",
      "apps/mobile/android/**",
      "apps/mobile/ios/**",
      "apps/mobile/uniwind-types.d.ts",
      // Vendored and generated C.
      "apps/mobile/modules/t3-highlights/Vendor/**",
      "apps/mobile/modules/t3-highlights/cpp/generated/**",
      "apps/mobile/modules/t3-highlights/nitrogen/generated/**",
      "apps/mobile-nitro/Modules/T3Highlights/lexer/Vendor/**",
      "apps/mobile-nitro/Modules/T3Highlights/lexer/generated/**",
      "*.icon/**",
    ],
    sortPackageJson: {},
    overrides: [
      {
        files: [".devcontainer/devcontainer.json"],
        options: {
          trailingComma: "none",
        },
      },
      {
        // Short messages on one line. Collapsing also undoes the indentation `gt generate` writes.
        files: ["apps/*/src/i18n/translations/*.json"],
        options: {
          printWidth: 320,
          objectWrap: "collapse",
        },
      },
    ],
  },
  lint: {
    ignorePatterns: lintIgnorePatterns,
    plugins: [
      "eslint",
      "oxc",
      "react",
      "unicorn",
      "typescript",
      // Only the Effect build of Oxlint knows this plugin, so lint runs through `effect-tsgo vp`.
      "effecttsgo" as never,
    ],
    jsPlugins: ["./oxlint-plugin-t3code/index.ts", "@shadcn/lint"],
    settings: {
      shadcn: { ui: "~/components/ui" },
    },
    // A rule is an error or it is off: warnings fail nothing, so nobody fixes them.
    categories: {
      correctness: "error",
      suspicious: "error",
      perf: "error",
    },
    rules: {
      "oxc/no-accumulating-spread": "error",
      // Off: every report in this repo was deliberate code, not a mistake.
      "eslint/no-extend-native": "off",
      "eslint/no-misleading-character-class": "off",
      "eslint/no-unmodified-loop-condition": "off",
      "oxc/no-this-in-exported-function": "off",
      "react/preserve-manual-memoization": "off",
      "typescript/no-generated-empty-object-type": "off",
      "eslint/no-control-regex": "off",
      "typescript/no-this-alias": "off",
      "unicorn/prefer-add-event-listener": "off",
      "unicorn/prefer-string-starts-ends-with": "off",
      "unicorn/prefer-set-has": "off",
      "unicorn/prefer-array-find": "off",
      "unicorn/no-new-array": "off",
      "unicorn/no-array-reverse": "off",
      "react/no-object-type-as-default-prop": "off",
      "react/jsx-no-constructed-context-values": "off",
      "react/memo-dependencies": "error",
      "react/purity": "error",
      "react/refs": "error",
      "react/exhaustive-effect-dependencies": "error",
      "react/set-state-in-effect": "error",
      "react/immutability": "error",
      "react/no-array-index-key": "error",
      "react/no-unstable-nested-components": "error",
      "react/static-components": "error",
      "react/capitalized-calls": "error",
      "typescript/no-extraneous-class": "error",
      "eslint/no-empty-pattern": "error",
      "eslint/no-new": "error",
      "unicorn/no-useless-spread": "error",
      "eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "eslint/no-unsafe-optional-chaining": "error",
      "eslint/no-unneeded-ternary": "error",
      "unicorn/no-useless-fallback-in-spread": "error",
      "unicorn/require-module-specifiers": "error",
      "unicorn/no-array-sort": "off",
      "unicorn/consistent-function-scoping": "off",
      "oxc/no-map-spread": "off",
      "react-in-jsx-scope": "off",
      "react-hooks/exhaustive-deps": "off",
      "eslint/no-shadow": "off",
      "eslint/no-await-in-loop": "off",
      "eslint/no-underscore-dangle": "off",
      "typescript/consistent-return": "off",
      "typescript/no-base-to-string": "off",
      "typescript/no-duplicate-type-constituents": "off",
      "typescript/no-floating-promises": "off",
      "typescript/no-implied-eval": "off",
      "typescript/no-meaningless-void-operator": "off",
      "typescript/no-misused-spread": "off",
      "typescript/no-unsafe-class-instance-assignment": "off",
      "typescript/no-redundant-type-constituents": "off",
      "typescript/no-unnecessary-boolean-literal-compare": "off",
      "typescript/no-unnecessary-type-conversion": "off",
      "typescript/no-unnecessary-type-arguments": "off",
      "typescript/no-unnecessary-type-assertion": "off",
      "typescript/no-unnecessary-type-parameters": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "typescript/await-thenable": "off",
      "typescript/require-array-sort-compare": "off",
      "typescript/restrict-template-expressions": "off",
      "typescript/unbound-method": "off",
      "eslint/no-restricted-imports": [
        "error",
        { paths: [...RESTRICTED_IMPORT_PATHS, RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS] },
      ],
      ...EFFECT_RULES,
      "t3code/no-global-process-runtime": "error",
      "t3code/no-inline-schema-compile": "error",
      "t3code/no-low-value-comments": "error",
      "t3code/no-manual-effect-runtime-in-tests": "error",
      "t3code/no-native-title-tooltip": "error",
      // Test files only (the rule checks the filename).
      "t3code/no-polling-loop-in-tests": "error",
      "t3code/no-layout-command-approval-writes": "error",
      "t3code/no-raw-mcp-registration": "error",
      "t3code/no-real-time-wait-in-tests": "error",
      "t3code/no-test-in-loop": "error",
      "t3code/no-test-timeout-or-unreasoned-skip": "error",
      "t3code/no-rpc-permission-bypass": ["error", { allowRawClientAccess: true }],
      "t3code/no-unbounded-retry": "error",
      "t3code/no-unscoped-has": "error",
      "t3code/no-wall-clock-in-tests": "error",
      "t3code/namespace-node-imports": "error",
      "t3code/prefer-catch-tags": "error",
      "t3code/prefer-effect-fn": "error",
      "t3code/prefer-redacted-config": "error",
      "t3code/require-centered-scroll-gutter": "error",
      "t3code/require-error-cause": "error",
      "t3code/require-suppression-reason": "error",
    },
    overrides: [
      {
        files: [
          "**/*.{test,spec,story,testkit}.{ts,tsx}",
          "**/{test,tests,testkit,testing,fixtures}/**",
          "packages/provider-testing/**",
        ],
        rules: { "t3code/prefer-effect-fn": "off" },
      },
      {
        files: [
          "**/*.{test,spec,testkit}.{ts,tsx}",
          "**/{test,tests,testkit,testing,fixtures}/**",
          "packages/provider-testing/**",
        ],
        rules: { "effecttsgo/effect-fn-opportunity": "off" },
      },
      {
        files: ["**/*.test.{ts,tsx}"],
        rules: { "effecttsgo/global-json-in-effect": "off" },
      },
      {
        // Plain JavaScript and the two Astro/docs apps are outside the Effect tsconfig.
        files: ["**/*.{js,cjs,mjs,jsx}", "apps/marketing/**", "apps/docs/**"],
        rules: Object.fromEntries(Object.keys(EFFECT_RULES).map((rule) => [rule, "off" as const])),
      },
      {
        // The clients have no Effect platform layer to supply these.
        files: [
          "apps/web/**",
          "apps/mobile/**",
          "apps/mobile-nitro/**",
          "packages/terminal-ghostty/**",
        ],
        rules: {
          "effecttsgo/global-console": "off",
          "effecttsgo/global-date": "off",
          "effecttsgo/global-fetch": "off",
          "effecttsgo/global-random": "off",
          "effecttsgo/global-timers": "off",
        },
      },
      {
        files: [
          "apps/mobile/scripts/*.{ts,mts}",
          "apps/mobile/fingerprint.config.js",
          "apps/mobile/**/*.test.{ts,tsx}",
          "apps/mobile/**/*.test-support.ts",
        ],
        rules: { "effecttsgo/node-builtin-import": "off" },
      },
      {
        // Ban vi.mock / vi.doMock / Layer.mock / Proxy doubles / hand-rolled stub bags in tests and testkits; ratchet down the legacy allowlist as suites migrate to Story / scenarios.
        files: [
          "**/*.{test,spec,story,testkit}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
          "**/testkit/**/*.{ts,tsx}",
        ],
        excludeFiles: legacyMockSoupAllowlist,
        rules: { "t3code/no-mock-soup-in-tests": "error" },
      },
      {
        files: ["apps/web/src/**", "apps/mobile/src/**", "apps/desktop/src/**"],
        // Users still pick their own project icon from the full Lucide set.
        excludeFiles: ["apps/web/src/projectIconOptions.ts"],
        rules: { "t3code/no-sparkles-icon": "error" },
      },
      {
        files: ["apps/web/**/*.test.{ts,tsx}"],
        excludeFiles: CUE_LEGACY_DOM_TESTS,
        rules: { "t3code/require-disposable-render": "error" },
      },
      {
        files: ["apps/web/src/**/*.browser.test.{ts,tsx}"],
        rules: { "t3code/no-frame-waits-in-browser-tests": "error" },
      },
      {
        // Cue burn-down list: our code written before upstream's comment-length
        // and React Compiler rules arrived in the 2026-10 sync. They stay at "warn" until
        // converted; remove a file when it passes. Do not add new files to this list.
        files: [
          "apps/desktop/src/app/DesktopCliCommand.ts",
          "apps/desktop/src/app/DesktopV1Upgrade.ts",
          "apps/desktop/src/window/CueWindowVibrancy.ts",
          "apps/marketing/src/scripts/story.ts",
          "apps/server/src/auth/RpcAuthorization.ts",
          "apps/server/src/cloud/RelayClock.ts",
          "apps/server/src/extensionApi.ts",
          "apps/server/src/linkedProjects/WorkspaceMcpTools.ts",
          "apps/server/src/linkedProjects/autoLinkProjects.ts",
          "apps/server/src/mcp/McpHttpServer.ts",
          "apps/server/src/orchestration-v2/OnboardingTurnNote.ts",
          "apps/server/src/orchestration-v2/Orchestrator.ts",
          "apps/server/src/orchestration-v2/linkedProjects.ts",
          "apps/server/src/persistence/CoreFeatureMigrations.ts",
          "apps/server/src/product/HttpRouteContribution.ts",
          "apps/server/src/product/ServerProduct.ts",
          "apps/server/src/cueCutover/V1Cutover.ts",
          "apps/web/src/components/Sidebar.logic.ts",
          "apps/web/src/components/chat/MessagesTimeline.logic.ts",
          "apps/web/src/composerContextRow/ThreadHeaderProjects.tsx",
          "apps/web/src/composerContextRow/contextRowProjects.ts",
          "apps/web/src/composerContextRow/draftIntoAddedProject.ts",
          "apps/web/src/composerDraftStore.ts",
          "apps/web/src/composerFooter/ComposerFooterModelPicker.tsx",
          "apps/web/src/composerFooter/CueComposerFooter.tsx",
          "apps/web/src/composerFooter/composerFooterMeasurement.ts",
          "apps/web/src/composerFooter/composerFooterSurface.ts",
          "apps/web/src/composerFooter/composerLookStyles.ts",
          "apps/web/src/onboardingSurface/FirstRunAgent.tsx",
          "apps/web/src/product/sidebarThreadClaims.ts",
          "apps/web/src/rightPanelStore.ts",
          "apps/web/src/sidebarMetrics/sidebarMetrics.ts",
          "apps/web/src/sidebarProjects/SidebarProjectRow.tsx",
          "apps/web/src/sidebarProjects/SidebarProjectsSection.tsx",
          "apps/web/src/sidebarThreadRow/SidebarCompactThreadRow.tsx",
          "apps/web/src/sidebarThreadRow/SidebarThreadProjectIcons.tsx",
          "apps/web/src/sidebarThreadRow/threadProjectIcons.logic.ts",
          "apps/web/src/sidebarVibrancy/hiddenBrowserBackdrop.ts",
          "apps/web/src/sidebarVibrancy/sidebarVibrancy.ts",
          "apps/web/src/state/workspace.ts",
          "infra/relay/scripts/generate-vapid-keys.ts",
          "infra/relay/src/agentActivity/Devices.ts",
          "packages/computer-use-server/src/settings/ComputerUseSettingsFile.ts",
          "packages/computer-use-web/src/settings/BrowserUseSettingsPage.tsx",
          "packages/computer-use-web/src/settings/ComputerUseSettingsPage.tsx",
          "packages/contracts/src/defaultCustomInstructions.ts",
          "packages/contracts/src/orchestrationV2.ts",
          "packages/contracts/src/relay.ts",
          "packages/provider-core/src/server/mcpSession.ts",
          "packages/provider-core/src/server/userInstructions.ts",
          "packages/provider-opencode/src/server/adapter.ts",
          "packages/provider-opencode/src/server/driver.ts",
          "packages/provider-opencode/src/server/status.ts",
          "packages/shared/src/devHome.ts",
          "packages/shared/src/git.ts",
          "packages/shared/src/productFlags.ts",
          "packages/shared/src/serverSettings.ts",
          "packages/shared/src/shell.ts",
          "packages/shared/src/cueIdentity.ts",
          "packages/shared/src/cueTheme.ts",
          "packages/tasks-contracts/src/v1/automations.ts",
          "packages/tasks-contracts/src/v1/prompts.ts",
          "packages/tasks-contracts/src/v1/tasks.ts",
          "packages/tasks-server/src/agents/TaskAgentService.ts",
          "packages/tasks-server/src/agents/TaskAgentService.v2.integration.test.ts",
          "packages/tasks-server/src/agents/TaskSourceWake.ts",
          "packages/tasks-server/src/context/AgentQueues.ts",
          "packages/tasks-server/src/import/WandeImport.ts",
          "packages/tasks-server/src/mcp/TaskMcpTools.ts",
          "packages/tasks-server/src/persistence/TaskRepository.ts",
          "packages/tasks-server/src/persistence/migrations/012_TaskTriggerSemantics.ts",
          "packages/tasks-server/src/persistence/migrations/020_TaskAudienceAndKind.ts",
          "packages/tasks-server/src/persistence/migrations/021_TaskScheduleEntries.ts",
          "packages/tasks-server/src/persistence/migrations/024_TaskAutomationRank.ts",
          "packages/tasks-server/src/persistence/migrations/031_TasksNewestFirst.ts",
          "packages/tasks-server/src/schedule/followTaskState.ts",
          "packages/tasks-server/src/tools/TaskToolService.ts",
          "packages/tasks-web/src/markdown/MarkdownEditor.tsx",
          "packages/tasks-web/src/markdown/markdownEditorCore.ts",
          "packages/tasks-web/src/markdown/markdownFormat.ts",
          "packages/tasks-web/src/planner/data/automationStore.ts",
          "packages/tasks-web/src/planner/data/pendingOps.ts",
          "packages/tasks-web/src/planner/data/plannerStore.ts",
          "packages/tasks-web/src/planner/logic/dndPlanning.ts",
          "packages/tasks-web/src/planner/logic/handOff.ts",
          "packages/tasks-web/src/planner/logic/plannerWidth.ts",
          "packages/tasks-web/src/planner/reminders/TaskReminderNotifications.tsx",
          "packages/tasks-web/src/planner/ui/FloatingWindow.tsx",
          "packages/tasks-web/src/planner/ui/PlannerLayout.tsx",
          "packages/tasks-web/src/planner/ui/PlannerView.tsx",
          "packages/tasks-web/src/planner/ui/RunSummary.tsx",
          "packages/tasks-web/src/planner/ui/plannerContext.ts",
          "packages/tasks-web/src/planner/ui/tasksViewGate.ts",
          "packages/tasks-web/src/planner/windows/windowStore.ts",
          "packages/tasks-web/src/settings/InstructionsSettingsPage.tsx",
          "packages/tasks-web/src/ui/AgentsView.tsx",
          "packages/tasks-web/src/ui/DetailSidebar.tsx",
          "packages/tasks-web/src/ui/TagChipsField.tsx",
          "packages/tasks-web/src/ui/TaskNavigationRunCounts.tsx",
          "packages/tasks-web/src/ui/TasksRoute.tsx",
          "packages/tasks-web/src/ui/TasksView.tsx",
          "packages/tasks-web/src/ui/WorkspaceViewLayout.tsx",
          "packages/tasks-web/src/ui/projectFilter.ts",
          "packages/tasks-web/src/ui/usePagesProjectFilter.ts",
          "packages/tasks-web/src/ui/useTaskPages.ts",
          "packages/tasks-web/src/ui/useWorkspaceData.ts",
          "scripts/check-branding.ts",
        ],
        rules: {
          "t3code/no-low-value-comments": "warn",
          "react/exhaustive-effect-dependencies": "warn",
          "react/memo-dependencies": "warn",
          "react/refs": "warn",
          "react/set-state-in-effect": "warn",
        },
      },
      {
        // Cue burn-down list: our tests written before upstream's test-timing
        // rules arrived in the 2026-10 sync. They stay at "warn" until converted;
        // remove a file when it passes. Do not add new files to this list.
        files: [
          "apps/desktop/src/backend/DesktopBackendQuit.test.ts",
          "apps/web/src/composerFooter/composerLookChromium.test.tsx",
          "apps/web/src/product/tasksSurface.test.tsx",
          "apps/web/src/sidebarMetrics/sidebarAlignment.test.tsx",
          "apps/web/src/sidebarThreadRow/SidebarCompactThreadRow.test.tsx",
          "apps/web/src/sidebarThreadRow/SidebarThreadProjectIcons.test.tsx",
          "apps/web/src/sidebarThreadRow/ThreadStatusLabel.test.tsx",
          "apps/web/src/sidebarVibrancy/sidebarVibrancy.test.tsx",
          "packages/computer-use-server/src/computerUse/ComputerUseNativeContract.test.ts",
          "packages/tasks-server/src/agents/TaskAgentService.v2.integration.test.ts",
          "packages/tasks-server/src/agents/TaskTriggerSemantics.test.ts",
          "packages/tasks-server/src/tools/InstructionsTools.test.ts",
          "packages/tasks-web/src/bots/botAutosave.test.ts",
          "packages/tasks-web/src/environmentApi.test.ts",
          "packages/tasks-web/src/planner/data/automationStore.test.ts",
          "packages/tasks-web/src/planner/data/plannerStore.test.ts",
          "packages/tasks-web/src/ui/environmentRunCounts.test.ts",
          "packages/tasks-web/src/ui/taskLiveUpdates.test.ts",
          "packages/tasks-web/src/ui/tasksPanelCache.test.ts",
          "packages/tasks-web/src/ui/threadRunCounts.test.ts",
        ],
        rules: {
          "t3code/no-polling-loop-in-tests": "warn",
          "t3code/no-real-time-wait-in-tests": "warn",
          "t3code/no-test-timeout-or-unreasoned-skip": "warn",
          "t3code/no-wall-clock-in-tests": "warn",
        },
      },
      {
        files: ["apps/**/src/**", "packages/**/src/**"],
        excludeFiles: DOM_TEST_ENVIRONMENT_ALLOWLIST,
        rules: { "t3code/no-dom-test-environment": "error" },
      },
      {
        files: ["packages/client-runtime/src/state/**", "apps/{web,mobile,desktop}/src/**"],
        rules: { "t3code/no-rpc-permission-bypass": ["error", { allowRawClientAccess: false }] },
      },
      {
        files: [
          "packages/client-runtime/src/state/runtime.ts",
          "packages/client-runtime/src/state/vcsAction.ts",
        ],
        rules: {
          "t3code/no-rpc-permission-bypass": [
            "error",
            { allowGuardInstallation: true, allowRawClientAccess: false },
          ],
        },
      },
      {
        files: [
          "apps/web/src/components/settings/AuthorizedClientsSettings.tsx",
          "apps/mobile/src/features/updates/app-updates.ts",
          "apps/web/src/components/device/DevicePhoneViewport.tsx",
          "apps/web/src/components/device/DeviceDuoViewport.tsx",
        ],
        rules: { "t3code/no-rpc-permission-bypass": ["error", { allowRawClientAccess: true }] },
      },
      {
        // Product feature RPC groups are not core methods; the server authorizes them by the
        // scopes each feature declares (`rpcContributionScopes`).
        files: ["apps/web/src/product/FeatureRpc.ts"],
        rules: { "t3code/no-rpc-permission-bypass": ["error", { allowRawClientAccess: true }] },
      },
      {
        files: ["packages/client-runtime/src/connection/outdatedHostUpdate.ts"],
        rules: { "t3code/no-rpc-permission-bypass": "off" },
      },
      {
        files: [
          "packages/client-runtime/src/rpc/**",
          "**/*.{test,spec,story}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
        ],
        rules: { "t3code/no-rpc-permission-bypass": "off" },
      },
      {
        files: ["packages/shared/src/HostProcess.ts"],
        rules: { "t3code/no-global-process-runtime": "off" },
      },
      {
        // The `t3` npm launcher is published as plain, dependency-free Node.
        files: ["scripts/npm-launcher/**"],
        rules: {
          "t3code/no-global-process-runtime": "off",
          "t3code/namespace-node-imports": "off",
        },
      },
      {
        files: ["apps/server/src/mcp/McpHttpServer.ts"],
        rules: { "t3code/no-raw-mcp-registration": "off" },
      },
      {
        // The client RPC, the layer that builds it, and the tests that stand in for a person.
        files: [
          "apps/server/src/ws.ts",
          "apps/server/src/server.ts",
          "apps/server/src/ws.test.ts",
          "apps/server/src/workspace/TaskFolders.testkit.ts",
        ],
        rules: { "t3code/no-layout-command-approval-writes": "off" },
      },
      {
        files: ["apps/web/src/**"],
        excludeFiles: ["apps/web/src/components/ui/**"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              paths: [...RESTRICTED_IMPORT_PATHS, RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS],
              patterns: RESTRICTED_UI_VARIANT_PATTERNS,
            },
          ],
        },
      },
      {
        files: ["apps/web/src/components/pullRequest/pullRequestIcons.tsx"],
        rules: { "eslint/no-restricted-imports": ["error", { paths: RESTRICTED_IMPORT_PATHS }] },
      },
      {
        // The server and every client load a forge's shared definition, so a UI runtime
        // imported there would break the server; client-only forge code goes in `src/client/`.
        files: ["packages/source-control-*/src/shared/**"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              paths: [...RESTRICTED_IMPORT_PATHS, RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS],
              patterns: [
                {
                  group: [
                    "react",
                    "react/*",
                    "react-*",
                    "expo",
                    "expo-*",
                    "lucide-react",
                    "@t3tools/client-runtime",
                    "@t3tools/client-runtime/*",
                    "../client/*",
                    "../server/*",
                    "../../client/*",
                    "../../server/*",
                    "../../../client/*",
                    "../../../server/*",
                    "@t3tools/source-control-*/client/*",
                    "@t3tools/source-control-*/server/*",
                  ],
                  message:
                    "Shared forge definitions load on the server and every client; keep UI and server code out.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/server/src/**", "packages/source-control-*/src/server/**"],
        rules: {
          "eslint/no-restricted-imports": [
            "error",
            {
              paths: [...RESTRICTED_IMPORT_PATHS, RESTRICTED_PULL_REQUEST_GLYPH_IMPORTS],
              patterns: [
                {
                  group: [
                    "@t3tools/source-control-*/client/*",
                    "../client/*",
                    "../../client/*",
                    "../../../client/*",
                  ],
                  message:
                    "A forge's client entry is UI-only; the server reads its `shared/definition`.",
                },
                {
                  group: ["@t3tools/shared/*Copy"],
                  message:
                    "The server stays English without gt-i18n; import the non-Copy sibling from @t3tools/shared.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["apps/mobile/src/**"],
        rules: {
          "t3code/no-mobile-uniwind-theme-escape-hatches": "error",
          "t3code/require-registered-list-scroll": "error",
        },
      },
      {
        files: ["apps/mobile/src/**"],
        excludeFiles: [
          "apps/mobile/src/components/ui/AppSymbol.tsx",
          "apps/mobile/src/components/ui/AppSymbol.android.tsx",
          "apps/mobile/src/features/pull-requests/pullRequestGlyphs.ts",
        ],
        rules: { "t3code/no-mobile-pull-request-glyph-literals": "error" },
      },
      {
        files: ["apps/mobile/src/**"],
        excludeFiles: ["**/*.test.{ts,tsx}"],
        rules: { "t3code/no-ambiguous-detail-navigation": "error" },
      },
      {
        // Raw ResizeObserver state commits miss the paint; observeResize flushes derived layout together.
        files: ["apps/web/src/**"],
        excludeFiles: [
          "apps/web/src/lib/observeResize.ts",
          "**/*.{test,spec,story}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
        ],
        rules: { "t3code/no-raw-resize-observer": "error" },
      },
      {
        files: ["apps/web/src/**"],
        rules: { "shadcn/no-unknown-classes": "error" },
      },
      {
        files: ["apps/web/src/**"],
        rules: { "t3code/no-outset-state-indicators": "error" },
      },
      {
        files: ["apps/web/src/**"],
        rules: { "t3code/max-settings-description-length": "error" },
      },
      {
        files: ["apps/*/src/**", "packages/*/src/**"],
        excludeFiles: [
          "**/*.{test,spec,story}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
          "**/testkit/**",
          "**/_generated/**",
          // Real user quotes stay verbatim.
          "apps/marketing/src/lib/tweets.ts",
        ],
        rules: { "t3code/no-em-dash-copy": "error" },
      },
      {
        files: ["apps/web/src/**"],
        rules: { "shadcn/no-raw-colors": "error" },
      },
      {
        // Third-party marks must retain their exact colors.
        files: ["apps/web/src/components/Icons.tsx", "apps/web/src/components/JetBrainsIcons.tsx"],
        rules: { "shadcn/no-raw-colors": "off" },
      },
      {
        files: ["apps/web/src/**"],
        excludeFiles: ["apps/web/src/components/ui/**"],
        rules: {
          "shadcn/require-static-classes": "error",
          "shadcn/no-arbitrary-values": [
            "error",
            {
              allow: [
                "layout",
                "transition",
                "rounded-[inherit]",
                "gap-[0.33em]",
                "gap-[0.2em]",
                "leading-[normal]",
                "underline-offset-[0.2em]",
                "rounded-[25%]",
                "text-[length:80cqh]",
                "bg-[Highlight]",
                "fill-[#26251E]",
                "fill-[#EDECEC]",
                "fill-[#0F0F0F]",
                "fill-[#F5F5F5]",
                "fill-[#d97757]",
                "text-[#d97757]",
              ],
            },
          ],
          "shadcn/no-restyle": [
            "error",
            {
              allow: ["layout"],
              contracts: [
                {
                  // CollapsibleTrigger has no styled counterpart; other triggers use render={<Button …/>}.
                  pattern: "^CollapsibleTrigger$",
                  allow: ["layout", "color", "typography", "spacing", "shape", "effects", "motion"],
                },
              ],
            },
          ],
        },
      },
      untranslatedCopy,
      {
        // React Compiler owns memoization; upstream rules do not ban redundant useMemo/useCallback.
        files: ["apps/web/src/**/*.{ts,tsx}"],
        rules: {
          "react/exhaustive-effect-dependencies": "error",
          "react/globals": "error",
          "react/hooks": "error",
          "react/immutability": "error",
          // The compiler memoizes context values; this rule would ask for useMemo.
          "react/jsx-no-constructed-context-values": "off",
          "react/memo-dependencies": "error",
          "react/preserve-manual-memoization": "error",
          // Render-time clock reads use @t3tools/client-runtime/clock or state seeded with the
          // time; any other read carries a suppression that says why. oxlint also flags time reads
          // inside event handlers (oxc#27309); those suppressions cite it.
          "react/purity": "error",
          "react/refs": "error",
          "react/set-state-in-effect": "error",
          "react/set-state-in-render": "error",
          "react/static-components": "error",
          "react/unsupported-syntax": "error",
          "t3code/no-manual-memo": "error",
        },
      },
      {
        // ESNext types allow APIs absent from Hermes; restrict shared client code, exempting Node tests.
        files: [
          "apps/mobile/src/**",
          "packages/client-runtime/src/**",
          "packages/contracts/src/**",
          "packages/shared/src/**",
        ],
        excludeFiles: ["**/*.{test,story}.{ts,tsx}"],
        rules: { "t3code/no-hermes-unsupported-apis": "error" },
      },
      {
        // Directives hide bailouts from mobile's compiler-coverage check; retain hooks until its allowlist is empty.
        files: ["apps/mobile/src/**/*.{ts,tsx}"],
        rules: { "t3code/no-manual-memo": ["error", { allowMemoHooks: true }] },
      },
      {
        files: ["apps/web/src/**", "apps/mobile/src/**", "packages/*/src/**"],
        rules: { "t3code/no-unreasoned-state-sync": "error" },
      },
      {
        // Cue burn-down list: our effects from before upstream replaced the effect
        // budget with a reason at each call site. They stay at "warn" until each
        // effect states its reason; remove a file when it passes. Do not add new files.
        files: [
          "apps/web/src/components/UiAnalyticsCoordinator.tsx",
          "apps/web/src/components/bot-character-configurable/BotStatusProps.tsx",
          "apps/web/src/components/bot-character-configurable/ConfigurableBotCharacter.tsx",
          "apps/web/src/components/chat/DraftHeroHeadline.tsx",
          "apps/web/src/components/settings/InternalDeviceSetting.tsx",
          "apps/web/src/components/settings/ProviderAuthenticationSection.tsx",
          "apps/web/src/components/settings/WebPushSettings.tsx",
          "apps/web/src/composerFooter/CueComposerFooter.tsx",
          "apps/web/src/composerFooter/compactComposer.ts",
          "apps/web/src/hooks/useAppErrorTelemetrySender.ts",
          "apps/web/src/onboardingSurface/FirstRunAgent.tsx",
          "apps/web/src/onboardingSurface/CueOnboarding.tsx",
          "apps/web/src/routes/__root.tsx",
          "apps/web/src/sidebarThreadRow/SidebarCompactThreadRow.tsx",
          "apps/web/src/uiAnalytics.ts",
          "packages/computer-use-web/src/settings/BrowserUseSettingsPage.tsx",
          "packages/computer-use-web/src/settings/ComputerUseSettingsPage.tsx",
          "packages/tasks-web/src/bots/BotPage.tsx",
          "packages/tasks-web/src/bots/Bots.tsx",
          "packages/tasks-web/src/bots/botAutosave.ts",
          "packages/tasks-web/src/bots/portraits/botPortraits.ts",
          "packages/tasks-web/src/markdown/MarkdownEditor.tsx",
          "packages/tasks-web/src/planner/data/hooks.ts",
          "packages/tasks-web/src/planner/reminders/TaskReminderNotifications.tsx",
          "packages/tasks-web/src/planner/ui/AutomationWindow.tsx",
          "packages/tasks-web/src/planner/ui/FloatingWindow.tsx",
          "packages/tasks-web/src/planner/ui/PlannerView.tsx",
          "packages/tasks-web/src/planner/ui/ReminderSettings.tsx",
          "packages/tasks-web/src/planner/ui/TaskList.tsx",
          "packages/tasks-web/src/planner/ui/TaskRow.tsx",
          "packages/tasks-web/src/planner/ui/WeekCalendar.tsx",
          "packages/tasks-web/src/planner/ui/tasksViewGate.ts",
          "packages/tasks-web/src/settings/InstructionsSettingsPage.tsx",
          "packages/tasks-web/src/ui/AgentsView.tsx",
          "packages/tasks-web/src/ui/AutomationsRoute.tsx",
          "packages/tasks-web/src/ui/TaskNavigationRunCounts.tsx",
          "packages/tasks-web/src/ui/TaskThreadRunCounts.tsx",
          "packages/tasks-web/src/ui/TasksView.tsx",
          "packages/tasks-web/src/ui/WorkspaceViewLayout.tsx",
          "packages/tasks-web/src/ui/useTaskPages.ts",
          "packages/tasks-web/src/ui/useWorkspaceData.ts",
        ],
        rules: { "t3code/no-unreasoned-state-sync": "warn" },
      },
      {
        // React Compiler caches use* functions only if they call a hook.
        files: ["apps/web/src/**/*.{ts,tsx}", "apps/mobile/src/**/*.{ts,tsx}"],
        excludeFiles: ["**/*.{test,story}.{ts,tsx}"],
        rules: { "t3code/no-hookless-use-function": "error" },
      },
      {
        files: [
          "apps/mobile/src/features/archive/ArchivedThreadsScreen.tsx",
          "apps/mobile/src/features/connection/ConnectionsNewRouteScreen.tsx",
          "apps/mobile/src/features/files/FileMarkdownPreview.tsx",
          "apps/mobile/src/features/files/SourceFileSurface.tsx",
          "apps/mobile/src/features/files/AttachmentFileScreen.tsx",
          "apps/mobile/src/features/files/ThreadFilesRouteScreen.tsx",
          "apps/mobile/src/features/files/thread-file-navigator-pane.tsx",
          "apps/mobile/src/features/layout/nested-stacks.tsx",
          "apps/mobile/src/features/review/ReviewSheet.tsx",
          "apps/mobile/src/features/review/useNativeReviewDiffBridge.ts",
          "apps/mobile/src/features/settings/SettingsEnvironmentsRouteScreen.tsx",
          "apps/mobile/src/features/threads/ThreadComposer.tsx",
          "apps/mobile/src/components/ComposerSurface.tsx",
          "apps/mobile/src/features/threads/ThreadFeed.tsx",
          "apps/mobile/src/features/threads/ThreadQueueControl.tsx",
          "apps/mobile/src/features/review/ReviewCommentCard.tsx",
          "apps/mobile/src/features/threads/thread-list-items.tsx",
          "apps/mobile/src/components/ui/SecretTextInput.android.tsx",
          "apps/mobile/src/lib/useMobileNavigationTheme.ts",
          "apps/mobile/src/native/T3ComposerEditor.ios.tsx",
          "apps/mobile/src/native/T3ComposerEditor.native.tsx",
          "apps/mobile/src/native/SelectableMarkdownText.tsx",
          "apps/mobile/src/native/useEnrichedLinkVariants.ts",
        ],
        rules: {
          "t3code/no-mobile-uniwind-theme-escape-hatches": ["error", { allowUniwindTheme: true }],
        },
      },
      // Cue burn-down list: our files that broke a rule upstream made an error in the 2026-12
      // sync, by rule. Last, so "warn" wins. Remove a file once it passes; never add one.
      ...Object.entries(cueLintBurnDown).map(([rule, files]) => ({
        files,
        rules: { [rule]: "warn" as const },
      })),
    ],
    options: {
      reportUnusedDisableDirectives: "error",
      typeAware: true,
      typeCheck: true,
    },
  },
});
