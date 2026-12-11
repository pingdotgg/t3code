import { useGT } from "gt-react";
import { memo, useState } from "react";

import { ComposerControl } from "~/components/chat/ComposerControl";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { readActivePrompt, replaceActivePrompt } from "./composerBridge";
import { LinearIcon, openInLinear } from "./LinearTasksPanel";
import { splitTaskText, useLinearTasksStore } from "./linearTasksStore";

/** Turns the draft into a Linear task and clears the composer. Shown once Linear is signed in. */
export const LinearComposerButton = memo(function LinearComposerButton(props: {
  hasPrompt: boolean;
}) {
  const gt = useGT();
  const signedIn = useLinearTasksStore((state) => state.status === "signed-in");
  const create = useLinearTasksStore((state) => state.create);
  const [sending, setSending] = useState(false);
  if (!signedIn) return null;

  const send = () => {
    const prompt = readActivePrompt();
    if (!prompt.trim() || sending) return;
    setSending(true);
    replaceActivePrompt("");
    create(splitTaskText(prompt))
      .then((task) => {
        toastManager.add({
          type: "success",
          title: gt`Sent to Linear as ${{ id: task.identifier }}`,
          actionProps: { children: gt`Open`, onClick: () => openInLinear(task.url) },
        });
      })
      .catch((error: unknown) => {
        if (!readActivePrompt().trim()) replaceActivePrompt(prompt);
        toastManager.add({
          type: "error",
          title: gt`Couldn't send to Linear`,
          description: error instanceof Error ? error.message : undefined,
        });
      })
      .finally(() => setSending(false));
  };

  return (
    <SharedTooltipTrigger
      render={
        <ComposerControl
          size="sm"
          aria-label={gt`Send prompt to Linear`}
          disabled={!props.hasPrompt || sending}
          onPointerDown={(event) => event.preventDefault()}
          onClick={send}
        />
      }
      label={gt`Send prompt to Linear`}
    >
      {sending ? <Spinner size="sm" /> : <LinearIcon className="size-3.5" />}
    </SharedTooltipTrigger>
  );
});
