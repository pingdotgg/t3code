import {
  type EnvironmentId,
  type MoorageWorkActor,
  type MoorageWorkItem,
  MoorageWorkUnavailableError,
  PROVIDER_DISPLAY_NAMES,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import * as WorkStore from "../WorkStore.ts";
import { type WorkItemRef, WorkToolkit } from "./tools.ts";

const NAME_MAX = 120;

/**
 * The agent as Work keeps it: its name carries the thread's title, because the history shows only
 * the name, and `thread` keeps where it ran for good.
 */
const agentActor = (input: {
  readonly agent: string;
  readonly client: string;
  readonly threadTitle: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): MoorageWorkActor => {
  const title = input.threadTitle?.trim();
  const named = title ? `${input.agent} in “${title}”` : input.agent;
  return {
    type: "agent",
    name: named.length <= NAME_MAX ? named : `${named.slice(0, NAME_MAX - 2)}…”`,
    client: input.client.slice(0, NAME_MAX),
    thread: { environmentId: input.environmentId, threadId: input.threadId },
  };
};

const refOf = (item: MoorageWorkItem): WorkItemRef => ({
  number: item.number,
  kind: item.kind,
  title: item.title,
  state: item.state,
  revision: item.revision,
});

const CHANGED_PARTS = [
  ["parent", "the parent"],
  ["title", "the title"],
  ["area", "the area"],
  ["priority", "the priority"],
  ["size", "the size"],
  ["impact", "the impact"],
  ["origin", "the origin"],
  ["problem", "the problem"],
  ["scope", "the scope"],
  ["approach", "the approach"],
  ["requirements", "the requirements"],
  ["acceptance", "the acceptance lines"],
] as const;

/** An agent's change leaves a note, so the history says which agent changed what. */
const changeNote = (input: Partial<Record<(typeof CHANGED_PARTS)[number][0], unknown>>) => {
  const parts = CHANGED_PARTS.flatMap(([key, words]) => (input[key] === undefined ? [] : [words]));
  if (parts.length === 0) return undefined;
  const listed =
    parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `Changed ${listed}.`;
};

const requirementLines = (
  requirements:
    | ReadonlyArray<{
        readonly id?: number | undefined;
        readonly text: string;
        readonly deferred?: boolean | undefined;
      }>
    | undefined,
) =>
  requirements?.map(({ id, text, deferred }) => ({
    ...(id === undefined ? {} : { id }),
    text,
    deferred: deferred ?? false,
  }));

const acceptanceLines = (
  acceptance:
    | ReadonlyArray<{
        readonly id?: number | undefined;
        readonly text: string;
        readonly covers?: ReadonlyArray<number> | undefined;
      }>
    | undefined,
) =>
  acceptance?.map(({ id, text, covers }) => ({
    ...(id === undefined ? {} : { id }),
    text,
    covers: covers ?? [],
  }));

const make = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(WorkStore.WorkStore);
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);
  const providers = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);

  const work = Effect.fn("WorkTools.work")(function* () {
    yield* McpInvocationContext.requireMcpCapability("work");
    if (Option.isNone(store))
      return yield* new MoorageWorkUnavailableError({ operation: "elsewhere" });
    return store.value;
  });

  /** The calling thread's agent, stamped on everything it changes. */
  const caller = Effect.fn("WorkTools.caller")(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
      Effect.flatMap((invocation) => McpInvocationContext.requireThreadScope(invocation, "Work")),
    );
    const { threadId, providerInstanceId } = scope.thread;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
    const instance = Option.isNone(providers)
      ? undefined
      : yield* providers.value.getInstance(providerInstanceId);
    const agent =
      instance?.displayName ||
      (instance === undefined ? undefined : PROVIDER_DISPLAY_NAMES[instance.driverKind]) ||
      providerInstanceId;
    return {
      environmentId: scope.environmentId,
      threadId,
      actor: agentActor({
        agent,
        client: providerInstanceId,
        threadTitle: shell?.title,
        environmentId: scope.environmentId,
        threadId,
      }),
    };
  });

  return {
    work_list: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const listed = yield* service.list;
        const final = new Set(
          listed.kinds.flatMap((kind) =>
            kind.states.filter((state) => state.final).map((state) => `${kind.key}:${state.key}`),
          ),
        );
        const query = input.query?.toLowerCase().replace(/^#/, "");
        const matched = listed.items
          .filter(
            (item) =>
              (input.project === undefined || item.project === input.project) &&
              (input.kind === undefined || item.kind === input.kind) &&
              (input.state === undefined || item.state === input.state) &&
              (input.finished === true ||
                (!item.archived && !final.has(`${item.kind}:${item.state}`))) &&
              (query === undefined ||
                String(item.number) === query ||
                item.title.toLowerCase().includes(query)),
          )
          .reverse();
        const limit = input.limit ?? 50;
        const projectList = Option.isNone(products)
          ? []
          : (yield* products.value.list.pipe(
              Effect.orElseSucceed(() => ({ products: [], revision: 0 })),
            )).products.flatMap((product) =>
              product.projects.map((project) => ({
                slug: project.slug,
                name: project.name,
                product: product.slug,
                repository: project.repository,
                areas: product.areas,
              })),
            );
        return {
          items: matched.slice(0, limit).map((item) => ({
            number: item.number,
            kind: item.kind,
            title: item.title,
            state: item.state,
            project: item.project,
            parent: item.parent,
            area: item.area,
          })),
          more: matched.length > limit,
          milestones: listed.milestones
            .filter(
              (milestone) =>
                (input.project === undefined || milestone.project === input.project) &&
                (input.finished === true || milestone.status !== "closed"),
            )
            .map((milestone) => ({
              number: milestone.number,
              project: milestone.project,
              title: milestone.title,
              status: milestone.status,
              members: milestone.members,
            })),
          projects: projectList.filter(
            (project) => input.project === undefined || project.slug === input.project,
          ),
        };
      }),
    ),
    work_read: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const listed = yield* service.list;
        const milestone = listed.milestones.find(({ number }) => number === input.number);
        if (milestone !== undefined) return { milestone, threads: [] };
        const read = yield* service.get(input.number);
        return {
          item: read.item,
          tasks: read.tasks,
          threads: (listed.threads ?? [])
            .filter((tie) => tie.number === input.number)
            .map(({ environmentId, threadId, how }) => ({ environmentId, threadId, how })),
        };
      }),
    ),
    work_file: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const { actor, environmentId, threadId } = yield* caller();
        const { requirements, acceptance, ...rest } = input;
        const requirementList = requirementLines(requirements);
        const acceptanceList = acceptanceLines(acceptance);
        const item = yield* service.create(
          {
            ...rest,
            ...(requirementList === undefined ? {} : { requirements: requirementList }),
            ...(acceptanceList === undefined ? {} : { acceptance: acceptanceList }),
          },
          actor,
        );
        yield* service.tie({ number: item.number, environmentId, threadId, how: "filed" }, actor);
        return refOf(item);
      }),
    ),
    work_update: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const { actor } = yield* caller();
        const { requirements, acceptance, ...rest } = input;
        const requirementList = requirementLines(requirements);
        const acceptanceList = acceptanceLines(acceptance);
        const item = yield* service.update(
          {
            ...rest,
            ...(requirementList === undefined ? {} : { requirements: requirementList }),
            ...(acceptanceList === undefined ? {} : { acceptance: acceptanceList }),
          },
          actor,
        );
        const note = changeNote(input);
        if (note !== undefined) yield* service.addNote({ number: item.number, text: note }, actor);
        return refOf(item);
      }),
    ),
    work_decide: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const { actor } = yield* caller();
        return refOf(yield* service.decide(input, actor));
      }),
    ),
    work_mark_done: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const { actor } = yield* caller();
        return refOf(yield* service.markDone(input, actor));
      }),
    ),
    work_note: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const { actor } = yield* caller();
        const note = yield* service.addNote(input, actor);
        return { number: input.number, sequence: note.sequence };
      }),
    ),
    work_record_landing: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const { actor } = yield* caller();
        return refOf(yield* service.recordLanding(input, actor));
      }),
    ),
    work_link_pull_request: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const { actor } = yield* caller();
        return refOf(yield* service.linkPullRequest(input, actor));
      }),
    ),
    work_attach: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const service = yield* work();
        const { actor, environmentId, threadId } = yield* caller();
        const tie = yield* service.tie(
          { number: input.number, environmentId, threadId, how: "worked_on" },
          actor,
        );
        return { number: tie.number, how: tie.how };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof WorkToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(WorkToolkit, make);
