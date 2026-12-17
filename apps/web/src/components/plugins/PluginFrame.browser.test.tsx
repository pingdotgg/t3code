import {
  EnvironmentId,
  PluginId,
  PluginPanelId,
  PluginRelativeHtmlPath,
  ThreadId,
  type PluginDescriptor,
  type PluginPanelDescriptor,
} from "@t3tools/contracts";
import { MCP_APP_COLOR_SCHEME_PARAM } from "@t3tools/shared/mcpApp";
import {
  PLUGIN_BRIDGE_CHANNEL,
  PLUGIN_BRIDGE_VERSION,
  type PluginBridgeResponseEnvelope,
} from "@t3tools/shared/pluginBridge";
import { PLUGIN_IFRAME_SANDBOX } from "@t3tools/shared/pluginSandbox";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "~/index.css";
import { PluginSandboxFrame, resolvePluginPromptTargetThreadId } from "./PluginFrame";
import { PluginPage } from "./PluginPage";

const PLUGIN_ID = PluginId.make("notes");
const PANEL_ID = PluginPanelId.make("board");
const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");

const makePanel = (): PluginPanelDescriptor => ({
  pluginId: PLUGIN_ID,
  id: PANEL_ID,
  title: "Notes",
  location: "right-panel",
  entry: PluginRelativeHtmlPath.make("ui/index.html"),
});

const makePlugin = (permissions: PluginDescriptor["permissions"]): PluginDescriptor => ({
  id: PLUGIN_ID,
  name: "Notes Plugin",
  version: "1.0.0",
  enabled: true,
  permissions,
  editors: [],
  panels: [makePanel()],
});

const htmlAssetUrl = (html: string) => `data:text/html,${encodeURIComponent(html)}`;

