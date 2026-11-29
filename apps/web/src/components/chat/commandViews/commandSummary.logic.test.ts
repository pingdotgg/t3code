import type {
  OrchestrationV2CommandSummary,
  OrchestrationV2CommandSummaryChip,
  OrchestrationV2CommandViewKind,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  commandDurationSeconds,
  commandMark,
  commandSummaryRowModel,
  formatCommandSeconds,
} from "./commandSummary.logic";

const passages: OrchestrationV2CommandSummaryChip = { fact: "passages", count: 4 };
const sessions: OrchestrationV2CommandSummaryChip = { fact: "sessions", count: 3 };
const failedJobs: OrchestrationV2CommandSummaryChip = {
  fact: "failedJobs",
  count: 1,
  tone: "error",
};
const status: OrchestrationV2CommandSummaryChip = {
  fact: "status",
  value: "failed",
  tone: "error",
};
const errorChip: OrchestrationV2CommandSummaryChip = {
  fact: "error",
  value: "Pipeline not found",
  tone: "error",
};

const summary = (
  chips: ReadonlyArray<OrchestrationV2CommandSummaryChip>,
  extra: Partial<OrchestrationV2CommandSummary> = {},
): OrchestrationV2CommandSummary => ({ view: "recall.turns", subject: "ssh", chips, ...extra });

describe("commandSummaryRowModel variant", () => {
  it("shows Running with no chips while the item is in progress, even with chips present", () => {
    const model = commandSummaryRowModel(
      summary([passages, sessions]),
      "inProgress",
      false,
      undefined,
    );
    expect(model?.variant).toBe("running");
    expect(model?.title.tense).toBe("present");
    expect(model?.chips).toEqual([]);
  });

  it("keeps Running for an in-progress item that already reads as failed", () => {
    expect(commandSummaryRowModel(summary([]), "inProgress", true, 1)?.variant).toBe("running");
  });

  it("shows Ran with past tense for a completed command with exit 0", () => {
    const model = commandSummaryRowModel(summary([passages]), "completed", false, 0);
    expect(model?.variant).toBe("ran");
    expect(model?.title.tense).toBe("past");
  });

  it("shows Ran for a completed command with no exit code recorded", () => {
    expect(
      commandSummaryRowModel(summary([passages]), "completed", false, undefined)?.variant,
    ).toBe("ran");
  });

  it("shows Failed when the lifecycle is failed", () => {
    const model = commandSummaryRowModel(summary([]), "failed", true, 2);
    expect(model?.variant).toBe("failed");
    expect(model?.title.tense).toBe("failed");
  });

  it("shows Failed for a completed item flagged as failed", () => {
    expect(commandSummaryRowModel(summary([]), "completed", true, undefined)?.variant).toBe(
      "failed",
    );
  });

  it("shows Failed for a completed item with a non-zero exit code", () => {
    expect(commandSummaryRowModel(summary([]), "completed", false, 1)?.variant).toBe("failed");
  });

  it.each(["stopped", "declined", "idle", undefined] as const)(
    "returns null for lifecycle %s so the row renders as it does today",
    (lifecycle) => {
      expect(commandSummaryRowModel(summary([passages]), lifecycle, false, undefined)).toBeNull();
      expect(commandSummaryRowModel(summary([passages]), lifecycle, true, 1)).toBeNull();
    },
  );
});

describe("commandSummaryRowModel chips", () => {
  it("keeps three result chips in order for Ran", () => {
    const model = commandSummaryRowModel(
      summary([passages, sessions, failedJobs]),
      "completed",
      false,
      0,
    );
    expect(model?.chips).toEqual([passages, sessions, failedJobs]);
  });

  it("shows no chips for Ran with an empty chip list", () => {
    const model = commandSummaryRowModel(summary([]), "completed", false, 0);
    expect(model?.variant).toBe("ran");
    expect(model?.chips).toEqual([]);
  });

  it("caps Ran chips at three even if given more", () => {
    const over = [
      passages,
      sessions,
      failedJobs,
      status,
    ] as unknown as OrchestrationV2CommandSummary["chips"];
    expect(commandSummaryRowModel(summary(over), "completed", false, 0)?.chips).toHaveLength(3);
  });

  it("keeps only the error chip for Failed", () => {
    const model = commandSummaryRowModel(
      summary([passages, errorChip, failedJobs]),
      "failed",
      true,
      1,
    );
    expect(model?.chips).toEqual([errorChip]);
  });

  it("keeps at most one error chip for Failed", () => {
    const second: OrchestrationV2CommandSummaryChip = { fact: "error", value: "other" };
    const model = commandSummaryRowModel(summary([errorChip, second]), "failed", true, 1);
    expect(model?.chips).toEqual([errorChip]);
  });

  it("shows no chips for Failed when the summary carries no error chip", () => {
    expect(commandSummaryRowModel(summary([passages, sessions]), "failed", true, 1)?.chips).toEqual(
      [],
    );
  });
});

