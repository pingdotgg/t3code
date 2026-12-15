import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mergeWorkspaceUsageStats } from "../components/chat/DraftHeroOverviewCard.logic";
import { resolveWorkspaceUsageViewState } from "./workspaceUsage";

const emptyMerged = mergeWorkspaceUsageStats([]);
const cachedMerged = {
  ...emptyMerged,
  sessions: 108,
  messages: 4_225,
  activeDays: 7,
  totalTokens: 2_860_000_000,
};
const previousFilterMerged = {
  ...emptyMerged,
  sessions: 300,
  messages: 12_000,
  activeDays: 30,
  totalTokens: 8_500_000_000,
};

describe("resolveWorkspaceUsageViewState", () => {
  it("shows pending skeletons only on cold load with no cached or previous data", () => {
    const view = resolveWorkspaceUsageViewState({
      queryKey: "7d",
      statuses: [
        {
          environmentId: EnvironmentId.make("local"),
          isPending: true,
          hasError: false,
          stats: null,
        },
      ],
      currentMerged: emptyMerged,
      answeredCount: 0,
      stillReporting: 1,
      hasError: false,
      cachedForCurrentKey: null,
      lastAnswered: null,
    });

    expect(view.isPending).toBe(true);
    expect(view.isRefreshing).toBe(false);
    expect(view.merged).toBe(emptyMerged);
  });

  it("renders cached stats immediately without skeleton or dimming during background SWR", () => {
    const view = resolveWorkspaceUsageViewState({
      queryKey: "7d",
      statuses: [
        {
          environmentId: EnvironmentId.make("local"),
          isPending: true,
          hasError: false,
          stats: null,
        },
      ],
      currentMerged: emptyMerged,
      answeredCount: 0,
      stillReporting: 1,
      hasError: false,
      cachedForCurrentKey: cachedMerged,
      lastAnswered: { queryKey: "7d", merged: cachedMerged },
    });

    expect(view.isPending).toBe(false);
    expect(view.isRefreshing).toBe(false);
    expect(view.merged).toBe(cachedMerged);
  });

  it("keeps answered stats steady without dimming when the active query revalidates in background", () => {
    const view = resolveWorkspaceUsageViewState({
      queryKey: "7d",
      statuses: [
        {
          environmentId: EnvironmentId.make("local"),
          isPending: true,
          hasError: false,
          stats: {
            readAt: "2026-12-15T00:00:00.000Z",
            timeZone: "UTC",
            sessions: 108,
            messages: 4_225,
            activeDays: 7,
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            cacheEligibleInputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            otherInputTokens: 0,
            otherOutputTokens: 0,
            totalTokens: 2_860_000_000,
            models: [],
            daily: [],
          },
        },
      ],
      currentMerged: cachedMerged,
      answeredCount: 1,
      stillReporting: 0,
      hasError: false,
      cachedForCurrentKey: cachedMerged,
      lastAnswered: { queryKey: "7d", merged: cachedMerged },
    });

    expect(view.isPending).toBe(false);
    expect(view.isRefreshing).toBe(false);
    expect(view.merged).toBe(cachedMerged);
  });

  it("dims previous filter stats while an uncached filter loads", () => {
    const view = resolveWorkspaceUsageViewState({
      queryKey: "7d",
      statuses: [
        {
          environmentId: EnvironmentId.make("local"),
          isPending: true,
          hasError: false,
          stats: null,
        },
      ],
      currentMerged: emptyMerged,
      answeredCount: 0,
      stillReporting: 1,
      hasError: false,
      cachedForCurrentKey: null,
      lastAnswered: { queryKey: "30d", merged: previousFilterMerged },
    });

    expect(view.isPending).toBe(false);
    expect(view.isRefreshing).toBe(true);
    expect(view.merged).toBe(previousFilterMerged);
  });
});
