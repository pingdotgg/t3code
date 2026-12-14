/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { PackageIcon } from "lucide-react";

/** The "Artifacts" entry of the side panel's two "add a tab" menus; none where it is not offered. */
export const artifactsSurfaceAction = (onClick: (() => void) | undefined) =>
  onClick === undefined
    ? []
    : [
        {
          label: "Artifacts",
          description: "See the pages, pictures and files of this thread.",
          icon: PackageIcon,
          shortcut: "R",
          available: true,
          disabledReason: "",
          onClick,
        },
      ];
