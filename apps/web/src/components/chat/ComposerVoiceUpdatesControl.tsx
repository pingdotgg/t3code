import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";

import {
  useCanSetVoiceThreadState,
  useSetVoiceThreadState,
  useVoiceThreadState,
} from "../../state/voiceUpdates";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";

/** Shows only while this chat's agent voice updates are on; pressing it turns them off. */
export function ComposerVoiceUpdatesControl(props: {
  threadRef: ScopedThreadRef | null;
  size: ComposerControlSize;
}) {
  const gt = useGT();
  const environmentId = props.threadRef?.environmentId ?? null;
  const state = useVoiceThreadState(environmentId, props.threadRef?.threadId ?? null);
  const canSet = useCanSetVoiceThreadState(environmentId);
  const setState = useSetVoiceThreadState();
  const threadRef = props.threadRef;
  if (threadRef === null || state !== "on") return null;
  return (
    <div data-resting-controls-fixed className="flex shrink-0 items-center">
      <Tooltip>
        <TooltipTrigger
          render={
            <ComposerControl
              size={props.size}
              aria-label={gt`Turn voice updates off for this chat`}
              aria-pressed
              disabled={!canSet}
              onClick={() => void setState(threadRef.environmentId, threadRef.threadId, "off")}
            />
          }
        >
          <ComposerControlIcon icon={Volume2Icon} size={props.size} />
        </TooltipTrigger>
        <TooltipPopup side="top">{gt`Voice updates are on. Click to turn them off.`}</TooltipPopup>
      </Tooltip>
    </div>
  );
}
