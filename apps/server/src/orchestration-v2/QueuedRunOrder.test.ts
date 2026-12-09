import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { isAutomaticCompletionRun, queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};
const notification = {
  source: { kind: "monitor" },
  outcome: "updated",
  summary: "Pull request checks finished",
};

describe("queued run delivery order", () => {
  it.each([
    ["completions", { delegatedCompletion }],
    ["notifications", { notification }],
  ] as const)(
    "delivers %s and queued messages in request order, keeping manual queue order",
    (_kind, automatic) => {
      const projection = {
        messages: [
          { id: "message:old" },
          { id: "message:moved" },
          { id: "message:earlier-completion", ...automatic },
          { id: "message:later-completion", ...automatic },
        ],
        runs: [
          {
            id: "run:old",
            ordinal: 3,
            queuePosition: 2,
            requestedAt: at("10:00:00"),
            status: "queued",
            userMessageId: "message:old",
          },
          {
            id: "run:moved",
            ordinal: 4,
            queuePosition: 1,
            requestedAt: at("10:02:00"),
            status: "queued",
            userMessageId: "message:moved",
          },
          {
            id: "run:earlier-completion",
            ordinal: 2,
            queuePosition: 3,
            requestedAt: at("09:59:00"),
            status: "queued",
            userMessageId: "message:earlier-completion",
          },
          {
            id: "run:later-completion",
            ordinal: 5,
            queuePosition: 4,
            requestedAt: at("10:03:00"),
            status: "queued",
            userMessageId: "message:later-completion",
          },
        ],
      } as never;

      const delivered = queuedRunsInDeliveryOrder(projection);
      expect(delivered.map((run) => run.id)).toEqual([
        "run:earlier-completion",
        "run:moved",
        "run:old",
        "run:later-completion",
      ]);
      expect(
        delivered.filter((run) => isAutomaticCompletionRun(projection, run)).map((run) => run.id),
      ).toEqual(["run:earlier-completion", "run:later-completion"]);
    },
  );

  it("delivers mixed notifications and completions by request time despite legacy positions", () => {
    const projection = {
      messages: [
        { id: "message:notification", notification },
        { id: "message:user" },
        { id: "message:completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:notification",
          ordinal: 2,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:notification",
        },
        {
          id: "run:user",
          ordinal: 3,
          queuePosition: 3,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:completion",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:notification",
      "run:user",
      "run:completion",
    ]);
  });
});
