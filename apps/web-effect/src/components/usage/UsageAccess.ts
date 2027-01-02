import * as Command from "effect/ui/Command";
import type * as Html from "effect/ui/html/Html";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { usageAccessReadsLabel } from "@t3tools/client-runtime/state/usage-access";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import * as WorkflowsApi from "../../services/WorkflowsApi.ts";
import { Button, Dialog, Switch } from "../../ui/index.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { makeInEnvironment } from "../palette/paletteEnvironment.ts";
import { usageErrorText } from "../../services/UsageApi.ts";
import { UsageAccessAnswer, type UsageAccessContext } from "../../domain/usage/usageModel.ts";

// apps/web's UsageAccessDialog and UsageAccessReads: which agents T3 Code may read usage from.

export interface UsageAccessPrompt {
  readonly environmentId: EnvironmentId;
  /** Shown only when the prompt spans environments. */
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
}

export const usageAccessPromptKey = (prompt: UsageAccessPrompt) =>
  `${prompt.environmentId}\0${prompt.instanceId}`;

/** Each listed agent's answer: allowed unless switched off, or denied for every one. */
export const usageAccessAnswers = (
  prompts: ReadonlyArray<UsageAccessPrompt>,
  declined: ReadonlyArray<string>,
  allowSelected: boolean,
): ReadonlyArray<UsageAccessAnswer> =>
  prompts.map((prompt) => ({
    environmentId: prompt.environmentId,
    instanceId: prompt.instanceId,
    driver: prompt.driver,
    access:
      allowSelected && !declined.includes(usageAccessPromptKey(prompt)) ? "allowed" : "denied",
  }));

/**
 * Saves each answer into its own environment, all at once. Succeeds with the first failure's
 * text, or null when every answer saved; the question asks again for any that did not.
 */
export class SaveUsageAccess extends Command.Service<SaveUsageAccess>()("usage/SaveUsageAccess", {
  args: { answers: Schema.Array(UsageAccessAnswer) },
  success: Schema.NullOr(Schema.String),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      makeInEnvironment,
      (inEnvironment) =>
        ({ answers }) =>
          Effect.forEach(
            answers,
            (answer) =>
              inEnvironment(
                answer.environmentId,
                Effect.flatMap(WorkflowsApi.WorkflowsApi, (api) =>
                  api.usage.saveAccess(answer.instanceId, answer.driver, answer.access),
                ),
              ).pipe(Effect.result),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.map((results) => {
              const failure = results.find((result) => result._tag === "Failure");
              return failure?._tag === "Failure" ? usageErrorText(failure.failure) : null;
            }),
          ),
    ),
  );
}

/** What turning on usage access lets T3 Code read for this agent. Keep in step with its usage reader. */
export const usageAccessReadsText = (driver: string, m: Messages): string => {
  switch (driver) {
    case "claudeAgent":
      return m(
        msg(
          "Reads its session history, and its sign-in to match limits to your account and ask Anthropic for your reset credits.",
        ),
      );
    case "grok":
      return m(msg("Reads its session history, and its sign-in to ask xAI for your credits."));
    case "opencode":
      return m(msg("Reads its usage database, and its Go key to ask OpenCode for your Go limits."));
    case "antigravity":
      return m(
        msg("Reads its conversation history, and its sign-in to ask Google for your limits."),
      );
    case "cursor":
      return m(msg("Asks Cursor for your account's usage, using the API key you gave T3 Code."));
    default:
      return m(msg("Reads its session history."));
  }
};

interface UsageAccessOptions<M> {
  readonly m: Messages;
  readonly prompts: ReadonlyArray<UsageAccessPrompt>;
  /** Each environment's providers, for the agents' names and accent colors. */
  readonly contexts: Readonly<Record<string, Pick<UsageAccessContext, "providers"> | undefined>>;
  readonly declined: ReadonlyArray<string>;
  readonly saving: boolean;
  readonly onToggle: (key: string, checked: boolean) => M;
  readonly onAnswer: (allowSelected: boolean) => M;
}

