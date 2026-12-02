import { useGT } from "gt-react";
import { useId } from "react";

import { NOTE_TITLE_MAX } from "~/components/issue/noteCapture.logic";
import { useNoteTitleText } from "~/components/issue/NoteTitleText";
import { Input } from "~/components/ui/input";
import { cn } from "~/lib/utils";

export function NoteTitleField(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onSubmit?: () => void;
  readonly autoFocus?: boolean;
  readonly invalid?: boolean;
  readonly flush?: boolean;
  readonly untitled?: boolean;
}) {
  const gt = useGT();
  const noteTitleText = useNoteTitleText();
  const placeholder = props.untitled
    ? noteTitleText("", "")
    : gt("Title", { $context: "placeholder for a note's title" });
  const errorId = useId();
  return (
    <div className="flex flex-col text-lg font-semibold text-foreground">
      <div className={cn(props.flush && "-mx-[calc(--spacing(3)-1px)]")}>
        <Input
          aria-describedby={props.invalid ? errorId : undefined}
          unstyled
          nativeInput
          size="lg"
          aria-label={placeholder}
          placeholder={placeholder}
          autoFocus={props.autoFocus}
          maxLength={NOTE_TITLE_MAX}
          value={props.value}
          aria-invalid={props.invalid ? true : undefined}
          onChange={(event) => props.onChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            const { onSubmit } = props;
            if (event.key !== "Enter" || event.nativeEvent.isComposing || onSubmit === undefined) {
              return;
            }
            event.preventDefault();
            onSubmit();
          }}
        />
      </div>
      {props.invalid ? (
        <p
          id={errorId}
          className={cn("text-xs font-normal text-destructive-foreground", !props.flush && "px-3")}
        >
          {gt("A note needs a title.")}
        </p>
      ) : null}
    </div>
  );
}
