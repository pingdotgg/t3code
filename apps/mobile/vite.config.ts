import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import { defineConfig, normalizePath } from "vite-plus";
import "vite-plus/test/config";

import { testWorkerLimit } from "../../packages/shared/src/testing/workerLimit.ts";

const compilerCheck = "src/reactCompilerCoverage.test.ts";
const unitSetup = [
  "./src/i18n/testing.ts",
  "../../packages/shared/src/testing/longTempDir.ts",
  "../../packages/shared/src/testing/providerEnv.ts",
  "../../packages/shared/src/testing/gitEnv.ts",
];

const reactTests = [
  "src/features/browser/LocalPreviewRouteScreen.test.tsx",
  "src/features/settings/ReadAloudSection.test.tsx",
  "src/features/threads/ThreadGuestShareSheet.test.tsx",
  "src/features/threads/useSubmitAfterNativeImages.test.tsx",
  "src/features/threads/useHandoffProject.test.tsx",
  "src/features/threads/git/GitBranchesSheet.test.tsx",
  "src/features/threads/git/GitConfirmSheet.test.tsx",
  "src/features/threads/git/GitCommitSheet.test.tsx",
  "src/features/threads/new-task-flow-provider.test.tsx",
  "src/features/layout/workspace/workspace-tabs-state.test.ts",
  "src/state/use-thread-pr.demand.test.tsx",
  "src/features/threads/git/GitBranchesSheet.occupancy.test.tsx",
  "src/features/threads/git/GitBranchesSheet.pagination.test.tsx",
  "src/features/files/useFileTreeEntries.test.tsx",
  "src/features/files/source-file-document.test.ts",
  "src/features/projects/AddProjectScreen.test.ts",
  "src/lib/useMediaVideoPlayback.test.tsx",
  "src/features/pull-requests/usePullRequestEnvironmentFallback.test.tsx",
  "src/lib/filePreview.test.ts",
  "src/features/threads/thread-inspector-navigation.test.tsx",
  "src/features/diffs/nativeReviewDiffSurface.test.tsx",
  "src/features/pull-requests/usePullRequestDiff.test.tsx",
  "src/components/ui/Dialog.android.test.tsx",
  "src/features/pull-requests/usePullRequestList.test.tsx",
  "src/features/pull-requests/PullRequestInlineCommentScreen.test.tsx",
  "src/components/ui/AppBar.android.test.tsx",
  "src/components/ui/AppBar.test.tsx",
  "src/components/ui/SearchField.test.tsx",
  "src/features/files/ZipArchiveView.test.tsx",
  "src/features/files/WorkspaceFileWebPreview.test.tsx",
  "src/features/pull-requests/guide/useReviewGuide.test.tsx",
  "src/features/settings/SettingsServerControlsRouteScreen.test.tsx",
  "src/features/settings/SettingsScheduledTasksRouteScreen.test.tsx",
  "src/features/settings/components/BranchNamingSettings.test.tsx",
  "src/features/threads/ThreadMarkdownImage.test.tsx",
  "src/components/ui/FilePreviewSession.test.tsx",
  "src/features/threads/UsageLimitRecoveryCard.test.tsx",
  "src/features/threads/NewTaskDraftRouteScreen.test.tsx",
  "src/native/NativeHeaderToolbar.test.tsx",
  "src/native/ProjectChipIconImages.test.tsx",
  "src/components/ComposerEditor.ios.test.tsx",
  "src/native/V5StackHeader.ios.test.tsx",
  "src/native/createV5StackNavigator.ios.test.tsx",
  "src/native/useRetryingImageSource.test.tsx",
  "src/state/queries.debounce.test.tsx",
  "src/state/use-vcs-action-state.test.tsx",
  "src/features/terminal/useTerminalExitNavigation.test.tsx",
  "src/features/threads/use-composer-command-menu.select.test.tsx",
  "src/features/threads/ThreadScreenHost.test.tsx",
  "src/features/threads/useThreadList.test.tsx",
  "src/features/home/home-route-visibility.test.tsx",
  "src/features/connection/ConnectionsNewRouteScreen.test.tsx",
  "src/features/devices/device-stream.browser.test.ts",
  "src/features/keyboard/keyboardControllerState.test.tsx",
  "src/widgets/SubscriptionUsageCoordinator.test.tsx",
];

