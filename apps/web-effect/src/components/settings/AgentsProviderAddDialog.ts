import type { Html } from "effect/ui/html";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { Check, ChevronDown, Info } from "lucide";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  Alert,
  AlertDescription,
  AlertLayout,
  Badge,
  Button,
  Collapsible,
  Dialog,
  Input,
  LucideIcon,
  Settings,
  RadioGroup,
} from "../../ui/index.ts";
import type * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import { AccountRow } from "./AgentsProviderEditor.ts";
import {
  AcpManualStep,
  AcpRegistryStep,
  AddAccentColorPicker,
  AddConfigFields,
} from "./AgentsProviderAddSteps.ts";
import {
  addDialogInstanceId,
  buildProviderRows,
  addDialogInstanceIdError,
  driverAllowed,
  managedLocks,
  runtimeFields,
} from "./AgentsProviderLogic.ts";
import type {
  AgentsAcpAgent,
  AgentsProviderSettings,
} from "../../domain/settings/AgentsProvidersModel.ts";
import {
  ProvidersSettingsMessage,
  type ProvidersSettingsMessage as ProvidersMessage,
  type ProvidersSettingsModel,
} from "./AgentsProvidersState.ts";

// apps/web's AddProviderInstanceDialog: the provider, identity and config wizard.

type H = Html.H<ProvidersMessage>;
const Msg = ProvidersSettingsMessage;

export const ADDABLE_DRIVERS = providerClients.definitions;

export const ACP_REGISTRY_DRIVER = "acpRegistry";
export const WIZARD_DRIVERS = ADDABLE_DRIVERS.filter(
  (definition) => definition.driverKind !== ACP_REGISTRY_DRIVER,
);
export const ADD_STEPS = [
  msg({ context: "wizard step" })`Provider`,
  msg({ context: "wizard step" })`Identity`,
  msg({ context: "wizard step" })`Config`,
];
const MULTIPLE_ACCOUNTS_FAQ_URL =
  "https://github.com/pingdotgg/t3code/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-provider";
const MULTIPLE_ACCOUNT_DRIVERS: Record<string, string> = { codex: "Codex", claudeAgent: "Claude" };

export const driverLabelOf = (driver: string) =>
  ADDABLE_DRIVERS.find((definition) => definition.driverKind === driver)?.label ?? driver;

export const addInstanceIdOf = (model: ProvidersSettingsModel, environment: AgentsEnvironment) => {
  if (model.addInstanceId !== null) return model.addInstanceId;
  const label = model.addLabel;
  // apps/web: a nameless ACP instance is `acpRegistry_custom`, not the bare driver id.
  return model.addDriver === ACP_REGISTRY_DRIVER &&
    (!label.trim() || label === driverLabelOf(model.addDriver))
    ? addDialogInstanceId(model.addDriver, "custom", "", environment)
    : addDialogInstanceId(model.addDriver, label, driverLabelOf(model.addDriver), environment);
};

// apps/web's ProviderOptionGrid: a radio card per driver. The kit RadioGroup owns the checked
// state's ARIA, roving focus and arrow keys.
const ProviderOptionGrid = (
  h: H,
  options: typeof WIZARD_DRIVERS,
  value: string,
  label: { readonly labelledBy?: string; readonly label?: string },
) =>
  RadioGroup.Root(h, {
    key: label.labelledBy ?? label.label ?? "provider-option-grid",
    props: {
      value: options.some((option) => option.driverKind === value) ? value : null,
      items: options.map((option) => ({ value: option.driverKind })),
    },
    onEmit: ({ value: driver }) => Msg.ChangedAddDriver({ driver }),
    view: (radioGroup) =>
      radioGroup
        .root(h.div.class("grid grid-cols-1 gap-3 sm:grid-cols-2"))
        .attr("aria-labelledby", label.labelledBy)
        .attr("aria-label", label.label)
        .children(
          options.map((option) => {
            const checked = option.driverKind === value;
            return radioGroup
              .radio({
                element: h.button
                  .key(option.driverKind)
                  .class(
                    "relative flex cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary data-checked:hover:bg-primary/8 dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary dark:data-checked:hover:bg-primary/15",
                  ),
                value: option.driverKind,
              })
              .children(
                ProviderIcon(h, { driver: option.driverKind, displayName: option.label, size: 16 }),
                h.span
                  .class("min-w-0 flex-1 truncate text-sm font-medium text-foreground")
                  .children(option.label),
                checked
                  ? h.span
                      .attr("aria-hidden", "true")
                      .class(
                        "grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground",
                      )
                      .children(LucideIcon(h, Check, { size: 14 }))
                  : null,
                option.badgeLabel
                  ? Badge(h, { variant: "warning", size: "sm" }).children(option.badgeLabel)
                  : null,
              );
          }),
        ),
  });

