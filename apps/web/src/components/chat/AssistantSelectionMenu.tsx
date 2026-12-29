import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { useGT } from "gt-react";
import { MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
import { use, type ComponentPropsWithRef, type MouseEventHandler, type Ref } from "react";
import { shortcutLabelForCommand } from "~/keybindings";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { HiddenThreadContext } from "./backgroundThread";

export function AssistantSelectionMenu({
  ref,
  className = "fixed",
  onBlur,
  onKeyUp,
  citeButtonRef,
  keybindings,
  tooLong,
  onCite,
  onAskInSideChat,
  onRead,
  dismiss,
}: Pick<ComponentPropsWithRef<"div">, "ref" | "className" | "onBlur" | "onKeyUp"> & {
  citeButtonRef?: Ref<HTMLButtonElement>;
  /** When supplied, renders shortcut hints and `data-selection-command` hooks for active reply selections. */
  keybindings?: ResolvedKeybindingsConfig;
  tooLong: boolean;
  onCite: MouseEventHandler<HTMLButtonElement> | undefined;
  onAskInSideChat: (() => void) | undefined;
  onRead?: (() => void) | undefined;
  dismiss: () => void;
}) {
  const hiddenThread = use(HiddenThreadContext);
  const gt = useGT();
  const selectionCommandAttr = (command: KeybindingCommand) =>
    hiddenThread || !keybindings ? undefined : command;
  const hint = (command: KeybindingCommand) => {
    if (!keybindings) return null;
    const label = shortcutLabelForCommand(keybindings, command, {
      context: { assistantSelection: true },
    });
    return label ? <Kbd aria-hidden="true">{label}</Kbd> : null;
  };
  return (
    <div
      ref={ref}
      onBlur={onBlur}
      onKeyUp={onKeyUp}
      role="toolbar"
      data-assistant-selection-menu=""
      tabIndex={-1}
      aria-label={gt`Selection actions`}
      className={`${className} z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg`}
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {onCite ? (
        <Button
          ref={citeButtonRef}
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          data-assistant-cite-action={hiddenThread ? undefined : tooLong ? "disabled" : "enabled"}
          data-selection-command={selectionCommandAttr("chat.citeSelection")}
          aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
          onClick={onCite}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong
            ? gt`Shorten selection`
            : gt({ context: "verb, button that quotes the selected text" })`Cite`}
          {!tooLong && hint("chat.citeSelection")}
        </Button>
      ) : null}
      {onAskInSideChat ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          data-selection-command={selectionCommandAttr("chat.askSelectionInSideChat")}
          onClick={onAskInSideChat}
        >
          <MessagesSquareIcon aria-hidden="true" />
          {gt`Ask in side chat`}
          {!tooLong && hint("chat.askSelectionInSideChat")}
        </Button>
      ) : null}
      {onRead ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-selection-command={selectionCommandAttr("chat.readFromSelection")}
          onClick={onRead}
        >
          <Volume2Icon aria-hidden="true" />
          {gt`Read from here`}
          {hint("chat.readFromSelection")}
        </Button>
      ) : null}
    </div>
  );
}
