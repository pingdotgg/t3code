import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../components/ui/dialog";
import { Button } from "../components/ui/button";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { botsMessages } from "./messages";

type DialogView = "manage" | "activity" | "conversation";
const dialogView = Atom.make<DialogView | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("bots:dialog"),
);

export function openBotDialog(view: DialogView) {
  appAtomRegistry.set(dialogView, view);
}

const botManagementTabs = [
  ["runs", botsMessages.runs],
  ["schedule", botsMessages.schedule],
  ["home", botsMessages.home],
  ["settings", botsMessages.settings],
] as const;

export function BotManagementDialog() {
  const m = useMessages();
  const view = useAtomValue(dialogView);
  const title =
    view === "activity"
      ? botsMessages.activity
      : view === "conversation"
        ? botsMessages.conversation
        : botsMessages.name;
  return (
    <Dialog
      open={view !== null}
      onOpenChange={(open) => {
        if (!open) appAtomRegistry.set(dialogView, null);
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{m(title)}</DialogTitle>
        </DialogHeader>
        {view === "manage" ? (
          <div data-bot-management-tabs className="flex flex-wrap gap-1">
            {botManagementTabs.map(([tab, label]) => (
              <Button key={tab} data-bot-tab={tab} size="xs" variant="ghost" disabled>
                {m(label)}
              </Button>
            ))}
          </div>
        ) : null}
        {view === "activity" ? <div data-bot-activity /> : null}
      </DialogPopup>
    </Dialog>
  );
}
