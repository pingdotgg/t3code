/**
 * The made-up Work Items, Milestones and Goals of a dev version, as whole records the server's
 * `moorage.work.put` takes: with their history, backdated, and by the made-up people who did it.
 */
import {
  type Goal,
  type ProductEntry,
  type Proof,
  SAMPLE_PRODUCTS,
  type WorkEvent,
  type WorkRow,
} from "../../packages/client-runtime/src/moorageSampleWork.ts";
import type {
  MoorageWorkActor,
  MoorageWorkGoal,
  MoorageWorkItem,
  MoorageWorkMilestone,
  MoorageWorkPutInput,
  MoorageWorkState,
} from "@t3tools/contracts";

const HOUR = 60 * 60 * 1000;
const AGENTS = new Set(["Claude", "Codex"]);

const actor = (name: string): MoorageWorkActor => ({
  type: AGENTS.has(name) ? "agent" : "person",
  name,
});

const EVENT_STATE: Partial<Record<WorkEvent["kind"], MoorageWorkState>> = {
  accepted: "accepted",
  started: "in_progress",
  merged: "landed",
  "on-dev": "on_dev",
  released: "released",
  done: "done",
  rejected: "rejected",
};

/** A full commit name for a made-up short one, so it reads the same in the item. */
const commitOf = (seed: string) =>
  [...seed.replace(/[^0-9a-f]/g, ""), ..."0".repeat(40)].join("").slice(0, 40);

interface Place {
  readonly product: string;
  readonly project: string;
  readonly repository: string;
}

/**
 * Every record of the samples with a number of its own. The samples reuse numbers across their
 * Projects, and the server has one sequence, so a repeat takes the next free number. `taken` are
 * numbers the server already gave to something else.
 */
function numbering(taken: ReadonlySet<number>) {
  const used = new Set(taken);
  // Below the numbers the server gives new items (10000 and up), so samples never mix with them.
  let next = Math.max(0, ...[...taken].filter((number) => number < 10000));
  const byProject = new Map<string, Map<number, number>>();
  const claim = (scope: string, number: number) => {
    const mapped = byProject.get(scope) ?? new Map<number, number>();
    byProject.set(scope, mapped);
    const known = mapped.get(number);
    if (known !== undefined) return known;
    let given = number;
    if (used.has(given)) {
      while (used.has(++next));
      given = next;
    }
    used.add(given);
    next = Math.max(next, given);
    mapped.set(number, given);
    return given;
  };
  const fresh = () => {
    while (used.has(++next));
    used.add(next);
    return next;
  };
  const of = (scope: string, number: number) => byProject.get(scope)?.get(number);
  return { claim, fresh, of };
}

/**
 * The records to put, and which items each example thread of that title works on: the script ties
 * them once it made the threads.
 */
