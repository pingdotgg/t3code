import { T, useGT } from "gt-react";
import {
  SPACE_AGENT_BUTTON_LIMITS,
  type SpaceKnownDatabaseProperty,
} from "@t2code/contracts/spaces";
import { useState } from "react";

import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { nextConfig, type ConfigObject } from "../controls/propertyConfig";

/** The label and prompt of a Run agent property; each saves when its field loses focus. */
export function AgentButtonConfig({
  known,
  disabled,
  onConfig,
}: {
  readonly known: Extract<SpaceKnownDatabaseProperty, { type: "agent_button" }>;
  readonly disabled: boolean;
  readonly onConfig: (config: ConfigObject) => Promise<unknown>;
}) {
  const gt = useGT();
  const [label, setLabel] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<string | null>(null);
  const savedLabel = known.config.label ?? "";
  const shownPrompt = prompt ?? known.config.prompt;

  // The typed text stays on screen until the schema has answered, so the old text never flashes back.
  const commitLabel = async () => {
    if (label === null) return;
    const typed = label;
    const next = typed.trim();
    if (next !== savedLabel)
      await onConfig(nextConfig(known, { label: next === "" ? undefined : next }));
    setLabel((current) => (current === typed ? null : current));
  };
  const commitPrompt = async () => {
    if (prompt === null) return;
    const typed = prompt;
    const next = typed.trim();
    if (next !== known.config.prompt) await onConfig(nextConfig(known, { prompt: next }));
    setPrompt((current) => (current === typed ? null : current));
  };
  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <span className="text-xs text-muted-foreground">
          <T>Button label</T>
        </span>
        <Input
          size="compact"
          aria-label={gt`Button label`}
          placeholder={gt`Run agent`}
          disabled={disabled}
          maxLength={SPACE_AGENT_BUTTON_LIMITS.maxLabelChars}
          value={label ?? savedLabel}
          onChange={(event) => setLabel(event.target.value)}
          onBlur={() => void commitLabel()}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </div>
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">
            <T>Prompt</T>
          </span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {shownPrompt.length}/{SPACE_AGENT_BUTTON_LIMITS.maxPromptChars}
          </span>
        </div>
        <Textarea
          size="sm"
          aria-label={gt`Prompt`}
          placeholder={gt`What should the agent do with the row?`}
          disabled={disabled}
          maxLength={SPACE_AGENT_BUTTON_LIMITS.maxPromptChars}
          value={shownPrompt}
          onChange={(event) => setPrompt(event.target.value)}
          onBlur={() => void commitPrompt()}
        />
      </div>
    </div>
  );
}
