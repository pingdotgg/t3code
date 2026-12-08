import * as NodeAssert from "node:assert/strict";

import { ThreadId } from "@t3tools/contracts";
import { describe, it } from "vite-plus/test";

import {
  clearCuaToolContext,
  cuaToolPresentation,
  isCuaServerName,
  parseCuaToolName,
  readCuaWindowTarget,
  rememberCuaToolResult,
} from "./cuaToolPresentation.ts";

const threadId = ThreadId.make("thread-cua-presentation");

describe("parseCuaToolName", () => {
  it.each([
    ["mcp__cua-driver__click", "click"],
    ["cua-driver_type_text", "type_text"],
    ["cua-driver/get_window_state", "get_window_state"],
    ["cua-driver: list_apps", "list_apps"],
    ["Run cua_driver.scroll", "scroll"],
  ])("reads %s as %s", (raw, expected) => {
    NodeAssert.equal(parseCuaToolName(raw), expected);
  });

  it("ignores other servers and unrelated titles", () => {
    NodeAssert.equal(parseCuaToolName("mcp__linear__create_issue"), undefined);
    NodeAssert.equal(parseCuaToolName("Bash"), undefined);
    NodeAssert.equal(parseCuaToolName(undefined), undefined);
    NodeAssert.equal(isCuaServerName("cua-driver"), true);
    NodeAssert.equal(isCuaServerName("cua_driver"), true);
    NodeAssert.equal(isCuaServerName("node_repl"), false);
  });
});

describe("cuaToolPresentation", () => {
  it("resolves apps by pid from earlier discovery results", () => {
    clearCuaToolContext(threadId);
    rememberCuaToolResult(
      threadId,
      "list_apps",
      {},
      JSON.stringify({
        apps: [{ pid: 1246, name: "Helium", bundle_id: "net.imput.helium", running: true }],
      }),
    );
    const clicked = cuaToolPresentation({
      threadId,
      rawToolName: "mcp__cua-driver__click",
      args: { pid: 1246, window_id: 59, x: 10, y: 20 },
      status: "completed",
    });
    NodeAssert.deepEqual(clicked, {
      title: "Clicked in Helium",
      toolSurface: "computer",
      toolIcon: { _tag: "native-app", app: { _tag: "app-id", appId: "net.imput.helium" } },
      toolSource: {
        key: "native-app:net.imput.helium",
        name: "Helium",
        kind: "computer",
        icon: { _tag: "native-app", app: { _tag: "app-id", appId: "net.imput.helium" } },
      },
    });
  });

  it("learns names from window listings and MCP content arrays", () => {
    clearCuaToolContext(threadId);
    rememberCuaToolResult(
      threadId,
      "list_windows",
      {},
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({ windows: [{ window_id: 59, pid: 1246, app_name: "Helium" }] }),
          },
        ],
      },
    );
    const looked = cuaToolPresentation({
      threadId,
      rawToolName: "cua-driver_get_window_state",
      args: { pid: 1246, window_id: 59 },
      status: "completed",
    });
    NodeAssert.equal(looked?.title, "Looked at Helium");
    NodeAssert.deepEqual(looked?.toolIcon, {
      _tag: "native-app",
      app: { _tag: "display-name", displayName: "Helium" },
    });
    NodeAssert.equal(looked?.toolSource.key, "native-app-name:helium");
  });

  it("falls back to a generic computer-use source without an app", () => {
    clearCuaToolContext(threadId);
    const listing = cuaToolPresentation({
      threadId,
      rawToolName: "mcp__cua-driver__list_apps",
      args: {},
      status: "inProgress",
    });
    NodeAssert.equal(listing?.title, "Listing apps");
    NodeAssert.equal(listing?.toolIcon, undefined);
    NodeAssert.deepEqual(listing?.toolSource, {
      key: "computer-use",
      name: "Computer Use",
      kind: "computer",
    });
    const unknownPid = cuaToolPresentation({
      threadId,
      rawToolName: "mcp__cua-driver__click",
      args: { pid: 999 },
      status: "completed",
    });
    NodeAssert.equal(unknownPid?.title, "Clicked");
  });

  it("uses the requested bundle for launch_app before any listing", () => {
    clearCuaToolContext(threadId);
    const launching = cuaToolPresentation({
      threadId,
      rawToolName: "mcp__cua-driver__launch_app",
      args: { bundle_id: "com.apple.Safari" },
      status: "inProgress",
    });
    NodeAssert.equal(launching?.title, "Launching Safari");
    NodeAssert.deepEqual(launching?.toolIcon, {
      _tag: "native-app",
      app: { _tag: "app-id", appId: "com.apple.Safari" },
    });
    rememberCuaToolResult(
      threadId,
      "launch_app",
      { bundle_id: "com.apple.Safari" },
      JSON.stringify({ pid: 4321, name: "Safari" }),
    );
    NodeAssert.equal(
      cuaToolPresentation({
        threadId,
        rawToolName: "mcp__cua-driver__type_text",
        args: { pid: 4321, text: "hello" },
        status: "completed",
      })?.title,
      "Typed text in Safari",
    );
  });

  it("returns nothing for tools outside Cua", () => {
    NodeAssert.equal(
      cuaToolPresentation({
        threadId,
        rawToolName: "mcp__linear__create_issue",
        args: {},
        status: "completed",
      }),
      undefined,
    );
  });
});

