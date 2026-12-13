import { browserApi } from "../shared/browserApi.ts";
import { asRecord, stringOr } from "../shared/values.ts";

type BridgeStatus = "disconnected" | "pairing" | "connecting" | "connected" | "revoked";

interface ContainerInfo {
  readonly id: string;
  readonly name: string;
  readonly authorized: boolean;
}

const STATUS_LABELS: Record<BridgeStatus, string> = {
  connected: "Connected",
  connecting: "Connecting",
  pairing: "Pairing",
  revoked: "Revoked",
  disconnected: "Disconnected",
};

const element = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`Missing popup element #${id}`);
  return found as T;
};

const api = browserApi();
const statusBox = element<HTMLDivElement>("status");
const statusText = element<HTMLSpanElement>("statusText");
const serverUrl = element<HTMLInputElement>("serverUrl");
const pairingCode = element<HTMLInputElement>("pairingCode");
const connectButton = element<HTMLButtonElement>("connect");
const disconnectButton = element<HTMLButtonElement>("disconnect");
const pausedToggle = element<HTMLInputElement>("paused");
const createContainerButton = element<HTMLButtonElement>("createContainer");
const containerList = element<HTMLUListElement>("containers");
const denylist = element<HTMLTextAreaElement>("denylist");
const saveDenylistButton = element<HTMLButtonElement>("saveDenylist");
const errorBox = element<HTMLParagraphElement>("error");

const send = async (message: unknown): Promise<Record<string, unknown>> => {
  const sendMessage = api.runtime.sendMessage;
  if (sendMessage === undefined) return {};
  const response = await sendMessage.call(api.runtime, message).catch(() => undefined);
  return asRecord(response) ?? {};
};

const showError = (message: string | undefined): void => {
  errorBox.hidden = message === undefined;
  errorBox.textContent = message ?? "";
};

const renderStatus = (status: BridgeStatus): void => {
  statusText.textContent = STATUS_LABELS[status] ?? status;
  statusBox.className = `status status-${status}`;
};

const renderContainers = (containers: readonly ContainerInfo[]): void => {
  containerList.replaceChildren();
  if (containers.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "No Firefox container is available yet.";
    containerList.append(empty);
    return;
  }
  for (const container of containers) {
    const item = document.createElement("li");
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = container.authorized;
    checkbox.addEventListener("change", () => {
      void send({
        type: "t3:popup:setContainer",
        cookieStoreId: container.id,
        authorized: checkbox.checked,
      }).then(refresh);
    });
    const name = document.createElement("span");
    name.textContent = container.name;
    label.append(checkbox, name);
    item.append(label);
    containerList.append(item);
  }
};

const containersOf = (value: unknown): ContainerInfo[] => {
  if (!Array.isArray(value)) return [];
  const out: ContainerInfo[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (record === null || typeof record.id !== "string" || typeof record.name !== "string")
      continue;
    out.push({ id: record.id, name: record.name, authorized: record.authorized === true });
  }
  return out;
};

const refresh = async (): Promise<void> => {
  const state = await send({ type: "t3:popup:getState" });
  if (state.ok !== true) return;
  renderStatus(stringOr(state.status, "disconnected") as BridgeStatus);
  if (serverUrl.value.length === 0 && typeof state.serverUrl === "string") {
    serverUrl.value = state.serverUrl;
  }
  pausedToggle.checked = state.paused === true;
  if (document.activeElement !== denylist && Array.isArray(state.denylist)) {
    denylist.value = state.denylist.filter((entry) => typeof entry === "string").join("\n");
  }
  renderContainers(containersOf(state.containers));
};

connectButton.addEventListener("click", () => {
  showError(undefined);
  connectButton.disabled = true;
  void send({
    type: "t3:popup:pair",
    serverUrl: serverUrl.value,
    pairingCode: pairingCode.value,
  })
    .then((result) => {
      if (result.ok !== true) showError(stringOr(result.error, "Pairing failed."));
      pairingCode.value = "";
      return refresh();
    })
    .finally(() => {
      connectButton.disabled = false;
    });
});

disconnectButton.addEventListener("click", () => {
  void send({ type: "t3:popup:disconnect" }).then(refresh);
});

pausedToggle.addEventListener("change", () => {
  void send({ type: "t3:popup:setPaused", paused: pausedToggle.checked }).then(refresh);
});

createContainerButton.addEventListener("click", () => {
  void send({ type: "t3:popup:createAgentContainer" }).then(refresh);
});

saveDenylistButton.addEventListener("click", () => {
  void send({
    type: "t3:popup:setDenylist",
    denylist: denylist.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  }).then(refresh);
});

void refresh();
setInterval(() => void refresh(), 1_000);
