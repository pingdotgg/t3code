import type { ServerSettings } from "@t3tools/contracts";

/** The newest layout an agent set, in any environment, after this device's layout last changed. */
export function newestAgentThreadRowLayout(
  configs: Iterable<{
    readonly settings: Pick<
      ServerSettings,
      "defaultSidebarRowLayout" | "defaultSidebarRowLayoutSetAt"
    >;
  }>,
  localSetAt: string | undefined,
) {
  let newest: { layout: ServerSettings["defaultSidebarRowLayout"]; setAt: string } | null = null;
  for (const { settings } of configs) {
    const setAt = settings.defaultSidebarRowLayoutSetAt;
    if (setAt > (newest?.setAt ?? localSetAt ?? "")) {
      newest = { layout: settings.defaultSidebarRowLayout, setAt };
    }
  }
  return newest;
}
