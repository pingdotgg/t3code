import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import {
  use,
  type ComponentPropsWithRef,
  type MouseEventHandler,
  type ReactNode,
  type Ref,
} from "react";

import { Button } from "../ui/button";
import { HiddenThreadContext } from "./backgroundThread";

export function AssistantSelectionMenu({
  ref,
  className = "fixed",
  onBlur,
  onKeyUp,
  citeButtonRef,
  tooLong,
  onCite,
  dismiss,
  children,
}: Pick<ComponentPropsWithRef<"div">, "ref" | "className" | "onBlur" | "onKeyUp"> & {
  citeButtonRef?: Ref<HTMLButtonElement>;
  tooLong: boolean;
  onCite: MouseEventHandler<HTMLButtonElement> | undefined;
  dismiss: () => void;
  children?: ReactNode;
}) {
  const hiddenThread = use(HiddenThreadContext);
  const gt = useGT();
  return (
    <div
      ref={ref}
      onBlur={onBlur}
      onKeyUp={onKeyUp}
      role="toolbar"
      tabIndex={-1}
      aria-label={gt("Selection actions")}
      className={`${className} z-50 flex flex-wrap gap-1 outline-none`}
      onPointerDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {onCite && (
        <Button
          ref={citeButtonRef}
          type="button"
          size="xs"
          variant="glass"
          disabled={tooLong}
          data-assistant-cite-action={hiddenThread ? undefined : tooLong ? "disabled" : "enabled"}
          aria-label={
            tooLong ? gt("Selection is too long to cite") : gt("Cite selection in composer")
          }
          onClick={onCite}
        >
          <QuoteIcon aria-hidden="true" className="size-3.5" />
          {tooLong
            ? gt("Shorten selection")
            : gt("Cite", { $context: "verb, button that quotes the selected text" })}
        </Button>
      )}
      {children}
    </div>
  );
}
