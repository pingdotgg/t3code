import type { DesktopBridge } from "@t3tools/contracts";
import { ipcRenderer } from "electron";
import * as IpcChannels from "./ipc/channels.ts";

export function installMailDrop(): NonNullable<DesktopBridge["takeDroppedMail"]> {
  let dragId: number | null = null;
  let drop:
    | { event: DragEvent; result: ReturnType<NonNullable<DesktopBridge["takeDroppedMail"]>> }
    | undefined;
  const overComposer = (event: DragEvent) =>
    event.isTrusted &&
    event.target instanceof Element &&
    event.target.closest("[data-chat-composer-form]") !== null;
  window.addEventListener(
    "dragenter",
    (event) => {
      if (!overComposer(event)) return;
      if (
        event.relatedTarget instanceof Element &&
        event.relatedTarget.closest("[data-chat-composer-form]")
      )
        return;
      const types = event.dataTransfer?.types;
      dragId = null;
      if (
        !types ||
        types.includes("Files") ||
        !(types.includes("text/plain") || types.includes("text/uri-list"))
      )
        return;
      const id: unknown = ipcRenderer.sendSync(IpcChannels.PREPARE_MAIL_DROP_CHANNEL);
      if (typeof id === "number") dragId = id;
    },
    true,
  );
  window.addEventListener(
    "dragover",
    (event) => {
      if (dragId !== null && overComposer(event)) event.preventDefault();
    },
    true,
  );
  window.addEventListener(
    "drop",
    (event) => {
      if (!event.isTrusted) return;
      const id = dragId;
      dragId = null;
      if (id === null || !overComposer(event) || event.dataTransfer?.files.length) return;
      // Call in the promise while the source app still owns the drag session.
      const result = ipcRenderer
        .invoke(IpcChannels.RECEIVE_MAIL_DROP_CHANNEL, id)
        .catch(() => null);
      drop = { event, result };
      // An older custom frontend may never claim this delivery.
      void result.then(() => {
        if (drop?.event === event) drop = undefined;
      });
    },
    true,
  );
  return () => {
    const current = drop;
    drop = undefined;
    return current && current.event.eventPhase !== Event.NONE ? current.result : null;
  };
}
