import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { sourceControlInstallHintText } from "@t3tools/client-runtime/contract-labels";
import { isSourceControlProviderOffered } from "@t3tools/client-runtime/operations/projects";
import {
  sourceControlClients,
  type SourceControlDefinition,
} from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  SourceControlCloneProtocol,
  SourceControlDiscoveryResult,
  SourceControlProviderKind,
  SourceControlPublishHostResult,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryVisibility,
  type SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts/sourceControl";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Check, ChevronDown, Globe, Lock } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { failureReason } from "../../lib/failureReason.ts";
import { environmentRouter } from "../../queries/environment.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import {
  Button,
  Dialog,
  Input,
  LinkButton,
  LucideIcon,
  RadioGroup,
  Spinner,
  ToggleGroup,
  Tooltip,
} from "../../ui/index.ts";
import { OpenExternal } from "../pullRequest/listShared.ts";
import { SourceControlIconImage } from "../settings/AgentsSourceControlIcons.ts";

class SourceControlDiscoveryError extends Schema.TaggedError<SourceControlDiscoveryError>()(
  "SourceControlDiscoveryError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return failureReason(this.cause);
  }
}

/** The hosts the server can reach and who is signed in to each, as Settings → Source control scans them. */
export class GetSourceControlDiscovery extends Query.Service<GetSourceControlDiscovery>()(
  "thread/GetSourceControlDiscovery",
  {
    args: { environmentId: EnvironmentId },
    success: SourceControlDiscoveryResult,
    error: SourceControlDiscoveryError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Rpc.T3Rpc>();
      return ({ environmentId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(T3Rpc.T3Rpc, (rpc) => rpc.client).pipe(
            Effect.flatMap((client) => client[WS_METHODS.serverDiscoverSourceControl]({})),
            Effect.mapError((cause) => new SourceControlDiscoveryError({ cause })),
          ),
        );
    }),
  );
}

class PublishHostError extends Schema.TaggedError<PublishHostError>()("PublishHostError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return failureReason(this.cause);
  }
}

/** apps/web's checkout publish host, for a host whose definition leaves it to the checkout. */
export class GetPublishHost extends Query.Service<GetPublishHost>()("thread/GetPublishHost", {
  args: {
    environmentId: EnvironmentId,
    cwd: Schema.String,
    provider: SourceControlProviderKind,
  },
  success: SourceControlPublishHostResult,
  error: PublishHostError,
  // Publishing resolves its host when it runs, so a reopened dialog must not show an older one.
  staleTime: "0 millis",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Rpc.T3Rpc>();
      return ({ environmentId, cwd, provider }) =>
        route.effect(
          environmentId,
          Effect.flatMap(T3Rpc.T3Rpc, (rpc) => rpc.client).pipe(
            Effect.flatMap((client) =>
              client[WS_METHODS.sourceControlPublishHost]({ cwd, provider }),
            ),
            Effect.mapError((cause) => new PublishHostError({ cause })),
          ),
        );
    }),
  );
}

export const PublishRepositoryDialogProps = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  /** The server's `offeredSourceControlProviders`; null until its config answers. */
  offered: Schema.NullOr(Schema.Record(Schema.String, Schema.Boolean)),
  /** The session may change source control; the server checks again. */
  canPublish: Schema.Boolean,
});

export const PublishMessage = UiSchema.TaggedEnum({
  PickedProvider: { provider: SourceControlProviderKind },
  UpdatedRepository: { value: Schema.String },
  PickedVisibility: { visibility: SourceControlRepositoryVisibility },
  UpdatedRemoteName: { value: Schema.String },
  PickedProtocol: { protocol: SourceControlCloneProtocol },
  ToggledAdvanced: {},
  PickedStep: { step: Schema.Number },
  PressedNext: {},
  PressedBack: {},
  PressedPublish: {},
  PressedClose: {},
  PressedSetup: {},
  PressedOpenRepository: { url: Schema.String },
  SucceededPublish: { result: SourceControlPublishRepositoryResult },
  FailedPublish: { message: Schema.String },
});
type PublishMessage = typeof PublishMessage.Type;

export const PublishRepositoryDialogEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

