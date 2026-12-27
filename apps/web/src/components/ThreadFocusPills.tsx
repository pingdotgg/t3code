import { focusOptions, type ThreadFocus } from "@t3tools/client-runtime/recent-threads-focus";
import { useMessages } from "gt-react";
import { Button } from "./ui/button";

export function ThreadFocusPills(props: {
  value: ThreadFocus;
  onChange: (value: ThreadFocus) => void;
}) {
  const m = useMessages();
  return (
    <div className="flex flex-wrap items-center gap-0.5 rounded-xl bg-muted/50 p-0.5">
      {focusOptions.map(({ value, label }) => (
        <Button
          key={value}
          size="xs"
          variant={props.value === value ? "outline" : "ghost-muted"}
          aria-pressed={props.value === value}
          onClick={() => props.onChange(value)}
        >
          {m(label)}
        </Button>
      ))}
    </div>
  );
}
