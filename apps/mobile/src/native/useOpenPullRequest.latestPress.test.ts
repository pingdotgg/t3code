import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  dispatch: vi.fn(),
  lookups: new Map<number, PromiseWithResolvers<unknown>>(),
}));

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => AsyncResult.success({ pullRequestLinkTarget: "app" }),
}));
vi.mock("../state/preferences", () => ({ mobilePreferencesAtom: {} }));
vi.mock("../features/layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => vi.fn(),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ dispatch: state.dispatch }),
  useRoute: () => ({ params: undefined }),
  StackActions: { push: (name: string, params: unknown) => ({ name, params }) },
}));
vi.mock("../state/entities", () => ({ useProjects: () => [], useThreadShell: () => null }));
vi.mock("../state/atom-registry", () => ({
  appAtomRegistry: {
    get: () => new Map([["env", { environment: { capabilities: { issues: true } } }]]),
  },
}));
vi.mock("../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../state/issueTrackers", () => ({ issueTrackerEnvironment: {} }));
vi.mock("../state/pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("../state/use-thread-pr", () => ({
  withKnownPullRequestSummary: (params: unknown) => params,
}));
vi.mock("../lib/openExternalUrl", () => ({ tryOpenWebLink: vi.fn() }));
vi.mock("../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({ isAtomCommandInterrupted: () => false }));
vi.mock("@t3tools/client-runtime/issue-links", () => ({
  isStandaloneIssueLink: () => false,
  resolveIssueLinkTarget: () => ({ ref: { projectId: "project" } }),
}));
vi.mock("../lib/pullRequestNavigation", () => ({
  nativePullRequestDestination: () => null,
  pullRequestCandidateForIssueLink: (url: string) => ({
    target: { repository: "o/r", number: Number(url.split("/").pop()) },
  }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner:
    () =>
    ({ input }: { input: { number: number } }) => {
      const lookup = Promise.withResolvers<unknown>();
      state.lookups.set(input.number, lookup);
      return lookup.promise;
    },
}));

import { useNavigateToPullRequest } from "./useOpenPullRequest";

it("keeps the newer reference when an older one's lookup finishes last", async () => {
  const open = useNavigateToPullRequest();
  const context = { environmentId: "env", projectId: "project" };
  const first = open("https://github.com/o/r/issues/41", context);
  const second = open("https://github.com/o/r/issues/42", context);
  state.lookups.get(42)!.resolve({ _tag: "Success", value: {} });
  await second;
  state.lookups.get(41)!.resolve({ _tag: "Success", value: {} });
  await first;
  expect(state.dispatch.mock.calls.map(([action]) => action.params.number)).toEqual([42]);
});
