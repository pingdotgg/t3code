import type { ConnectionState, PopupRequest, PopupResponse, PopupView } from "./popupProtocol.ts";

const CONNECTION_COPY: Record<ConnectionState, string> = {
  connected: "Connected. Each chat's agents use the tabs in that chat's tab group.",
  connecting: "Connecting to T3 Code…",
  server_not_running: "T3 Code is not running. Open T3 Code and this connects on its own.",
  host_missing:
    "Chrome cannot reach T3 Code. In T3 Code, open Settings → Browser and click Repair Chrome connection.",
  rejected: "T3 Code refused the connection. Restart T3 Code.",
  unsupported: "This extension and T3 Code are different versions. Update both, then reconnect.",
  paused: "Paused. Agents cannot use Chrome.",
  disconnected: "Disconnected. Retrying…",
};

const CONNECTION_ACTIONS: Partial<
  Record<ConnectionState, { label: string; request: PopupRequest }>
> = {
  connected: { label: "Pause", request: { type: "pause" } },
  connecting: { label: "Pause", request: { type: "pause" } },
  server_not_running: { label: "Pause", request: { type: "pause" } },
  paused: { label: "Resume", request: { type: "resume" } },
  unsupported: { label: "Reconnect", request: { type: "resume" } },
};

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const call = (request: PopupRequest) =>
  chrome.runtime.sendMessage<PopupRequest, PopupResponse>(request).then(render);

const render = (response: PopupResponse) => {
  const { view } = response;
  element("connection").textContent = CONNECTION_COPY[view.connection];
  renderConnectionAction(view);
  renderProfile(view);
  renderTab(view);
  element("agent-tabs").textContent =
    view.agentTabCount === 1
      ? "1 tab is in T3 Code's tab groups."
      : `${view.agentTabCount} tabs are in T3 Code's tab groups.`;
  const error = element("error");
  error.hidden = response.ok;
  error.textContent = response.ok ? "" : response.message;
};

const renderConnectionAction = (view: PopupView) => {
  const button = element<HTMLButtonElement>("connection-action");
  const action = CONNECTION_ACTIONS[view.connection];
  button.hidden = action === undefined;
  if (action) {
    button.textContent = action.label;
    button.onclick = () => void call(action.request);
  }
};

const renderProfile = (view: PopupView) => {
  const { profile } = view;
  const input = element<HTMLInputElement>("profile-label");
  if (document.activeElement !== input) input.value = profile.label;
  input.placeholder = profile.email ?? "Chrome profile";
  const save = () => {
    if (input.value.trim() !== profile.label) void call({ type: "label", label: input.value });
  };
  input.onchange = save;
  input.onkeydown = (event) => {
    if (event.key === "Enter") input.blur();
  };
  element("profile-detail").textContent = [profile.email ?? "Not signed in", profile.browser].join(
    " · ",
  );
};

const renderTab = (view: PopupView) => {
  const section = element("tab");
  const { tab } = view;
  section.hidden = tab === undefined || (tab.sharedWith === undefined && !tab.shareable);
  if (tab === undefined) return;
  const { sharedWith } = tab;
  element("tab-status").textContent =
    sharedWith === undefined
      ? "This tab is private to you."
      : sharedWith.id === "*"
        ? "Agents in every chat can read and control this tab."
        : `Agents in “${sharedWith.title}” can read and control this tab.`;
  const select = element<HTMLSelectElement>("tab-chat");
  element("tab-chat-label").hidden = select.hidden = sharedWith !== undefined;
  if (sharedWith === undefined) {
    const chosen = select.value;
    select.replaceChildren(
      ...view.chats.map((chat) => {
        const option = document.createElement("option");
        option.value = chat.id;
        option.textContent = chat.title;
        return option;
      }),
    );
    if (view.chats.some((chat) => chat.id === chosen)) select.value = chosen;
  }
  const button = element<HTMLButtonElement>("tab-action");
  button.textContent = sharedWith === undefined ? "Share with agents" : "Stop sharing";
  button.onclick = () =>
    void call(
      sharedWith === undefined
        ? { type: "share", tabId: tab.id, chat: select.value || "*" }
        : { type: "unshare", tabId: tab.id },
    );
};

void call({ type: "view" });
