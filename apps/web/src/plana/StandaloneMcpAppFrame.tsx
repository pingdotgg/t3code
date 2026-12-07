import {
  makeMcpAppHost,
  MCP_APP_HOST_CONTROLS_CSS,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  type McpAppCallToolResult,
  type McpAppHost,
  type McpAppHostContext,
} from "@t3tools/client-runtime/mcp-apps";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { injectMcpAppDocumentBootstrap } from "@t3tools/shared/mcpApp";
import { APP_VERSION } from "../branding";
import { attachMcpAppDocumentLink } from "../components/chat/mcpAppDocumentLink";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { isElectron } from "../env";
import { randomUUID } from "../lib/utils";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useHtmlRenderTheme } from "../hooks/useHtmlRenderTheme";
import { useScratchProject } from "../hooks/useScratchProject";
import { useStableCallback } from "../hooks/useStableCallback";
import { observeResize } from "../lib/observeResize";
import { useProjects } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import {
  clearActiveWorkspaceMcpItem,
  fetchWorkspaceMcpApps,
  getWorkspaceMcpAppsSnapshot,
  parseWorkspaceMcpUiLink,
  setActiveWorkspaceMcpItem,
  type WorkspaceMcpActiveItem,
  type WorkspaceMcpAppPage,
} from "./workspaceMcpApps";
import { workspaceMcpFetch } from "./workspaceMcpHttp";