describe("readCuaWindowTarget", () => {
  it("keeps the capture target when restoring focus or a later tool fails", () => {
    clearCuaToolContext(threadId);
    cuaToolPresentation({
      threadId,
      rawToolName: "cua-driver/get_window_state",
      args: { pid: 42, window_id: 7 },
      status: "completed",
    });
    for (const status of ["inProgress", "completed"] as const) {
      cuaToolPresentation({
        threadId,
        rawToolName: "cua-driver/bring_to_front",
        args: { pid: 99, window_id: 8 },
        status,
      });
      NodeAssert.deepEqual(readCuaWindowTarget(threadId), { pid: 42, windowId: 7n });
    }
    for (const status of ["inProgress", "failed"] as const) {
      cuaToolPresentation({
        threadId,
        rawToolName: "cua-driver/get_window_state",
        args: { pid: 99, window_id: 8 },
        status,
      });
      NodeAssert.deepEqual(readCuaWindowTarget(threadId), { pid: 42, windowId: 7n });
    }
    clearCuaToolContext(threadId);
  });

  it("keeps display-only inspections from redirecting the preview", () => {
    clearCuaToolContext(threadId);
    for (const args of [
      { pid: 42, window_id: 7 },
      { pid: 99, window_id: 8, display_only: true },
    ]) {
      cuaToolPresentation({
        threadId,
        rawToolName: "cua-driver/get_window_state",
        args,
        status: "completed",
      });
    }
    NodeAssert.deepEqual(readCuaWindowTarget(threadId), { pid: 42, windowId: 7n });
  });
  it("remembers the last pid and window id a tool call addressed", () => {
    clearCuaToolContext(threadId);
    NodeAssert.equal(readCuaWindowTarget(threadId), undefined);
    cuaToolPresentation({
      threadId,
      rawToolName: "cua-driver/get_window_state",
      args: { pid: 42, window_id: "7" },
      status: "completed",
    });
    NodeAssert.deepEqual(readCuaWindowTarget(threadId), { pid: 42, windowId: 7n });
    cuaToolPresentation({
      threadId,
      rawToolName: "cua-driver/click",
      args: { pid: 42, element_token: "e1" },
      status: "completed",
    });
    NodeAssert.deepEqual(readCuaWindowTarget(threadId), { pid: 42, windowId: 7n });
    cuaToolPresentation({
      threadId,
      rawToolName: "cua-driver/click",
      args: { pid: 9, window_id: 0, x: 1, y: 1 },
      status: "completed",
    });
    NodeAssert.deepEqual(readCuaWindowTarget(threadId), { pid: 42, windowId: 7n });
    clearCuaToolContext(threadId);
    NodeAssert.equal(readCuaWindowTarget(threadId), undefined);
  });
});

describe("CUA_TOOL_TITLES", () => {
  it("names the app a run_steps batch targets through its last step", () => {
    clearCuaToolContext(threadId);
    rememberCuaToolResult(
      threadId,
      "list_apps",
      {},
      {
        apps: [{ pid: 512, name: "Safari", bundle_id: "com.apple.Safari" }],
      },
    );
    const presentation = cuaToolPresentation({
      threadId,
      rawToolName: "mcp__cua-driver__run_steps",
      args: {
        steps: [
          { action: "click", pid: 99 },
          { action: "type_text", pid: 512, window_id: 3 },
        ],
      },
      status: "completed",
    });
    NodeAssert.equal(presentation?.title, "Ran steps in Safari");
  });

  it("targets the last app in the thread when a call only carries an element token", () => {
    clearCuaToolContext(threadId);
    rememberCuaToolResult(
      threadId,
      "list_apps",
      {},
      '{"apps":[{"pid":1252,"name":"Calendar","bundle_id":"com.apple.iCal"}]}',
    );
    cuaToolPresentation({
      threadId,
      rawToolName: "mcp__cua-driver__get_window_state",
      args: { pid: 1252, window_id: 61 },
      status: "completed",
    });
    const clicked = cuaToolPresentation({
      threadId,
      rawToolName: "mcp__cua-driver__click",
      args: { element_token: "s00000001:119", session: "cal" },
      status: "failed",
    });
    NodeAssert.equal(clicked?.title, "Clicked in Calendar");
    NodeAssert.equal(clicked?.toolSource.key, "native-app:com.apple.ical");
  });
});
