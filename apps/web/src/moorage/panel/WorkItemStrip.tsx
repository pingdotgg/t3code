/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts";
import { CheckIcon, MessageSquareIcon, PlayIcon, XIcon, type LucideIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { StartDialog, type Pending } from "../pages/StartDialog";
import { setFirstStart } from "../products/firstStart";
import type { WorkRowView } from "../products/model";
import { defaultCheckout, useCheckouts } from "../products/scope";
import { tieWhenSent } from "../products/store";
import { itemStatus } from "../shared/look";
import { useOpenTiedThread } from "./threadTies";
import { confirmAccept, confirmDone, RejectDialog } from "./WorkDialogs";
import { decide, useMayChangeWork } from "./workActions";
import { itemName, linesToAgree, nextStep, type Action } from "./workItem";

const ACTIONS: Record<Action, { readonly label: string; readonly icon: LucideIcon }> = {
  accept: { label: "Accept", icon: CheckIcon },
  reject: { label: "Reject", icon: XIcon },
  start: { label: "Start", icon: PlayIcon },
  work: { label: "Work on it", icon: MessageSquareIcon },
  "open-thread": { label: "Open thread", icon: MessageSquareIcon },
  "mark-done": { label: "Mark done", icon: CheckIcon },
};

/** What is happening now, and the buttons for it. It is coloured only while it waits for the person. */
export function WorkItemStrip({ row }: { readonly row: WorkRowView }) {
  const { handleNewThread } = useHandleNewThread();
  const checkout = defaultCheckout(useCheckouts(row.project), usePrimaryEnvironmentId());
  const [pending, setPending] = useState<Pending | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const openThread = useOpenTiedThread();
  const readOnly = !useMayChangeWork();
  const { title, note, actions } = nextStep(row);
  const needsYou = itemStatus(row).key === "needs-you";
  const agree = linesToAgree(row);
  const name = itemName(row);
  /**
   * A new thread through T3 Code's New thread. On a Proposed item the click is the person's
   * accept. The item is tied to the thread once its first message is sent.
   */
  const workOnIt = async (projectRef: ScopedProjectRef) => {
    if (row.state === "proposed") {
      const problem = await decide(row, "accept", "", true);
      if (problem)
        return void toastManager.add({
          type: "error",
          title: `${name} was not accepted`,
          description: problem.problem,
        });
    }
    const opened = await handleNewThread(projectRef);
    if (opened !== null) tieWhenSent(opened.threadId, row.number);
  };
  const act = (action: Action) => {
    if (action === "accept") return void confirmAccept(row);
    if (action === "reject") return setRejecting(true);
    if (action === "mark-done") return void confirmDone(row);
    if (action === "open-thread") {
      const tie = row.threads?.findLast((entry) => entry.how === "worked_on");
      return tie ? openThread(tie) : undefined;
    }
    if (!checkout) return setFirstStart([row.project]);
    if (action === "start") return setPending({ kind: "item", row });
    void workOnIt(scopeProjectRef(checkout.environmentId, checkout.id));
  };
  return (
    <section
      aria-label="What happens now"
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-2.5 border-y px-4 py-3 @lg/item:px-5",
        needsYou ? "border-decision/20 bg-decision/8 dark:bg-decision/16" : "bg-muted",
      )}
    >
      <div className="min-w-0 flex-[1_1_14rem]">
        <p className="text-sm font-semibold">{title}</p>
        <p
          className={cn(
            "text-sm [overflow-wrap:anywhere]",
            needsYou ? "text-foreground/90" : "text-muted-foreground",
          )}
        >
          {note}
        </p>
      </div>
      {actions.length > 0 ? (
        <div className="flex shrink-0 flex-wrap gap-2">
          {actions.map((action, index) => {
            const { label, icon: Icon } = ACTIONS[action];
            return (
              <Button
                key={action}
                size="sm"
                variant={needsYou && index === 0 ? "default" : "outline"}
                disabled={
                  readOnly && (action === "accept" || action === "reject" || action === "mark-done")
                }
                onClick={() => act(action)}
              >
                <Icon />
                {label}
              </Button>
            );
          })}
        </div>
      ) : null}
      {agree.length > 0 ? (
        <div className="w-full border-t border-decision/20 pt-2.5 text-sm">
          <p className="font-medium">
            Accepting also agrees to {agree.length === 1 ? "this rule" : "these rules"}:
          </p>
          <ul className="mt-1 flex list-disc flex-col gap-1 pl-5 leading-relaxed">
            {agree.map((line) => (
              <li key={line.number}>{line.text}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <StartDialog pending={pending} onClose={() => setPending(null)} />
      <RejectDialog row={row} open={rejecting} onClose={() => setRejecting(false)} />
    </section>
  );
}
