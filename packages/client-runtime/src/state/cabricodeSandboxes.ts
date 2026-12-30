/** The sandboxes a member launches in the CabriCode cloud from what their organization approved. */
import type {
  CabriCodeOrgId,
  CabriCodeSandbox,
  CabriCodeSandboxLaunchInput,
  CabriCodeSandboxStatus,
} from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type Msg, msg } from "gt-i18n";

import { type ManagedRelaySession, managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { makeCloudClient, signedInTarget } from "./cabricodeCloudClient.ts";
import { createRuntimeCommand } from "./runtime.ts";

/** A provisioner takes from seconds to minutes. Only while someone looks at the list. */
const REFRESH_MS = 10_000;

interface SandboxTarget {
  readonly orgId: CabriCodeOrgId;
  readonly instanceId: string;
}

export function createSandboxAtoms<R, E>(
  runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>,
  options: { readonly label: string; readonly relayUrl: () => string },
) {
  const { label, relayUrl } = options;
  const clientFor = Effect.fnUntraced(function* (session: ManagedRelaySession | null) {
    const target = yield* signedInTarget(relayUrl(), session);
    return (yield* makeCloudClient(target.relayUrl, target.sessionJwt)).sandboxesClient;
  });

  const templatesAtom = Atom.family((orgId: CabriCodeOrgId) =>
    runtime
      .atom((get) =>
        clientFor(get(managedRelaySessionAtom)).pipe(
          Effect.flatMap((client) => client.listTemplates({ params: { orgId } })),
          Effect.map(({ templates }) => templates),
        ),
      )
      .pipe(Atom.withLabel(`${label}:sandbox-templates:${orgId}`)),
  );

  /** The signed-in person's own, active ones first. */
  const sandboxesAtom = Atom.family((orgId: CabriCodeOrgId) =>
    runtime
      .atom((get) =>
        clientFor(get(managedRelaySessionAtom)).pipe(
          Effect.flatMap((client) => client.list({ params: { orgId }, query: {} })),
          Effect.map(({ sandboxes }) => sandboxes),
        ),
      )
      .pipe(Atom.withRefresh(REFRESH_MS), Atom.withLabel(`${label}:sandboxes:${orgId}`)),
  );

  /** Also after a refusal, which often means that the list on screen is out of date. */
  const refreshed =
    (registry: AtomRegistry.AtomRegistry, orgId: CabriCodeOrgId) =>
    <A, F, S>(effect: Effect.Effect<A, F, S>) =>
      Effect.ensuring(
        effect,
        Effect.sync(() => registry.refresh(sandboxesAtom(orgId))),
      );

  /** Answers once the provisioner has. What it refuses comes back as a sandbox that failed. */
  const launch = createRuntimeCommand(runtime, {
    label: `${label}:launch-sandbox`,
    execute: (
      input: { readonly orgId: CabriCodeOrgId; readonly sandbox: CabriCodeSandboxLaunchInput },
      registry,
    ) =>
      clientFor(registry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((client) =>
          client.launch({ params: { orgId: input.orgId }, payload: input.sandbox }),
        ),
        refreshed(registry, input.orgId),
      ),
  });

  /** Starts the idle timeout over. */
  const extend = createRuntimeCommand(runtime, {
    label: `${label}:extend-sandbox`,
    execute: (params: SandboxTarget, registry) =>
      clientFor(registry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((client) => client.heartbeat({ params })),
        refreshed(registry, params.orgId),
      ),
  });

  const stop = createRuntimeCommand(runtime, {
    label: `${label}:stop-sandbox`,
    execute: (params: SandboxTarget, registry) =>
      clientFor(registry.get(managedRelaySessionAtom)).pipe(
        Effect.flatMap((client) => client.stop({ params })),
        refreshed(registry, params.orgId),
      ),
  });

  return { templatesAtom, sandboxesAtom, launch, extend, stop };
}

/** It can be extended and stopped. One that is `stopping` can be neither. */
export const isLiveSandbox = ({ status }: Pick<CabriCodeSandbox, "status">) =>
  status === "provisioning" || status === "running";
export const hasSandboxEnded = ({ status }: Pick<CabriCodeSandbox, "status">) =>
  status === "stopped" || status === "failed";

export const SANDBOX_STATUS_LABELS: Record<CabriCodeSandboxStatus, string | Msg> = {
  provisioning: msg({ context: "state of a cloud sandbox" })`Starting`,
  running: msg({ context: "state of a cloud sandbox" })`Running`,
  stopping: msg({ context: "state of a cloud sandbox" })`Stopping`,
  stopped: msg({ context: "state of a cloud sandbox" })`Stopped`,
  failed: msg({ context: "state of a cloud sandbox" })`Failed`,
};
