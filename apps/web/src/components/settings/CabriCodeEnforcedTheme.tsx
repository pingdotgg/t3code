import { useAtomValue } from "@effect/atom-react";
import { lockedOrgThemeId } from "@t3tools/client-runtime/cabricode-org-workspace-defaults";
import { getMessages, msg, T, useGT, Var } from "gt-react";
import { LockIcon } from "lucide-react";

import { orgDefaultsAtom } from "../../cloud/cabricodeOrgDefaultsState";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { getThemeDefinition } from "../../themePalette";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  getThemeCardDefinition,
  STANDARD_THEME_CARDS,
  ThemePreviewCircle,
} from "./ThemePreviewCircles";

/** The organization that enforces its theme here, or null when the person may choose. */
export function useThemeEnforcer(): string | null {
  const defaults = useAtomValue(orgDefaultsAtom);
  return lockedOrgThemeId(defaults) === null ? null : defaults!.organizationName;
}

/** Stands where the themes to choose from are. */
export function EnforcedThemeCard({
  organization,
  theme,
}: {
  readonly organization: string;
  readonly theme: string;
}) {
  const gt = useGT();
  const definition = getThemeDefinition(theme);
  const card = definition ? getThemeCardDefinition(definition) : STANDARD_THEME_CARDS[0]!;
  return (
    <div className="flex items-center gap-4 rounded-xl border border-border/70 bg-card/60 px-4 py-3">
      <div className="flex shrink-0 -space-x-3" aria-hidden>
        {card.previews.map(({ mode, colors }) => (
          <ThemePreviewCircle key={mode} colors={colors} mode={mode} />
        ))}
      </div>
      <div className="min-w-0 flex-1">
        <p dir="auto" className="truncate text-sm font-medium text-foreground">
          {card.label}
        </p>
        <p className="text-xs text-muted-foreground">
          <T>
            Managed by <Var>{organization}</Var>. You can still choose light or dark.
          </T>
        </p>
      </div>
      <LockIcon aria-label={gt`Locked`} className="size-4 shrink-0 text-muted-foreground" />
    </div>
  );
}

/** For shortcuts: says why no theme can be chosen or made. False when one can. */
export function refuseEnforcedTheme(): boolean {
  const defaults = appAtomRegistry.get(orgDefaultsAtom);
  if (lockedOrgThemeId(defaults) === null) return false;
  const { organizationName: organization } = defaults!;
  void getMessages().then((m) =>
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: m(msg`Managed by ${{ organization }}.`),
        description: m(msg("Your organization chooses the theme.")),
      }),
    ),
  );
  return true;
}
