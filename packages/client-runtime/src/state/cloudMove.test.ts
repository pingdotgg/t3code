import { EnvironmentId, type PeerLinkName } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { createCloudMoves } from "./cloudMove.ts";

const laptop = EnvironmentId.make("laptop");
const link = (id: string, cloudThreads?: true): PeerLinkName => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  ...(cloudThreads ? { cloudThreads } : {}),
});
const environment = (label: string, input: { cloud?: true; phase?: string } = {}) =>
  ({
    entry: { target: { label } },
    connection: { phase: input.phase ?? "connected" },
    serverConfig: {
      environment: {
        capabilities: { peerLinks: true, ...(input.cloud ? { cloudThreads: true } : {}) },
      },
    },
  }) as unknown as EnvironmentPresentation;

const cloudMovesWith = (
  links: ReadonlyArray<PeerLinkName> | null,
  others: Readonly<Record<string, EnvironmentPresentation>> = {},
  own = environment("Laptop"),
) => {
  const registry = AtomRegistry.make();
  const permitted = { permissionAtom: () => Atom.make(true) };
  const names = Atom.make(links === null ? AsyncResult.initial() : AsyncResult.success({ links }));
  const moves = createCloudMoves({
    registry,
    presentationsAtom: Atom.make(
      new Map([
        [laptop, own],
        ...Object.entries(others).map(([id, other]) => [EnvironmentId.make(id), other] as const),
      ]),
    ),
    peerLinks: { names: () => names, link: permitted } as never,
    handoff: { start: permitted } as never,
    mint: async () => Result.fail("unused"),
  });
  return { registry, moves };
};

const offered = (...input: Parameters<typeof cloudMovesWith>) => {
  const { registry, moves } = cloudMovesWith(...input);
  return registry.get(moves.cloudMoveAtom(laptop));
};

describe("what Move to cloud does", () => {
  const cloud = environment("My cloud", { cloud: true });
  it.each([
    ["a linked cloud is moved to", offered([link("vps"), link("cloud", true)]), "move"],
    [
      "several linked clouds leave the choice",
      offered([link("a", true), link("b", true)]),
      "choose",
    ],
    ["a cloud not linked yet is connected first", offered([link("vps")], { cloud }), "connect"],
    ["a cloud an older server links to is moved to", offered([link("cloud")], { cloud }), "move"],
    ["links still loading offer nothing, so none is replaced", offered(null, { cloud }), undefined],
    [
      "a cloud this app is not connected to cannot be linked",
      offered([], { cloud: environment("My cloud", { cloud: true, phase: "offline" }) }),
      undefined,
    ],
    ["no cloud offers nothing", offered([link("vps")]), undefined],
    [
      "a thread in the cloud is not moved to one",
      offered([link("cloud", true)], {}, cloud),
      undefined,
    ],
  ])("%s", (_name, move, kind) => {
    expect(move?.kind).toBe(kind);
  });
});

describe("whether settings about a cloud show", () => {
  it.each([
    ["a computer linked to a cloud this app does not know", [link("cloud", true)], {}, true],
    ["a cloud this app knows", [], { cloud: environment("My cloud", { cloud: true }) }, true],
    ["ordinary machines only", [link("vps")], { vps: environment("VPS") }, false],
  ])("%s", (_name, links, others, shows) => {
    const { registry, moves } = cloudMovesWith(links, others);
    expect(registry.get(moves.hasCloudAtom)).toBe(shows);
  });
});