export function exampleWork(
  places: ReadonlyMap<string, Place>,
  taken: ReadonlySet<number>,
  now: number,
): {
  readonly work: MoorageWorkPutInput;
  readonly threads: ReadonlyArray<{ readonly title: string; readonly number: number }>;
} {
  const at = (hoursAgo: number) => now - hoursAgo * HOUR;
  const numbers = numbering(taken);
  const listed = SAMPLE_PRODUCTS.flatMap((product) =>
    product.projects.flatMap((project) => {
      const place = places.get(project.slug);
      return place ? [{ product, project, place }] : [];
    }),
  );
  // Items first, then Milestones and Goals, so an item keeps its number where it can.
  for (const { project } of listed)
    for (const row of project.items) numbers.claim(project.slug, row.number);
  for (const { project } of listed)
    for (const milestone of project.milestones)
      numbers.claim(`milestone:${project.slug}`, Number(milestone.key));
  const products = new Set(listed.map(({ product }) => product));
  for (const product of products)
    for (const goal of product.goals) numbers.claim(`goal:${product.slug}`, Number(goal.key));

  const items: Array<MoorageWorkItem> = [];
  const threads: Array<{ readonly title: string; readonly number: number }> = [];
  for (const { product, project, place } of listed) {
    const numberOf = (number: number) => numbers.of(project.slug, number) ?? number;
    const goalOf = (key: string) => numbers.of(`goal:${product.slug}`, Number(key)) ?? null;
    for (const row of project.items)
      for (const { title } of row.record.threads ?? [])
        threads.push({ title, number: numberOf(row.number) });
    for (const row of project.items)
      items.push(
        ...itemOf(row, {
          number: numberOf(row.number),
          numberOf,
          keyOf: (key) => {
            const [slug, number] = key.split(":");
            return numbers.of(slug!, Number(number)) ?? null;
          },
          goal: row.record.goal === undefined ? null : goalOf(row.record.goal),
          covers: coversOf(project.items, row.number),
          place,
          at,
          fresh: numbers.fresh,
        }),
      );
  }
  const milestones = listed.flatMap(({ project, place }) =>
    project.milestones.map((milestone): MoorageWorkMilestone => ({
      id: `example-milestone-${project.slug}-${milestone.key}`,
      number: numbers.of(`milestone:${project.slug}`, Number(milestone.key))!,
      project: place.project,
      kind: "iteration",
      title: milestone.title,
      outcome: milestone.outcome,
      status: "active",
      targetStart: null,
      targetEnd: null,
      series: null,
      members: milestone.numbers.map((number) => numbers.of(project.slug, number) ?? number),
      version: 1,
      createdAt: at(2000),
      updatedAt: at(2000),
    })),
  );
  const goals = [...products].flatMap((product) => {
    const slug = listed.find((entry) => entry.product === product)!.place.product;
    return product.goals.map((goal) =>
      goalOf(goal, slug, numbers.of(`goal:${product.slug}`, Number(goal.key))!, at),
    );
  });
  return { work: { items, milestones, goals }, threads };
}

/** The requirements of the Feature above that this item covers. */
function coversOf(items: ReadonlyArray<WorkRow>, number: number) {
  const row = items.find((entry) => entry.number === number);
  const feature = items.find((entry) => entry.number === row?.record.feature);
  return Object.entries(feature?.record.requirementLinks ?? {}).flatMap(([id, links]) =>
    links.coveredBy === number ? [Number(id)] : [],
  );
}