describe("commandSummaryRowModel trailing fact", () => {
  it("is elapsed while running", () => {
    expect(commandSummaryRowModel(summary([]), "inProgress", false, undefined)?.trailing).toEqual({
      kind: "elapsed",
    });
  });

  it("is duration when ran", () => {
    expect(commandSummaryRowModel(summary([]), "completed", false, 0)?.trailing).toEqual({
      kind: "duration",
    });
  });

  it("is the exit code when failed", () => {
    expect(commandSummaryRowModel(summary([]), "failed", true, 2)?.trailing).toEqual({
      kind: "failure",
      exitCode: 2,
    });
  });

  it("has a null exit code when failed without one", () => {
    expect(commandSummaryRowModel(summary([]), "failed", true, undefined)?.trailing).toEqual({
      kind: "failure",
      exitCode: null,
    });
  });
});

describe("commandSummaryRowModel title", () => {
  it("passes view, subject and service through", () => {
    const model = commandSummaryRowModel(
      { view: "mcp-gateway.call", subject: "jira_get_issue", service: "Jira", chips: [] },
      "completed",
      false,
      0,
    );
    expect(model?.title).toEqual({
      view: "mcp-gateway.call",
      tense: "past",
      subject: "jira_get_issue",
      service: "Jira",
    });
  });
});

describe("commandMark", () => {
  it.each([
    ["recall.turns", "history"],
    ["recall.find", "history"],
    ["glab.mr.view", "git-pull-request"],
    ["glab.ci.get", "git-branch"],
    ["glab.ci.status", "git-branch"],
    ["dp.initiative.show", "layers"],
    ["dp.pair.digest", "route"],
  ] as const satisfies ReadonlyArray<readonly [OrchestrationV2CommandViewKind, string]>)(
    "maps %s to the %s icon",
    (view, icon) => {
      expect(commandMark(view)).toEqual({ kind: "icon", icon });
    },
  );

  it.each([
    ["Jira", "J"],
    ["Slack", "S"],
    ["Calendar", "C"],
    ["grafana", "G"],
  ])("shows the initial of gateway service %s", (service, initial) => {
    expect(commandMark("mcp-gateway.call", service)).toEqual({ kind: "initial", initial });
  });

  it("uses the plug icon for a gateway call without a service", () => {
    expect(commandMark("mcp-gateway.call")).toEqual({ kind: "icon", icon: "plug" });
    expect(commandMark("mcp-gateway.call", "  ")).toEqual({ kind: "icon", icon: "plug" });
  });

  it("ignores the service for non-gateway views", () => {
    expect(commandMark("glab.mr.view", "Jira")).toEqual({ kind: "icon", icon: "git-pull-request" });
  });

  it("puts the mark on the row model", () => {
    const model = commandSummaryRowModel(
      { view: "mcp-gateway.call", service: "Slack", chips: [] },
      "completed",
      false,
      0,
    );
    expect(model?.mark).toEqual({ kind: "initial", initial: "S" });
  });
});

describe("commandDurationSeconds", () => {
  it("is the gap between start and completion in seconds", () => {
    expect(commandDurationSeconds(1_000, 3_500)).toBe(2.5);
  });

  it("is zero for a command that started and finished together", () => {
    expect(commandDurationSeconds(5_000, 5_000)).toBe(0);
  });

  it("is null when either end is missing or completion precedes start", () => {
    expect(commandDurationSeconds(null, 5_000)).toBeNull();
    expect(commandDurationSeconds(5_000, null)).toBeNull();
    expect(commandDurationSeconds(undefined, undefined)).toBeNull();
    expect(commandDurationSeconds(6_000, 5_000)).toBeNull();
  });
});

describe("formatCommandSeconds", () => {
  it.each([
    [0, "0s"],
    [1.24, "1.2s"],
    [5, "5s"],
    [12.9, "12s"],
    [59.9, "59s"],
    [60, "1m 00s"],
    [126, "2m 06s"],
  ])("formats %s seconds as %s", (seconds, text) => {
    expect(formatCommandSeconds(seconds)).toBe(text);
  });
});