export class PublishRepository extends Command.Service<PublishRepository>()(
  "t3/thread/PublishRepository",
  {
    args: {
      cwd: Schema.String,
      provider: SourceControlProviderKind,
      repository: Schema.String,
      visibility: SourceControlRepositoryVisibility,
      expectedHost: Schema.optionalKey(Schema.String),
      remoteName: Schema.String,
      protocol: SourceControlCloneProtocol,
    },
    success: PublishMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* T3Rpc.T3Rpc;
      return (input) =>
        rpc.client.pipe(
          Effect.flatMap((client) => client[WS_METHODS.sourceControlPublishRepository](input)),
          Effect.match({
            onSuccess: (result) => PublishMessage.SucceededPublish({ result }),
            onFailure: (cause) => PublishMessage.FailedPublish({ message: failureReason(cause) }),
          }),
        );
    }),
  );
}

const RepositoryInput = Html.ref("PublishRepositoryPath", "input");

type H = Html.H<PublishMessage>;

interface ProviderReadiness {
  readonly ready: boolean;
  readonly hint: string | null;
}

/** apps/web getPublishProviderReadiness. */
function readiness(
  kind: SourceControlProviderKind,
  discovered: ReadonlyArray<SourceControlProviderDiscoveryItem>,
  m: M,
): ProviderReadiness {
  const item = discovered.find((provider) => provider.kind === kind);
  if (item === undefined) {
    return {
      ready: false,
      hint: m(
        msg("Provider status unavailable. Open Settings -> Source control & issues and rescan."),
      ),
    };
  }
  if (item.status !== "available") {
    return { ready: false, hint: sourceControlInstallHintText(item.installHint, m) };
  }
  if (item.auth.status === "unauthenticated") {
    return {
      ready: false,
      hint:
        Option.getOrNull(item.auth.detail) ??
        m(
          msg`${{ provider: item.label }} is not authenticated. Open Settings -> Source control & issues for setup guidance.`,
        ),
    };
  }
  return { ready: true, hint: null };
}

/** The checkout's answer for the host: still asking, or its host (null when it names none). */
type CheckoutHost =
  | { readonly pending: true }
  | { readonly pending: false; readonly host: string | null };

const checkoutHostOf = (
  result: AsyncResult.AsyncResult<SourceControlPublishHostResult, PublishHostError> | undefined,
): CheckoutHost =>
  result === undefined || AsyncResult.isInitial(result) || result.waiting
    ? { pending: true }
    : { pending: false, host: Option.getOrNull(AsyncResult.value(result))?.host ?? null };

/** What the wizard shows for its inputs, from the Model, props and discovery. */
function derive(
  model: typeof PublishModel.Type,
  props: typeof PublishRepositoryDialogProps.Type,
  discovered: ReadonlyArray<SourceControlProviderDiscoveryItem>,
  m: M,
  checkout: CheckoutHost = { pending: false, host: null },
) {
  const offered = props.offered ?? undefined;
  const options = sourceControlClients.definitions
    .filter((definition) => isSourceControlProviderOffered(offered, definition.kind))
    .map((definition) => ({
      definition,
      readiness: readiness(definition.kind, discovered, m),
    }))
    .toSorted((left, right) =>
      left.readiness.ready !== right.readiness.ready
        ? left.readiness.ready
          ? -1
          : 1
        : left.definition.pickerLabel.localeCompare(right.definition.pickerLabel),
    );
  const isReady = (kind: SourceControlProviderKind) =>
    options.find((option) => option.definition.kind === kind)?.readiness.ready ?? false;
  const firstReady = options.find((option) => option.readiness.ready)?.definition.kind;
  // The host picked earlier stays only while it is still offered and ready.
  const selected =
    model.selected !== null && options.some((option) => option.definition.kind === model.selected)
      ? model.selected
      : null;
  const provider =
    selected !== null && isReady(selected)
      ? selected
      : (firstReady ?? selected ?? sourceControlClients.get(undefined).kind);
  const definition = sourceControlClients.get(provider);
  const auth = discovered.find((item) => item.kind === provider)?.auth;
  const account = auth === undefined ? null : Option.getOrNull(auth.account);
  const repository = model.repository ?? (account === null ? "" : `${account}/`);
  const parts = repository.trim().split("/");
  const owner = parts[0]?.trim() ?? "";
  const name = parts.slice(1).join("/").trim();
  const hasReady = firstReady !== undefined;
  const definitionHost = definition.publishHost(
    auth === undefined ? null : Option.getOrNull(auth.host),
  );
  const checkoutPending = definitionHost === null && checkout.pending;
  return {
    options,
    provider,
    definition,
    definitionHost,
    host: definitionHost ?? (checkout.pending ? null : checkout.host),
    repository,
    hasReady,
    providerReady: isReady(provider),
    canSubmit:
      props.canPublish &&
      hasReady &&
      isReady(provider) &&
      !checkoutPending &&
      !model.pending &&
      owner.length > 0 &&
      name.length > 0,
  };
}