const MultipleAccountsNote = (h: H, m: M, driver: string, environment: AgentsEnvironment) => {
  const providerName = MULTIPLE_ACCOUNT_DRIVERS[driver];
  const signedIn =
    providerName !== undefined &&
    environment.providers.some(
      (provider) => provider.driver === driver && provider.authStatus === "authenticated",
    );
  return signedIn
    ? Alert(h, { variant: "info", size: "lg" })
        .attr("role", "note")
        .children(
          AlertLayout(h, {
            icon: LucideIcon(h, Info),
            content: [
              AlertDescription(h).children(
                h.p.children(
                  m(
                    msg`We do not recommend managing multiple ${{ providerName }} accounts in T3 Code.`,
                  ),
                  " ",
                  h.a
                    .attr("href", MULTIPLE_ACCOUNTS_FAQ_URL)
                    .attr("target", "_blank")
                    .attr("rel", "noreferrer")
                    .class("underline underline-offset-2 hover:text-foreground")
                    .children(m(msg("More info"))),
                ),
              ),
            ],
          }),
        )
    : null;
};

const WizardSteps = (h: H, m: M, step: number) =>
  h.ol
    .attr("role", "list")
    .attr("aria-label", m(msg("Setup progress")))
    .class(
      "grid auto-cols-fr grid-flow-col gap-1 rounded-xl bg-background p-1 ring-1 ring-black/5 dark:bg-white/4 dark:ring-white/5",
    )
    .children(
      ADD_STEPS.map((label, index) =>
        h.li
          .key(String(index))
          .class("min-w-0")
          .children(
            h.button
              .attr("type", "button")
              .attr("aria-current", index === step ? "step" : undefined)
              .attr("aria-label", m(msg`${{ step: m(label) }}, step ${{ number: index + 1 }}`))
              .class(
                "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-sm:justify-center max-sm:px-2",
                index === step
                  ? "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5"
                  : "",
              )
              .on("click", () => Msg.ChangedAddStep({ step: index }))
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "grid size-5 shrink-0 place-items-center rounded-full text-sm font-medium ring-1",
                    index < step
                      ? "bg-primary text-primary-foreground ring-primary"
                      : index === step
                        ? "bg-primary/10 text-primary ring-primary/30"
                        : "bg-card text-muted-foreground ring-black/10 dark:bg-white/5 dark:ring-white/10",
                  )
                  .children(index < step ? LucideIcon(h, Check, { size: 16 }) : String(index + 1)),
                h.span
                  .class(
                    "min-w-0 truncate text-sm font-medium max-sm:hidden",
                    index === step ? "text-foreground" : "text-muted-foreground",
                  )
                  .children(m(label)),
              ),
          ),
      ),
    );

export const chatGptAccountLabel = (name: string) => `ChatGPT - ${name.trim()}`;

/** apps/web's AddCodexAccountDialog: names a managed Codex instance for one ChatGPT account. */
const ChatGptAccountDialog = (
  h: H,
  m: M,
  name: string,
  environment: AgentsEnvironment,
  model: ProvidersSettingsModel,
  inputWidth: string,
) => {
  const row =
    model.chatGptInstanceId === null
      ? undefined
      : buildProviderRows(environment).find(
          (entry) => entry.instanceId === model.chatGptInstanceId,
        );
  // Closes once the new account connects, as apps/web's dialog does.
  const connected = row?.live?.authStatus === "authenticated";
  return Dialog.Root(h, {
    key: "add-chatgpt-account",
    props: { open: !connected },
    onEmit: Dialog.events(h, { onClose: () => Msg.PressedCancelAdd() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "3xl",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              model.chatGptInstanceId === null
                ? m(msg("Add ChatGPT account"))
                : chatGptAccountLabel(name),
            ),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Each account has its own Codex instance and sign-in. Choose the other account on the sign-in page.",
                ),
              ),
            ),
          ),
          model.chatGptInstanceId !== null
            ? h.div
                .attr("data-slot", "dialog-panel")
                .class(
                  "min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto bg-background/80 px-6 py-5 ring-1 ring-black/5 dark:bg-white/2 dark:ring-white/5",
                )
                .children(
                  row?.live
                    ? AccountRow(h, m, row, model, environment.environmentLabel)
                    : Settings.Row(h, {
                        title: m(msg("Codex runtime")),
                        description: m(msg("Preparing managed setup.")),
                      }),
                )
            : h.form
                .attr("id", "add-codex-account")
                .attr("data-slot", "dialog-panel")
                .class(
                  "grid min-h-0 min-w-0 flex-1 gap-3 overflow-y-auto bg-background/80 px-6 py-5 ring-1 ring-black/5 dark:bg-white/2 dark:ring-white/5",
                )
                .on("submit", () => Msg.RequestedCreateChatGptAccount())
                .children(
                  Settings.Row(h, {
                    title: m(msg("Account name")),
                    description: m(msg("Shown in the provider list and model picker.")),
                    control: Input(h, {
                      value: name,
                      onUpdate: (value) => Msg.ChangedChatGptAccountName({ value }),
                      size: "sm",
                      width: inputWidth,
                    })
                      .attr("type", "text")
                      .attr("aria-label", m(msg("Account name")))
                      .attr("placeholder", m(msg("e.g. Personal or Work"))),
                  }),
                  MultipleAccountsNote(h, m, "codex", environment),
                ),
          Dialog.Footer(h, { variant: "bare" }).children(
            model.chatGptInstanceId !== null
              ? Button(h, { variant: "outline", onPress: Msg.PressedCancelAdd() }).children(
                  m(msg("Finish later")),
                )
              : [
                  Button(h, {
                    variant: "outline",
                    disabled: model.chatGptCreating,
                    onPress: Msg.PressedCancelAdd(),
                  }).children(m(msg("Cancel"))),
                  Button(h, {
                    disabled: model.chatGptCreating || name.trim().length === 0,
                    onPress: Msg.RequestedCreateChatGptAccount(),
                  }).children(
                    model.chatGptCreating ? m(msg("Adding account…")) : m(msg("Continue")),
                  ),
                ],
          ),
        ],
      }),
  });
};