function saveDownloadedBytes(bytes: Uint8Array, name: string, mimeType: string) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const url = URL.createObjectURL(new Blob([copy], { type: mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function buildItemToolInput(
  pageSlug: string,
  pageUri: string,
  activeItem: WorkspaceMcpActiveItem | null,
) {
  if (activeItem && activeItem.appSlug === pageSlug) {
    return {
      resourceUri: activeItem.uri,
      itemId: activeItem.id,
      itemName: activeItem.label,
    };
  }
  return { resourceUri: pageUri };
}

/* oxlint-disable t3code/no-untranslated-copy -- Plana Swedish domain labels */
function StandaloneMcpAppFrameInstance({
  page,
  activeItem,
  visible,
  onReload,
}: {
  readonly page: WorkspaceMcpAppPage;
  readonly activeItem: WorkspaceMcpActiveItem | null;
  readonly visible: boolean;
  readonly onReload: () => void;
}): ReactNode {
  const theme = useHtmlRenderTheme();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const hostRef = useRef<McpAppHost | null>(null);
  const postRef = useRef<((message: unknown) => void) | null>(null);
  const initializedRef = useRef(false);
  const sentToolInputRef = useRef<string | null>(null);
  const boxSizeRef = useRef<{ width: number; height: number }>({ width: 960, height: 720 });
  const [appDocument, setAppDocument] = useState<{ html: string; proof: string } | null>(null);
  const html = appDocument?.html ?? null;
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const navigate = useNavigate();

  const handleOpenLink = useStableCallback(async (url: string) => {
    const parsedUi = parseWorkspaceMcpUiLink(url);
    if (parsedUi) {
      if (parsedUi.itemId) {
        const known = (getWorkspaceMcpAppsSnapshot().sidebarItemsBySlug[parsedUi.slug] ?? []).find(
          (item) => item.id === parsedUi.itemId,
        );
        setActiveWorkspaceMcpItem(parsedUi.slug, {
          id: parsedUi.itemId,
          label: known?.label ?? parsedUi.itemId,
          ...(known?.subtitle ? { subtitle: known.subtitle } : {}),
          ...(known?.badge ? { badge: known.badge } : {}),
          uri: known?.uri ?? url,
        });
      } else {
        clearActiveWorkspaceMcpItem();
      }
      await navigate({
        to: "/pages/$slug",
        params: { slug: parsedUi.slug },
      });
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  });

  const buildHostContext = useStableCallback((): McpAppHostContext => ({
    theme: theme.appearance,
    styles: {
      variables: mcpAppStyleVariables(theme.variables),
      css: { controls: MCP_APP_HOST_CONTROLS_CSS },
    },
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    containerDimensions: {
      width: boxSizeRef.current.width,
      height: boxSizeRef.current.height,
    },
    platform: isElectron ? "desktop" : "web",
    locale: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }));

  const dispatchAiPrompt = useStableCallback(async (text: string) => {
    const envId = scratchEnvironmentId(primaryEnvironmentId);
    const nonArchivedProject = projects.find((project) => project.archivedAt == null) ?? null;

    try {
      if (nonArchivedProject) {
        await handleNewThread(
          scopeProjectRef(nonArchivedProject.environmentId, nonArchivedProject.id),
          { prompt: text },
        );
      } else if (envId !== null) {
        const scratch = await openScratchProject(envId);
        if (scratch) {
          await handleNewThread(scopeProjectRef(scratch.environmentId, scratch.id), {
            prompt: text,
          });
        }
      }
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "AI-uppdrag skickat från MCP-App",
          description: text.length > 110 ? `${text.slice(0, 110)}…` : text,
        }),
      );
    } catch (err) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Kunde inte öppna nytt samtal",
          description: err instanceof Error ? err.message : String(err),
        }),
      );
      throw new McpAppHostRefusal({
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  const invokeTool = useStableCallback(
    async (input: {
      readonly name: string;
      readonly arguments: Record<string, unknown>;
    }): Promise<McpAppCallToolResult> => {
      // A frame kept alive in the background must not keep calling the workspace server.
      if (!visible) {
        throw new McpAppHostRefusal({ message: "The app is in the background." });
      }
      const res = await workspaceMcpFetch("/api/workspace-mcp-apps/call-tool", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug: page.slug,
          // The workspace this frame's UI was loaded for, which the server checks before dispatch.
          workspace: new URLSearchParams(page.uiUrl.split("?")[1]).get("w"),
          name: input.name,
          arguments: input.arguments,
        }),
      });
      const payload = (await res.json()) as {
        content?: Array<unknown>;
        structuredContent?: unknown;
        isError?: boolean;
        error?: string;
      };
      if (!res.ok || payload.error) {
        throw new McpAppHostRefusal({ message: payload.error ?? `HTTP ${res.status}` });
      }
      if (!input.name.endsWith(".list") && !input.name.endsWith(".search")) {
        void fetchWorkspaceMcpApps(true);
      }
      return {
        content: Array.isArray(payload.content) ? payload.content : [],
        ...(payload.structuredContent !== undefined
          ? { structuredContent: payload.structuredContent }
          : {}),
        ...(payload.isError === true ? { isError: true } : {}),
      };
    },
  );

  const requestReload = useStableCallback(onReload);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the MCP App HTML document from the backend for this keyed frame instance
  useEffect(() => {
    let cancelled = false;
    void workspaceMcpFetch(page.uiUrl)
      .then(async (res) => {
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? `HTTP ${res.status}`);
        }
        const text = await res.text();
        if (!cancelled) {
          const proof = randomUUID();
          setAppDocument({ html: injectMcpAppDocumentBootstrap(text, proof), proof });
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [page.uiUrl]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the SEP-1865 postMessage bridge to the mounted iframe's document
  useEffect(() => {
    const frame = frameRef.current;
    if (!appDocument || !frame) return;
    initializedRef.current = false;
    // A confirmation queued on the document port can arrive after unmount.
    let unmounted = false;
    const documentLink = attachMcpAppDocumentLink(
      frame,
      appDocument.proof,
      (data) => {
        if (unmounted) return;
        if ((data as { method?: unknown } | null)?.method === "ui/notifications/initialized") {
          initializedRef.current = true;
        }
        host.receive(data);
      },
      () => setLoadError("Appen startade utan T3:s dokumentbrygga."),
    );
    postRef.current = documentLink.post;
    const host = makeMcpAppHost({
      app: {
        attachmentId: `workspace-mcp-app-${page.slug}`,
        server: "workspace",
        tool: page.slug,
        resourceUri: page.uri,
      },
      hostVersion: APP_VERSION,
      post: documentLink.post,
      hostContext: buildHostContext,
      callTool: invokeTool,
      readResource: async ({ uri }) => {
        throw new McpAppHostRefusal({ message: `Unsupported resource read: ${uri}` });
      },
      openLink: handleOpenLink,
      sendMessage: dispatchAiPrompt,
      updateModelContext: async () => undefined,
      requestDisplayMode: async () => "inline",
      downloadFile: async (files) => {
        for (const file of files) {
          if (file._tag === "embedded") {
            saveDownloadedBytes(file.bytes, file.name, file.mimeType);
          }
        }
      },
      onRequestTeardown: requestReload,
      onSizeChanged: () => undefined,
    });
    hostRef.current = host;

    const initialToolInput = buildItemToolInput(
      page.slug,
      page.uri,
      getWorkspaceMcpAppsSnapshot().activeItem,
    );
    sentToolInputRef.current = JSON.stringify(initialToolInput);
    host.setToolCall({ arguments: initialToolInput, result: undefined });

    return () => {
      unmounted = true;
      documentLink.dispose();
      hostRef.current = null;
      postRef.current = null;
      initializedRef.current = false;
      void host.teardown();
    };
  }, [
    appDocument,
    page.slug,
    page.uri,
    buildHostContext,
    invokeTool,
    dispatchAiPrompt,
    handleOpenLink,
    requestReload,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes live T3 theme changes to the embedded iframe host context
  useEffect(() => {
    hostRef.current?.updateHostContext();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Theme changes trigger a resend.
  }, [theme]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the embedded iframe when the active sidebar item changes without reloading it
  useEffect(() => {
    if (!visible || !initializedRef.current) return;
    const toolInput = buildItemToolInput(page.slug, page.uri, activeItem);
    const serialized = JSON.stringify(toolInput);
    if (serialized === sentToolInputRef.current) return;
    sentToolInputRef.current = serialized;
    postRef.current?.({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: toolInput },
    });
  }, [page.slug, page.uri, activeItem, visible]);

  const attachFrameBox = (node: HTMLDivElement | null) => {
    if (!node) return;
    boxSizeRef.current = {
      width: Math.round(node.clientWidth) || 960,
      height: Math.round(node.clientHeight) || 720,
    };
    return observeResize(node, ([entry]) => {
      if (!entry) return;
      boxSizeRef.current = {
        width: Math.round(entry.contentRect.width) || 960,
        height: Math.round(entry.contentRect.height) || 720,
      };
      hostRef.current?.updateHostContext();
    });
  };

  if (loading) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-sm text-muted-foreground">
        <Spinner className="size-5" />
        <span>Laddar MCP-App ({page.label})…</span>
      </div>
    );
  }

  if (loadError || !html) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-sm font-medium text-foreground">
          Kunde inte ladda MCP-App: {page.label}
        </p>
        <p className="max-w-md text-xs text-muted-foreground">{loadError ?? "Tomt HTML-svar"}</p>
        <Button onClick={requestReload} size="sm" variant="outline">
          Försök igen
        </Button>
      </div>
    );
  }

  return (
    <div ref={attachFrameBox} className="flex min-h-[420px] flex-1">
      <iframe
        ref={frameRef}
        title={page.label}
        sandbox="allow-scripts allow-forms allow-downloads"
        srcDoc={html}
        className="h-full min-h-[420px] w-full flex-1 border-0 bg-background"
      />
    </div>
  );
}

export function StandaloneMcpAppFrame({
  page,
  activeItem,
  visible,
}: {
  readonly page: WorkspaceMcpAppPage;
  readonly activeItem: WorkspaceMcpActiveItem | null;
  readonly visible: boolean;
}): ReactNode {
  const [reloadNonce, setReloadNonce] = useState(0);
  return (
    <StandaloneMcpAppFrameInstance
      key={`${page.uiUrl}:${reloadNonce}`}
      page={page}
      activeItem={activeItem}
      visible={visible}
      onReload={() => setReloadNonce((n) => n + 1)}
    />
  );
}
/* oxlint-enable t3code/no-untranslated-copy */