const PublishModel = Schema.Struct({
  selected: Schema.NullOr(SourceControlProviderKind),
  /** What the user typed; null shows the signed-in account's prefill. */
  repository: Schema.NullOr(Schema.String),
  visibility: SourceControlRepositoryVisibility,
  remoteName: Schema.String,
  protocol: SourceControlCloneProtocol,
  step: Schema.Number,
  advancedOpen: Schema.Boolean,
  pending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  result: Schema.NullOr(SourceControlPublishRepositoryResult),
});

const discoveredOf = (
  result: AsyncResult.AsyncResult<SourceControlDiscoveryResult, SourceControlDiscoveryError>,
) => Option.getOrNull(AsyncResult.value(result))?.sourceControlProviders ?? [];

/**
 * apps/web PublishRepositoryDialog: pick a host, name the repository (visibility, remote and
 * protocol under Advanced), then a summary with a link to it. It mounts only while open, so
 * closing it drops the attempt.
 */
export const PublishRepositoryDialog = Html.component({
  name: "PublishRepositoryDialog",
  props: PublishRepositoryDialogProps,
  model: PublishModel,
  message: PublishMessage,
  events: PublishRepositoryDialogEvents,
  reads: { i18n: I18n },
  queries: {
    discovery: {
      query: GetSourceControlDiscovery,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    publishHost: {
      query: GetPublishHost,
      args: ({ props, model, queries }) => {
        const shown = derive(model, props, discoveredOf(queries.discovery), mSource);
        return shown.definitionHost === null
          ? { environmentId: props.environmentId, cwd: props.cwd, provider: shown.provider }
          : undefined;
      },
    },
  },
})
  .make({
    init: () => ({
      selected: null,
      repository: null,
      visibility: "private" as const,
      remoteName: "origin",
      protocol: "ssh" as const,
      step: 0,
      advancedOpen: false,
      pending: false,
      error: null,
      result: null,
    }),
    update: {
      PickedProvider: ($, { provider }) => $.evolve({ selected: provider, repository: null }),
      UpdatedRepository: ($, { value }) => $.evolve({ repository: value }),
      PickedVisibility: ($, { visibility }) => $.evolve({ visibility }),
      UpdatedRemoteName: ($, { value }) => $.evolve({ remoteName: value }),
      PickedProtocol: ($, { protocol }) => $.evolve({ protocol }),
      ToggledAdvanced: ($) => $.evolve({ advancedOpen: !$.model.advancedOpen }),
      PickedStep: ($, { step }) =>
        $.model.step === 2 || step >= 2 || step > $.model.step ? $ : $.evolve({ step }),
      PressedNext: ($) => {
        const shown = derive(
          $.model,
          $.props,
          discoveredOf($.queries.discovery),
          mSource,
          checkoutHostOf($.queries.publishHost),
        );
        if (!shown.hasReady || !shown.providerReady) return $;
        return $.evolve({ step: 1 }).run(HtmlCommand.focus(RepositoryInput, () => Component.noop));
      },
      PressedBack: ($) =>
        $.model.pending
          ? $
          : $.model.step === 0
            ? $.emit(PublishRepositoryDialogEvents.RequestedClose())
            : $.evolve({ step: Math.max(0, $.model.step - 1) }),
      PressedPublish: ($) => {
        const shown = derive(
          $.model,
          $.props,
          discoveredOf($.queries.discovery),
          mSource,
          checkoutHostOf($.queries.publishHost),
        );
        if (!shown.canSubmit) return $;
        return $.evolve({ pending: true, error: null }).run(
          PublishRepository.make({
            cwd: $.props.cwd,
            provider: shown.provider,
            repository: shown.repository.trim(),
            visibility: $.model.visibility,
            ...(shown.definitionHost === null && shown.host ? { expectedHost: shown.host } : {}),
            remoteName: $.model.remoteName.trim() || "origin",
            protocol: $.model.protocol,
          }),
        );
      },
      PressedClose: ($) => $.emit(PublishRepositoryDialogEvents.RequestedClose()),
      PressedSetup: ($) => $.emit(PublishRepositoryDialogEvents.RequestedClose()),
      PressedOpenRepository: ($, { url }) => $.run(OpenExternal.make({ url })),
      SucceededPublish: ($, { result }) => $.evolve({ pending: false, result, step: 2 }),
      FailedPublish: ($, { message }) => $.evolve({ pending: false, error: message }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const shown = derive(
        model,
        h.props,
        discoveredOf(h.queries.discovery),
        m,
        checkoutHostOf(h.queries.publishHost),
      );
      const published =
        model.result === null ? null : sourceControlClients.get(model.result.repository.provider);
      const steps = [m(msg("Provider")), m(msg("Repository")), m(msg("Summary"))];
      const summaries = [
        published?.pickerLabel ?? shown.definition.pickerLabel,
        model.result?.repository.nameWithOwner ?? null,
        null,
      ];
      return Dialog.Root(h, {
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => PublishMessage.PressedClose() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "xl",
            resolve: m,
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(m(msg("Publish repository"))),
                Dialog.Description(h, dialog).children(
                  m(msg("Pick where to host it, then point us at a repo to push to.")),
                ),
                wizardSteps(h, m, steps, summaries, model.step),
              ),
              h.div
                .attr("data-slot", "dialog-panel")
                .class(
                  "min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto bg-background/80 px-6 py-5 ring-1 ring-black/5 dark:bg-white/2 dark:ring-white/5",
                )
                .children(
                  model.step === 0 && providerStep(h, m, shown),
                  // Kept mounted so the field keeps its ref while hidden, as apps/web's step panes.
                  h.div
                    .class("space-y-5", model.step !== 1 && "hidden")
                    .children(...repositoryStep(h, m, model, shown)),
                  model.step === 2 && summaryStep(h, m, model.result, published),
                ),
              Dialog.Footer(h, { variant: "bare" }).children(
                model.step === 2
                  ? Button(h, { onPress: PublishMessage.PressedClose() }).children(
                      m(msg({ context: "button, closes the finished publish dialog" })`Done`),
                    )
                  : [
                      Button(h, {
                        variant: "outline",
                        disabled: model.pending,
                        onPress: PublishMessage.PressedBack(),
                      }).children(model.step === 0 ? m(msg("Cancel")) : m(msg("Back"))),
                      model.step < 1
                        ? Button(h, {
                            disabled: !shown.hasReady || !shown.providerReady,
                            onPress: PublishMessage.PressedNext(),
                          }).children(m(msg("Next")))
                        : Button(h, {
                            disabled: !shown.canSubmit,
                            onPress: PublishMessage.PressedPublish(),
                          }).children(
                            model.pending
                              ? [Spinner(h, { size: 12, resolve: m }), m(msg("Publishing..."))]
                              : m(msg({ context: "verb" })`Publish`),
                          ),
                    ],
              ),
            ],
          }),
      });
    },
  })
  .pipe(
    Component.provide(PublishRepository.layer),
    Component.provide(GetSourceControlDiscovery.layer),
    Component.provide(GetPublishHost.layer),
  );

