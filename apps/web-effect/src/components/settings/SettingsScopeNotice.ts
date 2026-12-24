import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type * as Html from "effect/ui/html/Html";
import { ChevronRight } from "lucide";

import { LucideIcon, PlainButton } from "../../ui/index.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";

/** An environment the notice offers, as SettingsView's scope picker lists them. */
export interface ScopeNoticeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  /** The host it is reached at, apps/web's settingsScopeEnvironmentAddress. */
  readonly address: string;
}

const ITEM_ROW =
  "first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4 flex w-full min-w-0 cursor-pointer items-center gap-3 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

const GROUP_CARD =
  "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5 *:not-first:border-t *:not-first:border-border/50";

/**
 * apps/web's SettingsScopeNotice with `target="environment"`: why the setting needs one
 * environment, then each environment to pick. With no environments listed it is the sentence alone.
 */
export const EnvironmentScopeNotice = <M>(
  h: Html.H<M>,
  options: {
    readonly message: string;
    readonly environments: ReadonlyArray<ScopeNoticeEnvironment>;
    readonly onPick: (environmentId: EnvironmentId) => M;
  },
) =>
  h.div.class("space-y-3").children(
    h.p
      .attr("role", "status")
      .class("px-3 text-sm text-muted-foreground sm:px-4")
      .children(options.message),
    options.environments.length === 0
      ? null
      : h.div.class("space-y-4").children(
          h.div
            .attr("data-slot", "settings-group")
            .class(GROUP_CARD)
            .children(
              options.environments.map((environment) =>
                PlainButton(h, { onPress: options.onPick(environment.environmentId) })
                  .key(environment.environmentId)
                  .class(ITEM_ROW)
                  .children(
                    h.span
                      .class("inline-flex shrink-0 text-muted-foreground")
                      .children(MachineIcon(h, environment.machine, 16)),
                    h.span
                      .class("min-w-0 flex-1")
                      .children(
                        h.span
                          .attr("dir", "auto")
                          .class("block truncate text-sm font-medium")
                          .children(environment.label),
                        h.span
                          .class("block truncate text-xs text-muted-foreground")
                          .attr("title", environment.address)
                          .children(environment.address),
                      ),
                    LucideIcon(h, ChevronRight, { size: 16 }).attr(
                      "class",
                      "size-4 shrink-0 text-muted-foreground",
                    ),
                  ),
              ),
            ),
        ),
  );
