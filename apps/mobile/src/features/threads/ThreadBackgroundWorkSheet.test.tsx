import type { PendingBackgroundWorkItem } from "@t3tools/client-runtime/state/thread-execution";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { BackgroundWorkRow } from "./ThreadBackgroundWorkSheet";

vi.mock("@react-navigation/native", () => ({
  StackActions: {},
  useNavigation: () => ({}),
}));
vi.mock("react-native", () => {
  const Container = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return { Pressable: Container, ScrollView: Container, Text: Container, View: Container };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {},
  environmentThreadShells: {},
}));
vi.mock("../../state/linkedThread", () => ({ useLinkedThreadReach: () => ({}) }));
vi.mock("./threadAgentsPresentation", () => ({ subagentThreadTarget: () => null }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThreadRead: () => () => undefined }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("./thread-work-log", () => ({
  CommandCodeText: (props: { command: string }) => <code>{props.command}</code>,
}));
vi.mock("./thread-command-output", () => ({
  useCommandOutputStreaming: () => true,
  ThreadCommandOutput: (props: { threadId: string; itemId: string }) => (
    <output>{`${props.threadId}/${props.itemId}`}</output>
  ),
}));

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const rows: PendingBackgroundWorkItem = {
  taskId: "rows",
  kind: "command",
  label: "Print rows",
  childThreadId: undefined,
  command: 'for i in $(seq 1 120); do echo "row $i"; sleep 2; done',
  output: { threadId: undefined, itemId: TurnItemId.make("item-rows") },
};

it("shows a background command's script and its live output", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (item: PendingBackgroundWorkItem) =>
    act(() =>
      root.render(
        <BackgroundWorkRow
          environmentId={environmentId}
          threadId={threadId}
          item={item}
          openTarget={null}
          onOpen={() => undefined}
        />,
      ),
    );

  await render(rows);
  expect(container.textContent).toContain("Print rows");
  expect(container.querySelector("code")?.textContent).toBe(rows.command);
  expect(container.querySelector("output")?.textContent).toBe("thread/item-rows");

  await render({
    ...rows,
    output: { threadId: ThreadId.make("child"), itemId: TurnItemId.make("item-rows") },
  });
  expect(container.querySelector("output")?.textContent).toBe("child/item-rows");

  await render({ ...rows, label: "npm test", command: undefined, output: undefined });
  expect(container.querySelector("code")).toBeNull();
  expect(container.querySelector("output")).toBeNull();
  await act(() => root.unmount());
});
