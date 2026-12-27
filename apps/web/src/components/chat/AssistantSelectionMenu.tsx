import { useGT } from "gt-react";
import { MessagesSquareIcon, QuoteIcon, Volume2Icon } from "lucide-react";
import { Button } from "../ui/button";
import { use, type ComponentPropsWithRef, type MouseEventHandler, type Ref } from "react";
import { HiddenThreadContext } from "./backgroundThread";

export function AssistantSelectionMenu({
  ref,
  className = "fixed",
  onBlur,
  onKeyUp,
  citeButtonRef,
  tooLong,
  onCite,
  onCiteInParent,
  onAskInSideChat,
  onRead,
  dismiss,
}: Pick<ComponentPropsWithRef<"div">, "ref" | "className" | "onBlur" | "onKeyUp"> & {
  citeButtonRef?: Ref<HTMLButtonElement>;
  tooLong: boolean;
  onCite: MouseEventHandler<HTMLButtonElement> | undefined;
  onCiteInParent?: (() => void) | undefined;
  onAskInSideChat: (() => void) | undefined;
  onRead?: (() => void) | undefined;
  dismiss: () => void;
}) {
  const hiddenThread = use(HiddenThreadContext);
  const gt = useGT();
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
          aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
          onClick={onCite}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong
            ? gt`Shorten selection`
            : gt({ context: "verb, button that quotes the selected text" })`Cite`}
        </Button>
      ) : null}
      {onCiteInParent ? (
        <Button
          ref={onCite ? undefined : citeButtonRef}
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          data-assistant-cite-action={
            hiddenThread || onCite ? undefined : tooLong ? "disabled" : "enabled"
          }
          onClick={onCiteInParent}
        >
          <QuoteIcon aria-hidden="true" />
          {tooLong && !onCite ? gt`Shorten selection` : gt`Cite in parent chat`}
        </Button>
      ) : null}
      {onAskInSideChat ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={tooLong}
          onClick={onAskInSideChat}
        >
          <MessagesSquareIcon aria-hidden="true" />
          {gt`Ask in side chat`}
        </Button>
      ) : null}
      {onRead ? (
        <Button type="button" size="sm" variant="ghost" onClick={onRead}>
          <Volume2Icon aria-hidden="true" />
          {gt`Read from here`}
        </Button>
      ) : null}
    </div>
  );
}
