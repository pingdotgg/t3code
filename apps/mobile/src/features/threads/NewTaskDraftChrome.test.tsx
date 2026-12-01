import { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { createDraftChrome, DraftChromeBinding } from "./NewTaskDraftChrome";
import type { ThreadDetailScreenProps } from "./ThreadDetailScreen";
import { ThreadScreenBinding, ThreadScreenHost } from "./ThreadScreenHost";

const screen = vi.hoisted(() => ({ renders: 0 }));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollEdgeEffectsContext: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./ThreadDetailScreen", () => ({
  ThreadDetailScreen: (props: Pick<ThreadDetailScreenProps, "draftMode">) => {
    screen.renders += 1;
    return (
      <>
        {props.draftMode?.content(0, 0, 600)}
        {props.draftMode?.controls(600)}
      </>
    );
  },
}));

function DraftScreen(props: { readonly project: string; readonly branch: string }) {
  const [chrome] = useState(createDraftChrome);
  return (
    <>
      <DraftChromeBinding
        chrome={chrome}
        hero={<p>{props.project}</p>}
        cloneBanner={null}
        contextControls={<p>picker</p>}
        workspaceControls={<p>{props.branch}</p>}
      />
      <ThreadScreenBinding
        {...({
          selectedThread: { environmentId: "env", id: "draft" },
          draftMode: { content: chrome.content, controls: chrome.controls },
        } as unknown as ThreadDetailScreenProps)}
      />
    </>
  );
}

it("updates the draft's hero and controls without re-rendering the thread screen", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const render = (project: string, branch: string) =>
    act(() =>
      root.render(
        <ThreadScreenHost>
          <DraftScreen project={project} branch={branch} />
        </ThreadScreenHost>,
      ),
    );

  render("app", "main");
  expect(container.textContent).toBe("appmain");
  render("api", "feature");
  expect(container.textContent).toBe("apifeature");
  expect(screen.renders).toBe(1);
});
