import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { foldSearchQuery, rankSearchItems, scoreSearchTerms } from "@t3tools/shared/paletteSearch";
import { msg } from "gt-i18n";

import type {
  EnvironmentConnectionPhase,
  EnvironmentServerConfig,
} from "./connection/presentation.ts";

/** Settings a page hides unless every selected environment supports them. */
export type SettingCapability = "agentFeedback" | "deleteOldToolCalls" | "fastWorktreeCheckout";

interface SupportEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: Pick<EnvironmentServerConfig, "environment"> | null;
}

/** Whether the selected environments all support a setting, and which connected ones could show it. */
export function settingSupport(
  environments: ReadonlyArray<SupportEnvironment>,
  selected: ReadonlyArray<Pick<SupportEnvironment, "serverConfig">>,
  capability: SettingCapability,
) {
  const supports = ({ serverConfig }: Pick<SupportEnvironment, "serverConfig">) =>
    serverConfig?.environment.capabilities[capability] === true;
  return {
    eligibleEnvironmentIds: environments
      .filter(
        (environment) => environment.connection.phase === "connected" && supports(environment),
      )
      .map((environment) => environment.environmentId),
    isTargetAvailable: selected.length > 0 && selected.every(supports),
  };
}

/** Shown where a searched setting would be while a selected environment does not support it. */
export const settingSupportNotice = (title: string, eligibleCount: number) =>
  eligibleCount > 0
    ? msg`${{ title }} requires a supporting environment. Choose one to continue.`
    : msg`${{ title }} requires a supporting environment. Connect or update an environment to continue.`;

/** Shown where a searched setting would be while the selection is of the wrong kind, such as a project. */
export const settingScopeNotice = (title: string) =>
  msg`${{ title }} is not available for the selected target. Choose its owning scope to continue.`;

/** True when a settings search found a page through one setting's `terms`, not the page's own title. */
export function searchNamesSetting(
  query: string,
  pageTitle: string,
  terms: ReadonlyArray<string>,
): boolean {
  const normalized = foldSearchQuery(query);
  if (normalized === "") return false;
  const matches = (text: string) =>
    rankSearchItems([text], (item, options) => scoreSearchTerms(normalized, [item], options))
      .length > 0;
  return !matches(pageTitle) && terms.some(matches);
}
