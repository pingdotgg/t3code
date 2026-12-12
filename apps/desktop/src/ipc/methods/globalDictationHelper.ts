// oxlint-disable effecttsgo/node-builtin-import -- this adapter binds Electron renderer events to the native helper's child-process pipes
import type * as NodeChildProcess from "node:child_process";
import type * as NodeStream from "node:stream";
import * as NodeReadline from "node:readline";
import type { WebContents } from "electron";
import type { DesktopGlobalDictationEvent } from "@t3tools/contracts";
import * as Channels from "../channels.ts";

export function bindGlobalDictationHelper(
  child: NodeChildProcess.ChildProcessByStdio<NodeStream.Writable, NodeStream.Readable, null>,
  contents: WebContents,
  onStop: () => void,
) {
  const lines = NodeReadline.createInterface({ input: child.stdout });
  let closed = false;
  let active: string | undefined;
  let released = false;
  let missingPermissions: Extract<DesktopGlobalDictationEvent, { type: "permissions" }> | undefined;
  let reportedError = false;

  function send(event: DesktopGlobalDictationEvent) {
    if (!closed && !contents.isDestroyed()) contents.send(Channels.GLOBAL_DICTATION_EVENT, event);
  }
  function stop() {
    if (closed) return;
    closed = true;
    onStop();
    contents.off("destroyed", stop);
    contents.off("render-process-gone", stop);
    contents.off("did-start-navigation", navigate);
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
  function navigate(event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) {
    if (event.isMainFrame && !event.isSameDocument) stop();
  }
  function fail(error: Error) {
    send({ type: "error", message: error.message });
    stop();
  }

  contents.once("destroyed", stop);
  contents.once("render-process-gone", stop);
  contents.on("did-start-navigation", navigate);
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.once("close", (code, signal) => {
    if (closed) return;
    if (missingPermissions && code === 0 && !signal) {
      // Release the session before the renderer can request a retry.
      stop();
      if (!contents.isDestroyed())
        contents.send(Channels.GLOBAL_DICTATION_EVENT, missingPermissions);
      return;
    }
    if (reportedError) stop();
    else fail(new Error("Global dictation helper exited."));
  });
  lines.on("line", (line) => {
    if (closed) return;
    try {
      const event = JSON.parse(line);
      if (event?.type === "permissions") {
        const { accessibility, inputMonitoring } = event;
        if (typeof accessibility !== "boolean" || typeof inputMonitoring !== "boolean")
          return fail(new Error("Invalid global dictation permission response."));
        const permissions = { type: "permissions" as const, accessibility, inputMonitoring };
        if (accessibility && inputMonitoring) send(permissions);
        else missingPermissions = permissions;
      } else if (event?.type === "error" && typeof event.message === "string") {
        reportedError = true;
        send({ type: "error", message: event.message });
      } else if (typeof event?.id === "string") {
        if (event.type === "start") {
          reportedError = false;
          active = event.id;
          released = false;
        } else if (event.type === "stop" && active === event.id) {
          released = true;
        } else return;
        send({ type: event.type, id: event.id });
      }
    } catch {
      fail(new Error("Invalid global dictation helper response."));
    }
  });
  return {
    stop,
    finish(id: string, text: string | null) {
      if (closed || active !== id || (text !== null && !released)) return;
      active = undefined;
      const command = text === null ? { type: "cancel", id } : { type: "insert", id, text };
      child.stdin.write(JSON.stringify(command) + "\n");
    },
  };
}
