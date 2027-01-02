import type { AgentAlert } from "@t3tools/contracts/agentAlert";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { enabledEnvironmentIds, type EnvironmentCatalogState } from "./connections.ts";
import { threadKey } from "./entities.ts";
import type { EnvironmentShellState } from "./environmentShells.ts";
import { type EnvironmentThreadShell, presentThreadShell } from "./models.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { isShownUnderParent } from "./threadShell.ts";

type AlertServer = Pick<
  ReturnType<typeof createServerEnvironmentAtoms>,
  "agentAlerts" | "configValueAtom"
>;
interface AlertThread {
  readonly raw: OrchestrationV2ThreadShell;
  readonly thread: EnvironmentThreadShell;
}

const visitedAt = ({ thread }: AlertThread) =>
  thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NEGATIVE_INFINITY;

/** One live stream per notification-enabled environment. The shell can arrive after the alert. */
export function watchAgentAlerts<State extends AlertThread, Messages>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly server: AlertServer;
  readonly live: () => boolean;
  readonly lookup: (threadId: ThreadId) => State | undefined;
  readonly onMissing?: (threadId: ThreadId) => void;
  readonly schedule: (show: (messages: Messages) => void) => void;
  readonly present: (state: State, alert: AgentAlert, messages: Messages) => void;
}) {
  const { registry, environmentId, server } = input;
  const pending = new Map<
    string,
    { alert: AgentAlert; baseline: number | undefined; presenting: boolean }
  >();
  const recent = new Set<string>();
  const finish = (key: string) => {
    pending.delete(key);
    if (recent.size === 64) recent.delete(recent.values().next().value!);
    recent.add(key);
  };
  const flush = () => {
    if (pending.size === 0 || !input.live()) return;
    for (const [key, item] of pending) {
      if (item.presenting) continue;
      const { alert } = item;
      const state = input.lookup(alert.threadId);
      if (!state) continue;
      if (state.thread.archivedAt !== null) {
        finish(key);
        continue;
      }
      // Preserve the visit at receipt across resync. A new thread starts at its first row.
      item.baseline ??= visitedAt(state);
      const baseline = item.baseline;
      item.presenting = true;
      input.schedule((messages) => {
        if (pending.get(key) !== item) return;
        item.presenting = false;
        if (!input.live()) return;
        const current = input.lookup(alert.threadId);
        if (!current) return;
        finish(key);
        // The agent can send an explicit alert and then complete the run quietly.
        if (
          current.thread.archivedAt !== null ||
          current.raw.latestRunStopRequested ||
          effectiveSnoozed(current.thread, { now: DateTime.formatIso(DateTime.nowUnsafe()) }) ||
          visitedAt(current) > baseline
        )
          return;
        input.present(current, alert, messages);
      });
    }
  };

  const subscribe = () => {
    let initial = true;
    return registry.subscribe(
      server.agentAlerts({ environmentId, input: {} }),
      (result) => {
        // The immediate value is a replay. Live streams keep waiting even after success.
        const replay = initial;
        initial = false;
        if (!AsyncResult.isSuccess(result)) return;
        const alert = result.value;
        const key = JSON.stringify([alert.threadId, alert.id]);
        if (recent.has(key) || pending.has(key)) return;
        if (replay) return finish(key);
        if (pending.size === 32) finish(pending.keys().next().value!);
        const state = input.lookup(alert.threadId);
        pending.set(key, { alert, baseline: state && visitedAt(state), presenting: false });
        if (state) flush();
        else input.onMissing?.(alert.threadId);
      },
      { immediate: true },
    );
  };
  let stop: (() => void) | null = null;
  const stopConfig = registry.subscribe(
    server.configValueAtom(environmentId),
    (config) => {
      const advertised = config?.environment.capabilities.agentAlerts === true;
      if (advertised === (stop !== null)) return;
      stop?.();
      pending.clear();
      stop = advertised ? subscribe() : null;
    },
    { immediate: true },
  );
  return {
    flush,
    pendingThreadIds: () =>
      pending.size === 0
        ? null
        : new Set(Array.from(pending.values(), ({ alert }) => alert.threadId)),
    dispose() {
      stopConfig();
      stop?.();
      pending.clear();
    },
  };
}

/** Only an opted-in foreground device should count as a listener for Claude. */
export function watchForegroundAgentAlerts(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly catalog: Atom.Atom<EnvironmentCatalogState>;
  readonly server: AlertServer;
  readonly shell: (id: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly hiddenThreadKeys: Atom.Atom<ReadonlySet<string>>;
  readonly delegatedUnderParent: Atom.Atom<ReadonlySet<string>>;
  readonly active: () => boolean;
  readonly hasPermission: () => Promise<boolean>;
  readonly onScreen: () => string | undefined | null;
  readonly present: (
    alert: AgentAlert & { environmentId: EnvironmentId; title: string; deepLink: string },
  ) => void;
}) {
  const { registry } = input;
  const watch = (environmentId: EnvironmentId) => {
    const shell = input.shell(environmentId);
    const alerts = watchAgentAlerts({
      registry,
      environmentId,
      server: input.server,
      live: () => registry.get(shell).status === "live",
      lookup: (id) => {
        const { snapshot } = registry.get(shell);
        if (Option.isNone(snapshot)) return;
        const raw = snapshot.value.threads.find((row) => row.id === id);
        if (raw) return { raw, thread: presentThreadShell(environmentId, raw) };
      },
      schedule: (show) => show(undefined),
      present: ({ raw, thread }, alert) => {
        const ref = { environmentId, threadId: alert.threadId };
        const deepLink = `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(alert.threadId)}`;
        if (
          !input.active() ||
          input.onScreen() === deepLink ||
          registry.get(input.hiddenThreadKeys).has(threadKey(ref)) ||
          (!raw.lineage.sideChat &&
            isShownUnderParent(ref, raw.lineage, registry.get(input.delegatedUnderParent)))
        )
          return;
        input.present({ ...alert, environmentId, title: thread.title, deepLink });
      },
    });
    const stopShell = registry.subscribe(shell, alerts.flush);
    return () => {
      stopShell();
      alerts.dispose();
    };
  };
  const watched = new Map<EnvironmentId, () => void>();
  let stopCatalog: (() => void) | undefined;
  let generation = 0;
  const dispose = () => {
    generation++;
    stopCatalog?.();
    stopCatalog = undefined;
    for (const stop of watched.values()) stop();
    watched.clear();
  };
  const refresh = async () => {
    if (!input.active()) return dispose();
    const current = ++generation;
    // Android can register a push token even when presentation is disabled.
    const allowed = await input.hasPermission().catch(() => false);
    if (generation !== current) return;
    if (!allowed || !input.active()) return dispose();
    if (stopCatalog) return;
    stopCatalog = registry.subscribe(
      input.catalog,
      (catalog) => {
        const enabled = new Set(enabledEnvironmentIds(catalog));
        for (const [id, stop] of watched) {
          if (enabled.has(id)) continue;
          stop();
          watched.delete(id);
        }
        for (const id of enabled) {
          if (!watched.has(id)) watched.set(id, watch(id));
        }
      },
      { immediate: true },
    );
  };
  return { refresh, dispose };
}
