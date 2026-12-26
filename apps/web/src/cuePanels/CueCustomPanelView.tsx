import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { AlertTriangleIcon, BlocksIcon, RefreshCwIcon, ShieldAlertIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import {
  isCuePanelsSafeMode,
  setCuePanelsSafeMode,
  subscribeCuePanelsSafeMode,
} from "../components/cue/CueUiSafetyHost";
import { openSubagentPeek } from "../components/cue/subagentPeekStore";
import { Button } from "../components/ui/button";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useTheme } from "../hooks/useTheme";
import { useQuietThreadShells } from "../state/entities";
import {
  fetchCuePanelBundle,
  refreshCuePanels,
  useCuePanelsState,
  type CuePanelBundle,
} from "./cuePanelsStore";

const THEME_CSS_VARS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--border",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--primary",
  "--primary-foreground",
  "--info",
  "--success",
  "--font-sans",
  "--font-mono",
] as const;

function readDocumentThemeCssBlock(): { css: string; dark: boolean } {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") {
    return { css: "", dark: false };
  }
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const dark = root.classList.contains("dark");
  const lines = THEME_CSS_VARS.map((name) => {
    const val = styles.getPropertyValue(name).trim();
    return val ? `  ${name}: ${val};` : "";
  }).filter(Boolean);
  return {
    dark,
    css: `:root {\n  color-scheme: ${dark ? "dark" : "light"};\n${lines.join("\n")}\n}\nhtml, body { margin: 0; padding: 0; background: var(--background); color: var(--foreground); font-family: var(--font-sans, system-ui, sans-serif); }`,
  };
}

function buildPanelSrcDoc(rawHtml: string, nonce: string): string {
  const { css, dark } = readDocumentThemeCssBlock();
  const bridgeScript = `<script>
(function () {
  var NONCE = ${JSON.stringify(nonce)};
  var reqId = 0;
  var pending = new Map();
  var listeners = new Set();
  function request(method, payload) {
    return new Promise(function (resolve, reject) {
      var id = ++reqId;
      pending.set(id, { resolve: resolve, reject: reject });
      window.parent.postMessage({ __cuePanel: true, nonce: NONCE, id: id, method: method, payload: payload }, "*");
    });
  }
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.__cuePanelHost !== true || data.nonce !== NONCE) return;
    if (data.type === "response" && pending.has(data.id)) {
      var entry = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) entry.reject(new Error(data.error));
      else entry.resolve(data.result);
    } else if (data.type === "update") {
      if (data.themeCss) {
        var styleEl = document.getElementById("__cue-theme-vars");
        if (styleEl) styleEl.textContent = data.themeCss;
        document.documentElement.classList.toggle("dark", Boolean(data.dark));
      }
      listeners.forEach(function (fn) {
        try { fn(data.context); } catch (e) {}
      });
    }
  });
  window.cue = Object.freeze({
    getContext: function () { return request("getContext"); },
    listThreads: function () { return request("listThreads"); },
    openThread: function (threadId, environmentId) {
      window.parent.postMessage({ __cuePanel: true, nonce: NONCE, method: "openThread", payload: { threadId: threadId, environmentId: environmentId } }, "*");
    },
    peekThread: function (threadId, environmentId) {
      window.parent.postMessage({ __cuePanel: true, nonce: NONCE, method: "peekThread", payload: { threadId: threadId, environmentId: environmentId } }, "*");
    },
    toast: function (title, description, type) {
      window.parent.postMessage({ __cuePanel: true, nonce: NONCE, method: "toast", payload: { title: title, description: description, type: type } }, "*");
    },
    onUpdate: function (listener) {
      listeners.add(listener);
      return function () { listeners.delete(listener); };
    }
  });
})();
</script>`;
  const injectedHead = `<style id="__cue-theme-vars">${css}</style>${bridgeScript}`;
  if (/<head[^>]*>/i.test(rawHtml)) {
    return rawHtml
      .replace(/<html([^>]*)>/i, `<html$1 class="${dark ? "dark" : ""}">`)
      .replace(/<head([^>]*)>/i, `<head$1>${injectedHead}`);
  }
  return `<!doctype html><html class="${dark ? "dark" : ""}"><head><meta charset="utf-8">${injectedHead}</head><body>${rawHtml}</body></html>`;
}

