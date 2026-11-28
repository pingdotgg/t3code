import { useGT } from "gt-react";

import { ContextChip, ContextChipLabel } from "../../ContextChip";
import { SkillChipIcon } from "../SkillInlineText";

export function LocalCommandChip({ name }: { readonly name: string }) {
  const gt = useGT();
  return (
    <ContextChip kind="skill" aria-label={gt("Command {name}", { name })}>
      <SkillChipIcon />
      <ContextChipLabel>{name}</ContextChipLabel>
    </ContextChip>
  );
}
