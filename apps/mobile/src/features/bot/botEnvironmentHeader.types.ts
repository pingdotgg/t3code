import type { BotEnvironmentSwitcherStatus } from "@t3tools/client-runtime/bot";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";

import type { AppBarAction, AppBarMenu, AppBarPillMenu } from "../../components/ui/AppBar.types";

export interface BotEnvironmentHeaderOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly botName: string;
  readonly status: BotEnvironmentSwitcherStatus;
}

export interface UseBotEnvironmentHeaderChromeInput {
  readonly title: string;
  readonly items: ReadonlyArray<BotEnvironmentHeaderOption>;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly active?: boolean;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
}

export interface BotEnvironmentHeaderChrome {
  readonly renderTitleContent?: (subtitle: string | null) => ReactNode;
  readonly pillMenu?: AppBarPillMenu;
  readonly actionsOverride?: ReadonlyArray<AppBarAction>;
  readonly menusOverride?: ReadonlyArray<AppBarMenu>;
}

export interface OtherBotEnvironmentSummary {
  readonly activeItem: BotEnvironmentHeaderOption | null;
  readonly otherPendingCount: number;
  readonly otherHasDanger: boolean;
}

export function summarizeOtherBotEnvironments(
  items: ReadonlyArray<BotEnvironmentHeaderOption>,
  activeEnvironmentId: EnvironmentId | null,
): OtherBotEnvironmentSummary {
  const activeItem =
    activeEnvironmentId !== null
      ? (items.find((item) => item.environmentId === activeEnvironmentId) ?? null)
      : null;
  let otherPendingCount = 0;
  let otherHasDanger = false;
  for (const item of items) {
    if (item.environmentId === activeEnvironmentId) continue;
    otherPendingCount += item.status.pendingCount;
    if (item.status.tone === "danger") otherHasDanger = true;
  }
  return { activeItem, otherPendingCount, otherHasDanger };
}

/**
 * Physical left-origin scroll offset to center a machine chip in Android's horizontal ScrollView
 * (Yoga `onLayout.x` and `scrollTo({ x })` both use physical left coordinates in LTR and RTL).
 */
export function resolveAndroidMachineStripScrollX(input: {
  readonly chipX: number;
  readonly chipWidth: number;
  readonly viewportWidth: number;
  readonly contentWidth: number;
}): number | null {
  if (input.viewportWidth <= 0) return null;
  const rawTargetX = Math.max(0, input.chipX - (input.viewportWidth - input.chipWidth) / 2);
  if (input.contentWidth <= 0) return rawTargetX;
  const maxOffset = Math.max(0, input.contentWidth - input.viewportWidth);
  return Math.min(maxOffset, rawTargetX);
}

export function useBotEnvironmentSwitcherLabel(summary: OtherBotEnvironmentSummary): string | null {
  const gt = useGT();
  const { activeItem, otherPendingCount, otherHasDanger } = summary;
  if (activeItem === null) return null;
  const activePending = activeItem.status.pendingCount;
  const activeDanger = activeItem.status.tone === "danger";
  const currentSummary =
    activePending > 0 && activeDanger
      ? gt`${{ label: activeItem.label }}, ${{ count: activePending }} pending, error`
      : activePending > 0
        ? gt`${{ label: activeItem.label }}, ${{ count: activePending }} pending`
        : activeDanger
          ? gt`${{ label: activeItem.label }}, error`
          : activeItem.label;
  return otherPendingCount > 0 && otherHasDanger
    ? gt`Switch Bot machine, ${{ current: currentSummary }}, ${{ count: otherPendingCount }} pending and error elsewhere`
    : otherPendingCount > 0
      ? gt`Switch Bot machine, ${{ current: currentSummary }}, ${{ count: otherPendingCount }} pending elsewhere`
      : otherHasDanger
        ? gt`Switch Bot machine, ${{ current: currentSummary }}, error elsewhere`
        : gt`Switch Bot machine, ${{ current: currentSummary }}`;
}
