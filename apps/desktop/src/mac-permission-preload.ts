import { ipcRenderer } from "electron";
import { MAC_PERMISSION_HELPER_CHANNEL } from "./ipc/channels.ts";

window.addEventListener("DOMContentLoaded", () => {
  const send = (action: "drag" | "finder" | "close") =>
    ipcRenderer.send(MAC_PERMISSION_HELPER_CHANNEL, action);
  const appButton = document.getElementById("app");
  appButton?.addEventListener("dragstart", (event) => {
    event.preventDefault();
    if (appButton.draggable) send("drag");
  });
  appButton?.addEventListener("click", () => send("finder"));
  document.getElementById("close")?.addEventListener("click", () => send("close"));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") send("close");
  });
});