/** apps/web WizardSteps with summaries; a step before the current one is a button back to it. */
function wizardSteps(
  h: H,
  m: M,
  steps: ReadonlyArray<string>,
  summaries: ReadonlyArray<string | null>,
  current: number,
) {
  return h.ol
    .attr("role", "list")
    .attr("aria-label", m(msg("Setup progress")))
    .class(
      "grid auto-cols-fr grid-flow-col gap-1 rounded-xl bg-background p-1 ring-1 ring-black/5 dark:bg-white/4 dark:ring-white/5",
    )
    .children(
      steps.map((step, index) => {
        const summary = summaries[index] ?? null;
        const disabled = current === 2 || index >= steps.length - 1 || index > current;
        return h.li
          .key(String(index))
          .class("min-w-0")
          .children(
            h.button
              .attr("type", "button")
              .attr("disabled", disabled ? "" : undefined)
              .attr("aria-current", index === current ? "step" : undefined)
              .attr(
                "aria-label",
                index < current && summary !== null
                  ? m(msg`${{ step }}, step ${{ number: index + 1 }}, ${{ summary }}`)
                  : m(msg`${{ step }}, step ${{ number: index + 1 }}`),
              )
              .class(
                "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent max-sm:justify-center max-sm:px-2",
                index === current &&
                  "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5 forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]! forced-colors:[&_*]:bg-transparent!",
              )
              .on("click", () => PublishMessage.PickedStep({ step: index }))
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "grid size-5 shrink-0 place-items-center rounded-full text-sm font-medium ring-1",
                    index < current
                      ? "bg-primary text-primary-foreground ring-primary"
                      : index === current
                        ? "bg-primary/10 text-primary ring-primary/30"
                        : "bg-card text-muted-foreground ring-black/10 dark:bg-white/5 dark:ring-white/10",
                  )
                  .children(
                    index < current ? LucideIcon(h, Check, { size: 16 }) : String(index + 1),
                  ),
                h.span
                  .class(
                    "min-w-0 truncate text-sm font-medium max-sm:hidden",
                    index === current ? "text-foreground" : "text-muted-foreground",
                  )
                  .children(index < current && summary !== null ? `${step}: ${summary}` : step),
              ),
          );
      }),
    );
}

