import type { BotSupervisionView } from "@t3tools/client-runtime/bot-inbox";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";

import {
  BotMissionInspector,
  botMissionTabForView,
  type BotMissionTab,
} from "./BotMissionInspector";

export function BotSupervisionScreen({
  environmentId,
  botName,
  initialTab = "router",
  onOpenThread,
  embedded = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly initialTab?: BotSupervisionView | BotMissionTab;
  readonly onClose?: () => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  /** The route screen draws the AppBar (and its safe area), so the panel does not repeat it. */
  readonly embedded?: boolean;
}) {
  const [tab, setTab] = useState<BotMissionTab>(() => botMissionTabForView(initialTab));
  return (
    <BotMissionInspector
      environmentId={environmentId}
      botName={botName}
      activeTab={tab}
      onTabChange={setTab}
      onOpenThread={onOpenThread}
      embedded={embedded}
    />
  );
}