describe("PluginSandboxFrame", () => {
  it("renders sandboxed iframe without allow-same-origin and enforces permissions on postMessage bridge", async () => {
    window.localStorage.removeItem("t3code:plugin-storage:notes:k1");
    const toastCalls: Array<unknown> = [];
    const sendPrompt = vi.fn();
    const html = `<!doctype html><html><body><script>
      window.addEventListener("message", (event) => {
        if (event.data && (event.data.kind === "response" || event.data.kind === "notification")) {
          parent.postMessage({ __testRelay: event.data }, "*");
        }
      });
      const send = (id, method, params) => {
        parent.postMessage({
          channel: ${JSON.stringify(PLUGIN_BRIDGE_CHANNEL)},
          version: ${JSON.stringify(PLUGIN_BRIDGE_VERSION)},
          kind: "request",
          id,
          method,
          ...(params === undefined ? {} : { params }),
        }, "*");
      };
      send("ctx", "getContext");
      send("toast", "showToast", { message: "Saved", tone: "success" });
      send("prompt", "sendPrompt", { text: "Forbidden" });
      send("ext", "openExternal", { url: "javascript:alert(1)" });
      send("save", "storageSet", { key: "k1", value: "v1" });
    </script></body></html>`;

    const relayedResponses = new Map<string, PluginBridgeResponseEnvelope>();
    const onRelay = (event: MessageEvent) => {
      if (event.data?.__testRelay?.kind === "response") {
        const response = event.data.__testRelay as PluginBridgeResponseEnvelope;
        relayedResponses.set(response.id, response);
      }
    };
    window.addEventListener("message", onRelay);

    try {
      await using screen = await render(
        <PluginSandboxFrame
          plugin={makePlugin(["context:read", "notifications", "storage"])}
          panel={makePanel()}
          assetUrl={htmlAssetUrl(html)}
          themeSnapshot={{ theme: "dark", cssVariables: { "--background": "#111111" } }}
          hostContext={{
            environmentId: ENV_ID,
            threadId: THREAD_ID,
            worktreePath: "/repo/worktree",
            theme: "dark",
          }}
          showToast={(params) => {
            toastCalls.push(params);
          }}
          sendPrompt={sendPrompt}
          canOperateOrchestration={() => true}
        />,
      );

      const iframe = screen.getByTitle("Notes Plugin: Notes").element() as HTMLIFrameElement;
      expect(iframe.getAttribute("sandbox")).toBe(PLUGIN_IFRAME_SANDBOX);
      expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
      expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");

      await expect
        .poll(() =>
          ["ctx", "toast", "prompt", "ext", "save"].every((id) => relayedResponses.has(id)),
        )
        .toBe(true);

      expect(relayedResponses.get("ctx")).toMatchObject({
        ok: true,
        result: { environmentId: ENV_ID, threadId: THREAD_ID, worktreePath: "/repo/worktree" },
      });
      expect(relayedResponses.get("prompt")).toMatchObject({
        ok: false,
        error: { code: "PERMISSION_DENIED" },
      });
      expect(relayedResponses.get("ext")).toMatchObject({ ok: false });
      expect(toastCalls[0]).toMatchObject({ tone: "success", message: "Saved" });
      expect(window.localStorage.getItem("t3code:plugin-storage:notes:k1")).toBe("v1");
      expect(sendPrompt).not.toHaveBeenCalled();

      // Unrelated window-sourced message must be ignored by event.source check.
      const responses: Array<PluginBridgeResponseEnvelope> = [];
      const listener = (event: MessageEvent) => {
        if (event.data?.kind === "response") responses.push(event.data);
      };
      window.addEventListener("message", listener);
      window.postMessage(
        {
          channel: PLUGIN_BRIDGE_CHANNEL,
          version: PLUGIN_BRIDGE_VERSION,
          kind: "request",
          id: "spoofed",
          method: "getTheme",
        },
        "*",
      );
      await Promise.resolve();
      await Promise.resolve();
      window.removeEventListener("message", listener);
      expect(responses.find((item) => item.id === "spoofed")).toBeUndefined();
    } finally {
      window.removeEventListener("message", onRelay);
    }
  });

  it("pushes theme updates without reloading the iframe", async () => {
    const plugin = makePlugin(["context:read"]);
    const panel = makePanel();
    const assetUrl = "http://localhost:3999/api/assets/plugin-token/ui/index.html";

    await using screen = await render(
      <PluginSandboxFrame
        plugin={plugin}
        panel={panel}
        assetUrl={assetUrl}
        themeSnapshot={{ theme: "dark", cssVariables: { "--background": "#111111" } }}
        hostContext={{ environmentId: ENV_ID, theme: "dark" }}
      />,
    );
    const iframe = screen.getByTitle("Notes Plugin: Notes").element() as HTMLIFrameElement;
    const initialSrc = iframe.src;
    expect(initialSrc).toContain(`${MCP_APP_COLOR_SCHEME_PARAM}=dark`);

    await screen.rerender(
      <PluginSandboxFrame
        plugin={plugin}
        panel={panel}
        assetUrl={assetUrl}
        themeSnapshot={{ theme: "light", cssVariables: { "--background": "#ffffff" } }}
        hostContext={{ environmentId: ENV_ID, theme: "light" }}
      />,
    );
    expect(iframe.src).toBe(initialSrc);
  });

  it("does not re-emit themeChanged or contextChanged on unrelated rerenders", async () => {
    const plugin = makePlugin(["context:read"]);
    const panel = makePanel();
    const themeSnapshot = { theme: "dark" as const, cssVariables: { "--background": "#111111" } };
    const hostContext = { environmentId: ENV_ID, theme: "dark" as const };
    const notifications: Array<string> = [];
    const html = `<!doctype html><html><body><script>
      window.addEventListener("message", (event) => {
        if (event.data && event.data.kind === "notification") {
          parent.postMessage({ __notifyEvent: event.data.event }, "*");
        }
      });
    </script></body></html>`;
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data?.__notifyEvent === "string") {
        notifications.push(event.data.__notifyEvent);
      }
    };
    window.addEventListener("message", onMessage);
    try {
      await using screen = await render(
        <PluginSandboxFrame
          plugin={plugin}
          panel={panel}
          assetUrl={htmlAssetUrl(html)}
          themeSnapshot={themeSnapshot}
          hostContext={hostContext}
          className="mt-0"
        />,
      );
      await expect.poll(() => notifications.length >= 2).toBe(true);
      const countAfterLoad = notifications.length;
      await screen.rerender(
        <PluginSandboxFrame
          plugin={plugin}
          panel={panel}
          assetUrl={htmlAssetUrl(html)}
          themeSnapshot={themeSnapshot}
          hostContext={hostContext}
          className="mb-0"
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(notifications).toHaveLength(countAfterLoad);
    } finally {
      window.removeEventListener("message", onMessage);
    }
  });
});