const providerIcon = (h: H, definition: SourceControlDefinition) =>
  SourceControlIconImage(h, {
    kind: definition.kind,
    label: definition.label,
    isProvider: true,
    implemented: true,
    executable: null,
    status: "available",
    version: null,
    installHint: "",
    authStatus: null,
    account: null,
    authDetail: null,
  });

const CARD =
  "relative flex items-center gap-3 rounded-lg border px-3 text-left outline-none transition-[background-color,border-color,box-shadow] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background";
const CARD_SELECTED =
  "border-primary bg-background shadow-sm ring-2 ring-inset ring-primary/35 dark:border-transparent dark:bg-primary/10 dark:shadow-none dark:ring-1 dark:ring-primary/30";
const CARD_IDLE =
  "border-border bg-background hover:border-foreground/20 hover:bg-muted/50 dark:border-transparent dark:bg-white/[0.035] dark:hover:bg-accent";

function providerStep(h: H, m: M, shown: ReturnType<typeof derive>) {
  const ready = shown.options.filter((option) => option.readiness.ready);
  return h.div.class("space-y-2").children(
    h.span
      .attr("id", "publish-provider-cards-label")
      .class("text-xs font-medium text-foreground")
      .children(m(msg("Provider"))),
    RadioGroup.Root(h, {
      key: "publish-provider",
      props: {
        value: shown.provider,
        items: ready.map((option) => ({ value: option.definition.kind })),
      },
      onEmit: ({ value }) => {
        const picked = ready.find((option) => option.definition.kind === value);
        return picked === undefined
          ? undefined
          : PublishMessage.PickedProvider({ provider: picked.definition.kind });
      },
      view: (radioGroup) =>
        radioGroup
          .root(h.div.class("grid grid-cols-2 gap-2"))
          .attr("aria-labelledby", "publish-provider-cards-label")
          .children(
            shown.options.map((option) =>
              option.readiness.ready
                ? radioGroup
                    .radio({
                      element: h.button.class(
                        CARD,
                        "cursor-pointer py-3",
                        shown.provider === option.definition.kind ? CARD_SELECTED : CARD_IDLE,
                      ),
                      value: option.definition.kind,
                    })
                    .key(option.definition.kind)
                    .children(
                      providerIcon(h, option.definition),
                      h.span
                        .class("min-w-0 flex-1 truncate text-sm font-medium text-foreground")
                        .children(option.definition.pickerLabel),
                    )
                : h.div
                    .key(option.definition.kind)
                    .class(
                      CARD,
                      "cursor-not-allowed border-border bg-background py-3 opacity-64 dark:border-transparent dark:bg-white/[0.035]",
                    )
                    .children(
                      providerIcon(h, option.definition),
                      h.span
                        .class("min-w-0 flex-1 truncate text-sm font-medium text-foreground")
                        .children(option.definition.pickerLabel),
                      Tooltip.Trigger(h, {
                        key: `setup:${option.definition.kind}`,
                        label:
                          option.readiness.hint ??
                          m(
                            msg(
                              "Open Settings -> Source control & issues to configure this provider.",
                            ),
                          ),
                        align: "end",
                        render: (trigger) =>
                          trigger(
                            LinkButton(h, {
                              href: "/settings/source-control",
                              external: false,
                              variant: "outline",
                              size: "micro",
                            }),
                          )
                            .on("click", () => PublishMessage.PressedSetup())
                            .children(m(msg("Setup Required"))),
                      }),
                    ),
            ),
          ),
    }),
  );
}

