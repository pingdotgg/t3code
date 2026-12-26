import type * as Html from "effect/ui/html/Html";
import { MULTIPLE_ACCOUNTS_FAQ_URL } from "@t3tools/client-runtime/new-provider";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { Check, ChevronDown, ChevronRight, Info } from "lucide";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  Alert,
  AnimatedHeight,
  AlertDescription,
  AlertLayout,
  Badge,
  Button,
  Collapsible,
  Dialog,
  Input,
  LinkButton,
  LucideIcon,
  Settings,
  RadioGroup,
} from "../../ui/index.ts";
import {
  settingsAgentsErrorText,
  type SettingsAgentsError,
} from "../../services/SettingsAgentsApi.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import { AccountRow, InstallRow, MachineRow } from "./AgentsProviderEditor.ts";
import { CodexSetup, codexProviderFacts } from "./AgentsCodexSetup.ts";
import {
  ACP_REGISTRY_DRIVER,
  ADD_STEPS,
  AcpManualStep,
  AcpRegistryStep,
  AddAccentColorPicker,
  AddConfigFields,
  addStepSummaries,
  addWizardSteps,
  savesBeforeLastStep,
} from "./AgentsProviderAddSteps.ts";
import {
  addDialogInstanceId,
  buildProviderRows,
  addDialogInstanceIdError,
  driverAllowed,
  managedLocks,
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

export { ACP_REGISTRY_DRIVER, ADD_STEPS };
export const WIZARD_DRIVERS = ADDABLE_DRIVERS.filter(
  (definition) => definition.driverKind !== ACP_REGISTRY_DRIVER,
);
const MULTIPLE_ACCOUNT_DRIVERS: Record<string, string> = { codex: "Codex", claudeAgent: "Claude" };

export const driverLabelOf = (driver: string) =>
  ADDABLE_DRIVERS.find((definition) => definition.driverKind === driver)?.label ?? driver;

export const addInstanceIdOf = (model: ProvidersSettingsModel, environment: AgentsEnvironment) => {
  if (model.addInstanceId !== null) return model.addInstanceId;
  return addDialogInstanceId(model.addDriver, model.addLabel, environment);
};

// apps/web's ProviderOptionGrid: a radio card per driver. The kit RadioGroup owns the checked
// state's ARIA, roving focus and arrow keys.
const ProviderOptionGrid = (
  h: H,
  options: typeof WIZARD_DRIVERS,
  value: string,
  label: { readonly labelledBy?: string; readonly label?: string },
  disabled: boolean,
) =>
  RadioGroup.Root(h, {
    key: label.labelledBy ?? label.label ?? "provider-option-grid",
    props: {
      value: options.some((option) => option.driverKind === value) ? value : null,
      items: options.map((option) => ({ value: option.driverKind })),
      disabled,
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

// apps/web's WizardSteps: each step jumps there, unless a check on the way stops it.
const WizardSteps = (
  h: H,
  m: M,
  options: {
    readonly steps: ReadonlyArray<string>;
    readonly step: number;
    readonly summaries: ReadonlyArray<string | null>;
    readonly disabled: boolean;
  },
) =>
  h.ol
    .attr("role", "list")
    .attr("aria-label", m(msg("Setup progress")))
    .class(
      "grid auto-cols-fr grid-flow-col gap-1 rounded-xl bg-background p-1 ring-1 ring-black/5 dark:bg-white/4 dark:ring-white/5",
    )
    .children(
      options.steps.map((label, index) => {
        const current = index === options.step;
        const summary = index < options.step ? options.summaries[index] : null;
        return h.li
          .key(label)
          .class("min-w-0")
          .children(
            h.button
              .attr("type", "button")
              .attr("aria-current", current ? "step" : undefined)
              .attr(
                "aria-label",
                summary
                  ? m(msg`${{ step: label }}, step ${{ number: index + 1 }}, ${{ summary }}`)
                  : m(msg`${{ step: label }}, step ${{ number: index + 1 }}`),
              )
              .disabled(options.disabled)
              .class(
                "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent max-sm:justify-center max-sm:px-2",
                current
                  ? "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5 forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]! forced-colors:[&_*]:bg-transparent!"
                  : "",
              )
              .on("click", () => Msg.ChangedAddStep({ step: index }))
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "grid size-5 shrink-0 place-items-center rounded-full text-sm font-medium ring-1",
                    index < options.step
                      ? "bg-primary text-primary-foreground ring-primary"
                      : current
                        ? "bg-primary/10 text-primary ring-primary/30"
                        : "bg-card text-muted-foreground ring-black/10 dark:bg-white/5 dark:ring-white/10",
                  )
                  .children(
                    index < options.step ? LucideIcon(h, Check, { size: 16 }) : String(index + 1),
                  ),
                h.span
                  .class(
                    "min-w-0 truncate text-sm font-medium max-sm:hidden",
                    current ? "text-foreground" : "text-muted-foreground",
                  )
                  .children(label),
              ),
          );
      }),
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
  canManage: boolean,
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
                  // apps/web's AddManagedCodexAccountDialog: the new account's ManagedCodexSetup,
                  // which installs the runtime and starts its ChatGPT sign-in unasked.
                  row?.live
                    ? CodexSetup(h, {
                        key: `codex-setup:${row.instanceId}`,
                        props: {
                          environmentId: environment.environmentId,
                          instanceId: row.instanceId,
                          provider: codexProviderFacts(row),
                          enabled: true,
                          readOnly: !canManage,
                          autoStart: true,
                          allowExistingCli: false,
                          headerOffersUpdate: false,
                        },
                        onEmit: (event) =>
                          event._tag === "CancelledSignIn" ? Msg.PressedCancelAdd() : undefined,
                      })
                    : Settings.Row(h, {
                        title: m(msg("ChatGPT account")),
                        description: m(msg("Preparing sign-in.")),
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
                      disabled: model.chatGptCreating,
                    })
                      .attr("type", "text")
                      .attr("aria-label", m(msg("Account name")))
                      .attr("dir", "auto")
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
                    disabled: model.chatGptCreating || name.trim().length === 0 || !canManage,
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

/** apps/web's ProviderWizardAuthenticationStep: the new registry instance's sign-in. */
const SignInStep = (
  h: H,
  m: M,
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment,
  instanceId: string,
) => {
  const row = buildProviderRows(environment).find((entry) => entry.instanceId === instanceId);
  const state = row === undefined ? undefined : model.auth[row.instanceId];
  const active =
    state !== undefined &&
    (state.phase === "starting" || state.phase === "waiting" || state.phase === "verifying");
  const signedIn =
    row?.live?.authStatus === "authenticated" ||
    (row?.live?.authStatus === "unknown" && state?.phase === "succeeded");
  const discovering = !signedIn && state?.methods === undefined && state?.message == null;
  const canAuthenticate = (state?.methods?.length ?? 0) > 0;
  return [
    h.div
      .attr("data-slot", "dialog-panel")
      .class(`${PANEL_CLASS} min-h-72`)
      .children(
        AnimatedHeight.Root(h, {
          children: [
            // apps/web's ProviderSetupSection: installs the provider's CLI first when it is missing.
            ...(row?.live?.canInstall === true
              ? [
                  MachineRow(h, m, row, environment.environmentLabel, false),
                  InstallRow(h, m, row, model),
                ]
              : []),
            row?.live && (canAuthenticate || signedIn)
              ? AccountRow(h, m, row, model, environment.environmentLabel)
              : Settings.Row(h, {
                  title: m(msg("Account")),
                  description: discovering
                    ? m(msg("Discovering sign-in methods…"))
                    : (state?.message ??
                      m(
                        msg(
                          "No in-app sign-in advertised. Follow the provider's docs to finish setup.",
                        ),
                      )),
                  control: discovering
                    ? Button(h, { variant: "outline", size: "sm", disabled: true }).children(
                        m(msg("Sign in")),
                      )
                    : row?.live?.documentationUrl
                      ? LinkButton(h, {
                          href: row.live.documentationUrl,
                          variant: "outline",
                          size: "sm",
                        }).children(m(msg("Open docs")))
                      : undefined,
                }),
          ],
        }),
      ),
    Dialog.Footer(h, { variant: "bare" }).children(
      Button(h, {
        size: "sm",
        variant: signedIn ? "default" : "outline",
        disabled: active,
        onPress: Msg.PressedCancelAdd(),
      }).children(signedIn ? m(msg("Done")) : m(msg("Skip for now"))),
    ),
  ];
};

// apps/web's WizardPanel: a tinted band between header and footer, and the only part that scrolls.
/** apps/web's CodexAccountChoice: the Codex CLI, or T3 Code's own copy signed in to ChatGPT. */
const CodexAccountChoice = (
  h: H,
  m: M,
  value: "cli" | "chatgpt",
  environment: AgentsEnvironment,
) => {
  const options = [
    {
      value: "cli",
      title: m(msg("Codex CLI")),
      description: m(
        msg`Uses the Codex CLI on ${{ environment: environment.environmentLabel }} and its sign-in.`,
      ),
    },
    {
      value: "chatgpt",
      title: m(msg("ChatGPT account")),
      description: m(
        msg("T3 Code installs its own copy of Codex and signs it in with your browser."),
      ),
    },
  ] as const;
  return RadioGroup.Root(h, {
    key: "add-codex-account",
    props: { value, items: options.map((option) => ({ value: option.value })) },
    onEmit: ({ value: next }) =>
      Msg.ChangedAddCodexAccount({ value: next === "chatgpt" ? "chatgpt" : "cli" }),
    view: (radios) =>
      radios
        .root(h.div.class("grid grid-cols-1 gap-2 sm:grid-cols-2"))
        .attr("aria-label", m(msg("How to run Codex")))
        .children(
          options.map((option) =>
            radios
              .radio({
                element: h.button.class(
                  "flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-left",
                  value === option.value
                    ? "border-primary bg-primary/8"
                    : "border-border/60 bg-card/40",
                ),
                value: option.value,
              })
              .key(option.value)
              .children(
                h.span
                  .class("min-w-0")
                  .children(
                    h.span
                      .class("block text-sm font-medium text-foreground")
                      .children(option.title),
                    h.span
                      .class("mt-0.5 block text-xs text-muted-foreground")
                      .children(option.description),
                  ),
              ),
          ),
        ),
  });
};

const PANEL_CLASS =
  "min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto bg-background/80 px-6 py-5 ring-1 ring-black/5 dark:bg-white/2 dark:ring-white/5";

/** apps/web: Enter in an Identity field moves on, or adds a registry agent. */
const identityKeydown =
  (model: ProvidersSettingsModel) =>
  (event: {
    readonly key: string;
    readonly composing: boolean;
    readonly repeat: boolean;
    readonly alt: boolean;
    readonly ctrl: boolean;
    readonly meta: boolean;
    readonly shift: boolean;
  }) =>
    event.key !== "Enter" ||
    event.composing ||
    event.repeat ||
    event.alt ||
    event.ctrl ||
    event.meta ||
    event.shift
      ? undefined
      : model.addDriver === ACP_REGISTRY_DRIVER
        ? Msg.PressedCreateProvider()
        : Msg.ChangedAddStep({ step: model.addStep + 1 });

/** apps/web's selected-agent heading above the registry flow's Identity step. */
const SelectedAgent = (h: H, m: M, agent: AgentsAcpAgent) => {
  const link = (href: string, label: string, text: string) =>
    h.a
      .attr("href", href)
      .attr("target", "_blank")
      .attr("rel", "noreferrer")
      .attr("aria-label", label)
      .class("text-muted-foreground hover:text-foreground")
      .children(text);
  return h.div
    .class("mb-4 flex items-start justify-between gap-3 border-b border-border/70 pb-3")
    .children(
      h.div
        .class("min-w-0")
        .children(
          h.p
            .attr("dir", "auto")
            .class("truncate text-sm font-medium text-foreground")
            .children(agent.name),
          h.p
            .class("mt-0.5 text-xs text-muted-foreground")
            .children(`v${agent.version} · ${agent.distribution}`),
        ),
      h.div
        .class("flex shrink-0 gap-2 text-2xs")
        .children(
          agent.website
            ? link(
                agent.website,
                m(msg`Open documentation for ${{ name: agent.name }} (${{ id: agent.id }})`),
                m(msg("Docs")),
              )
            : null,
          agent.repository
            ? link(
                agent.repository,
                m(msg`Open source for ${{ name: agent.name }} (${{ id: agent.id }})`),
                m(msg({ context: "link to source code" })`Source`),
              )
            : null,
        ),
    );
};

export const AddProviderDialog = (
  h: H,
  m: M,
  model: ProvidersSettingsModel,
  environment: AgentsEnvironment,
  settings: AgentsProviderSettings | null,
  acpResults: AsyncResult.AsyncResult<ReadonlyArray<AgentsAcpAgent>, SettingsAgentsError>,
) => {
  const policy = settings?.managedPolicy ?? null;
  // apps/web's AuthProvidersManageScope check; unknown until the settings load.
  const canManage = settings?.canManageProviders ?? false;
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
      canManage,
    );
  }
  const isAcp = model.addDriver === ACP_REGISTRY_DRIVER;
  const preparing = model.acpPreparing !== null;
  const created = model.addCreatedInstanceId;
  const chatGptLocked = managedLocks(policy, "codex")?.configKeys.has("setupMode") === true;
  const driverLabel = definition?.label ?? model.addDriver;
  const identityKeys = identityKeydown(model);
  // A policy that owns Codex's launch settings also rules out ChatGPT's own runtime.
  const choosesCodexAccount = model.addDriver === "codex" && !chatGptLocked;
  const usesChatGpt = choosesCodexAccount && model.addCodexAccount === "chatgpt";
  const body =
    created !== null
      ? SignInStep(h, m, model, environment, created)
      : [
          h.div
            .attr("data-slot", "dialog-panel")
            .class(PANEL_CLASS, isAcp && step === 1 ? "min-h-72" : "")
            .children(
              AnimatedHeight.Root(h, {
                children:
                  step === 0
                    ? [
                        h.div.class("grid gap-2").children(
                          h.div
                            .attr("id", "add-instance-driver-label")
                            .class("text-sm font-medium text-foreground")
                            .children(m(msg({ context: "wizard step" })`Provider`)),
                          ProviderOptionGrid(
                            h,
                            featured,
                            model.addDriver,
                            { labelledBy: "add-instance-driver-label" },
                            preparing,
                          ),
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
                                      ? ProviderOptionGrid(
                                          h,
                                          more,
                                          model.addDriver,
                                          { label: m(msg("More providers")) },
                                          preparing,
                                        )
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
                                              h.span.children(
                                                m(msg("Or choose from ACP Registry")),
                                              ),
                                              h.div
                                                .attr("aria-hidden", "true")
                                                .class("flex-1 border-t border-border/70"),
                                            ),
                                          isAcp && model.addAcpMode !== null
                                            ? AcpManualStep(
                                                h,
                                                m,
                                                model,
                                                environment,
                                                definition,
                                                policy,
                                              )
                                            : AcpRegistryStep(h, m, model, environment, {
                                                canManage,
                                                agents: AsyncResult.isSuccess(acpResults)
                                                  ? acpResults.value
                                                  : null,
                                                refreshing: acpResults.waiting,
                                                error: Option.match(AsyncResult.error(acpResults), {
                                                  onNone: () => null,
                                                  onSome: settingsAgentsErrorText,
                                                }),
                                              }),
                                        ]
                                      : null,
                                  ) ?? null,
                                ),
                            })
                          : null,
                      ]
                    : [
                        isAcp && model.addAcpMode === null && model.addAcpAgent !== null
                          ? SelectedAgent(h, m, model.addAcpAgent)
                          : null,
                        choosesCodexAccount
                          ? CodexAccountChoice(h, m, model.addCodexAccount, environment)
                          : null,
                        MultipleAccountsNote(h, m, model.addDriver, environment),
                        usesChatGpt
                          ? null
                          : h.div.class("grid gap-2").children(
                              h.div.children(
                                Settings.Row(h, {
                                  title: m(msg({ context: "noun, display name" })`Name`),
                                  control: Input(h, {
                                    value: model.addLabel,
                                    onUpdate: (value) => Msg.ChangedAddLabel({ value }),
                                    size: "sm",
                                    width: inputWidth,
                                  })
                                    .attr("type", "text")
                                    .attr(
                                      "aria-label",
                                      m(msg({ context: "noun, display name" })`Name`),
                                    )
                                    .attr("placeholder", m(msg("e.g. Work")))
                                    .attr("dir", "auto")
                                    .on("keydown", identityKeys, { preventDefault: true }),
                                }),
                                Settings.Row(h, {
                                  title: m(msg("Accent color")),
                                  description: m(msg("Optional marker shown in the picker.")),
                                  controls: [
                                    AddAccentColorPicker(
                                      h,
                                      model.addLabel || driverLabel,
                                      model.addAccentColor,
                                    ),
                                  ],
                                }),
                              ),
                              Collapsible.Root(h, {
                                key: "add-advanced",
                                props: { open: model.addAdvancedOpen },
                                onEmit: Collapsible.events(h, {
                                  onToggle: () => Msg.ToggledAddAdvanced(),
                                }),
                                view: (fold) =>
                                  fold.root(h.div.attr("data-advanced", "")).children(
                                    Button(h, {
                                      variant: "ghost",
                                      size: "sm",
                                      element: fold.trigger(h.button),
                                    })
                                      .class("w-fit")
                                      .children(
                                        h.span
                                          .attr("aria-hidden", "true")
                                          .class(
                                            "inline-flex transition-transform",
                                            model.addAdvancedOpen ? "rotate-90" : "",
                                          )
                                          .children(LucideIcon(h, ChevronRight)),
                                        m(
                                          msg({
                                            context: "section of optional provider settings",
                                          })`Advanced`,
                                        ),
                                      ),
                                    fold.panel(h.div.class("mt-2"))?.children(
                                      Settings.Row(h, {
                                        title: m(msg("Instance ID")),
                                        description: m(
                                          msg(
                                            "How settings files refer to this provider. It can't be changed later.",
                                          ),
                                        ),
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
                                          .attr("dir", "ltr")
                                          .attr("aria-label", m(msg("Instance ID")))
                                          .attr("placeholder", `${model.addDriver}_work`)
                                          .on("keydown", identityKeys, { preventDefault: true }),
                                      }),
                                      isAcp
                                        ? null
                                        : AddConfigFields(
                                            h,
                                            m,
                                            definition,
                                            model.addConfig,
                                            policy,
                                            model.addAttempted,
                                            environment,
                                          ),
                                    ) ?? null,
                                  ),
                              }),
                            ),
                      ],
              }),
            ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: step === 0 ? "ghost-muted" : "outline",
              size: "sm",
              disabled: model.addSaving || preparing,
              onPress: step === 0 ? Msg.PressedCancelAdd() : Msg.ChangedAddStep({ step: step - 1 }),
            }).children(step === 0 ? m(msg("Cancel")) : m(msg("Back"))),
            step === 0
              ? Button(h, {
                  size: "sm",
                  disabled: preparing,
                  onPress: Msg.ChangedAddStep({ step: 1 }),
                }).children(m(msg("Next")))
              : usesChatGpt
                ? Button(h, {
                    size: "sm",
                    disabled: !canManage,
                    onPress: Msg.PressedContinueWithChatGpt(),
                  }).children(m(msg("Continue")))
                : Button(h, {
                    size: "sm",
                    disabled: model.addSaving || !canManage,
                    onPress: Msg.PressedCreateProvider(),
                  }).children(
                    model.addSaving
                      ? m(msg("Adding…"))
                      : savesBeforeLastStep(model)
                        ? m(msg("Continue to sign-in"))
                        : m(msg("Add provider")),
                  ),
          ),
        ];
  return Dialog.Root(h, {
    key: "add-provider",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => Msg.PressedCancelAdd() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "3xl",
        resolve: m,
        children: [
          h.div.class("flex min-h-0 flex-col overflow-x-clip").children(
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(m(msg("Add provider"))),
              Dialog.Description(h, dialog).children(
                m(
                  msg`Add an account or configure a provider on ${{ environment: environment.environmentLabel }}.`,
                ),
              ),
              WizardSteps(h, m, {
                steps: addWizardSteps(model).map((label) => m(label)),
                step,
                summaries: addStepSummaries(model, driverLabel, m),
                disabled:
                  model.addSaving || preparing || (savesBeforeLastStep(model) && created !== null),
              }),
            ),
            body,
          ),
        ],
      }),
  });
};