function itemOf(
  row: WorkRow,
  context: {
    readonly number: number;
    readonly numberOf: (number: number) => number;
    readonly keyOf: (key: string) => number | null;
    readonly goal: number | null;
    readonly covers: ReadonlyArray<number>;
    readonly place: Place;
    readonly at: (hoursAgo: number) => number;
    readonly fresh: () => number;
  },
): ReadonlyArray<MoorageWorkItem> {
  const { record, detail } = row;
  const { at, place, number } = context;
  const events = [...(record.events ?? [])].sort((left, right) => right.hoursAgo - left.hoursAgo);
  const filed = events.find((event) => event.kind === "filed");
  const createdBy = actor(filed?.by ?? "Robin");
  const createdAt = at(filed?.hoursAgo ?? row.hoursAgo + 24);
  const pullRequestUrl = (pullRequest: number) => `https://${place.repository}/pull/${pullRequest}`;

  const decisions: Array<MoorageWorkItem["decisions"][number]> = [];
  const notes: Array<MoorageWorkItem["notes"][number]> = [];
  const timeline: Array<MoorageWorkItem["timeline"][number]> = [
    {
      sequence: 1,
      from: null,
      to: "proposed",
      revision: 1,
      by: createdBy,
      at: createdAt,
      why: null,
      decision: null,
      fact: null,
    },
  ];
  const moveTo = (
    to: MoorageWorkState,
    event: { readonly by: string; readonly hoursAgo: number },
    more: Partial<MoorageWorkItem["timeline"][number]> = {},
  ) => {
    const last = timeline.at(-1)!;
    if (last.to === to) return;
    timeline.push({
      sequence: timeline.length + 1,
      from: last.to,
      to,
      revision: last.revision + 1,
      by: actor(event.by),
      at: at(event.hoursAgo),
      why: null,
      decision: null,
      fact: null,
      ...more,
    });
  };
  for (const event of events) {
    if (event.kind === "note") {
      notes.push({
        sequence: notes.length + 1,
        text: event.words ?? "",
        by: actor(event.by),
        at: at(event.hoursAgo),
      });
      continue;
    }
    const to = EVENT_STATE[event.kind];
    if (to === undefined) continue;
    let decision: number | null = null;
    if (to === "accepted" || to === "rejected") {
      decisions.push({
        sequence: decisions.length + 1,
        status: to,
        way: "owner_words",
        words: event.words ?? null,
        correctsNumber: null,
        correctsLine: null,
        by: actor(event.by),
        at: at(event.hoursAgo),
      });
      decision = decisions.length;
    }
    moveTo(to, event, {
      decision,
      why: to === "done" ? (event.words ?? null) : null,
      fact:
        to === "landed" && event.pullRequest !== undefined
          ? { kind: "pull_request", reference: pullRequestUrl(event.pullRequest) }
          : null,
    });
  }
  // An item without its whole history still ends where the samples have it.
  moveTo(row.state, { by: "Robin", hoursAgo: row.hoursAgo });

  const requirements = (detail?.requirements ?? []).map((text, index) => ({
    id: index + 1,
    text,
    deferred: record.requirementLinks?.[index + 1]?.later === true,
  }));
  const acceptance = (detail?.acceptance ?? []).map((text, index) => ({
    id: index + 1,
    text,
    covers: requirements.flatMap(({ id }) =>
      record.requirementLinks?.[id]?.checkedBy?.includes(index + 1) ? [id] : [],
    ),
  }));

  const tasks = (record.tasks ?? []).map((task) => ({ task, number: context.fresh() }));
  const merged = events.find((event) => event.kind === "merged");
  const landings = Object.entries(record.proof ?? {}).flatMap(([line, proof]: [string, Proof]) => {
    const commit =
      proof.kind === "commit"
        ? commitOf(proof.id)
        : proof.kind === "pull-request"
          ? commitOf(`${number}${proof.number}`)
          : null;
    if (commit === null) return [];
    const task = tasks.find(({ task: entry }) => entry.proves === Number(line));
    return [
      {
        sequence: 0,
        line: Number(line),
        commit,
        revision: Math.max(1, timeline.find((entry) => entry.to === "accepted")?.revision ?? 1),
        task: task?.number ?? null,
        standing: "current" as const,
        by: actor(task?.task.who ?? "Claude"),
        at: at(merged?.hoursAgo ?? row.hoursAgo),
      },
    ];
  });
  landings.forEach((landing, index) => Object.assign(landing, { sequence: index + 1 }));

  const development = (record.pullRequests ?? []).map((pullRequest) => ({
    kind: "pull_request" as const,
    url: pullRequestUrl(pullRequest.number),
    state: pullRequest.state,
    title: pullRequest.title,
    by: actor("Claude"),
    at: at(
      events.find(
        (event) => event.kind === "pull-request" && event.pullRequest === pullRequest.number,
      )?.hoursAgo ?? row.hoursAgo,
    ),
  }));
  const links = [
    ...(record.related ?? []).flatMap((key) => {
      const other = context.keyOf(key);
      return other === null ? [] : [{ type: "related" as const, number: other }];
    }),
    ...(record.foundIn === undefined
      ? []
      : [{ type: "affects" as const, number: context.numberOf(record.foundIn) }]),
  ].map((link) => ({ ...link, reason: null, by: createdBy, at: createdAt }));
  const doneEvent = events.findLast((event) => event.kind === "done");
  const last = timeline.at(-1)!;

  const item: MoorageWorkItem = {
    id: `example-${number}`,
    number,
    aliases: [],
    kind: row.kind,
    title: row.title,
    state: row.state,
    product: place.product,
    project: place.project,
    parent: record.feature === undefined ? null : context.numberOf(record.feature),
    rank: null,
    area: row.area || null,
    tags: [],
    priority: row.priority,
    size: row.size,
    risk: "unspecified",
    impact: record.affects ?? "",
    origin: record.ask?.words ?? "",
    owner: null,
    collaborators: [],
    problem: { statement: detail?.problem ?? "", expectedOutcome: detail?.purpose ?? "" },
    scope: {
      included: (record.included ?? []).join("\n"),
      excluded: (record.notIncluded ?? []).join("\n"),
    },
    approach: record.approach ?? "",
    requirements,
    acceptance,
    nextRequirementId: requirements.length + 1,
    nextAcceptanceId: acceptance.length + 1,
    covers: context.covers,
    touches: [],
    revision: last.revision,
    archived: false,
    createdBy: record.ask ? actor(record.ask.by) : createdBy,
    createdAt,
    updatedAt: at(row.hoursAgo),
    goal: context.goal,
    hold: null,
    trigger: null,
    gateHistory: [],
    decisions,
    landings,
    notes,
    timeline,
    links,
    development,
    reviewFlags: [],
    done:
      row.state === "done"
        ? {
            by: actor(doneEvent?.by ?? "Robin"),
            at: at(doneEvent?.hoursAgo ?? row.hoursAgo),
            landings: landings.map(({ line, sequence }) => ({ line, sequence })),
          }
        : null,
  };
  const taskItems = tasks.map(({ task, number: taskNumber }): MoorageWorkItem => {
    const state: MoorageWorkState = task.state === "done" ? "landed" : "to_do";
    const who = task.who === undefined ? null : actor(task.who);
    return {
      ...item,
      id: `example-${taskNumber}`,
      number: taskNumber,
      kind: "task",
      title: task.title,
      state,
      parent: number,
      size: null,
      impact: "",
      origin: "",
      owner: who,
      problem: { statement: task.what ?? "", expectedOutcome: "" },
      scope: { included: "", excluded: "" },
      approach: "",
      requirements: [],
      acceptance: [],
      nextRequirementId: 1,
      nextAcceptanceId: 1,
      covers: [],
      revision: state === "landed" ? 2 : 1,
      goal: null,
      decisions: [],
      landings: [],
      notes: task.note
        ? [{ sequence: 1, text: task.note, by: who ?? createdBy, at: createdAt }]
        : [],
      timeline: [
        timeline[0]!,
        ...(state === "landed"
          ? [
              {
                ...timeline[0]!,
                sequence: 2,
                from: "to_do" as const,
                to: "landed" as const,
                revision: 2,
                by: who ?? createdBy,
                at: at(task.finishedHoursAgo ?? row.hoursAgo),
              },
            ]
          : []),
      ].map((entry, index) => (index === 0 ? { ...entry, to: "to_do" as const } : entry)),
      links: [],
      development: [],
      done: null,
    };
  });
  return [item, ...taskItems];
}

