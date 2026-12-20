import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { CoordinatorWorkerCard } from "./CoordinatorWorkerCard";
import type { CoordinatorWorkerCardModel } from "./coordinatorHub.logic";

function makeCard(overrides: Partial<CoordinatorWorkerCardModel> = {}): CoordinatorWorkerCardModel {
  return {
    id: "env-local:thread-worker-1",
    threadRef: {
      environmentId: EnvironmentId.make("env-local"),
      threadId: ThreadId.make("thread-worker-1"),
    },
    title: "Build firmware",
    column: "running",
    attentionKind: null,
    watchdogAlert: {
      silentSince: "2026-12-20T10:00:00.000Z",
      alertedAt: "2026-12-20T11:00:00.000Z",
      wakeCount: 3,
      exhausted: true,
      lastWakeAt: "2026-12-20T11:00:00.000Z",
    },
    active: true,
    isDelegatedByCoordinator: true,
    isRemote: false,
    remoteEnvironmentLabel: null,
    remoteConnectionState: null,
    delegatedFrom: null,
    providerInstanceId: "antigravity",
    modelSlug: "gemini-3-pro",
    branch: "feat/watchdog",
    worktreePath: null,
    summary: "Running build script",
    updatedAt: "2026-12-20T10:00:00.000Z",
    startedAt: "2026-12-20T09:55:00.000Z",
    completedAt: null,
    status: "waiting",
    hasDiffTarget: true,
    pullRequestCount: 0,
    childShell: null,
    subagent: null,
    ...overrides,
  };
}

describe("CoordinatorWorkerCard watchdog alert", () => {
  it("renders static stuck alert and triggers one-click wake check in Chinese locale", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T11:05:00.000Z"));
    const onWakeCheck = vi.fn();
    const onInspectThread = vi.fn();
    const card = makeCard();

    await using screen = await render(
      <CoordinatorWorkerCard
        card={card}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate
        canWakeCheck
        onInspectDiff={vi.fn()}
        onInspectThread={onInspectThread}
        onOpenMainView={vi.fn()}
        onStop={vi.fn()}
        onWakeCheck={onWakeCheck}
      />,
      { locale: "zh" },
    );

    const alert = screen.getByTestId("worker-watchdog-alert");
    await expect.element(alert).toBeVisible();
    await expect.element(screen.getByText("可能卡住（已静默 65 分钟）")).toBeVisible();
    expect(
      screen.container.querySelector(".animate-status-pulse, .animate-pulse, .animate-spin"),
    ).toBeNull();

    const button = screen.getByTestId("worker-wake-check-button");
    await expect.element(button).toBeEnabled();
    await expect.element(button).toHaveTextContent("唤醒检查");
    await userEvent.click(button);

    expect(onWakeCheck).toHaveBeenCalledTimes(1);
    expect(onWakeCheck).toHaveBeenCalledWith(card);
    expect(onInspectThread).not.toHaveBeenCalled();
  });

  it("disables wake check button when environment is offline or permission is denied", async () => {
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T11:00:00.000Z"));
    const onWakeCheck = vi.fn();

    const offlineCard = makeCard({
      isRemote: true,
      remoteEnvironmentLabel: "GCP-DevBox",
      remoteConnectionState: "offline",
    });

    await using screen = await render(
      <CoordinatorWorkerCard
        card={offlineCard}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate
        canWakeCheck
        onInspectDiff={vi.fn()}
        onInspectThread={vi.fn()}
        onOpenMainView={vi.fn()}
        onStop={vi.fn()}
        onWakeCheck={onWakeCheck}
      />,
    );

    await expect.element(screen.getByText("Possibly stuck (silent for 60m)")).toBeVisible();
    await expect.element(screen.getByTestId("worker-wake-check-button")).toBeDisabled();

    await screen.rerender(
      <CoordinatorWorkerCard
        card={makeCard()}
        providerEntry={undefined}
        selected={false}
        stopping={false}
        waking={false}
        canOperate={false}
        canWakeCheck={false}
        onInspectDiff={vi.fn()}
        onInspectThread={vi.fn()}
        onOpenMainView={vi.fn()}
        onStop={vi.fn()}
        onWakeCheck={onWakeCheck}
      />,
    );

    await expect.element(screen.getByTestId("worker-wake-check-button")).toBeDisabled();
    expect(onWakeCheck).not.toHaveBeenCalled();
  });
});
