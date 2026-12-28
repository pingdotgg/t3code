import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { useState } from "react";

import {
  initialProjectIconDraft,
  ProjectIconPicker,
  projectIconFromDraft,
} from "./settings/ProjectIconPickerDialog";

/** The icon half of Edit group. `onIconChange` gets null while the draft is not a valid icon. */
export default function ThreadGroupIconEditor(props: {
  fallbackName: string;
  icon: ProjectIconOverride | null | undefined;
  onIconChange: (icon: ProjectIconOverride | null) => void;
}) {
  const [draft, setDraft] = useState(() => initialProjectIconDraft(props.icon, props.fallbackName));
  const [savedIcon] = useState(props.icon?.kind === "lucide" ? props.icon.name : null);
  return (
    <ProjectIconPicker
      draft={draft}
      hasIcon={props.icon !== undefined}
      savedIcon={savedIcon}
      onDraftChange={(next) => {
        setDraft(next);
        props.onIconChange(projectIconFromDraft(next));
      }}
    />
  );
}
