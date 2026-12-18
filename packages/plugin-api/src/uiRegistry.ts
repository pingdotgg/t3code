import type { ComponentType } from "react";

import type {
  ComposerIntent,
  PullRequestCodeViewProps,
  ComposerSurfaceProps,
  ComposerValidationResult,
  UiContribution,
} from "./ui.ts";
import {
  decodeUiPluginSelection,
  uiContributionId,
  validateUiPluginIdentity,
  type UiContributionDeclaration,
  type UiPluginRelease,
  type UiPluginSelection,
} from "./uiRelease.ts";

export interface UiDiagnostic {
  readonly pluginId: string;
  readonly contributionId?: string;
  readonly stage: "load" | "activation" | "render" | "validation" | "cleanup";
  readonly message: string;
}

export interface RegisteredUiComponent {
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly Component: ComponentType<ComposerSurfaceProps>;
}

export interface RegisteredPullRequestCodeView {
  readonly id: string;
  readonly label: string;
  readonly Component: ComponentType<PullRequestCodeViewProps>;
}

export interface ComposerUiRegistrySnapshot {
  readonly pullRequestCodeViews: ReadonlyArray<RegisteredPullRequestCodeView>;
  readonly toolbar: ReadonlyArray<RegisteredUiComponent>;
  readonly decorators: ReadonlyArray<RegisteredUiComponent>;
  readonly replacement: RegisteredUiComponent | null;
  readonly missingRequiredValidators: ReadonlyArray<string>;
  readonly diagnostics: ReadonlyArray<UiDiagnostic>;
  readonly disposed: boolean;
}

export interface ComposerUiRegistry {
  readonly register: (release: UiPluginRelease, module: unknown) => () => void;
  readonly markUnavailable: (pluginId: string, error: unknown) => void;
  readonly reportRenderFailure: (contributionId: string, error: unknown) => void;
  readonly getSnapshot: () => ComposerUiRegistrySnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly validate: (intent: ComposerIntent) => ComposerValidationResult;
  readonly dispose: () => void;
}

interface PlannedContribution {
  readonly id: string;
  readonly release: UiPluginRelease;
  readonly declaration: UiContributionDeclaration;
}

interface Registration {
  readonly contributions: ReadonlyMap<string, UiContribution>;
  readonly cleanup: () => void;
}