export function CueCustomPanelView(props: {
  readonly panelId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
}) {
  const { panelId, environmentId, threadId, projectId } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const { theme, resolvedTheme } = useTheme();
  const panelsState = useCuePanelsState();
  const threadShells = useQuietThreadShells();
  const safeMode = useSyncExternalStore(
    subscribeCuePanelsSafeMode,
    isCuePanelsSafeMode,
    () => false,
  );
  const [bundle, setBundle] = useState<CuePanelBundle | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const nonceRef = useRef(`${panelId}-${Math.random().toString(36).slice(2)}`);

  const panelContext = useMemo(
    () => ({
      environmentId,
      threadId,
      projectId,
      themeId: theme,
      appearance: resolvedTheme,
    }),
    [environmentId, threadId, projectId, theme, resolvedTheme],
  );

  const panelContextRef = useRef(panelContext);
  panelContextRef.current = panelContext;
  const threadShellsRef = useRef(threadShells);
  threadShellsRef.current = threadShells;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads panel HTML from the local/remote Cue server whenever the panel revision changes
  useEffect(() => {
    if (safeMode) return;
    const controller = new AbortController();
    void fetchCuePanelBundle(panelId, controller.signal).then((loaded) => {
      if (!controller.signal.aborted && loaded !== null) {
        setBundle(loaded);
      }
    });
    return () => controller.abort();
  }, [panelId, panelsState.revision, reloadTick, safeMode]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles postMessage bridge calls from the sandboxed custom panel iframe
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow;
      if (!iframeWindow || event.source !== iframeWindow) return;
      const data = event.data as {
        __cuePanel?: boolean;
        nonce?: string;
        id?: number;
        method?: string;
        payload?: Record<string, unknown>;
      } | null;
      if (!data || data.__cuePanel !== true || data.nonce !== nonceRef.current) return;

      const reply = (result: unknown, error?: string) => {
        if (typeof data.id !== "number") return;
        iframeWindow.postMessage(
          {
            __cuePanelHost: true,
            nonce: nonceRef.current,
            type: "response",
            id: data.id,
            result,
            ...(error ? { error } : {}),
          },
          "*",
        );
      };

      switch (data.method) {
        case "getContext":
          reply(panelContextRef.current);
          break;
        case "listThreads":
          reply(
            threadShellsRef.current.map((shell) => ({
              environmentId: shell.environmentId,
              id: shell.id,
              title: shell.title,
              projectId: shell.projectId,
              status: shell.runtime?.status ?? shell.latestRun?.status ?? "idle",
              updatedAt: shell.updatedAt,
            })),
          );
          break;
        case "openThread": {
          const targetThreadId = data.payload?.threadId;
          const targetEnvId = data.payload?.environmentId ?? panelContextRef.current.environmentId;
          if (typeof targetThreadId === "string" && typeof targetEnvId === "string") {
            void navigate({
              to: "/$environmentId/$threadId",
              params: {
                environmentId: targetEnvId as EnvironmentId,
                threadId: targetThreadId as ThreadId,
              },
            });
          }
          break;
        }
        case "peekThread": {
          const targetThreadId = data.payload?.threadId;
          const targetEnvId = data.payload?.environmentId ?? panelContextRef.current.environmentId;
          if (typeof targetThreadId === "string" && typeof targetEnvId === "string") {
            openSubagentPeek({
              environmentId: targetEnvId as EnvironmentId,
              threadId: targetThreadId as ThreadId,
              parentRef: scopeThreadRef(
                panelContextRef.current.environmentId,
                panelContextRef.current.threadId,
              ),
            });
          }
          break;
        }
        case "toast": {
          const title = typeof data.payload?.title === "string" ? data.payload.title : "";
          const description =
            typeof data.payload?.description === "string" ? data.payload.description : undefined;
          const rawType = data.payload?.type;
          const type =
            rawType === "success" || rawType === "error" || rawType === "info" ? rawType : "info";
          if (title) {
            toastManager.add(
              stackedThreadToast({
                type,
                title,
                ...(description ? { description } : {}),
              }),
            );
          }
          break;
        }
        default:
          reply(null, `Unknown Cue bridge method: ${String(data.method)}`);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [navigate]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes live theme and context changes into the sandboxed panel iframe
  useEffect(() => {
    const iframeWindow = iframeRef.current?.contentWindow;
    if (!iframeWindow) return;
    const { css, dark } = readDocumentThemeCssBlock();
    iframeWindow.postMessage(
      {
        __cuePanelHost: true,
        nonce: nonceRef.current,
        type: "update",
        context: panelContext,
        themeCss: css,
        dark,
      },
      "*",
    );
  }, [panelContext, threadShells.length]);

  const srcDoc = useMemo(
    () => (bundle ? buildPanelSrcDoc(bundle.html, nonceRef.current) : null),
    [bundle],
  );

  if (safeMode) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <ShieldAlertIcon className="size-7 text-muted-foreground" />
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">
            <T>Custom panels are paused</T>
          </p>
          <p className="max-w-xs text-xs text-muted-foreground">
            <T>Safe mode was triggered by the emergency UI reset.</T>
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setCuePanelsSafeMode(false)}>
          <T>Resume custom panels</T>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <BlocksIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-xs font-medium text-foreground">
            {bundle?.title ?? panelId}
          </span>
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Reload custom panel`}
          onClick={() => {
            void refreshCuePanels();
            setReloadTick((tick) => tick + 1);
          }}
        >
          <RefreshCwIcon className="size-3" />
        </Button>
      </div>

      {bundle?.error ? (
        <div className="flex items-start gap-2 border-b border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
          <p className="min-w-0 flex-1 break-words">{bundle.error}</p>
        </div>
      ) : null}

      {srcDoc ? (
        <iframe
          ref={iframeRef}
          key={`${panelId}:${bundle?.updatedAt ?? ""}:${reloadTick}`}
          title={bundle?.title ?? panelId}
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          className="min-h-0 w-full flex-1 border-0 bg-background"
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
          <p>
            <T>Loading custom panel…</T>
          </p>
        </div>
      )}
    </div>
  );
}
