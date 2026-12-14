/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { PackageIcon } from "lucide-react";

import { MenuItem } from "~/components/ui/menu";

export function AttachArtifactMenuItem({ onClick }: { readonly onClick: () => void }) {
  return (
    <MenuItem onClick={onClick}>
      <PackageIcon />
      Artifact…
    </MenuItem>
  );
}
