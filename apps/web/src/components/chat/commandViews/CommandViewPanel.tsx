import { useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { Toggle } from "../../ui/toggle";
import { type CommandViewOutputInput, commandViewForOutput } from "./commandViewPanel.logic";
import { CommandViewBody } from "./viewComponents";

interface CommandViewPanelProps extends CommandViewOutputInput {
  /** Today's raw rendering of the output, shown when there is no view or the user asks for it. */
  readonly raw: ReactNode;
}

/** Swaps settled command output for its parsed view, with a "Raw output" toggle back to `raw`. */
export function CommandViewPanel(props: CommandViewPanelProps) {
  const gt = useGT();
  const { command, output, truncated, running, exitCode } = props;
  const view = commandViewForOutput({ command, output, truncated, running, exitCode });
  const [showRaw, setShowRaw] = useState(false);
  if (view === undefined) return <>{props.raw}</>;
  // The inspector sets mono, pre-wrapped text for raw output; the view reads as interface text.
  return (
    <div className="space-y-1.5">
      <div className="flex justify-end font-sans whitespace-normal">
        <Toggle variant="ghost" size="xs" pressed={showRaw} onPressedChange={setShowRaw}>
          {gt("Raw output")}
        </Toggle>
      </div>
      {showRaw ? (
        props.raw
      ) : (
        <div className="font-sans text-xs leading-normal whitespace-normal">
          <CommandViewBody view={view} />
        </div>
      )}
    </div>
  );
}