function repositoryStep(
  h: H,
  m: M,
  model: typeof PublishModel.Type,
  shown: ReturnType<typeof derive>,
) {
  const visibilities = [
    {
      value: "private" as const,
      label: m(msg("Private")),
      description: m(msg("Only invited people")),
      icon: Lock,
    },
    {
      value: "public" as const,
      label: m(msg("Public")),
      description: m(msg("Anyone on the web")),
      icon: Globe,
    },
  ];
  return [
    h.div.class("space-y-2").children(
      h.label
        .attr("for", "publish-repository-path")
        .class("text-xs font-medium text-foreground")
        .children(m(msg("Repository"))),
      h.div
        .class(
          "flex items-stretch overflow-hidden rounded-md border border-input bg-background focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-ring",
        )
        .children(
          h.span
            .class(
              "flex max-w-1/2 shrink-0 items-center gap-1.5 border-r border-input bg-muted/50 px-2.5 font-mono text-xs text-muted-foreground",
            )
            .children(
              h.span.class("shrink-0").children(providerIcon(h, shown.definition)),
              shown.host &&
                h.span.attr("title", shown.host).class("truncate").children(`${shown.host}/`),
            ),
          h.input
            .ref(RepositoryInput)
            .attr("id", "publish-repository-path")
            .attr("name", "publish-repository-path")
            .attr("placeholder", shown.definition.repositoryPathHint)
            .attr("disabled", model.pending ? "" : undefined)
            .class(
              "w-full bg-transparent px-3 py-2 font-mono text-sm placeholder:text-muted-foreground/60 focus:outline-none",
            )
            .value(shown.repository)
            .on("input", ({ value }) => PublishMessage.UpdatedRepository({ value }))
            .on("keydown", ({ key, composing }) =>
              key === "Enter" && !composing ? PublishMessage.PressedPublish() : undefined,
            ),
        ),
    ),
    h.div.class("space-y-2").children(
      h.span
        .attr("id", "publish-visibility-cards-label")
        .class("text-xs font-medium text-foreground")
        .children(m(msg("Visibility"))),
      RadioGroup.Root(h, {
        key: "publish-visibility",
        props: {
          value: model.visibility,
          items: visibilities.map((option) => ({ value: option.value })),
          disabled: model.pending,
        },
        onEmit: ({ value }) => {
          const picked = visibilities.find((option) => option.value === value);
          return picked === undefined
            ? undefined
            : PublishMessage.PickedVisibility({ visibility: picked.value });
        },
        view: (radioGroup) =>
          radioGroup
            .root(h.div.class("grid grid-cols-2 gap-2"))
            .attr("aria-labelledby", "publish-visibility-cards-label")
            .children(
              visibilities.map((option) =>
                radioGroup
                  .radio({
                    element: h.button.class(
                      CARD,
                      "cursor-pointer py-2.5",
                      model.visibility === option.value ? CARD_SELECTED : CARD_IDLE,
                    ),
                    value: option.value,
                  })
                  .key(option.value)
                  .children(
                    LucideIcon(h, option.icon, { size: 16 }).attr(
                      "class",
                      "size-4 shrink-0 text-muted-foreground",
                    ),
                    h.span
                      .class("min-w-0 flex-1")
                      .children(
                        h.span
                          .class("block text-sm font-medium text-foreground")
                          .children(option.label),
                        h.span
                          .class("block text-xs text-muted-foreground")
                          .children(option.description),
                      ),
                  ),
              ),
            ),
      }),
    ),
    h.div.children(
      h.button
        .attr("type", "button")
        .attr("aria-expanded", model.advancedOpen ? "true" : "false")
        .class(
          "flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground",
        )
        .on("click", () => PublishMessage.ToggledAdvanced())
        .children(
          LucideIcon(h, ChevronDown, { size: 14 }).attr(
            "class",
            `size-3.5 transition-transform${model.advancedOpen ? "" : " -rotate-90"}`,
          ),
          m(msg({ context: "publish dialog section of advanced options" })`Advanced`),
        ),
      model.advancedOpen &&
        h.div.class("mt-3 grid gap-3 sm:grid-cols-2").children(
          h.label
            .class("space-y-1.5")
            .attr("for", "publish-remote-name")
            .children(
              h.span
                .class("text-xs font-medium text-foreground")
                .children(m(msg({ context: "git remote name" })`Remote`)),
              Input(h, {
                value: model.remoteName,
                disabled: model.pending,
                onUpdate: (value) => PublishMessage.UpdatedRemoteName({ value }),
              })
                .attr("id", "publish-remote-name")
                .attr("dir", "ltr")
                .attr("placeholder", "origin"),
            ),
          h.div.class("space-y-1.5").children(
            h.span
              .attr("id", "publish-protocol-label")
              .class("text-xs font-medium text-foreground")
              .children(m(msg("Protocol"))),
            ToggleGroup.Root(h, {
              key: "publish-protocol",
              props: {
                value: [model.protocol],
                items: [{ value: "ssh" }, { value: "https" }],
                disabled: model.pending,
              },
              onEmit: ({ value }) => {
                const next = value[value.length - 1];
                return next === "ssh" || next === "https"
                  ? PublishMessage.PickedProtocol({ protocol: next })
                  : undefined;
              },
              view: (toggleGroup) =>
                ToggleGroup.List(h, toggleGroup)
                  .attr("aria-labelledby", "publish-protocol-label")
                  .children(
                    ToggleGroup.Item(h, toggleGroup, { value: "ssh" }).children("SSH"),
                    ToggleGroup.Item(h, toggleGroup, { value: "https" }).children("HTTPS"),
                  ),
            }),
          ),
        ),
    ),
    model.pending &&
      h.div
        .attr("role", "status")
        .attr("aria-live", "polite")
        .class(
          "flex items-center gap-2 rounded-md border border-input bg-muted/40 px-3 py-2 text-xs text-muted-foreground dark:border-transparent dark:bg-white/[0.035]",
        )
        .children(
          Spinner(h, { size: 12, resolve: m }),
          m(msg`Publishing repository to ${{ provider: shown.definition.pickerLabel }}...`),
        ),
    model.error !== null &&
      !model.pending &&
      h.div
        .attr("role", "alert")
        .class(
          "rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive",
        )
        .children(
          h.p.class("font-medium").children(m(msg("Publish failed"))),
          h.p.class("mt-0.5 text-destructive/90").children(model.error),
        ),
  ];
}

