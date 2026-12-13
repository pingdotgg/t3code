import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { createMemoryHistory } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { subscribePreviewAction } from "../components/preview/previewActionBus";
import { applyPreviewServerSnapshot, updatePreviewServerSnapshot } from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import type { AppRouter } from "../router";
import { shownTab, panelTabView, startTabHistory } from "./forkTabHistory";

const host = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("main"));
const hostKey = scopedThreadKey(host);
const shown = () => shownTab(panelTabView(useRightPanelStore.getState().byThreadKey[hostKey]));
const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));

function setup() {
  localStorage.setItem("t3code:fork-tab-history", "true");
  useRightPanelStore.setState({ byThreadKey: {} });
  const history = createMemoryHistory({ initialEntries: ["/elsewhere", "/env/main"] });
  const router = {
    history,
    subscribe: () => () => {},
    state: {
      matches: [
        {
          routeId: "/_chat/$environmentId/$threadId",
          params: { environmentId: "env", threadId: "main" },
        },
      ],
    },
  } as unknown as AppRouter;
  return { history, [Symbol.dispose]: startTabHistory(router) };
}

describe("startTabHistory", () => {
  it("steps Back and Forward through tab switches, skipping closed tabs", async () => {
    using scenario = setup();
    const { history } = scenario;
    const store = useRightPanelStore.getState();

    store.open(host, "diff");
    await settle();
    store.open(host, "preview");
    await settle();
    store.open(host, "diff");
    await settle();
    expect(history.length).toBe(5);

    const preview = useRightPanelStore
      .getState()
      .byThreadKey[hostKey]!.surfaces.find((surface) => surface.kind === "preview")!;
    store.closeSurface(host, preview.id);
    await settle();
    expect(history.length).toBe(5);

    history.back();
    expect(shown()).toBeNull();
    expect(history.location.pathname).toBe("/env/main");

    history.forward();
    expect(shown()).toBe("diff");
    history.back();
    history.back();
    expect(history.location.pathname).toBe("/elsewhere");
  });

  it("retraces only the pages visited since switching from chat, then goes forward again", async () => {
    using scenario = setup();
    const { history } = scenario;
    const store = useRightPanelStore.getState();
    const page = (index: number, canGoForward = false) => ({
      threadId: host.threadId,
      tabId: "docs",
      runtime: "server" as const,
      navStatus: { _tag: "Success" as const, url: `https://example.com/${index}`, title: "Docs" },
      canGoBack: index > 0,
      canGoForward,
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    let index = 1;
    applyPreviewServerSnapshot(host, page(index));
    store.openBrowser(host, "docs");
    await settle();
    const show = (next: number, canGoForward = false) => {
      index = next;
      updatePreviewServerSnapshot(host, page(index, canGoForward));
    };
    using _actions = {
      [Symbol.dispose]: subscribePreviewAction((action) => {
        if (action === "back") show(index - 1, true);
        if (action === "forward") show(index + 1, index + 1 < 3);
      }),
    };
    const panel = document.createElement("div");
    panel.dataset.previewPanelMode = "inline";
    document.body.append(panel);
    using _panel = { [Symbol.dispose]: () => panel.remove() };
    const press = (button: 3 | 4) => {
      const event = new MouseEvent("mouseup", { button, bubbles: true, cancelable: true });
      panel.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };
    press(3);
    expect([shown(), index]).toEqual([null, 1]);
    history.forward();
    show(2);
    show(3);
    press(3);
    expect([shown(), index]).toEqual(["browser:docs", 2]);
    history.back();
    expect([shown(), index]).toEqual(["browser:docs", 1]);
    history.back();
    expect([shown(), index]).toEqual([null, 1]);
    history.forward();
    expect([shown(), index]).toEqual(["browser:docs", 1]);
    press(4);
    expect([shown(), index]).toEqual(["browser:docs", 2]);
    history.forward();
    expect([shown(), index]).toEqual(["browser:docs", 3]);
  });
});
