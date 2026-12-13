import { generateSandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { useGT } from "gt-react";
import { useState } from "react";
import { RefreshCwIcon } from "lucide-react";

import { useClientSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function SandboxNameInput(props: {
  readonly id: string;
  readonly seed: string;
  readonly sandboxes: ReadonlyArray<{ readonly name: string }>;
  readonly value: string;
  readonly invalid: boolean;
  readonly disabled: boolean;
  readonly onChange: (name: string, seed: string) => void;
}) {
  const gt = useGT();
  const [cleared, setCleared] = useState(false);
  const style = useClientSettings((settings) => settings.sandboxNameStyle);
  const taken = new Set(props.sandboxes.map(({ name }) => name));
  const suggested = generateSandboxName(props.seed, taken, style);
  const regenerate = () => {
    let seed = randomUUID();
    if (generateSandboxName(seed, taken, style) === (props.value || suggested)) {
      seed = randomUUID();
    }
    props.onChange("", seed);
  };
  return (
    <div className="flex min-w-0 items-center gap-1">
      <Input
        id={props.id}
        size="compact"
        value={props.value || (cleared ? "" : suggested)}
        placeholder={suggested}
        onBlur={() => setCleared(false)}
        onFocus={(event) => {
          if (!props.value) event.currentTarget.select();
        }}
        aria-invalid={props.invalid || undefined}
        disabled={props.disabled}
        onChange={(event) => {
          setCleared(event.target.value === "");
          props.onChange(event.target.value, props.seed);
        }}
      />
      <SharedTooltipTrigger
        label={gt`Regenerate name`}
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Regenerate name`}
            disabled={props.disabled}
            onClick={regenerate}
          />
        }
      >
        <RefreshCwIcon className="size-3.5" />
      </SharedTooltipTrigger>
    </div>
  );
}