function summaryStep(
  h: H,
  m: M,
  result: SourceControlPublishRepositoryResult | null,
  published: SourceControlDefinition | null,
) {
  if (result === null || published === null) {
    return h.div
      .class(
        "rounded-md border border-input bg-background px-3 py-2 text-xs text-muted-foreground dark:border-transparent dark:bg-white/[0.035]",
      )
      .children(m(msg("Publish result unavailable.")));
  }
  return h.div.class("space-y-4").children(
    h.div
      .class("flex flex-col items-center gap-2 py-1 text-center")
      .children(
        h.span
          .class("grid size-8 place-items-center rounded-full bg-success/15 text-success")
          .children(LucideIcon(h, Check, { size: 16 }).attr("class", "size-4")),
        h.h3
          .class("text-sm font-semibold text-foreground")
          .children(
            result.status === "pushed"
              ? m(msg("Repository published"))
              : m(msg("Repository created")),
          ),
        h.p
          .class("max-w-xs text-pretty text-xs text-muted-foreground")
          .children(
            result.status === "pushed"
              ? m(
                  msg`${{ branch: result.branch }} is now live on ${{ provider: published.pickerLabel }}.`,
                )
              : m(
                  msg`Remote "${{ remote: result.remoteName }}" is set up. Make a commit and push it to share your code.`,
                ),
          ),
      ),
    h.div
      .class(
        "flex items-center gap-2 rounded-lg border border-input bg-muted/40 px-3 py-2 dark:border-transparent dark:bg-white/[0.035]",
      )
      .children(
        providerIcon(h, published),
        h.span
          .class("min-w-0 flex-1 truncate font-mono text-xs text-foreground")
          .children(result.repository.nameWithOwner),
      ),
    Button(h, {
      variant: "outline",
      size: "sm",
      onPress: PublishMessage.PressedOpenRepository({ url: result.repository.url }),
    })
      .class("w-full")
      .children(m(msg`Open on ${{ provider: published.pickerLabel }}`)),
  );
}
