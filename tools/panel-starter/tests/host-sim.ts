// The exact JavaScript Conn's host runs inside the panel's page, copied from
// `build_panel_call_js` and `build_tool_call_js` in
// apps/conn-gpui/crates/conn-app/src/panels/web_panel.rs. Tests drive the panel through these
// strings so they exercise the same contract, queueing, and ready timing as the real host.

export function hostPanelCallJs(kind: "theme" | "context" | "bridge", payload: unknown): string {
  const method = { theme: "setTheme", context: "setContext", bridge: "setBridge" }[kind];
  return `(function(p){if(window.__connPanel&&typeof window.__connPanel.${method}==="function"){window.__connPanel.${method}(p);}else{(window.__connPanelPending=window.__connPanelPending||[]).push({type:"${kind}",payload:p});}})(${JSON.stringify(payload)});`;
}

export function hostToolCallJs(tool: string, args: unknown): string {
  return `(async function(tool, args) {const deadline = Date.now() + 5000;while ((!window.__connPanel || typeof window.__connPanel.handleToolCall !== "function") && Date.now() < deadline) {await new Promise((resolve) => setTimeout(resolve, 50));}if (!window.__connPanel || typeof window.__connPanel.handleToolCall !== "function") {throw new Error("Panel does not implement window.__connPanel.handleToolCall");}return await window.__connPanel.handleToolCall(tool, args);})(${JSON.stringify(tool)}, ${JSON.stringify(args)})`;
}

/** The T3 Code Light payload shape `theme_payload` produces (values abbreviated). */
export const LIGHT_THEME = {
  appearance: "light",
  vars: {
    "--background": "#fafafa",
    "--foreground": "#18181b",
    "--muted": "#f4f4f5",
    "--muted-foreground": "#71717a",
    "--border": "#e4e4e7",
    "--primary": "#1d4ed8",
    "--primary-foreground": "#ffffff",
    "--success": "#047857",
    "--radius": "0.5rem",
  },
} as const;

export const THREAD_CONTEXT = {
  ownerKey: "env-1:thread-42",
  threadId: "thread-42",
  projectId: "project-7",
  workspaceRoot: "/work/demo",
} as const;
