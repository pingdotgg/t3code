import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentContextRecord, resolveEnvironmentMachineKind } from "@t3tools/contracts";

import { useGT } from "gt-react";

import { environmentCatalog } from "~/connection/catalog";
import { environmentPresentations } from "~/state/presentation";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/**
 * Inline chip for a mentioned machine, in the composer and in sent messages. Prefers the
 * name this client knows the machine by, and draws it with its machine icon.
 */
export function EnvironmentContextChip(props: {
  record: Pick<EnvironmentContextRecord, "environmentId" | "label">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const knownLabel = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.entries.get(props.record.environmentId)?.target.label ?? null,
  );
  const machineKind = useAtomValue(
    environmentPresentations.presentationAtom(props.record.environmentId),
    (presentation) => resolveEnvironmentMachineKind(presentation?.serverConfig ?? null),
  );
  const label = knownLabel?.trim() || props.record.label;
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="environment"
          tabIndex={0}
          aria-label={gt`Machine, ${{ label }}`}
          data-markdown-copy={props.copyMarkdown}
        >
          <EnvironmentMachineIcon kind={machineKind} />
          <ContextChipLabel>{label}</ContextChipLabel>
        </ContextChip>
      }
      label={knownLabel !== null ? gt`T3 Code environment` : gt`Machine not in this app`}
    />
  );
}
