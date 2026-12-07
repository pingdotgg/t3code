import type { LanGroupWorkPlan } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group";
import type { WorkPlanStepDraft } from "./workPlan";

export interface WorkPlanPreview {
  readonly mode: LanGroupWorkPlan["mode"];
  readonly steps: ReadonlyArray<WorkPlanStepDraft>;
}

/**
 * Before a message that hands work to several people or AIs goes out: the steps it becomes, each
 * editable, done one after another or all at once.
 */
export function LanGroupWorkPlanPreview({
  preview,
  sending,
  onChange,
  onConfirm,
  onSendPlain,
  onCancel,
}: {
  readonly preview: WorkPlanPreview;
  readonly sending: boolean;
  readonly onChange: (next: WorkPlanPreview) => void;
  readonly onConfirm: () => void;
  readonly onSendPlain: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const setStep = (index: number, patch: Partial<WorkPlanStepDraft>) =>
    onChange({
      ...preview,
      steps: preview.steps.map((step, at) => (at === index ? { ...step, ...patch } : step)),
    });
  const complete = preview.steps.every((step) => step.title.trim() !== "");
  return (
    <section
      aria-label={gt("Steps this message hands out")}
      className="flex flex-col gap-3 rounded-2xl border border-border bg-muted/40 p-3 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium">{gt("This message hands out work. Check the steps:")}</p>
        <ToggleGroup
          aria-label={gt("How the steps run")}
          value={[preview.mode]}
          onValueChange={(value) => {
            const mode = value[0];
            if (mode === "sequential" || mode === "parallel") onChange({ ...preview, mode });
          }}
        >
          <ToggleGroupItem value="sequential">
            {gt("In order", { $context: "steps run one after another" })}
          </ToggleGroupItem>
          <ToggleGroupItem value="parallel">
            {gt("At the same time", { $context: "steps all start at once" })}
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      <ol className="flex flex-col gap-2">
        {preview.steps.map((step, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- steps follow the message's @s and never reorder
          <li key={index} className="flex flex-col gap-1.5 rounded-xl bg-card p-2">
            <span className="text-xs text-muted-foreground">
              {preview.mode === "sequential" && index > 0
                ? gt("{number}. @{name}, after step {previous}", {
                    number: index + 1,
                    name: step.label,
                    previous: index,
                  })
                : gt("{number}. @{name}", { number: index + 1, name: step.label })}
            </span>
            <Input
              aria-label={gt("Title of step {number}", { number: index + 1 })}
              value={step.title}
              onChange={(event) => setStep(index, { title: event.target.value })}
            />
            <Textarea
              aria-label={gt("Details of step {number}", { number: index + 1 })}
              value={step.details}
              rows={2}
              onChange={(event) => setStep(index, { details: event.target.value })}
            />
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={sending}>
          {gt("Back to editing")}
        </Button>
        <Button size="sm" variant="outline" onClick={onSendPlain} disabled={sending}>
          {gt("Send without steps")}
        </Button>
        <Button size="sm" onClick={onConfirm} disabled={sending || !complete}>
          {gt("Send with these steps")}
        </Button>
      </div>
    </section>
  );
}
