import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import de from "../../../i18n/translations/de.json";
import ru from "../../../i18n/translations/ru.json";

type Catalog = Readonly<Record<string, unknown>>;
const state = vi.hoisted(() => ({
  provider: "github",
  catalog: {} as Catalog,
  sectionTitles: [] as string[],
}));
const { passthrough } = vi.hoisted(() => ({
  passthrough: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock("gt-react-native", async (importOriginal) => {
  const actual = await importOriginal<typeof import("gt-react-native")>();
  const en: Catalog = (await import("../../../i18n/translations/en.json")).default;
  // Resolve through the committed catalogs: en.json maps each key to its English source.
  const translate = (source: string, variables: Record<string, unknown> = {}) => {
    const key = Object.keys(en).find((hash) => en[hash] === source);
    const target = key === undefined ? undefined : state.catalog[key];
    return actual.gtFallback(typeof target === "string" ? target : source, variables);
  };
  return { ...actual, useGT: () => translate, useMessages: () => translate };
});
vi.mock("react-native", () => ({}));
vi.mock("../../layout/workspace-inspector-sheet", async () => ({
  InspectorSheetContext: (await import("react")).createContext(null),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../../components/ui/Dialog", () => ({}));
vi.mock("../../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => () => {} }));
vi.mock("../../../components/ui/RefreshControl", () => ({ RefreshControl: () => null }));
vi.mock("../../../native/NativeScrollViewMarker", () => ({ NativeScrollView: passthrough }));
vi.mock("../../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../../components/ui/ListSection", () => ({
  ListSection: (props: { title?: string; children?: ReactNode }) => {
    if (props.title) state.sectionTitles.push(props.title);
    return props.children;
  },
}));
vi.mock("../../../components/ui/listMetrics", () => ({ groupedListInsets: () => ({}) }));
vi.mock("../../../components/ui/ScreenContent", () => ({ ScreenContent: passthrough }));
vi.mock("../../../components/ui/SheetPane", () => ({ SheetPane: passthrough }));
vi.mock("../../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../../state/filesystem", () => ({ filesystemEnvironment: {} }));
vi.mock("../../../state/query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
vi.mock("../../../state/thread-repository-pins", () => ({ useThreadRepositoryPins: () => [] }));
vi.mock("../../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: null,
    selectedThreadProject: null,
    selectedEnvironmentRuntime: null,
  }),
}));
vi.mock("../../../state/use-selected-thread-git-actions", () => ({
  useSelectedThreadGitActions: () => ({}),
}));
vi.mock("../../../state/use-selected-thread-git-state", () => ({
  useSelectedThreadGitState: () => ({ gitOperationLabel: null }),
}));
vi.mock("../../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadWorktreePath: null, selectedThreadCwd: null }),
}));
vi.mock("../../../state/vcs", () => ({ vcsEnvironment: {} }));
vi.mock("./gitSheetComponents", () => ({ menuItemIconName: () => "", statusSummary: () => "" }));
vi.mock("./ThreadRepositoryRows", () => ({ ThreadRepositoryRows: () => null }));
vi.mock("../LinkedPullRequestList", () => ({
  LinkedPullRequestRow: () => null,
  linkedPullRequestKey: () => "linked",
  useLinkedPullRequestLines: () => [{}],
}));
vi.mock("../useLinkedPullRequestActions", () => ({
  useLinkedPullRequestActions: () => ({
    terminology: sourceControlClients.get(state.provider).changeRequest,
  }),
}));

import { GitOverviewSheet } from "./GitOverviewSheet";

function linkedSectionTitle(catalog: Catalog, provider: string): string | undefined {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.catalog = catalog;
  state.provider = provider;
  state.sectionTitles = [];
  const root = createRoot(document.createElement("div"));
  act(() => {
    root.render(
      <GitOverviewSheet route={{ params: { environmentId: "environment", threadId: "thread" } }} />,
    );
  });
  act(() => root.unmount());
  return state.sectionTitles.at(-1);
}

it("translates the whole linked change requests heading", () => {
  expect(linkedSectionTitle(de, "github")).toBe("Verknüpfte Pull Requests");
  expect(linkedSectionTitle(de, "gitlab")).toBe("Verknüpfte Merge Requests");
  expect(linkedSectionTitle(ru, "github")).toBe("Привязанные пул-реквесты");
  expect(linkedSectionTitle(ru, "gitlab")).toBe("Привязанные мерж-реквесты");
});
