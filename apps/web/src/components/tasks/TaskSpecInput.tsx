import { useGT } from "gt-react";

import { Textarea } from "../ui/textarea";

/** The spec's markdown editor, shared by the New task dialog and the task view. */
export function TaskSpecInput(props: {
  readonly id: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** Mod+Enter. */
  readonly onSubmit: () => void;
}) {
  const gt = useGT();
  return (
    <Textarea
      id={props.id}
      dir="auto"
      rows={10}
      placeholder={gt(
        "What to build, in markdown: goals, constraints, and how to know it is done.",
      )}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
        if (event.nativeEvent.isComposing) return;
        event.preventDefault();
        props.onSubmit();
      }}
    />
  );
}
