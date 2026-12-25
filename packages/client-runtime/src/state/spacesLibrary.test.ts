import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
} from "@t2code/contracts/auth";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { WS_METHODS } from "@t2code/contracts/rpc";
import {
  SpaceBlockId,
  SpaceId,
  SpaceMutationId,
  SpacePageId,
  SpaceReceiptEpoch,
  SpaceViewId,
  type SpaceCapability,
} from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { runAtomCommand } from "./runtime.ts";
import { createSpacesEnvironmentAtoms } from "./spaces.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
const env = EnvironmentId.make("target");
const operate: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const page = SpacePageId.make("page");
const metadata = {
  environmentId: env,
  mutationId: SpaceMutationId.make("write"),
  receiptEpoch: SpaceReceiptEpoch.make("epoch"),
};
const target = {
  pageId: page,
  blockId: SpaceBlockId.make("block"),
  viewId: SpaceViewId.make("view"),
};
const capabilityWith = (features: NonNullable<SpaceCapability["features"]>) =>
  ({ version: 2, limits: {}, features }) as SpaceCapability;

const read = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  Effect.gen(function* () {
    const unmount = registry.mount(atom);
    const exit = yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
      Effect.exit,
    );
    unmount();
    return { _tag: exit._tag };
  });

const harness = (features: NonNullable<SpaceCapability["features"]>) =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    registry.mount(sessions(env));
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    registry.set(sessions(env), AsyncResult.success(operate));
    const sent: Array<{ readonly method: string; readonly input: unknown }> = [];
    const answer = (method: string, result: unknown) => (input: unknown) =>
      Effect.sync(() => {
        sent.push({ method, input });
        return result;
      });
    const items = { items: [], catalogRevision: 0, nextCursor: null };
    const transport = {
      client: {
        [WS_METHODS.spacesPagesDuplicate]: answer("duplicate", { status: "saved" }),
        [WS_METHODS.spacesTemplatesSet]: answer("templates.set", {}),
        [WS_METHODS.spacesTemplatesList]: answer("templates.list", items),
        [WS_METHODS.spacesPagesListAll]: answer("listAll", items),
        [WS_METHODS.spacesSearch]: answer("search", { items: [] }),
        [WS_METHODS.spacesFormLinksGet]: answer("formLinks.get", { link: null }),
        [WS_METHODS.spacesFormLinksCreate]: answer("formLinks.create", {}),
        [WS_METHODS.spacesFormLinksStop]: answer("formLinks.stop", {}),
      },
    } as unknown as RpcSession;
    const supervisor = {
      target: { environmentId: env, label: "destination" },
      session: yield* SubscriptionRef.make(Option.some(transport)),
      state: yield* SubscriptionRef.make({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected" as const,
      }),
    } as unknown as EnvironmentSupervisor["Service"];
    const runtime = Atom.runtime(
      Layer.succeed(EnvironmentRegistry, {
        run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
          Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown, unknown, unknown>) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as unknown as EnvironmentRegistry["Service"]),
    );
    const capability = Atom.make<SpaceCapability | undefined>(capabilityWith(features));
    const spaces = createSpacesEnvironmentAtoms(runtime, { capabilityAtom: () => capability });
    return { registry, sent, spaces };
  });

describe("spaces library atoms", () => {
  const pageDuplicate = (features: NonNullable<SpaceCapability["features"]>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, sent, spaces } = yield* harness(features);
        const duplicated = yield* Effect.promise(() =>
          runAtomCommand(registry, spaces.duplicatePage, {
            environmentId: env,
            input: { ...metadata, pageId: page, includeSubpages: true },
          }),
        );
        const marked = yield* Effect.promise(() =>
          runAtomCommand(registry, spaces.setPageTemplate, {
            environmentId: env,
            input: { environmentId: env, pageId: page, template: true },
          }),
        );
        const listed = yield* read(
          registry,
          spaces.templates({ environmentId: env, input: { environmentId: env } }),
        );
        return {
          tags: [duplicated._tag, marked._tag, listed._tag],
          sent: sent.map((entry) => entry.method),
        };
      }),
    );

  it.effect("duplicate, template set and template list wait for pageDuplicate", () =>
    Effect.gen(function* () {
      expect(yield* pageDuplicate({ pageLibrary: true })).toEqual({
        tags: ["Failure", "Failure", "Failure"],
        sent: [],
      });
      expect(yield* pageDuplicate({ pageDuplicate: true })).toEqual({
        tags: ["Success", "Success", "Success"],
        sent: ["duplicate", "templates.set", "templates.list"],
      });
    }),
  );

  const libraryKeys = (features: NonNullable<SpaceCapability["features"]>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, sent, spaces } = yield* harness(features);
        yield* read(
          registry,
          spaces.allPages({
            environmentId: env,
            input: { environmentId: env, limit: 5, spaceId, sort },
          }),
        );
        yield* Effect.promise(() =>
          runAtomCommand(registry, spaces.search, {
            environmentId: env,
            input: { environmentId: env, query: "ab", prefix: true },
          }),
        );
        return sent.map((entry) => entry.input);
      }),
    );
  const spaceId = SpaceId.make("space");
  const sort = { by: "title", direction: "asc" } as const;

  it.effect("sends the library keys of the page list and search only with pageLibrary", () =>
    Effect.gen(function* () {
      expect(yield* libraryKeys({ search: true })).toEqual([
        { environmentId: env, limit: 5 },
        { environmentId: env, query: "ab" },
      ]);
      expect(yield* libraryKeys({ search: true, pageLibrary: true })).toEqual([
        { environmentId: env, limit: 5, spaceId, sort },
        { environmentId: env, query: "ab", prefix: true },
      ]);
    }),
  );

  const formLinks = (features: NonNullable<SpaceCapability["features"]>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, sent, spaces } = yield* harness(features);
        const got = yield* read(registry, spaces.formLink({ environmentId: env, input: target }));
        const created = yield* Effect.promise(() =>
          runAtomCommand(registry, spaces.createFormLink, { environmentId: env, input: target }),
        );
        const stopped = yield* Effect.promise(() =>
          runAtomCommand(registry, spaces.stopFormLink, { environmentId: env, input: target }),
        );
        return {
          tags: [got._tag, created._tag, stopped._tag],
          // The open link refreshes after its own create or stop, so the number of reads varies.
          writes: sent.map((entry) => entry.method).filter((method) => method !== "formLinks.get"),
          read: sent.some((entry) => entry.method === "formLinks.get"),
        };
      }),
    );

  it.effect("form links refuse without formLinks, then read, create and stop", () =>
    Effect.gen(function* () {
      expect(yield* formLinks({ pageDuplicate: true })).toEqual({
        tags: ["Failure", "Failure", "Failure"],
        writes: [],
        read: false,
      });
      expect(yield* formLinks({ formLinks: true })).toEqual({
        tags: ["Success", "Success", "Success"],
        writes: ["formLinks.create", "formLinks.stop"],
        read: true,
      });
    }),
  );
});