const sourceRoot = `${normalizePath(NodeURL.fileURLToPath(new URL("./src", import.meta.url)))}/`;
const require = NodeModule.createRequire(import.meta.url);
const babel: {
  transformAsync: (
    code: string,
    options: Record<string, unknown>,
  ) => Promise<{ code?: string | null; map?: { mappings: string } | null } | null>;
} = require("@babel/core");
const babelConfig = require("./babel.config.js")({ cache: () => {} });
const testPlatform = process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios";
const projectChipIconJsdomModules: Readonly<Record<string, string>> = {
  "react-native": `
    import * as React from "react";
    export const Platform = { OS: ${JSON.stringify(testPlatform)} };
    export const View = ({ children }) => React.createElement("div", null, children);
  `,
  "react-native-svg": `
    import * as React from "react";
    export default class Svg extends React.Component {
      componentDidMount() {}
      componentWillUnmount() {}
      toDataURL() {}
      render() {
        return React.createElement("svg", null, this.props.children);
      }
    }
    export const Rect = () => null;
    export const Text = ({ children }) => React.createElement("span", null, children);
    export const parse = () => null;
    export const SvgAst = ({ ast, override }) =>
      ast ? React.createElement(Svg, { ...ast.props, ...override }, ast.children) : null;
  `,
  "react-native-svg/css": `
    export const inlineStyles = (ast) => ast;
  `,
  uniwind: `
    export const useResolveClassNames = () => ({});
  `,
};

// The CI package step always sets TEST_PACKAGES, including for a full run.
// Keep local file filters on the single Vitest command.
const splitCompiler = process.env.TEST_PACKAGES !== undefined;
const testCache = {
  // Vitest reads and rewrites these caches while running otherwise unchanged tests.
  input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
  output: [],
  env: ["T3_MOBILE_TEST_PLATFORM"],
  untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
};

export default defineConfig({
  run: {
    tasks: {
      test: splitCompiler
        ? { command: [], dependsOn: ["test:compiler", "test:runtime"] }
        : { command: "vp test run", cache: testCache },
      "test:runtime": {
        command: "vp test run --project unit --project react",
        cache: testCache,
      },
      "test:compiler": {
        command: "vp test run --project compiler",
        cache: testCache,
      },
    },
  },
  resolve: {
    // gt-react-native loads react-native; its testing entry does not, and renders English with no provider.
    alias: [{ find: /^gt-react-native$/, replacement: "gt-react-native/testing" }],
  },
  test: {
    ...testWorkerLimit(),
    hookTimeout: 60_000,
    testTimeout: 60_000,
    projects: [
      // CI can reuse the source compilation results independently of runtime imports.
      {
        extends: true,
        test: {
          name: "compiler",
          include: [compilerCheck],
          setupFiles: unitSetup,
        },
      },
      {
        extends: true,
        test: {
          name: "unit",
          include: ["**/*.test.{ts,tsx,mjs}"],
          exclude: ["**/node_modules/**", compilerCheck, ...reactTests],
          setupFiles: unitSetup,
        },
      },
      {
        extends: true,
        plugins: [
          {
            name: "mobile-project-chip-icon-jsdom-host",
            enforce: "pre",
            resolveId(source, importer) {
              if (
                importer &&
                normalizePath(importer).includes("/src/native/ProjectChipIconImages.") &&
                source in projectChipIconJsdomModules
              ) {
                return `\0mobile-jsdom:${source}`;
              }
            },
            load(id) {
              if (id.startsWith("\0mobile-jsdom:")) {
                return projectChipIconJsdomModules[id.slice("\0mobile-jsdom:".length)];
              }
            },
          },
          {
            name: `mobile-release-react-compiler-${testPlatform}`,
            enforce: "pre",
            async transform(code, id) {
              if (
                !normalizePath(id).startsWith(sourceRoot) ||
                !/\.tsx?$/.test(id) ||
                /\.test\.tsx?$/.test(id)
              ) {
                return;
              }
              const result = await babel.transformAsync(code, {
                ...babelConfig,
                presets: babelConfig.presets.map(([name, options]: [string, object]) => [
                  require.resolve(name),
                  // Vite runs in Node; inline Babel helpers instead of Metro runtime imports.
                  { ...options, enableBabelRuntime: false },
                ]),
                filename: id,
                babelrc: false,
                configFile: false,
                sourceMaps: true,
                caller: {
                  name: "metro",
                  bundler: "metro",
                  platform: testPlatform,
                  isDev: false,
                  isServer: false,
                  isNodeModule: false,
                  supportsStaticESM: true,
                  supportsReactCompiler: true,
                },
              });
              if (result?.code) return { code: result.code, map: result.map };
            },
          },
        ],
        test: {
          name: "react",
          include: reactTests,
          // Native components mock React Native and render through react-dom in these tests.
          environment: "jsdom",
          setupFiles: [
            "./src/i18n/testing.ts",
            "../../packages/shared/src/testing/providerEnv.ts",
            "../../packages/shared/src/testing/gitEnv.ts",
          ],
        },
      },
    ],
  },
});
