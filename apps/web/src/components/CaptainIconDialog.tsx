import { CAPTAIN_MARKS, defaultCaptainIcon } from "@t3tools/client-runtime/captain-icon";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CaptainIcon as Icon } from "@t3tools/contracts/orchestrationV2";
import { T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type KeyboardEvent, useState } from "react";

import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { textDirection } from "../textDirection";
import { CaptainIcon } from "./CaptainIcon";
import {
  initialProjectIconDraft,
  ProjectIconPicker,
  projectIconFromDraft,
} from "./settings/ProjectIconPickerDialog";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { toastManager } from "./ui/toast";
import { Toggle, ToggleGroup } from "./ui/toggle-group";

const CUSTOM = "custom";

/** The group moves left and right by itself. This moves a row of five up or down. */
function moveRow(event: KeyboardEvent<HTMLElement>) {
  const step = { ArrowUp: -5, ArrowDown: 5 }[event.key];
  if (step === undefined) return;
  event.preventDefault();
  const tiles = [...event.currentTarget.querySelectorAll("button")];
  tiles[tiles.findIndex((tile) => tile === event.target) + step]?.focus();
}

export default function CaptainIconDialog(props: {
  readonly captain: EnvironmentThreadShell;
  readonly onClose: () => void;
}) {
  const { captain: thread, onClose } = props;
  const gt = useGT();
  const m = useMessages();
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const saved = thread.captain?.icon;
  // Undefined is the default. Null is a custom icon that is not valid yet.
  const [icon, setIcon] = useState<Icon | null | undefined>(saved);
  const [draft, setDraft] = useState(() =>
    initialProjectIconDraft(saved?.kind === "t3" ? undefined : saved, thread.title),
  );
  const [busy, setBusy] = useState(false);
  const shown = icon === undefined ? defaultCaptainIcon(thread.id) : icon;
  const mark = shown?.kind === "t3" ? shown.name : null;

  const save = async () => {
    if (busy || icon === null) return;
    setBusy(true);
    const result = await updateMetadata({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, captainIcon: icon ?? null },
    });
    if (result._tag !== "Failure") return onClose();
    setBusy(false);
    if (isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt`Could not change the captain icon`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="sm:w-[28rem]">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Captain icon</T>
            </DialogTitle>
            <DialogDescription>
              <T>Pick a T3 mark, or make your own.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <div className="flex h-10 items-center gap-2 rounded-lg border border-border/60 px-2.5 text-sm font-medium">
                {shown ? <CaptainIcon icon={shown} className="size-4.5" /> : null}
                <span className="min-w-0 flex-1 truncate" dir={textDirection(thread.title)}>
                  {thread.title}
                </span>
                {icon !== undefined ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setIcon(undefined)}
                  >
                    <T>Use default</T>
                  </Button>
                ) : null}
              </div>
              <ToggleGroup
                aria-label={gt`Captain icon`}
                variant="default"
                className="grid w-full grid-cols-5 justify-items-center"
                value={[mark ?? CUSTOM]}
                onKeyDown={moveRow}
                onValueChange={([next]) => {
                  // Pressing the chosen one again keeps it.
                  if (next === undefined) return;
                  setIcon(
                    next === CUSTOM ? projectIconFromDraft(draft) : { kind: "t3", name: next },
                  );
                }}
              >
                {CAPTAIN_MARKS.map(({ name, label }) => (
                  <Toggle
                    key={name}
                    value={name}
                    size="icon-xl"
                    variant="tile"
                    aria-label={m(label)}
                  >
                    <CaptainIcon icon={{ kind: "t3", name }} className="size-9" />
                  </Toggle>
                ))}
                <Toggle value={CUSTOM} size="icon-xl" variant="tile" aria-label={gt`Custom icon`}>
                  <PlusIcon aria-hidden className="size-5" />
                </Toggle>
              </ToggleGroup>
              {mark === null ? (
                <ProjectIconPicker
                  draft={draft}
                  savedIcon={saved?.kind === "lucide" ? saved.name : null}
                  onDraftChange={(next) => {
                    setDraft(next);
                    setIcon(projectIconFromDraft(next));
                  }}
                  preview={null}
                />
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || icon === null}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