export const AddProviderDialog = (
  h: H,
  m: M,
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment,
  settings: AgentsProviderSettings | null,
  acpResults: AsyncResult.AsyncResult<
    ReadonlyArray<AgentsAcpAgent>,
    SettingsAgentsApi.SettingsAgentsError
  >,
) => {
  const policy = settings?.managedPolicy ?? null;
  const allowed = WIZARD_DRIVERS.filter((definition) =>
    driverAllowed(policy, definition.driverKind),
  );
  const featured = allowed.filter((definition) => definition.featured !== false);
  const more = allowed.filter((definition) => definition.featured === false);
  const acpAllowed = driverAllowed(policy, ACP_REGISTRY_DRIVER);
  const step = model.addStep;
  const definition = ADDABLE_DRIVERS.find((option) => option.driverKind === model.addDriver);
  const instanceId = addInstanceIdOf(model, environment);
  const instanceIdError = model.addAttempted
    ? addDialogInstanceIdError(m, instanceId, environment)
    : null;
  const inputWidth = "w-full @min-[32rem]/settings-row:w-56";
  if (model.chatGptAccountName !== null) {
    return ChatGptAccountDialog(
      h,
      m,
      model.chatGptAccountName,
      environment,
      model,
      "w-full @min-[32rem]/settings-row:w-44",
    );
  }
  const isAcp = model.addDriver === ACP_REGISTRY_DRIVER;
  const chatGptLocked = managedLocks(policy, "codex")?.configKeys.has("setupMode") === true;
  return Dialog.Root(h, {
    key: "add-provider",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => Msg.PressedCancelAdd() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "3xl",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Add provider"))),
            Dialog.Description(h, dialog).children(
              m(
                msg`Add an account or configure a provider on ${{ environment: environment.environmentLabel }}.`,
              ),
            ),
            WizardSteps(h, m, step),
          ),
          h.div
            .attr("data-slot", "dialog-panel")
            .class(
              "min-h-0 min-w-0 flex-1 overflow-y-auto bg-background/80 px-6 py-5 ring-1 ring-black/5 dark:bg-white/2 dark:ring-white/5",
            )
            .children(
              step === 0
                ? [
                    h.div.class("grid gap-2").children(
                      h.div
                        .attr("id", "add-instance-driver-label")
                        .class("text-sm font-medium text-foreground")
                        .children(m(msg({ context: "wizard step" })`Provider`)),
                      ProviderOptionGrid(h, featured, model.addDriver, {
                        labelledBy: "add-instance-driver-label",
                      }),
                      MultipleAccountsNote(h, m, model.addDriver, environment),
                    ),
                    more.length > 0 || acpAllowed
                      ? Collapsible.Root(h, {
                          key: "add-show-more",
                          props: { open: model.addShowMore },
                          onEmit: Collapsible.events(h, {
                            onToggle: () => Msg.ToggledAddShowMore(),
                          }),
                          view: (fold) =>
                            fold.root(h.div).children(
                              h.div.class("flex pt-2").children(
                                Button(h, {
                                  variant: "ghost-muted",
                                  size: "xs",
                                  element: fold.trigger(h.button),
                                }).children(
                                  model.addShowMore ? m(msg("Show less")) : m(msg("Show more")),
                                  h.span
                                    .class(
                                      "inline-flex transition-transform",
                                      model.addShowMore ? "rotate-180" : "",
                                    )
                                    .children(LucideIcon(h, ChevronDown)),
                                ),
                              ),
                              fold.panel(h.div.class("space-y-4 pt-4"))?.children(
                                more.length > 0
                                  ? ProviderOptionGrid(h, more, model.addDriver, {
                                      label: m(msg("More providers")),
                                    })
                                  : null,
                                acpAllowed
                                  ? [
                                      h.div
                                        .class(
                                          "flex items-center gap-3 text-xs text-muted-foreground",
                                        )
                                        .children(
                                          h.div
                                            .attr("aria-hidden", "true")
                                            .class("flex-1 border-t border-border/70"),
                                          h.span.children(m(msg("Or choose from ACP Registry"))),
                                          h.div
                                            .attr("aria-hidden", "true")
                                            .class("flex-1 border-t border-border/70"),
                                        ),
                                      model.addAcpMode !== null
                                        ? AcpManualStep(
                                            h,
                                            m,
                                            model,
                                            environment,
                                            definition,
                                            policy,
                                          )
                                        : AcpRegistryStep(
                                            h,
                                            m,
                                            model,
                                            environment,
                                            AsyncResult.isSuccess(acpResults)
                                              ? acpResults.value
                                              : null,
                                            AsyncResult.isFailure(acpResults),
                                          ),
                                    ]
                                  : null,
                              ) ?? null,
                            ),
                        })
                      : null,
                  ]
                : step === 1
                  ? h.div.children(
                      Settings.Row(h, {
                        title: m(msg({ context: "noun, display name" })`Label`),
                        description: m(msg("Shown in the provider list.")),
                        control: Input(h, {
                          value: model.addLabel,
                          onUpdate: (value) => Msg.ChangedAddLabel({ value }),
                          size: "sm",
                          width: inputWidth,
                        })
                          .attr("type", "text")
                          .attr("aria-label", m(msg({ context: "noun, display name" })`Label`))
                          .attr("placeholder", m(msg("e.g. Work"))),
                      }),
                      Settings.Row(h, {
                        title: m(msg("Instance ID")),
                        description: m(msg("Letters, digits, '-', or '_'.")),
                        status:
                          instanceIdError === null
                            ? undefined
                            : h.span
                                .attr("role", "alert")
                                .class("text-destructive")
                                .children(instanceIdError),
                        control: Input(h, {
                          value: instanceId,
                          onUpdate: (value) => Msg.ChangedAddInstanceId({ value }),
                          size: "sm",
                          width: inputWidth,
                          invalid: instanceIdError !== null,
                        })
                          .attr("type", "text")
                          .attr("aria-label", m(msg("Instance ID")))
                          .attr("placeholder", `${model.addDriver}_work`),
                      }),
                      Settings.Row(h, {
                        title: m(msg("Accent color")),
                        description: m(msg("Optional marker shown in the picker.")),
                        control: AddAccentColorPicker(h, m, model.addAccentColor),
                      }),
                    )
                  : runtimeFields(definition, model.addConfig, m).length > 0
                    ? h.div.children(
                        AddConfigFields(
                          h,
                          m,
                          definition,
                          model.addConfig,
                          policy,
                          model.addAttempted,
                        ),
                      )
                    : h.p
                        .class("text-sm text-muted-foreground")
                        .children(
                          m(
                            msg(
                              "This driver has no required configuration. You can add the instance now.",
                            ),
                          ),
                        ),
            ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: step === 0 ? "ghost-muted" : "outline",
              size: "sm",
              onPress: step === 0 ? Msg.PressedCancelAdd() : Msg.ChangedAddStep({ step: step - 1 }),
            }).children(step === 0 ? m(msg("Cancel")) : m(msg("Back"))),
            step === 0 && model.addDriver === "codex"
              ? [
                  Button(h, {
                    variant: "outline",
                    size: "sm",
                    onPress: Msg.ChangedAddStep({ step: 1 }),
                  }).children(m(msg("Configure manually"))),
                  chatGptLocked
                    ? null
                    : Button(h, { size: "sm", onPress: Msg.PressedContinueWithChatGpt() }).children(
                        ProviderIcon(h, { driver: "codex", displayName: "ChatGPT", size: 16 }),
                        m(msg("Continue with ChatGPT")),
                      ),
                ]
              : step < (isAcp ? 1 : 2)
                ? Button(h, {
                    size: "sm",
                    onPress: Msg.ChangedAddStep({ step: step + 1 }),
                  }).children(m(msg("Next")))
                : Button(h, { size: "sm", onPress: Msg.PressedCreateProvider() }).children(
                    m(msg("Add instance")),
                  ),
          ),
        ],
      }),
  });
};