function orderContributions(selection: UiPluginSelection): ReadonlyArray<PlannedContribution> {
  const declared = selection.plugins.flatMap(({ enabled, release }) =>
    release.contributions.map((declaration) => ({
      id: uiContributionId(release.pluginId, declaration.localId),
      release,
      declaration,
      enabled,
    })),
  );
  const byId = new Map(declared.map((entry) => [entry.id, entry]));
  const entries = declared.filter((entry) => entry.enabled);
  const edges = new Map(entries.map((entry) => [entry.id, new Set<string>()]));
  const indegree = new Map(entries.map((entry) => [entry.id, 0]));
  const addEdge = (from: string, to: string) => {
    const source = byId.get(from);
    const target = byId.get(to);
    if (!source || !target)
      throw new Error(`Unknown UI contribution ordering dependency '${!source ? from : to}'.`);
    if (source.declaration.kind !== target.declaration.kind)
      throw new Error("UI contribution ordering dependencies must have the same kind.");
    if (!source.enabled || !target.enabled) return;
    const outgoing = edges.get(from)!;
    if (!outgoing.has(to)) {
      outgoing.add(to);
      indegree.set(to, indegree.get(to)! + 1);
    }
  };
  for (const entry of entries) {
    for (const before of entry.declaration.before ?? []) addEdge(entry.id, before);
    for (const after of entry.declaration.after ?? []) addEdge(after, entry.id);
  }
  const compare = (a: PlannedContribution, b: PlannedContribution) =>
    a.declaration.order - b.declaration.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const available = entries.filter((entry) => indegree.get(entry.id) === 0).sort(compare);
  const ordered: PlannedContribution[] = [];
  while (available.length > 0) {
    const current = available.shift()!;
    ordered.push(current);
    for (const next of edges.get(current.id)!) {
      const remaining = indegree.get(next)! - 1;
      indegree.set(next, remaining);
      if (remaining === 0) available.push(byId.get(next)!);
    }
    available.sort(compare);
  }
  if (ordered.length !== entries.length)
    throw new Error("UI contribution ordering contains a cycle.");
  return Object.freeze(ordered);
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const allow = Object.freeze({ decision: "allow" } as const);

export function createComposerUiRegistry(input: UiPluginSelection): ComposerUiRegistry {
  const selection = decodeUiPluginSelection(input);
  const planned = orderContributions(selection);
  const selected = new Map(
    selection.plugins
      .filter((entry) => entry.enabled)
      .map(({ release }) => [release.pluginId, release]),
  );
  const registrations = new Map<string, Registration>();
  const diagnostics = new Map<string, UiDiagnostic>();
  const failedRenders = new Set<string>();
  const listeners = new Set<() => void>();
  let disposed = false;

  const record = (diagnostic: UiDiagnostic) => {
    const key = `${diagnostic.stage}:${diagnostic.contributionId ?? diagnostic.pluginId}`;
    diagnostics.set(key, Object.freeze(diagnostic));
  };
  const implementation = (entry: PlannedContribution) =>
    registrations.get(entry.release.pluginId)?.contributions.get(entry.declaration.localId);
  const missingValidators = () =>
    planned
      .filter(
        (entry) =>
          entry.declaration.kind === "composer.intent.validate" &&
          entry.declaration.required === true &&
          !implementation(entry),
      )
      .map((entry) => entry.id);
  const buildSnapshot = (): ComposerUiRegistrySnapshot => {
    const toolbar: RegisteredUiComponent[] = [];
    const pullRequestCodeViews: RegisteredPullRequestCodeView[] = [];
    const decorators: RegisteredUiComponent[] = [];
    let replacement: RegisteredUiComponent | null = null;
    for (const entry of planned) {
      const contribution = implementation(entry);
      if (
        !contribution ||
        contribution.kind === "composer.intent.validate" ||
        failedRenders.has(entry.id)
      )
        continue;
      if (contribution.kind === "pull-request.code-view") {
        if (entry.declaration.kind === contribution.kind) {
          pullRequestCodeViews.push(
            Object.freeze({
              id: entry.id,
              label: entry.declaration.label,
              Component: contribution.Component,
            }),
          );
        }
        continue;
      }
      const component = Object.freeze({
        id: entry.id,
        pluginId: entry.release.pluginId,
        releaseId: entry.release.releaseId,
        Component: contribution.Component,
      });
      switch (contribution.kind) {
        case "toolbar":
          toolbar.push(component);
          break;
        case "decorator":
          decorators.push(component);
          break;
        case "replacement":
          if (selection.selectedReplacement === entry.id) replacement = component;
          break;
      }
    }
    return Object.freeze({
      toolbar: Object.freeze(toolbar),
      pullRequestCodeViews: Object.freeze(pullRequestCodeViews),
      decorators: Object.freeze(decorators),
      replacement,
      missingRequiredValidators: Object.freeze(missingValidators()),
      diagnostics: Object.freeze([...diagnostics.values()]),
      disposed,
    });
  };
  let snapshot = buildSnapshot();
  const publish = () => {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
  };
  const runCleanups = (pluginId: string, cleanups: ReadonlyArray<() => void>) => {
    for (let index = cleanups.length - 1; index >= 0; index--) {
      try {
        cleanups[index]!();
      } catch (error) {
        record({ pluginId, stage: "cleanup", message: errorMessage(error) });
      }
    }
  };

  return Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    register: (release: UiPluginRelease, module: unknown) => {
      if (disposed) throw new Error("The composer UI registry is disposed.");
      const expected = selected.get(release.pluginId);
      if (
        !expected ||
        expected.releaseId !== release.releaseId ||
        expected.hostApiVersion !== release.hostApiVersion
      )
        throw new Error("The UI release is not selected.");
      if (registrations.has(release.pluginId))
        throw new Error(`UI plugin '${release.pluginId}' is already active.`);
      const cleanups: Array<() => void> = [];
      let acceptingCleanups = true;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        acceptingCleanups = false;
        runCleanups(release.pluginId, cleanups);
      };
      try {
        const plugin = validateUiPluginIdentity(module, expected);
        const activated: unknown = plugin.activate?.((finalizer) => {
          if (typeof finalizer !== "function")
            throw new Error("A UI activation cleanup must be a function.");
          if (acceptingCleanups) cleanups.push(finalizer);
          else runCleanups(release.pluginId, [finalizer]);
        });
        acceptingCleanups = false;
        if (activated !== undefined) {
          if (activated instanceof Promise) void activated.catch(() => {});
          throw new Error("UI activation must complete synchronously and register owned cleanup.");
        }
        const registration: Registration = {
          contributions: new Map(
            plugin.contributions.map((entry) => [entry.localId, Object.freeze({ ...entry })]),
          ),
          cleanup,
        };
        registrations.set(release.pluginId, registration);
        for (const [key, diagnostic] of diagnostics)
          if (diagnostic.pluginId === release.pluginId) diagnostics.delete(key);
        for (const entry of expected.contributions)
          failedRenders.delete(uiContributionId(release.pluginId, entry.localId));
        publish();
        return () => {
          if (registrations.get(release.pluginId) !== registration) return;
          registrations.delete(release.pluginId);
          cleanup();
          publish();
        };
      } catch (error) {
        cleanup();
        record({ pluginId: release.pluginId, stage: "activation", message: errorMessage(error) });
        publish();
        throw error;
      }
    },
    markUnavailable: (pluginId: string, error: unknown) => {
      if (!selected.has(pluginId)) throw new Error(`UI plugin '${pluginId}' is not selected.`);
      const registration = registrations.get(pluginId);
      registrations.delete(pluginId);
      registration?.cleanup();
      record({ pluginId, stage: "load", message: errorMessage(error) });
      publish();
    },
    reportRenderFailure: (contributionId: string, error: unknown) => {
      const entry = planned.find((candidate) => candidate.id === contributionId);
      if (
        !entry ||
        entry.declaration.kind === "composer.intent.validate" ||
        failedRenders.has(contributionId)
      )
        return;
      failedRenders.add(contributionId);
      record({
        pluginId: entry.release.pluginId,
        contributionId,
        stage: "render",
        message: errorMessage(error),
      });
      publish();
    },
    validate: (intent: ComposerIntent): ComposerValidationResult => {
      if (intent.submissionTarget === "pending-user-input") return allow;
      if (disposed)
        return Object.freeze({
          decision: "reject",
          message: "Composer validation is unavailable because its registry is disposed.",
        });
      const missing = snapshot.missingRequiredValidators[0];
      if (missing !== undefined)
        return Object.freeze({
          decision: "reject",
          contributionId: missing,
          message: `Required composer validation '${missing}' is unavailable.`,
        });
      const captured: ComposerIntent = Object.freeze({
        ...intent,
        snapshot: Object.freeze({ ...intent.snapshot }),
      });
      for (const entry of planned) {
        const contribution = implementation(entry);
        if (contribution?.kind !== "composer.intent.validate") continue;
        try {
          const result: unknown = contribution.validate(captured);
          if (typeof result === "object" && result !== null && "decision" in result) {
            if (result.decision === "allow") continue;
            if (
              result.decision === "reject" &&
              "message" in result &&
              typeof result.message === "string" &&
              result.message.trim().length > 0
            ) {
              return Object.freeze({
                decision: "reject",
                contributionId: entry.id,
                message: result.message,
              });
            }
          }
          if (result instanceof Promise) void result.catch(() => {});
          throw new Error("Composer validation must return a synchronous allow or reject result.");
        } catch (error) {
          record({
            pluginId: entry.release.pluginId,
            contributionId: entry.id,
            stage: "validation",
            message: errorMessage(error),
          });
          publish();
          return Object.freeze({
            decision: "reject",
            contributionId: entry.id,
            message: `Composer validation '${entry.id}' failed.`,
          });
        }
      }
      return allow;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      const active = [...registrations.values()];
      registrations.clear();
      for (let index = active.length - 1; index >= 0; index--) active[index]!.cleanup();
      publish();
      listeners.clear();
    },
  });
}