describe("PluginFrame & PluginPage guards", () => {
  it("renders unavailable or connect states cleanly when PluginPage receives invalid IDs", async () => {
    await using screen = await render(
      <PluginPage environmentId="   " pluginId="Bad_Id!" panelId="Bad_Panel!" />,
    );
    await expect.element(screen.getByText("This plugin panel is unavailable.")).toBeVisible();

    await screen.rerender(
      <PluginPage environmentId="env-1" pluginId="Bad_Id!" panelId="Bad_Panel!" />,
    );
    await expect
      .element(screen.getByText("Connect the environment to open this plugin."))
      .toBeVisible();
  });

  it("rejects sendPrompt on PluginSandboxFrame when no server thread is available", async () => {
    const html = `<!doctype html><html><body><script>
      window.addEventListener("message", (event) => {
        if (event.data && event.data.kind === "response") {
          parent.postMessage({ __testPromptRelay: event.data }, "*");
        }
      });
      parent.postMessage({
        channel: ${JSON.stringify(PLUGIN_BRIDGE_CHANNEL)},
        version: ${JSON.stringify(PLUGIN_BRIDGE_VERSION)},
        kind: "request",
        id: "draft-prompt",
        method: "sendPrompt",
        params: { text: "Hello" },
      }, "*");
    </script></body></html>`;
    const responses: Array<PluginBridgeResponseEnvelope> = [];
    const onMessage = (event: MessageEvent) => {
      if (event.data?.__testPromptRelay?.kind === "response") {
        responses.push(event.data.__testPromptRelay as PluginBridgeResponseEnvelope);
      }
    };
    window.addEventListener("message", onMessage);
    try {
      await using _screen = await render(
        <PluginSandboxFrame
          plugin={makePlugin(["threads:sendPrompt"])}
          panel={makePanel()}
          assetUrl={htmlAssetUrl(html)}
          themeSnapshot={{ theme: "dark", cssVariables: {} }}
          hostContext={{ environmentId: ENV_ID, theme: "dark" }}
          sendPrompt={async (params) => {
            if (resolvePluginPromptTargetThreadId(params.threadId, null) === null) {
              throw new Error("Select or start a thread before sending a prompt.");
            }
          }}
          canOperateOrchestration={() => true}
        />,
      );
      await expect.poll(() => responses.some((item) => item.id === "draft-prompt")).toBe(true);
      expect(responses.find((item) => item.id === "draft-prompt")).toMatchObject({
        ok: false,
        error: {
          code: "HOST_ERROR",
          message: "Select or start a thread before sending a prompt.",
        },
      });
    } finally {
      window.removeEventListener("message", onMessage);
    }
    expect(resolvePluginPromptTargetThreadId(undefined, null)).toBeNull();
    expect(resolvePluginPromptTargetThreadId("   ", null)).toBeNull();
    expect(resolvePluginPromptTargetThreadId("thread-2", null)).toBe(ThreadId.make("thread-2"));
  });
});
