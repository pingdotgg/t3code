import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Volume2Icon, VolumeXIcon } from "lucide-react";

import {
  useCanSetVoiceThreadState,
  useSetVoiceThreadState,
  useVoiceThreadState,
} from "../state/voiceUpdates";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";

/** The open chat's voice-updates switch as a palette row, for those who may change it. */
export function useVoiceUpdatesPaletteItems(
  threadRef: ScopedThreadRef | null,
): Array<CommandPaletteActionItem> {
  const gt = useGT();
  const state = useVoiceThreadState(threadRef?.environmentId ?? null, threadRef?.threadId ?? null);
  const canSet = useCanSetVoiceThreadState(threadRef?.environmentId ?? null);
  const setState = useSetVoiceThreadState();
  if (threadRef === null || state === null || !canSet) return [];
  const on = state === "on";
  return [
    {
      kind: "action",
      value: "thread-action:voice-updates",
      searchTerms: ["voice", "speak", "talk", "audio", "sound", "updates"],
      title: on
        ? gt`Turn voice updates off for this chat`
        : gt`Turn voice updates on for this chat`,
      icon: on ? (
        <VolumeXIcon className={ITEM_ICON_CLASS} />
      ) : (
        <Volume2Icon className={ITEM_ICON_CLASS} />
      ),
      run: async () => {
        await setState(threadRef.environmentId, threadRef.threadId, on ? "off" : "on");
      },
    },
  ];
}
