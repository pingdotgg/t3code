import { EnvironmentId, type PeerLinkName } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { type CloudMove, createCloudMoves, subagentsRunInCloud } from "./cloudMove.ts";

const laptop = EnvironmentId.make("laptop");
const link = (id: string, cloudThreads?: true): PeerLinkName => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  ...(cloudThreads ? { cloudThreads } : {}),
});
const environment = (
  label: string,
  input: { cloud?: true; phase?: string; subagents?: true } = {},
) =>
  ({
    entry: { target: { label } },
    connection: { phase: input.phase ?? "connected" },
    serverConfig: {
      environment: {
        capabilities: {
          peerLinks: true,
          ...(input.cloud ? { cloudThreads: true } : {}),
          ...(input.subagents ? { cloudSubagents: true } : {}),
        },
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

describe("running subagents in the cloud", () => {
  const cloud = environment("My cloud", { cloud: true, subagents: true });
  const current = environment("Laptop", { subagents: true });
  it.each([
    [
      "a computer linked to a cloud this app does not know",
      [link("cloud", true)],
      {},
      current,
      "move",
    ],
    ["a cloud this app knows has to be linked first", [], { cloud }, current, "connect"],
    ["ordinary machines only", [link("vps")], { vps: environment("VPS") }, current, undefined],
    ["a server that would drop the setting", [link("cloud", true)], {}, undefined, undefined],
    ["the cloud itself", [link("cloud", true)], {}, cloud, undefined],
  ])("%s", (_name, links, others, own, kind) => {
    const { registry, moves } = cloudMovesWith(links, others, own);
    expect(registry.get(moves.subagentCloudsAtom).get(laptop)?.kind).toBe(kind);
  });

  it("is only on where the setting is on and the cloud is linked", () => {
    const desk = EnvironmentId.make("desk");
    const move = (kind: "move" | "connect"): CloudMove => ({
      kind,
      environmentId: EnvironmentId.make("cloud"),
      label: "Cloud",
    });
    const clouds = new Map([
      [laptop, move("move")],
      [desk, move("connect")],
    ]);
    const on = (environmentId: EnvironmentId) => ({ environmentId, subagentsInCloud: true });
    expect(subagentsRunInCloud(clouds, [on(laptop)])).toBe(true);
    expect(subagentsRunInCloud(clouds, [on(desk)])).toBe(false);
    expect(subagentsRunInCloud(clouds, [on(laptop), on(desk)])).toBeNull();
  });
});