function goalOf(
  goal: Goal,
  product: string,
  number: number,
  at: (hoursAgo: number) => number,
): MoorageWorkGoal {
  const { measure } = goal;
  return {
    id: `example-goal-${number}`,
    number,
    product,
    name: goal.name,
    why: goal.why,
    retired: goal.retired === true,
    measure:
      measure.kind === "number"
        ? {
            ...measure,
            readings: measure.readings.map((reading) => ({
              at: at(reading.hoursAgo),
              value: reading.value,
            })),
          }
        : measure.kind === "by-hand"
          ? {
              kind: "by-hand",
              checks: measure.checks.map((check) => ({
                by: actor(check.by),
                at: at(check.hoursAgo),
                good: check.good,
                words: check.words ?? null,
              })),
            }
          : measure,
    events: goal.events.map((event) => ({
      kind: event.kind,
      by: actor(event.by),
      at: at(event.hoursAgo),
      words: event.words ?? null,
      thread: event.thread ?? null,
      target: event.target ?? null,
    })),
    version: 1,
  };
}

/** The sample Projects, by the repository a dev version's Products give them. */
export const SAMPLE_PROJECTS: ReadonlyArray<{
  readonly product: ProductEntry["name"];
  readonly slug: string;
  readonly repository: string;
}> = SAMPLE_PRODUCTS.flatMap((product) =>
  product.projects.map((project) => ({
    product: product.name,
    slug: project.slug,
    repository: project.repository,
  })),
);
