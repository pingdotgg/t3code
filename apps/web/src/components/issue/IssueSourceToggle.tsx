import type {
  EnvironmentId,
  IssueTrackerConnectionList,
  IssueTrackerSummary,
} from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { msg, useGT, useMessages } from "gt-react";
import { useNavigate } from "@tanstack/react-router";

import { issueTrackerPresentation } from "./issuePresentation";
import type { IssueSource } from "./issueListPreferences";
import { issueTrackerSettingsSearchId } from "../settings/IssueTrackerSettings";
import { sourceControlHostSettingsSearchId } from "../settings/settingsSearch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** The tracker kinds the source toggle lists, `All` beside them. */
const SOURCE_KINDS = ["github", "linear", "jira"] as const;

export interface IssueSourcePresence {
  /** The kinds the servers list, so their options read as live. */
  readonly kinds: ReadonlySet<string>;
  /** A standalone tracker that is connected, so its option need not point at Settings. */
  readonly connected: ReadonlySet<string>;
  /** A connected standalone tracker no project is bound to, so its option points at the binding. */
  readonly unbound: ReadonlySet<string>;
  /** Kinds whose listing or connections read failed: connected or not is unknown. */
  readonly unread: ReadonlySet<string>;
}

/**
 * One presence read from the listing's trackers and each environment's tracker connections. A
 * failed listing settles nothing: the kinds it never got to report may exist anywhere.
 */
export function issueSourcePresence(
  trackers: ReadonlyArray<IssueTrackerSummary>,
  connections: ReadonlyMap<EnvironmentId, IssueTrackerConnectionList | null | false>,
  listingFailed = false,
): IssueSourcePresence {
  const kinds = new Set<string>(trackers.map((tracker) => tracker.tracker));
  const connected = new Set<string>();
  const unbound = new Set<string>();
  const unread = new Set<string>();
  if (listingFailed) for (const kind of SOURCE_KINDS) unread.add(kind);
  for (const list of connections.values()) {
    // A failed connections read settles nothing: the kind may be connected anywhere.
    if (list === false) {
      for (const kind of SOURCE_KINDS) unread.add(kind);
      continue;
    }
    if (list === null) continue;
    const bindings = { ...list.bindings, ...list.accountBindings };
    for (const tracker of [...list.trackers, ...(list.accounts ?? [])]) {
      if (!(tracker.connected && tracker.account !== null)) continue;
      connected.add(tracker.tracker);
      const bound = Object.values(bindings).some((binding) => binding.tracker === tracker.tracker);
      if (!bound) unbound.add(tracker.tracker);
    }
  }
  return { kinds, connected, unbound, unread };
}

/** Ready to read absence only once every listing and connections read settled; a failed read settles. */
export function issueSourcesSettled(
  listPending: boolean,
  connections: ReadonlyMap<EnvironmentId, IssueTrackerConnectionList | null | false>,
): boolean {
  return !listPending && [...connections.values()].every((list) => list !== null);
}

/** One option's look and click target: `unchecked` points at Settings instead of filtering. */
export type IssueSourceOptionState =
  | { readonly live: true }
  | { readonly live: false; readonly state: "absent" | "unchecked" };

/**
 * A kind the listing reports stays live. One absent from the listing reads as absent only once
 * every listing and connections read settled; a failed connections read leaves its presence
 * unknown, so it is `unchecked` and points at Settings rather than an empty filter.
 */
export function issueSourceOptionState(
  kind: string,
  presence: IssueSourcePresence,
  settled: boolean,
): IssueSourceOptionState {
  if (presence.kinds.has(kind)) return { live: true };
  if (!settled) return { live: true };
  return { live: false, state: presence.unread.has(kind) ? "unchecked" : "absent" };
}

/**
 * The settings search target a kind's option deep-links to. Standalone trackers have a row in
 * Issue trackers; a git host's row sits under Source control providers, so it navigates there —
 * but only when that host defines a settings panel, else the option stays inert with its hint.
 */
