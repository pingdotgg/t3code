import type { ProjectCheckoutChoice } from "@t3tools/client-runtime/sakuban";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";

export interface SakubanCheckoutPickerProps {
  readonly candidates: ReadonlyArray<ProjectCheckoutChoice>;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly activeProjectId: ProjectId | null;
  readonly onSelectCheckout: (environmentId: EnvironmentId, projectId: ProjectId) => void;
}

export function SakubanCheckoutPicker({
  candidates,
  activeEnvironmentId,
  activeProjectId,
  onSelectCheckout,
}: SakubanCheckoutPickerProps) {
  const gt = useGT();
  if (candidates.length <= 1) return null;

  const activeValue =
    activeEnvironmentId !== null && activeProjectId !== null
      ? `${activeEnvironmentId}::${activeProjectId}`
      : "";

  const activeLabel =
    candidates.find(
      (c) => c.project.environmentId === activeEnvironmentId && c.project.id === activeProjectId,
    )?.label ?? gt`Select checkout`;

  const handleValueChange = (value: string | null) => {
    if (!value) return;
    const match = candidates.find((c) => `${c.project.environmentId}::${c.project.id}` === value);
    if (!match) return;
    onSelectCheckout(match.project.environmentId, match.project.id);
  };

  return (
    <div className="w-56">
      <Select value={activeValue} onValueChange={handleValueChange}>
        <SelectTrigger size="compact">
          <SelectValue>{activeLabel}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {candidates.map((choice) => {
            const value = `${choice.project.environmentId}::${choice.project.id}`;
            return (
              <SelectItem key={value} value={value}>
                {choice.label}
              </SelectItem>
            );
          })}
        </SelectPopup>
      </Select>
    </div>
  );
}