const Rows = <M>(h: Html.H<M>, options: UsageAccessOptions<M>) => {
  const { m, prompts } = options;
  const environments = [...new Set(prompts.map((prompt) => prompt.environmentId))];
  return h.div.class("flex flex-col gap-4").children(
    environments.map((environmentId) => {
      const group = prompts.filter((prompt) => prompt.environmentId === environmentId);
      return h.section
        .key(environmentId)
        .class("flex flex-col gap-2")
        .children(
          environments.length > 1
            ? h.h3
                .class("px-1 text-xs font-medium text-muted-foreground")
                .children(group[0]?.environmentLabel ?? "")
            : null,
          h.div
            .attr("data-slot", "settings-group")
            .class(
              "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5 *:not-first:border-t *:not-first:border-border/50",
            )
            .children(
              group.map((prompt) => {
                const key = usageAccessPromptKey(prompt);
                const snapshot = options.contexts[environmentId]?.providers.find(
                  (provider) => provider.instanceId === prompt.instanceId,
                );
                const label = resolveProviderInstanceDisplayName(
                  snapshot ?? { instanceId: prompt.instanceId, driver: prompt.driver },
                );
                return h.div
                  .key(key)
                  .class("flex items-center gap-3 px-3.5 py-3")
                  .children(
                    h.span
                      .class("relative inline-flex size-5 shrink-0 items-center justify-center")
                      .children(
                        ProviderIcon(h, { driver: prompt.driver, displayName: label, size: 16 }),
                        snapshot?.accentColor
                          ? h.span
                              .attr("aria-hidden", "true")
                              .attr("style", `background:${snapshot.accentColor}`)
                              .class(
                                "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card",
                              )
                          : null,
                      ),
                    h.div
                      .class("flex min-w-0 flex-1 flex-col gap-0.5")
                      .children(
                        h.span.class("text-sm font-medium").children(label),
                        h.span
                          .class("text-xs text-muted-foreground")
                          .children(usageAccessReadsLabel(prompt.driver, m)),
                      ),
                    Switch(h, {
                      label,
                      checked: !options.declined.includes(key),
                      disabled: options.saving,
                      onCheckedChange: (checked) => options.onToggle(key, checked),
                    }),
                  );
              }),
            ),
        );
    }),
  );
};

const Actions = <M>(h: Html.H<M>, options: UsageAccessOptions<M>) => {
  const noneSelected = options.prompts.every((prompt) =>
    options.declined.includes(usageAccessPromptKey(prompt)),
  );
  return [
    Button(h, {
      variant: "outline",
      disabled: options.saving,
      onPress: options.onAnswer(false),
    }).children(options.m(msg("Don't allow"))),
    Button(h, {
      disabled: options.saving || noneSelected,
      onPress: options.onAnswer(true),
    }).children(options.m(msg("Allow"))),
  ];
};

const TITLE = msg("Show agent usage?");
const INTRO = msg("T3 Code reads these from each agent, system-wide. Pick which agents to allow.");

/** The Usage page's own content until every listed agent has an answer. */
export const UsageAccessQuestion = <M>(h: Html.H<M>, options: UsageAccessOptions<M>) =>
  h.section
    .attr("aria-labelledby", "usage-access-title")
    .class("mx-auto flex min-h-[min(34rem,70vh)] w-full max-w-sm flex-col justify-center gap-5")
    .children(
      h.div
        .class("flex flex-col gap-1")
        .children(
          h.h2
            .attr("id", "usage-access-title")
            .class("text-xl leading-snug font-semibold")
            .children(options.m(TITLE)),
          h.p.class("text-sm text-muted-foreground").children(options.m(INTRO)),
        ),
      Rows(h, options),
      h.div.class("flex justify-end gap-2").children(Actions(h, options)),
    );

/** Asks from outside the Usage page. Closing without an answer asks again next time. */
export const UsageAccessDialog = <M>(
  h: Html.H<M>,
  options: UsageAccessOptions<M> & { readonly onClose: () => M },
) =>
  Dialog.Root(h, {
    key: "usage-access",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: options.onClose }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: options.m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(options.m(TITLE)),
            Dialog.Description(h, dialog).children(options.m(INTRO)),
          ),
          Dialog.Panel(h).children(Rows(h, options)),
          Dialog.Footer(h).children(Actions(h, options)),
        ],
      }),
  });