export function issueSourceSettingsSearchId(kind: string): string | null {
  const host = sourceControlClients.find(kind);
  return host !== undefined
    ? host.settings
      ? sourceControlHostSettingsSearchId(kind)
      : null
    : issueTrackerSettingsSearchId(kind);
}

/**
 * The source toggle narrows the issues list to one tracker kind. Every kind stays listed: one
 * without issues in this workspace still clicks through to the settings row that connects it or
 * binds a project to it.
 */
export function IssueSourceToggle(props: {
  presence: IssueSourcePresence;
  /** False until the listings and tracker connections have answered, so absence is not read yet. */
  readonly ready?: boolean;
  value: string | undefined;
  onChange: (source: IssueSource | undefined) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const options = [
    { kind: undefined, label: resolve(msg({ context: "issue filter" })`All`) },
    ...SOURCE_KINDS.map((kind) => ({
      kind: kind as string,
      label: issueTrackerPresentation(kind).providerName,
    })),
  ];
  const settled = props.ready !== false;
  const select = (kind: string | undefined) => {
    if (kind === undefined) {
      props.onChange(undefined);
      return;
    }
    // A kind the workspace has nothing of goes to its settings row instead of an empty list, when
    // it has one; a git host without a settings panel stays an inert hint. A kind whose presence
    // is unknown (its connections read failed) goes there too, since filtering it would show
    // nothing without saying why.
    if (!issueSourceOptionState(kind, props.presence, settled).live) {
      const target = issueSourceSettingsSearchId(kind);
      if (target !== null) {
        void navigate({ to: "/settings/source-control", hash: target });
        return;
      }
    }
    props.onChange(kind as IssueSource);
  };
  // Base UI's group ignores an empty-string value, so `All` carries its own sentinel.
  const ALL = "all";
  return (
    <ToggleGroup
      aria-label={gt`Filter issues by source`}
      variant="segmented"
      value={[props.value ?? ALL]}
      onValueChange={(next) => select(next[0] === ALL ? undefined : next[0])}
    >
      {options.map(({ kind, label }) => {
        const presentation = kind === undefined ? null : issueTrackerPresentation(kind);
        const gitHost = kind !== undefined && sourceControlClients.find(kind) !== undefined;
        // Before the readings land, a kind shows live rather than absent.
        const option =
          kind === undefined
            ? { live: true as const }
            : issueSourceOptionState(kind, props.presence, settled);
        const absent = !option.live && option.state === "absent";
        const unchecked = !option.live && option.state === "unchecked";
        const hint =
          kind === undefined || presentation === null
            ? null
            : unchecked
              ? gt`Couldn't check the ${{ tracker: presentation.providerName }} connection. Open Settings to check it.`
              : gitHost && absent
                ? gt`No ${{ tracker: presentation.providerName }} repository in these projects.`
                : !props.presence.connected.has(kind) && absent
                  ? gt`${{ tracker: presentation.providerName }} isn't connected. Add your API key in Settings.`
                  : props.presence.unbound.has(kind) && absent
                    ? gt`${{ tracker: presentation.providerName }} is connected, but no project is linked to it yet. Link one in Settings.`
                    : null;
        const muted = !option.live;
        return (
          <SharedTooltipTrigger
            key={kind ?? ALL}
            disabled={hint === null}
            render={
              <Toggle
                value={kind ?? ALL}
                aria-label={
                  kind === undefined
                    ? gt({ context: "issue filter" })`All`
                    : gt`Filter issues by ${{ tracker: presentation!.providerName }}`
                }
              />
            }
            label={hint ?? ""}
          >
            {muted ? (
              // The dot the settings rows use for a tracker with no working credential.
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" />
            ) : presentation ? (
              <presentation.Icon aria-hidden className="size-3.5 shrink-0" />
            ) : null}
            <span>{label}</span>
          </SharedTooltipTrigger>
        );
      })}
    </ToggleGroup>
  );
}
