import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";

import {
  useCanSetVoiceThreadState,
  useSetVoiceThreadState,
  useVoiceThreadState,
} from "../../state/voiceUpdates";
import { MenuCheckboxItem } from "../ui/menu";

/** Reverse door for the consent card: turns this chat's agent voice updates on or off. */
export function ComposerVoiceUpdatesItem(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const gt = useGT();
  const state = useVoiceThreadState(props.environmentId, props.threadId);
  const canSet = useCanSetVoiceThreadState(props.environmentId);
  const setState = useSetVoiceThreadState();
  const on = state === "on";
  return (
    <MenuCheckboxItem
      variant="switch"
      checked={on}
      disabled={state === null || !canSet}
      onCheckedChange={(checked) =>
        void setState(props.environmentId, props.threadId, checked ? "on" : "off")
      }
    >
      <span className="flex items-center gap-2">
        <Volume2Icon aria-hidden />
        {gt`Voice updates`}
      </span>
    </MenuCheckboxItem>
  );
}
