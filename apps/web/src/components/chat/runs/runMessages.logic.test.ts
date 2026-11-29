import {
  PluginCardError,
  type PluginRunMessage,
  type PluginRunMessageStatus,
  type PluginRunRole,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deliveryLine,
  messageActions,
  reasonCode,
  runMessageActionFailure,
  visibleRunMessages,
} from "./runMessages.logic";

function message(
  id: string,
  status: PluginRunMessageStatus,
  to: PluginRunRole,
  minute: number,
): PluginRunMessage {
  const at = new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString();
  return {
    id,
    slug: "remote-config",
    to,
    text: `text ${id}`,
    sentText: null,
    filePath: null,
    attachmentCount: 0,
    status,
    reason: null,
    detail: null,
    targetSessionId: null,
    attempts: 1,
    createdAt: at,
    updatedAt: at,
    deliveredAt: status === "delivered" ? at : null,
  };
}

const ids = (messages: ReadonlyArray<PluginRunMessage>) => messages.map((entry) => entry.id);

describe("visibleRunMessages", () => {
  it("keeps every unsettled message, even to the open role and past the settled cap", () => {
    const unsettled = [
      message("queued", "queued", "supervisor", 1),
      message("sending", "sending", "supervisor", 2),
      message("unconfirmed", "unconfirmed", "driver", 3),
      message("failed", "failed", "supervisor", 4),
      message("stuck", "stuck", "supervisor", 5),
    ];
    const settled = [
      message("d1", "delivered", "driver", 6),
      message("d2", "delivered", "driver", 7),
      message("d3", "delivered", "driver", 8),
      message("d4", "delivered", "driver", 9),
    ];
    expect(ids(visibleRunMessages([...unsettled, ...settled], "supervisor"))).toEqual([
      "queued",
      "sending",
      "unconfirmed",
      "failed",
      "stuck",
      "d2",
      "d3",
      "d4",
    ]);
  });

  it("hides delivered messages to the open role and shows those to the other role", () => {
    const messages = [
      message("to-open", "delivered", "supervisor", 1),
      message("to-other", "delivered", "driver", 2),
    ];
    expect(ids(visibleRunMessages(messages, "supervisor"))).toEqual(["to-other"]);
    expect(ids(visibleRunMessages(messages, "driver"))).toEqual(["to-open"]);
  });

  it("keeps exactly three settled messages and drops the oldest beyond that", () => {
    const three = [1, 2, 3].map((n) => message(`d${n}`, "delivered", "driver", n));
    expect(ids(visibleRunMessages(three, "supervisor"))).toEqual(["d1", "d2", "d3"]);
    const four = [...three, message("d4", "delivered", "driver", 4)];
    expect(ids(visibleRunMessages(four, "supervisor"))).toEqual(["d2", "d3", "d4"]);
  });

  it("does not let hidden delivered messages use up the settled cap", () => {
    const messages = [
      message("d1", "delivered", "driver", 1),
      message("d2", "delivered", "driver", 2),
      message("d3", "delivered", "driver", 3),
      message("open-newest", "delivered", "supervisor", 4),
    ];
    expect(ids(visibleRunMessages(messages, "supervisor"))).toEqual(["d1", "d2", "d3"]);
  });

  it("hides cancelled messages", () => {
    const messages = [
      message("gone", "cancelled", "driver", 1),
      message("kept", "queued", "driver", 2),
    ];
    expect(ids(visibleRunMessages(messages, "supervisor"))).toEqual(["kept"]);
  });

  it("returns oldest first whatever order the run lists them in", () => {
    const messages = [
      message("c", "failed", "driver", 30),
      message("a", "delivered", "driver", 10),
      message("d", "queued", "driver", 40),
      message("b", "stuck", "driver", 20),
    ];
    expect(ids(visibleRunMessages(messages, "supervisor"))).toEqual(["a", "b", "c", "d"]);
  });

  it("returns nothing for no messages", () => {
    expect(visibleRunMessages([], "driver")).toEqual([]);
  });
});

describe("deliveryLine", () => {
  const cases: ReadonlyArray<readonly [PluginRunMessageStatus, "muted" | "warning"]> = [
    ["queued", "muted"],
    ["sending", "muted"],
    ["delivered", "muted"],
    ["unconfirmed", "warning"],
    ["failed", "warning"],
    ["stuck", "warning"],
    ["cancelled", "muted"],
  ];
  it.each(cases)("maps %s to its own line code with %s tone", (status, tone) => {
    expect(deliveryLine(message("m", status, "driver", 1))).toEqual({ code: status, tone });
  });
});

describe("reasonCode", () => {
  it.each([
    ["busy", "busy"],
    ["waiting-on-terminal", "waiting-on-terminal"],
    ["composer-not-empty", "composer-not-empty"],
    ["role-unbound", "role-unbound"],
    ["run-closed", "run-closed"],
    ["dp-missing", "dp-missing"],
    ["refused", "refused"],
    ["target-missing", "generic"],
    ["dp-failed", "generic"],
    ["not-confirmed", "generic"],
    [null, "generic"],
  ] as const)("maps %s to %s", (reason, code) => {
    expect(reasonCode(reason)).toBe(code);
  });
});

describe("messageActions", () => {
  const cases: ReadonlyArray<readonly [PluginRunMessageStatus, ReadonlyArray<string>]> = [
    ["queued", ["cancel"]],
    ["sending", []],
    ["delivered", []],
    ["unconfirmed", ["retry"]],
    ["failed", ["retry"]],
    ["stuck", ["retry", "cancel", "open-in-terminal"]],
    ["cancelled", []],
  ];
  it.each(cases)("offers the right ways out for %s", (status, actions) => {
    expect(messageActions(message("m", status, "driver", 1))).toEqual(actions);
  });
});

describe("runMessageActionFailure", () => {
  it("treats a message that already left the needed state as settled, with the server's words", () => {
    expect(
      runMessageActionFailure(new PluginCardError({ reason: "message-not-cancellable" })),
    ).toEqual({ message: "This message can no longer be cancelled.", stateMoved: true });
    expect(
      runMessageActionFailure(new PluginCardError({ reason: "message-not-retryable" })).stateMoved,
    ).toBe(true);
  });

  it("keeps other failures retryable", () => {
    expect(runMessageActionFailure(new PluginCardError({ reason: "dp-failed" }))).toEqual({
      message: "Couldn't record your answer.",
      stateMoved: false,
    });
    expect(runMessageActionFailure(new Error("offline"))).toEqual({
      message: "offline",
      stateMoved: false,
    });
  });

  it("has no message for a failure that is not an error", () => {
    expect(runMessageActionFailure("boom")).toEqual({ message: undefined, stateMoved: false });
    expect(runMessageActionFailure(new Error("  "))).toEqual({
      message: undefined,
      stateMoved: false,
    });
  });
});
