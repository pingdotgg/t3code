import * as Command from "effect/ui/Command";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { CircleCheck, Download, TriangleAlert, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { currentLocale, localeOf } from "../../i18n/messages.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppRoute } from "../../routes.ts";
import { LucideIcon, PlainButton, Spinner } from "../../ui/index.ts";
import { providerRestartNotice } from "../settings/AgentsProviderVersion.ts";
import { sidebarTip } from "./sidebarVisuals.ts";

// apps/web's SidebarProviderUpdatePill and getProviderUpdateSidebarPillView: a provider update
// running, or how a recent one ended, above the sidebar's footer.

type Provider = ServerProvider;
type Tone = "loading" | "warning" | "error" | "success";

export interface ProviderUpdatePillView {
  readonly key: string;
  readonly tone: Tone;
  readonly title: string;
  readonly description: string;
  readonly dismissible?: boolean;
  readonly dismissAfterVisibleMs?: number;
  readonly dismissKeys?: ReadonlyArray<string>;
}

const SUCCESS_VISIBLE_MS = 3_000;

const nameOf = (provider: Pick<Provider, "driver">) =>
  PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;

const formatVersion = (value: string) => (value.startsWith("v") ? value : `v${value}`);

const isActive = (provider: Provider) =>
  provider.updateState?.status === "queued" || provider.updateState?.status === "running";

const finishedAtOf = (provider: Provider) => provider.updateState?.finishedAt ?? null;

/** One provider per driver: the default instance, else the latest checked. */
function dedupeByDriver(providers: ReadonlyArray<Provider>): ReadonlyArray<Provider> {
  const byDriver = new Map<ProviderDriverKind, Provider>();
  for (const candidate of providers) {
    const current = byDriver.get(candidate.driver);
    const defaultId = defaultInstanceIdForDriver(candidate.driver);
    byDriver.set(
      candidate.driver,
      current === undefined || candidate.instanceId === defaultId
        ? candidate
        : current.instanceId === defaultId
          ? current
          : candidate.checkedAt.localeCompare(current.checkedAt) >= 0
            ? candidate
            : current,
    );
  }
  return [...byDriver.values()];
}

/** Each driver's latest finished instance, so an older default-instance result cannot hide it. */
function latestTerminalByDriver(providers: ReadonlyArray<Provider>): ReadonlyArray<Provider> {
  const byDriver = new Map<ProviderDriverKind, Provider>();
  for (const provider of providers) {
    const current = byDriver.get(provider.driver);
    if (!current || (finishedAtOf(provider) ?? "") >= (finishedAtOf(current) ?? "")) {
      byDriver.set(provider.driver, provider);
    }
  }
  return [...byDriver.values()];
}

function formatProviderList(providers: ReadonlyArray<Provider>, m: M): string {
  return formatConjunctionList(providers.map(nameOf), localeOf(m) ?? currentLocale(), m);
}

const terminalKey = (provider: Provider) =>
  `${provider.updateState?.status}:${provider.driver}:${provider.updateState?.finishedAt ?? "pending"}:${provider.updateState?.message ?? ""}`;

const terminalIdentity = (providers: ReadonlyArray<Provider>) => {
  const dismissKeys = providers.map(terminalKey).toSorted();
  return { key: dismissKeys.join("|"), dismissKeys };
};

const latestFinishedAt = (providers: ReadonlyArray<Provider>) =>
  providers.reduce<string | null>((latest, provider) => {
    const finishedAt = finishedAtOf(provider);
    return finishedAt === null || (latest !== null && finishedAt <= latest) ? latest : finishedAt;
  }, null);

/** apps/web's getProviderUpdateSidebarPillView. */
export function providerUpdatePillView(
  providers: ReadonlyArray<Provider>,
  options: { readonly visibleAfterIso?: string; readonly dismissedKeys: ReadonlySet<string> },
  m: M,
): ProviderUpdatePillView | null {
  const active = dedupeByDriver(providers.filter(isActive));
  const first = active[0];
  if (first !== undefined) {
    const count = active.length;
    return {
      key: `loading:${active
        .map((provider) => `${provider.driver}:${provider.updateState?.status ?? "idle"}`)
        .toSorted()
        .join("|")}`,
      tone: "loading",
      title:
        count === 1
          ? m(msg`Updating ${{ provider: nameOf(first) }}`)
          : m(
              msg`${plural({ count }, { one: part`Updating ${{ count }} providers`, other: part`Updating ${{ count }} providers` })}`,
            ),
      description:
        count === 1
          ? m(msg`${{ providers: formatProviderList(active, m) }} update in progress.`)
          : m(msg`${{ providers: formatProviderList(active, m) }} updates are in progress.`),
    };
  }

  const recent = latestTerminalByDriver(
    providers.filter((provider) => {
      const status = provider.updateState?.status;
      if (status !== "failed" && status !== "unchanged" && status !== "succeeded") return false;
      if (options.visibleAfterIso === undefined) return true;
      const finishedAt = finishedAtOf(provider);
      return finishedAt !== null && finishedAt >= options.visibleAfterIso;
    }),
  ).filter((provider) => !options.dismissedKeys.has(terminalKey(provider)));
  const withStatus = (status: string) =>
    recent.filter((provider) => provider.updateState?.status === status);
  const candidates: Array<{ view: ProviderUpdatePillView; finishedAt: string }> = [];

  const failed = withStatus("failed");
  const firstFailed = failed[0];
  if (firstFailed !== undefined) {
    const count = failed.length;
    const attempted = firstFailed.versionAdvisory?.latestVersion;
    candidates.push({
      finishedAt: latestFinishedAt(failed) ?? "",
      view: {
        ...terminalIdentity(failed),
        tone: "error",
        title:
          count === 1
            ? attempted
              ? m(
                  msg`${{ provider: nameOf(firstFailed) }} ${{ version: formatVersion(attempted) }} update failed`,
                )
              : m(msg`${{ provider: nameOf(firstFailed) }} update failed`)
            : m(
                msg`${plural({ count }, { one: part`${{ count }} provider updates failed`, other: part`${{ count }} provider updates failed` })}`,
              ),
        description:
          count === 1 && firstFailed.updateState?.message
            ? firstFailed.updateState.message
            : m(
                msg`${{ providers: formatProviderList(failed, m) }} failed to update. Check provider settings for details.`,
              ),
        dismissible: true,
      },
    });
  }

  const unchanged = withStatus("unchanged");
  const firstUnchanged = unchanged[0];
  if (firstUnchanged !== undefined) {
    const count = unchanged.length;
    candidates.push({
      finishedAt: latestFinishedAt(unchanged) ?? "",
      view: {
        ...terminalIdentity(unchanged),
        tone: "warning",
        title:
          count === 1
            ? m(msg`${{ provider: nameOf(firstUnchanged) }} still needs an update`)
            : m(
                msg`${plural({ count }, { one: part`${{ count }} providers still need updates`, other: part`${{ count }} providers still need updates` })}`,
              ),
        description:
          count === 1
            ? m(
                msg`${{ providers: formatProviderList(unchanged, m) }} still appears outdated. Review provider settings for details.`,
              )
            : m(
                msg`${{ providers: formatProviderList(unchanged, m) }} still appear outdated. Review provider settings for details.`,
              ),
        dismissible: true,
      },
    });
  }

  const succeeded = withStatus("succeeded");
  const firstSucceeded = succeeded[0];
  if (firstSucceeded !== undefined) {
    const count = succeeded.length;
    const version = firstSucceeded.installedVersion ?? firstSucceeded.version;
    candidates.push({
      finishedAt: latestFinishedAt(succeeded) ?? "",
      view: {
        ...terminalIdentity(succeeded),
        tone: "success",
        title:
          count === 1
            ? version
              ? m(
                  msg`${{ provider: nameOf(firstSucceeded) }} updated: ${{ version: formatVersion(version) }}`,
                )
              : m(msg`${{ provider: nameOf(firstSucceeded) }} updated`)
            : m(
                msg`${plural({ count }, { one: part`${{ count }} providers updated`, other: part`${{ count }} providers updated` })}`,
              ),
        description:
          [
            ...new Set(
              succeeded.flatMap((provider) => {
                const notice = providerRestartNotice(provider);
                return notice ? [notice] : [];
              }),
            ),
          ].join("\n") ||
          (count === 1
            ? m(msg("New sessions will use the updated provider."))
            : m(msg("New sessions will use the updated providers."))),
        dismissAfterVisibleMs: SUCCESS_VISIBLE_MS,
      },
    });
  }

  return (
    candidates.toSorted((left, right) => right.finishedAt.localeCompare(left.finishedAt)).at(0)
      ?.view ?? null
  );
}

const latestCheckedAt = (providers: ReadonlyArray<Provider>) =>
  providers.reduce<string | undefined>(
    (latest, provider) =>
      latest === undefined || provider.checkedAt > latest ? provider.checkedAt : latest,
    undefined,
  );

const PillMessage = UiSchema.TaggedEnum({
  /** The first providers seen: results that finished before then stay out of sight. */
  SawProviders: { checkedAt: Schema.String },
  PressedPill: {},
  PressedDismiss: { keys: Schema.Array(Schema.String) },
  /** A success notice's few seconds ran out. */
  ExpiredNotice: { keys: Schema.Array(Schema.String) },
});

const PillModel = Schema.Struct({
  visibleAfter: Schema.NullOr(Schema.String),
  dismissedKeys: Schema.Array(Schema.String),
});

const TONE_STYLES: Record<Tone, string> = {
  loading: "bg-sidebar-control-surface text-sidebar-foreground",
  success: "bg-sidebar-control-surface text-sidebar-foreground",
  warning: "bg-warning/12 text-warning",
  error: "bg-destructive/12 text-destructive",
};

const PROGRESS_STYLES: Record<Exclude<Tone, "loading">, string> = {
  success: "bg-foreground/8",
  warning: "bg-warning/14",
  error: "bg-destructive/14",
};

export const SidebarProviderUpdatePill = Html.component({
  name: "SidebarProviderUpdatePill",
  props: Schema.Struct({ providers: Schema.Array(ServerProvider) }),
  model: PillModel,
  message: PillMessage,
  reads: { i18n: I18n },
}).make({
  init: () => ({ visibleAfter: null, dismissedKeys: [] }),
  update: {
    SawProviders: ($, { checkedAt }) =>
      $.model.visibleAfter === null ? $.evolve({ visibleAfter: checkedAt }) : $.model,
    PressedPill: ($) =>
      $.run(
        Router.push(
          AppRoute,
          AppRoute.SettingsSection({ params: { section: "providers" }, search: {} }),
        ).pipe(Command.asNoop),
      ),
    PressedDismiss: ($, { keys }) =>
      $.evolve({ dismissedKeys: (dismissed) => [...new Set([...dismissed, ...keys])] }),
    ExpiredNotice: ($, { keys }) =>
      $.evolve({ dismissedKeys: (dismissed) => [...new Set([...dismissed, ...keys])] }),
  },
  subscriptions: ({ props, model }) => {
    const checkedAt = latestCheckedAt(props.providers);
    const visibleAfterIso = model.visibleAfter ?? checkedAt;
    // Only the notice's key and lifetime matter here, which no language changes.
    const view = providerUpdatePillView(
      props.providers,
      {
        ...(visibleAfterIso === undefined ? {} : { visibleAfterIso }),
        dismissedKeys: new Set(model.dismissedKeys),
      },
      mSource,
    );
    const lifetime = view?.dismissAfterVisibleMs;
    return [
      model.visibleAfter === null &&
        checkedAt !== undefined &&
        Subscription.make("sawProviders", checkedAt, (at) =>
          Stream.make(PillMessage.SawProviders({ checkedAt: at })),
        ),
      view !== null &&
        lifetime !== undefined &&
        Subscription.make("noticeExpiry", view.key, () =>
          Stream.fromEffect(
            Effect.as(
              Effect.sleep(lifetime),
              PillMessage.ExpiredNotice({ keys: view.dismissKeys ?? [] }),
            ),
          ),
        ),
    ];
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const checkedAt = latestCheckedAt(h.props.providers);
    const visibleAfterIso = model.visibleAfter ?? checkedAt;
    const view = providerUpdatePillView(
      h.props.providers,
      {
        ...(visibleAfterIso === undefined ? {} : { visibleAfterIso }),
        dismissedKeys: new Set(model.dismissedKeys),
      },
      m,
    );
    if (view === null) return h.div.class("hidden");
    const icon =
      view.tone === "loading"
        ? Spinner(h, { size: 14 })
        : LucideIcon(
            h,
            view.tone === "success"
              ? CircleCheck
              : view.tone === "error"
                ? TriangleAlert
                : Download,
            { size: 14 },
          );
    return h.div
      .attr("data-provider-update-pill", view.tone)
      .class(
        "relative mx-(--sidebar-row-content-inset) flex min-h-7 shrink-0 items-center overflow-hidden rounded-lg text-2xs leading-4 font-medium",
        TONE_STYLES[view.tone],
      )
      .children(
        view.tone !== "loading" && view.dismissAfterVisibleMs !== undefined
          ? h.div
              .key(view.key)
              .attr("aria-hidden", "true")
              .attr("style", `--provider-update-pill-dismiss-ms: ${view.dismissAfterVisibleMs}ms`)
              .class(
                "pointer-events-none absolute inset-y-0 left-0 w-full origin-left scale-x-0 transition-transform duration-(--provider-update-pill-dismiss-ms) ease-linear starting:scale-x-100 border-r border-current/15",
                PROGRESS_STYLES[view.tone],
              )
          : null,
        sidebarTip(h, {
          id: "provider-update-pill",
          label: view.description,
          element: PlainButton(h, { onPress: PillMessage.PressedPill() })
            .attr("aria-label", view.description)
            .class(
              "relative z-[1] flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left",
            )
            .children(
              h.span.class("shrink-0").children(icon),
              h.span.class("min-w-0 wrap-break-word").children(view.title),
            ),
        }),
        view.dismissible === true
          ? sidebarTip(h, {
              id: "provider-update-dismiss",
              label: m(msg("Dismiss until provider status changes")),
              element: PlainButton(h, {
                onPress: PillMessage.PressedDismiss({ keys: view.dismissKeys ?? [] }),
              })
                .attr("aria-label", m(msg("Dismiss provider update notice")))
                .class(
                  "relative z-[1] mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-70 outline-none hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                )
                .children(LucideIcon(h, X, { size: 14 })),
            })
          : null,
      );
  },
});
