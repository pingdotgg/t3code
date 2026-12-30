import {
  type PrState,
  type SocietyAgent,
  type SocietyProject,
  type Todo,
  type TodoPatch,
  type TodoPhase,
  type TurnStatus,
  todoOrder,
  todoPhase,
} from "../protocol/index.ts";

/**
 * Pure, browser-safe Board layout math: nearer the middle is sooner and bigger, depending only on
 * to-do ids, order, and forms so streaming agents never move boxes.
 */

/** Live: a large lifted box. Next: a flat slip. Later: a one-line chip. More: the "+N more" chip. */
export type BoxForm = "live" | "next" | "later" | "more";

export const BOX_SIZE: Record<BoxForm, { w: number; h: number }> = {
  live: { w: 332, h: 218 },
  next: { w: 236, h: 88 },
  later: { w: 172, h: 30 },
  more: { w: 96, h: 30 },
};

/** Space between boxes, world pixels. */
export const BOX_GAP = 16;

/** Below this zoom boxes become captions of a fixed screen size (design 5.5). */
export const CAPTION_ZOOM = 0.58;
/** Below this zoom live captions drop their second line. */
export const FAR_ZOOM = 0.3;

/** A to-do with what its box shows. */
export interface OrderedTodo {
  todo: Todo;
  phase: TodoPhase;
}

/** Pending T3 requests waiting on a person: by agent id or T3 thread id. */
export type PendingRequestInput = ReadonlySet<string> | readonly string[] | Record<string, boolean>;

/** A pull request's state for one agent: bare, or the snapshot's `{ url, state }`. */
export type PrStateInput = PrState | { url: string; state: PrState } | null;

/** What {@link phaseOf} needs from the store besides the to-dos. */
export interface PhaseTables {
  agents: Record<string, SocietyAgent>;
  /** Agents (or their T3 threads) with requests still waiting on a person. */
  pendingRequestThreadIds?: PendingRequestInput;
  /** Pull request states by agent id (or T3 thread id). */
  prStates?: Record<string, PrStateInput>;
  /** Per agent, how its last finished turn ended. */
  lastTurnStatuses?: Record<string, TurnStatus>;
  /** The clock, in milliseconds; unused by the pure rules, kept for callers that age entries. */
  nowMs?: number;
}

function isPendingArray(value: PendingRequestInput): value is readonly string[] {
  return Array.isArray(value);
}

function isPendingSet(value: PendingRequestInput): value is ReadonlySet<string> {
  return value instanceof Set;
}

function normalizePending(
  input: PendingRequestInput | undefined,
): Set<string> | Record<string, boolean> | undefined {
  if (input === undefined) return undefined;
  if (isPendingArray(input)) return new Set<string>(input);
  if (isPendingSet(input)) return new Set<string>(input);
  return input;
}

function normalizePrStates(
  input: Record<string, PrStateInput> | undefined,
): Record<string, PrState | null> | undefined {
  if (input === undefined) return undefined;
  const out: Record<string, PrState | null> = {};
  for (const [key, value] of Object.entries(input)) {
    out[key] = value === null ? null : typeof value === "string" ? value : value.state;
  }
  return out;
}

/**
 * Memoized agent projection for the Board: keeps object identity stable unless a Board-visible
 * field changes so streaming turns never trigger unnecessary layout recomputation.
 */
export function boardAgents(): (tables: {
  agents: Record<string, SocietyAgent>;
  todos: Record<string, Todo>;
}) => Record<string, SocietyAgent> {
  const held = new Map<string, { key: string; agent: SocietyAgent }>();
  let last: Record<string, SocietyAgent> | null = null;
  let read: { agents: Record<string, SocietyAgent>; todos: Record<string, Todo> } | null = null;
  return ({ agents, todos }) => {
    if (last && read && read.agents === agents && read.todos === todos) return last;
    read = { agents, todos };
    const working = new Set<string>();
    const handed = new Set<string>();
    for (const t of Object.values(todos)) {
      if (t.state === "done" || t.deleted_at) continue;
      if (t.agent_id) working.add(t.agent_id);
      if (t.handed_to) handed.add(t.handed_to);
    }
    const out: Record<string, SocietyAgent> = {};
    let same = last !== null && Object.keys(last).length === Object.keys(agents).length;
    for (const a of Object.values(agents)) {
      const live = working.has(a.id) || handed.has(a.id);
      // An idle agent on a to-do keeps its last change too: how long it has been idle decides
      // whether its to-do rests (RESTING_AFTER_MS). An idle row does not churn, so this costs
      // nothing while others stream; a working agent's times stay out of the key.
      const resting = working.has(a.id) && a.activity === "idle";
      const key = JSON.stringify([
        a.address,
        a.kind,
        a.t3_project_id,
        a.title,
        a.t3_thread_id,
        a.settled,
        live ? a.activity : null,
        handed.has(a.id) ? a.brief : null,
        handed.has(a.id) || resting ? a.updated_at : null,
      ]);
      const h = held.get(a.id);
      const agent = h && h.key === key ? h.agent : a;
      if (agent !== h?.agent) held.set(a.id, { key, agent });
      out[a.id] = agent;
      if (last?.[a.id] !== agent) same = false;
    }
    // An agent that has gone is forgotten, so what is held never outgrows the table.
    if (held.size > Object.keys(agents).length)
      for (const id of held.keys()) if (!(id in agents)) held.delete(id);
    if (same && last) return last;
    last = out;
    return out;
  };
}

/** The id a new to-do shows under until the daemon saves it (`Actions.createTodo`). */
export const LOCAL_TODO_PREFIX = "tdo_local";

/**
 * Whether a to-do is still being added: the store does not know its id yet, so nothing can act
 * on it (start, mark done, assign, delete) until its saved copy takes over.
 */
export function isUnsaved(id: string): boolean {
  return id.startsWith(LOCAL_TODO_PREFIX);
}

/** Live phases: a to-do an agent is linked to and that is not done. */
export function isLivePhase(phase: TodoPhase): boolean {
  return (
    phase === "needs" ||
    phase === "failed" ||
    phase === "working" ||
    phase === "stopped" ||
    phase === "idle" ||
    phase === "review" ||
    phase === "settled" ||
    phase === "deleted"
  );
}

/**
 * How long a to-do's agent must have been idle, unchanged, before the to-do rests: drawn as a
 * slip rather than a live box (design 5.2). A chat that finished and was never settled would
 * otherwise keep a large box on the board forever. A day: work left overnight still shows whole
 * in the morning.
 */
export const RESTING_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a to-do rests (design 5.2): it is idle, and its agent has not changed for more than
 * {@link RESTING_AFTER_MS}. Only `idle` rests: what needs you, failed, works, stopped, is in
 * review or lost its agent never does. A display rule only; nothing about the to-do changes.
 */
export function isResting(
  item: OrderedTodo,
  agent: SocietyAgent | undefined,
  now: number,
): boolean {
  if (item.phase !== "idle" || !agent) return false;
  const since = Date.parse(agent.updated_at);
  return Number.isFinite(since) && now - since > RESTING_AFTER_MS;
}

/** The ids of the to-dos that rest at `now`, in the order given. */
export function restingIds(
  items: readonly OrderedTodo[],
  agents: Record<string, SocietyAgent>,
  now: number,
): Set<string> {
  const out = new Set<string>();
  for (const item of items) {
    const id = item.todo.agent_id;
    if (item.phase === "idle" && id && isResting(item, agents[id], now)) out.add(item.todo.id);
  }
  return out;
}

const NONE: ReadonlySet<string> = new Set();

/** The phase of one to-do, from the store's tables. */
export function phaseOf(todo: Todo, tables: PhaseTables): TodoPhase {
  const pending = normalizePending(tables.pendingRequestThreadIds);
  const prStates = normalizePrStates(tables.prStates);
  return todoPhase(todo, {
    agents: tables.agents,
    ...(pending !== undefined ? { pendingRequestThreadIds: pending } : {}),
    ...(prStates !== undefined ? { prStates } : {}),
    ...(tables.lastTurnStatuses !== undefined ? { lastTurnStatuses: tables.lastTurnStatuses } : {}),
    ...(tables.nowMs !== undefined ? { nowMs: tables.nowMs } : {}),
  });
}

function isTodoArray(value: Record<string, Todo> | readonly Todo[]): value is readonly Todo[] {
  return Array.isArray(value);
}

/**
 * Every to-do that is not done, in the urgency order of design 5.2: what needs you, failures,
 * running work, in review, handed over, then not started, most recently touched first. Ties go
 * by id, so the order is the same however the to-dos were listed. Soft-deleted to-dos are left
 * out.
 */
export function orderTodos(
  todos: Record<string, Todo> | readonly Todo[],
  tables: PhaseTables,
): OrderedTodo[] {
  const out: OrderedTodo[] = [];
  for (const todo of isTodoArray(todos) ? todos : Object.values(todos)) {
    if (todo.state === "done" || todo.deleted_at) continue;
    out.push({ todo, phase: phaseOf(todo, tables) });
  }
  out.sort(
    (a, b) =>
      todoOrder(
        { phase: a.phase, touched_at: a.todo.touched_at, started_at: a.todo.started_at },
        { phase: b.phase, touched_at: b.todo.touched_at, started_at: b.todo.started_at },
      ) || (a.todo.id < b.todo.id ? -1 : a.todo.id > b.todo.id ? 1 : 0),
  );
  return out;
}

/** How many finished to-dos are loaded at a time: at first, and per "Show older" in the drawer. */
export const DONE_PAGE = 50;

/**
 * Finished to-dos, newest first, for the Done drawer: in the store's own order for its pages
 * (`done_at`, or `updated_at` for one without it, then id), so a page of older ones lands below.
 */
export function doneTodos(todos: Record<string, Todo>): Todo[] {
  return Object.values(todos)
    .filter((t) => t.state === "done" && !t.deleted_at)
    .sort((a, b) => {
      const x = a.done_at ?? a.updated_at;
      const y = b.done_at ?? b.updated_at;
      if (x !== y) return y > x ? 1 : -1;
      return b.id > a.id ? 1 : b.id < a.id ? -1 : 0;
    });
}

/** What the top bar counts (design 3). Handed-over to-dos count as working. */
export interface BoardCounts {
  needs: number;
  failed: number;
  working: number;
  review: number;
  toStart: number;
  /** Everything not done. */
  open: number;
}

export function boardCounts(items: readonly OrderedTodo[]): BoardCounts {
  const c: BoardCounts = { needs: 0, failed: 0, working: 0, review: 0, toStart: 0, open: 0 };
  for (const { phase } of items) {
    c.open++;
    if (phase === "needs") c.needs++;
    else if (phase === "failed") c.failed++;
    else if (phase === "working" || phase === "handed") c.working++;
    else if (phase === "review") c.review++;
    else if (phase === "open") c.toStart++;
  }
  return c;
}

/** Which to-dos a top-bar count flies to, in turn. */
export type CountKind = "needs" | "failed" | "working" | "review";

export function inCount(kind: CountKind, phase: TodoPhase): boolean {
  if (kind === "working") return phase === "working" || phase === "handed";
  return phase === kind;
}

/** One project's rows in the List grouped by project (design 5.3). */
export interface ListGroup {
  /** The project's cluster key ({@link clusterKey}): what a collapsed group is remembered by. */
  key: string;
  /** null: the to-dos with no project. */
  projectId: string | null;
  /** In the order they were given (the urgency order). */
  items: OrderedTodo[];
  needs: number;
  failed: number;
}

/**
 * The List grouped by project: each group in the order its most urgent to-do comes in the
 * urgency order, which is the order projects first appear in `items`; no project takes its place
 * by the same rule. Inside a group the to-dos keep the order they were given in.
 */
export function groupByProject(items: readonly OrderedTodo[]): ListGroup[] {
  const groups = new Map<string | null, ListGroup>();
  for (const item of items) {
    const projectId = item.todo.t3_project_id ?? null;
    let group = groups.get(projectId);
    if (!group) {
      group = { key: clusterKey(projectId), projectId, items: [], needs: 0, failed: 0 };
      groups.set(projectId, group);
    }
    group.items.push(item);
    if (item.phase === "needs") group.needs++;
    else if (item.phase === "failed") group.failed++;
  }
  return [...groups.values()];
}

export interface PackOptions {
  /** Live boxes per row of the core block. */
  perRow: number;
  /** How many not-started to-dos are slips; the rest are chips. */
  next: number;
  /** How many chips show before "+N more" (that chip included). */
  later: number;
  /** Horizontal distance is divided by this when measuring nearness, so clusters grow wide. */
  aspect: number;
  /** Names the cluster, for its "+N more" chip and its remembered expansion. */
  key: string;
  /** "+N more" was opened: every chip shows, and the chip offers to show fewer. */
  all: boolean;
  /**
   * To-dos that rest ({@link restingIds}): live, but drawn as slips right after the live core,
   * before handed-over and not-started ones, outside the slip quota. Given, not read from the
   * clock, so the layout stays pure.
   */
  resting?: ReadonlySet<string>;
}

/** All together: one cluster, rows of three live boxes, six slips and 25 chips (design 5.2). */
export const ALL_TOGETHER: Omit<PackOptions, "all"> = {
  perRow: 3,
  next: 6,
  later: 25,
  aspect: 1.75,
  key: "all",
};

/** What {@link boxForm} needs to say which form one to-do takes. */
export interface BoxFormOptions {
  /** To-dos that rest ({@link restingIds}): live, but drawn as slips. */
  resting?: ReadonlySet<string>;
  /** How many not-started to-dos are slips; the rest are chips (default {@link ALL_TOGETHER.next}). */
  next?: number;
  /** Handed-over to-dos before this one: they take from the slip quota first. */
  handedBefore?: number;
  /** Not-started to-dos before this one, in urgency order. */
  openBefore?: number;
}

/**
 * The form one to-do takes, as {@link packSystem} draws it: live work is a live box (a slip when
 * resting), handed-over work and the first `next` not-started to-dos are slips, and the rest are
 * one-line chips.
 */
export function boxForm(item: OrderedTodo, options: BoxFormOptions = {}): BoxForm {
  if (isLivePhase(item.phase)) return (options.resting ?? NONE).has(item.todo.id) ? "next" : "live";
  if (item.phase === "handed") return "next";
  const quota = Math.max(0, (options.next ?? ALL_TOGETHER.next) - (options.handedBefore ?? 0));
  return (options.openBefore ?? 0) < quota ? "next" : "later";
}

/** A box with its place: centre and size, world pixels. */
export interface PlacedBox {
  id: string;
  form: BoxForm;
  x: number;
  y: number;
  w: number;
  h: number;
  /** The to-do; absent for the "+N more" chip. */
  item?: OrderedTodo;
  /** A slip alone at the centre of a cluster with nothing live: its caption keeps its title. */
  centre?: boolean;
  /** For the "+N more" chip. */
  more?: { key: string; count: number; showingAll: boolean };
}

export const moreId = (key: string) => `more:${key}`;

/**
 * Packs a cluster's to-dos deterministically around the centre in urgency order: live boxes form a
 * central block, then remaining items take the nearest touching free slot (`BOX_GAP` apart).
 */
export function packSystem(items: readonly OrderedTodo[], o: PackOptions): PlacedBox[] {
  const resting = o.resting ?? NONE;
  const live = items.filter((i) => isLivePhase(i.phase) && !resting.has(i.todo.id));
  const rests = items.filter((i) => isLivePhase(i.phase) && resting.has(i.todo.id));
  const handed = items.filter((i) => i.phase === "handed");
  const open = items.filter((i) => i.phase === "open");
  const nextCount = Math.max(0, o.next - handed.length);
  // Resting slips come first and are outside the quota: they are live work, only quiet.
  const nextList = [...rests, ...handed, ...open.slice(0, nextCount)];
  let rest = open.slice(nextCount);

  const placed: PlacedBox[] = [];
  const grid = new Grid();
  const put = (box: PlacedBox) => {
    placed.push(box);
    grid.add(box);
  };

  let core: Array<{ item: OrderedTodo; form: BoxForm }> = live.map((item) => ({
    item,
    form: "live",
  }));
  let centreSlip = false;
  if (core.length === 0 && nextList.length > 0) {
    core = [{ item: nextList.shift() as OrderedTodo, form: "next" }];
    centreSlip = true;
  }
  // The core: rows of at most perRow, centred.
  const rows: Array<typeof core> = [];
  for (let i = 0; i < core.length; i += o.perRow) rows.push(core.slice(i, i + o.perRow));
  const rowH = (r: typeof core) => Math.max(...r.map((c) => BOX_SIZE[c.form].h));
  const totalH = rows.reduce((s, r) => s + rowH(r), 0) + BOX_GAP * Math.max(0, rows.length - 1);
  let y = -totalH / 2;
  for (const r of rows) {
    const w = r.reduce((s, c) => s + BOX_SIZE[c.form].w, 0) + BOX_GAP * (r.length - 1);
    let x = -w / 2;
    const h = rowH(r);
    for (const c of r) {
      const s = BOX_SIZE[c.form];
      put({
        id: c.item.todo.id,
        form: c.form,
        x: x + s.w / 2,
        y: y + h / 2,
        w: s.w,
        h: s.h,
        item: c.item,
        ...(centreSlip ? { centre: true } : {}),
      });
      x += s.w + BOX_GAP;
    }
    y += h + BOX_GAP;
  }

  const capped = !o.all && rest.length > o.later;
  const hidden = capped ? rest.length - (o.later - 1) : 0;
  if (capped) rest = rest.slice(0, o.later - 1);
  const queue: Array<{ form: BoxForm; item?: OrderedTodo; more?: PlacedBox["more"] }> = [
    ...nextList.map((item) => ({ form: "next" as const, item })),
    ...rest.map((item) => ({ form: "later" as const, item })),
  ];
  if (hidden > 0 || (o.all && rest.length > o.later))
    queue.push({ form: "more", more: { key: o.key, count: hidden, showingAll: hidden === 0 } });

  for (const q of queue) {
    const s = BOX_SIZE[q.form];
    let best: { x: number; y: number; d: number } | null = null;
    for (const p of placed) {
      const dx = (p.w + s.w) / 2 + BOX_GAP;
      const dy = (p.h + s.h) / 2 + BOX_GAP;
      const ax = (p.w - s.w) / 2;
      const ay = (p.h - s.h) / 2;
      for (const [ox, oy] of [
        [dx, 0],
        [dx, -ay],
        [dx, ay],
        [-dx, 0],
        [-dx, -ay],
        [-dx, ay],
        [0, -dy],
        [-ax, -dy],
        [ax, -dy],
        [0, dy],
        [-ax, dy],
        [ax, dy],
      ] as const) {
        const cx = p.x + ox;
        const cy = p.y + oy;
        const d = Math.hypot(cx / o.aspect, cy) + (Math.atan2(cx, -cy) + Math.PI) * 0.01;
        if (best && d >= best.d) continue;
        if (!grid.hits(cx, cy, s.w, s.h)) best = { x: cx, y: cy, d };
      }
    }
    const at = best ?? { x: 0, y: 0 };
    put({
      id: q.item ? q.item.todo.id : moreId(o.key),
      form: q.form,
      x: at.x,
      y: at.y,
      w: s.w,
      h: s.h,
      ...(q.item ? { item: q.item } : {}),
      ...(q.more ? { more: q.more } : {}),
    });
  }
  return placed;
}

/**
 * Placed boxes by area, so asking whether a place is free looks only at boxes nearby: packing
 * 300 to-dos stays quick. Each box is filed under every cell its gap-widened rectangle touches.
 */
class Grid {
  static readonly CELL = 256;
  readonly #cells = new Map<string, PlacedBox[]>();

  #range(x0: number, x1: number): [number, number] {
    return [Math.floor(x0 / Grid.CELL), Math.floor(x1 / Grid.CELL)];
  }

  add(b: PlacedBox): void {
    const [i0, i1] = this.#range(b.x - b.w / 2 - BOX_GAP, b.x + b.w / 2 + BOX_GAP);
    const [j0, j1] = this.#range(b.y - b.h / 2 - BOX_GAP, b.y + b.h / 2 + BOX_GAP);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const key = `${i},${j}`;
        const cell = this.#cells.get(key);
        if (cell) cell.push(b);
        else this.#cells.set(key, [b]);
      }
  }

  /** Whether a box of this size at this centre would come closer than the gap to one placed. */
  hits(x: number, y: number, w: number, h: number): boolean {
    const [i0, i1] = this.#range(x - w / 2, x + w / 2);
    const [j0, j1] = this.#range(y - h / 2, y + h / 2);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++)
        for (const p of this.#cells.get(`${i},${j}`) ?? [])
          if (
            Math.abs(p.x - x) < (p.w + w) / 2 + BOX_GAP - 0.5 &&
            Math.abs(p.y - y) < (p.h + h) / 2 + BOX_GAP - 0.5
          )
            return true;
    return false;
  }
}

/**
 * Inside a project (design 5.2): live boxes in one column, four slips, seven chips and then
 * "+N more", a little wider than All together.
 */
export const PROJECT_CLUSTER: Omit<PackOptions, "all" | "key"> = {
  perRow: 1,
  next: 4,
  later: 7,
  aspect: 1.9,
};

/** A cluster narrower than this is widened, so a project with one to-do still reads as a place. */
const MIN_CLUSTER_W = 600;
/** Space inside a region around its cluster, and the band at its top for the name. */
export const REGION_PAD = 54;
export const REGION_TOP = 46;
/** Space between regions. */
export const REGION_GAP = 34;
/** Regions spread wider than tall, like the window. */
const REGION_ASPECT = 1.75;

/** The cluster key of a project ("+N more" and its remembered expansion); null is Unassigned. */
export const clusterKey = (projectId: string | null): string =>
  projectId === null ? "project:none" : `project:${projectId}`;

/**
 * How wide a region's name may be, world pixels: the region less the label's inset on both
 * sides. Zoomed out, the name is drawn larger than the world around it, so without this limit it
 * runs over the next region (a narrow window's map); its counts give way first.
 */
export const labelRoom = (r: Pick<Region, "x" | "w" | "label">): number =>
  Math.max(0, r.w - 2 * (r.label.x - (r.x - r.w / 2)));

/** A project's place on the map: a rectangle around its cluster, and what its name says. */
export interface Region {
  /** `region:` and the cluster key; never a to-do's id. */
  id: string;
  projectId: string | null;
  key: string;
  /** Centre and size, world pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Where the name starts: the top left of the label, world pixels. */
  label: { x: number; y: number };
  /** Live and handed over. */
  underWay: number;
  toStart: number;
  needs: number;
  failed: number;
}

/** Where everything sits in one arrangement: boxes, and the regions of the map (none otherwise). */
export interface BoardLayout {
  boxes: PlacedBox[];
  regions: Region[];
}

/**
 * Packs one cluster per project via {@link packSystem} in `projectOrder` (Unassigned last),
 * placing each region at the nearest free slot `REGION_GAP` apart. Pure and deterministic.
 */
export function packProjects(
  items: readonly OrderedTodo[],
  projectOrder: readonly string[],
  expanded: readonly string[] = [],
  resting: ReadonlySet<string> = NONE,
): BoardLayout {
  const groups = new Map<string | null, OrderedTodo[]>();
  for (const item of items) {
    const p = item.todo.t3_project_id ?? null;
    const list = groups.get(p);
    if (list) list.push(item);
    else groups.set(p, [item]);
  }
  const rank = new Map(projectOrder.map((id, i) => [id, i]));
  const order = [...groups.keys()].sort((a, b) => {
    if (a === null || b === null) return a === null ? 1 : -1;
    const ra = rank.get(a) ?? Number.POSITIVE_INFINITY;
    const rb = rank.get(b) ?? Number.POSITIVE_INFINITY;
    if (ra !== rb) return ra - rb;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  type Placed = { x: number; y: number; w: number; h: number };
  const rects: Placed[] = [];
  const hits = (c: Placed) =>
    rects.some(
      (p) =>
        Math.abs(p.x - c.x) < (p.w + c.w) / 2 + REGION_GAP - 1 &&
        Math.abs(p.y - c.y) < (p.h + c.h) / 2 + REGION_GAP - 1,
    );
  const boxes: PlacedBox[] = [];
  const regions: Region[] = [];
  for (const projectId of order) {
    const list = groups.get(projectId) as OrderedTodo[];
    const key = clusterKey(projectId);
    // One column of live boxes keeps captions apart when zoomed out, but a project with many live
    // to-dos would become a tower: from four, they go two abreast.
    const liveCount = list.filter(
      (i) => isLivePhase(i.phase) && i.todo.agent_id !== null && !resting.has(i.todo.id),
    ).length;
    const nodes = packSystem(list, {
      ...PROJECT_CLUSTER,
      perRow: liveCount > 3 ? 2 : PROJECT_CLUSTER.perRow,
      key,
      all: expanded.includes(key),
      resting,
    });
    const b = bounds(nodes) as Bounds;
    if (b.maxX - b.minX < MIN_CLUSTER_W) {
      const grow = (MIN_CLUSTER_W - (b.maxX - b.minX)) / 2;
      b.minX -= grow;
      b.maxX += grow;
    }
    const w = b.maxX - b.minX + REGION_PAD * 2;
    const h = b.maxY - b.minY + REGION_PAD * 2 + REGION_TOP;
    let best: (Placed & { d: number }) | null =
      rects.length === 0 ? { x: 0, y: 0, w, h, d: 0 } : null;
    for (const q of rects) {
      const dx = (q.w + w) / 2 + REGION_GAP;
      const dy = (q.h + h) / 2 + REGION_GAP;
      const ax = (q.w - w) / 2;
      const ay = (q.h - h) / 2;
      for (const [ox, oy] of [
        [dx, 0],
        [dx, -ay],
        [dx, ay],
        [-dx, 0],
        [-dx, -ay],
        [-dx, ay],
        [0, -dy],
        [-ax, -dy],
        [ax, -dy],
        [0, dy],
        [-ax, dy],
        [ax, dy],
      ] as const) {
        const c = { x: q.x + ox, y: q.y + oy, w, h };
        const d = Math.hypot(c.x / REGION_ASPECT, c.y) + (Math.atan2(c.x, -c.y) + Math.PI) * 0.01;
        if (best && d >= best.d) continue;
        if (!hits(c)) best = { ...c, d };
      }
    }
    const at = best ?? { x: 0, y: 0 };
    rects.push({ x: at.x, y: at.y, w, h });
    const cx = at.x - (b.minX + b.maxX) / 2;
    const cy = at.y + REGION_TOP / 2 - (b.minY + b.maxY) / 2;
    for (const n of nodes) boxes.push({ ...n, x: n.x + cx, y: n.y + cy });
    const live = list.filter((i) => isLivePhase(i.phase));
    regions.push({
      id: `region:${key}`,
      projectId,
      key,
      x: at.x,
      y: at.y,
      w,
      h,
      label: { x: at.x - w / 2 + 46, y: at.y - h / 2 + 30 },
      underWay: live.length + list.filter((i) => i.phase === "handed").length,
      toStart: list.filter((i) => i.phase === "open").length,
      needs: live.filter((i) => i.phase === "needs").length,
      failed: live.filter((i) => i.phase === "failed").length,
    });
  }
  // The map is centred on the middle of its regions.
  const all = bounds(regions);
  if (all) {
    const sx = (all.minX + all.maxX) / 2;
    const sy = (all.minY + all.maxY) / 2;
    for (const n of boxes) {
      n.x -= sx;
      n.y -= sy;
    }
    for (const r of regions) {
      r.x -= sx;
      r.y -= sy;
      r.label = { x: r.label.x - sx, y: r.label.y - sy };
    }
  }
  return { boxes, regions };
}

/** What {@link layoutBoard} takes: the store's tables and the view's remembered expansions. */
export interface BoardLayoutInput {
  todos: Record<string, Todo> | readonly Todo[];
  agents: Record<string, SocietyAgent>;
  pendingRequestThreadIds?: PendingRequestInput;
  prStates?: PhaseTables["prStates"];
  lastTurnStatuses?: PhaseTables["lastTurnStatuses"];
  /** The projects in sidebar order; regions go in this order, then any other in id order. */
  projectOrder?: readonly string[];
  /** Cluster keys whose "+N more" is open. */
  expanded?: readonly string[];
  /** To-dos that rest ({@link restingIds}). */
  resting?: ReadonlySet<string>;
  /** Group to-dos into project regions (default true); false packs them all together. */
  regions?: boolean;
  /** The clock, in milliseconds. */
  now?: number;
}

/** Everything the Board draws: the urgency order, the boxes and the regions of the map. */
export interface BoardLayoutResult extends BoardLayout {
  /** Every open to-do, in urgency order. */
  ordered: OrderedTodo[];
}

/**
 * The Board's whole layout in one pure call: orders the open to-dos from the store's tables and
 * packs them, by project into regions or all together. The same tables and expansions always
 * give the same layout.
 */
export function layoutBoard(input: BoardLayoutInput): BoardLayoutResult {
  const tables: PhaseTables = {
    agents: input.agents,
    ...(input.pendingRequestThreadIds !== undefined
      ? { pendingRequestThreadIds: input.pendingRequestThreadIds }
      : {}),
    ...(input.prStates !== undefined ? { prStates: input.prStates } : {}),
    ...(input.lastTurnStatuses !== undefined ? { lastTurnStatuses: input.lastTurnStatuses } : {}),
    ...(input.now !== undefined ? { nowMs: input.now } : {}),
  };
  const ordered = orderTodos(input.todos, tables);
  const resting = input.resting ?? NONE;
  const expanded = input.expanded ?? [];
  if (input.regions === false) {
    return {
      ordered,
      boxes: packSystem(ordered, {
        ...ALL_TOGETHER,
        all: expanded.includes(ALL_TOGETHER.key),
        resting,
      }),
      regions: [],
    };
  }
  const { boxes, regions } = packProjects(ordered, input.projectOrder ?? [], expanded, resting);
  return { ordered, boxes, regions };
}

/** What a region's name says under it: "2 under way, 5 to start". */
export function regionCounts(r: Pick<Region, "underWay" | "toStart">): string {
  const parts: string[] = [];
  if (r.underWay > 0) parts.push(`${r.underWay} under way`);
  if (r.toStart > 0) parts.push(`${r.toStart} to start`);
  return parts.join(", ");
}

/** The region under a world point, for a box dropped on the map. */
export function regionAt(regions: readonly Region[], x: number, y: number): Region | null {
  return regions.find((r) => Math.abs(x - r.x) <= r.w / 2 && Math.abs(y - r.y) <= r.h / 2) ?? null;
}

/**
 * A region's uneven rounded outline (the prototype's `blob`), as a `border-radius`: eight radii
 * between 20% and 32%, a stable function of the project, so its shape never changes.
 */
export function regionOutline(key: string): string {
  const r = (k: number) => {
    const text = `${key}${k}`;
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return 20 + Math.round(((h >>> 0) / 4294967296) * 12);
  };
  return `${r(1)}% ${r(2)}% ${r(3)}% ${r(4)}% / ${r(5)}% ${r(6)}% ${r(7)}% ${r(8)}%`;
}

/** The levels of detail of design 5.5. */
export type DetailLevel = "boxes" | "captions" | "map";

/** How far above the fit-everything zoom the whole-map level reaches. */
export const MAP_LEVEL_SPAN = 1.18;

/**
 * Chooses the Board's level of detail at `zoom`: boxes from {@link CAPTION_ZOOM} up, whole-map
 * dots near `fitZoom` (or below {@link FAR_ZOOM} when fitZoom is tiny), and captions in between.
 */
export function detailLevel(zoom: number, fitZoom: number | null): DetailLevel {
  if (zoom >= CAPTION_ZOOM) return "boxes";
  if (
    fitZoom !== null &&
    fitZoom < CAPTION_ZOOM &&
    zoom < Math.max(fitZoom * MAP_LEVEL_SPAN, FAR_ZOOM)
  )
    return "map";
  return "captions";
}

/** The camera that fits the whole map, as `F` and Fit ask; also what the map level measures. */
export function mapCamera(regions: readonly Region[], viewport: { w: number; h: number }): Camera {
  const b = bounds(regions);
  return b ? fitBoard(b, viewport, { margin: 36 }) : { cx: 0, cy: 0, zoom: 1 };
}

/**
 * The zoom a region is entered at when it cannot fit at reading size: a little above
 * {@link CAPTION_ZOOM}, so its to-dos are real boxes (design 5.3, "closer, they are the real
 * boxes") and the levels do not flicker.
 */
export const ENTER_ZOOM = 0.64;

/**
 * Going into a region: it fills the window, at reading size at most. A region too large for
 * that (a project with many live to-dos stacks them in one tall column) is entered at
 * {@link ENTER_ZOOM} with its top in view: its name and its most urgent to-dos.
 */
export function regionCamera(region: Region, viewport: { w: number; h: number }): Camera {
  return fitBoard(bounds([region]) as Bounds, viewport, {
    margin: 18,
    maxZoom: 0.92,
    minZoom: ENTER_ZOOM,
  });
}

/** The rectangle around some boxes, world pixels. */
export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** The camera: the world point at the centre of the viewport, and the zoom. */
export interface Camera {
  cx: number;
  cy: number;
  zoom: number;
}

export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 2.2;

/** The camera that fits `bounds` in the viewport, between the zoom limits. */
export function fitCamera(
  bounds: Bounds,
  viewport: { w: number; h: number },
  options: { margin?: number; maxZoom?: number; minZoom?: number } = {},
): Camera {
  const margin = options.margin ?? 48;
  const w = Math.max(1, bounds.maxX - bounds.minX);
  const h = Math.max(1, bounds.maxY - bounds.minY);
  const zoom = Math.min(
    options.maxZoom ?? 1,
    Math.max(
      options.minZoom ?? MIN_ZOOM,
      Math.min((viewport.w - margin * 2) / w, (viewport.h - margin * 2) / h),
    ),
  );
  return { cx: (bounds.minX + bounds.maxX) / 2, cy: (bounds.minY + bounds.maxY) / 2, zoom };
}

/** The rectangle around some boxes, or null for none. */
export function bounds(boxes: Iterable<Pick<PlacedBox, "x" | "y" | "w" | "h">>): Bounds | null {
  let b: Bounds | null = null;
  for (const p of boxes) {
    const minX = p.x - p.w / 2;
    const minY = p.y - p.h / 2;
    const maxX = p.x + p.w / 2;
    const maxY = p.y + p.h / 2;
    b = b
      ? {
          minX: Math.min(b.minX, minX),
          minY: Math.min(b.minY, minY),
          maxX: Math.max(b.maxX, maxX),
          maxY: Math.max(b.maxY, maxY),
        }
      : { minX, minY, maxX, maxY };
  }
  return b;
}

/**
 * The camera that fits `b` in the viewport below the floating toolbar (`top` screen pixels
 * tall), as Activity's `fitCamera` did, never closer than 1:1. When `minZoom` keeps it from
 * fitting, the top of `b` stays in view (and its left edge, when it is too wide too) rather
 * than its middle: what is first in the urgency order is at the top.
 */
export function fitBoard(
  b: Bounds,
  viewport: { w: number; h: number },
  options: { margin?: number; top?: number; minZoom?: number; maxZoom?: number } = {},
): Camera {
  const top = options.top ?? 56;
  const cam = fitCamera(
    b,
    { w: viewport.w, h: Math.max(1, viewport.h - top) },
    {
      margin: options.margin ?? 40,
      maxZoom: options.maxZoom ?? 1,
      ...(options.minZoom !== undefined ? { minZoom: options.minZoom } : {}),
    },
  );
  const margin = options.margin ?? 40;
  const out = { ...cam, cy: cam.cy - top / 2 / cam.zoom };
  const z = out.zoom;
  // Screen y of a world y: (y - cy) * z + h / 2. Keep the top edge `margin` below the toolbar.
  if ((b.maxY - b.minY) * z > viewport.h - top - margin * 2)
    out.cy = b.minY - (top + margin - viewport.h / 2) / z;
  if ((b.maxX - b.minX) * z > viewport.w - margin * 2)
    out.cx = b.minX - (margin - viewport.w / 2) / z;
  return out;
}

/**
 * Where the camera goes on opening the board and on `F` (design 5.5): the live core at reading
 * size when there is one, else everything.
 */
export function homeCamera(
  boxes: readonly PlacedBox[],
  viewport: { w: number; h: number },
): Camera {
  const core = boxes.filter((b) => b.form === "live");
  if (core.length > 0) {
    const b = bounds(core) as Bounds;
    return fitBoard(b, viewport, { margin: 30, minZoom: 0.78 });
  }
  const b = bounds(boxes);
  return b ? fitBoard(b, viewport, { margin: 36 }) : { cx: 0, cy: 0, zoom: 1 };
}

/**
 * The box nearest in a direction (design 5.6): ahead of the current one along (dx, dy), with
 * sideways distance counted double and a bit. Null when nothing is that way.
 */
export function nearestInDirection(
  boxes: readonly PlacedBox[],
  fromId: string | null,
  dx: number,
  dy: number,
): PlacedBox | null {
  const candidates = boxes.filter((b) => b.form !== "more");
  const from = candidates.find((b) => b.id === fromId);
  if (!from) return candidates[0] ?? null;
  let best: PlacedBox | null = null;
  let bestD = Number.POSITIVE_INFINITY;
  for (const b of candidates) {
    if (b === from) continue;
    const vx = b.x - from.x;
    const vy = b.y - from.y;
    const along = vx * dx + vy * dy;
    if (along <= 4) continue;
    const d = along + (Math.abs(vx * dy) + Math.abs(vy * dx)) * 2.2;
    if (d < bestD) {
      bestD = d;
      best = b;
    }
  }
  return best;
}

/** A rectangle on screen: top left and size, screen pixels. */
export interface ScreenRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * An edge tab's measures (`.board-marker`), screen pixels: its widest, its height, the space kept
 * around it, and the band it stays in: `left` from the left edge, `right` from the right one (the
 * widest tab and a margin), below the floating toolbar (`top`) and `bottom` above the foot.
 */
export const EDGE_TAB = { w: 220, h: 24, gap: 6, left: 12, right: 236, top: 60, bottom: 40 };

/** How much of a box's top an edge tab must leave clear: its title and buttons. */
export const BOX_HEADER = 44;

/** A to-do that needs you, off screen: the centre of its box, screen pixels. */
export interface EdgeTabWant {
  id: string;
  title: string;
  sx: number;
  sy: number;
}

/** Where an edge tab is drawn: its top left, screen pixels, whole numbers. */
export interface EdgeTab {
  id: string;
  title: string;
  x: number;
  y: number;
}

/**
 * Places off-screen urgency edge tabs along the nearest viewport edge, sliding them `gap` apart to
 * avoid obstacles and earlier tabs. Pure and deterministic.
 */
export function placeEdgeTabs(
  tabs: readonly EdgeTabWant[],
  obstacles: readonly ScreenRect[],
  viewport: { w: number; h: number },
): EdgeTab[] {
  if (tabs.length === 0) return [];
  const { w: tw, h: th, gap } = EDGE_TAB;
  const x0 = EDGE_TAB.left;
  const x1 = Math.max(x0, viewport.w - EDGE_TAB.right);
  const y0 = EDGE_TAB.top;
  const y1 = Math.max(y0, viewport.h - EDGE_TAB.bottom);
  const taken: ScreenRect[] = [...obstacles];
  const out: EdgeTab[] = [];
  for (const t of tabs) {
    const wantX = Math.round(t.sx - 100);
    const wantY = Math.round(t.sy - 12);
    const x = Math.min(x1, Math.max(x0, wantX));
    const y = Math.min(y1, Math.max(y0, wantY));
    // The edge it was pushed to the furthest: along the top or bottom it slides sideways, along
    // the left or right it slides up and down.
    const across = Math.abs(wantY - y) >= Math.abs(wantX - x);
    const at = across
      ? { x: slide(x, x0, x1, taken, (o) => o.y < y + th + gap && o.y + o.h + gap > y, "x"), y }
      : { x, y: slide(y, y0, y1, taken, (o) => o.x < x + tw + gap && o.x + o.w + gap > x, "y") };
    out.push({ id: t.id, title: t.title, x: at.x, y: at.y });
    taken.push({ x: at.x, y: at.y, w: tw, h: th });
  }
  return out;
}

/**
 * The free position along one axis nearest `want`, within [lo, hi]: blocked are the open spans
 * where the tab would come within the gap of an obstacle in its band. `want` when nothing is.
 */
function slide(
  want: number,
  lo: number,
  hi: number,
  obstacles: readonly ScreenRect[],
  inBand: (o: ScreenRect) => boolean,
  axis: "x" | "y",
): number {
  const size = axis === "x" ? EDGE_TAB.w : EDGE_TAB.h;
  const gap = EDGE_TAB.gap;
  const spans: Array<[number, number]> = [];
  for (const o of obstacles) {
    if (!inBand(o)) continue;
    const start = axis === "x" ? o.x : o.y;
    const length = axis === "x" ? o.w : o.h;
    spans.push([Math.floor(start - size - gap), Math.ceil(start + length + gap)]);
  }
  const free = (p: number) => spans.every(([a, b]) => p <= a || p >= b);
  if (free(want)) return want;
  let best: number | null = null;
  for (const [a, b] of spans)
    for (const p of [a, b]) {
      if (p < lo || p > hi || !free(p)) continue;
      const d = Math.abs(p - want);
      if (best === null || d < Math.abs(best - want) || (d === Math.abs(best - want) && p < best))
        best = p;
    }
  return best ?? want;
}

/**
 * Who a Start hands the to-do to, as the store will choose (design 8.3), for the box to say at
 * once: the project's live project agent, else the master for an unassigned one. Null when the
 * store will start a task agent directly.
 */
export function handOverGuess(
  todo: Pick<Todo, "t3_project_id">,
  agents: Record<string, SocietyAgent>,
  via: "owner" | "direct" = "owner",
): string | null {
  if (via === "direct") return null;
  const all = Object.values(agents);
  if (todo.t3_project_id === null) return all.find((a) => a.kind === "master")?.id ?? null;
  return (
    all.find((a) => a.kind === "project" && a.t3_project_id === todo.t3_project_id && !a.settled)
      ?.id ?? null
  );
}

/**
 * What a change to a to-do looks like before the store answers: the fields the store will set,
 * so the box can move and change at once. The store's copy replaces it when it arrives.
 */
export function previewPatch(
  todo: Todo,
  patch: TodoPatch,
  projects: Record<string, SocietyProject>,
  now: string,
): Partial<Todo> {
  const out: Partial<Todo> = { updated_at: now };
  if (patch.title !== undefined) out.title = patch.title;
  if (patch.body !== undefined) out.body = patch.body;
  if (patch.project !== undefined) {
    if (patch.project === null) {
      out.t3_project_id = null;
      out.no_project = true;
    } else {
      const project =
        projects[patch.project] ?? Object.values(projects).find((p) => p.slug === patch.project);
      if (project) {
        out.t3_project_id = project.t3_project_id;
        out.no_project = false;
      }
    }
    out.touched_at = now;
  }
  if (patch.undo_assign) {
    out.t3_project_id = null;
    out.no_project = false;
    out.touched_at = now;
  }
  if (patch.state === "done") {
    out.state = "done";
    out.done_at = now;
    out.done_by = "human";
    if (patch.outcome !== undefined) out.outcome = patch.outcome;
  } else if (patch.state === "open") {
    out.state = "open";
    out.agent_id = null;
    out.handed_to = null;
    if (todo.state === "done") {
      out.done_at = null;
      out.done_by = null;
      out.outcome = null;
    }
    out.touched_at = now;
  }
  if (patch.agent !== undefined) {
    out.agent_id = patch.agent;
    if (patch.agent !== null) out.state = "active";
    else if (todo.state === "active") out.state = "open";
  }
  if (patch.undo_done && todo.state === "done") {
    // As the store undoes it: back to active when someone was on it, the link kept.
    out.state = todo.started_at !== null ? "active" : "open";
    out.done_at = null;
    out.done_by = null;
    out.outcome = null;
    out.pr_url = null;
    out.touched_at = now;
  }
  if (patch.touch) out.touched_at = now;
  return out;
}

function pendingHas(
  pending: Set<string> | Record<string, boolean> | undefined,
  agent: Pick<SocietyAgent, "id" | "t3_thread_id">,
): boolean {
  if (!pending) return false;
  const keys = [agent.id, agent.t3_thread_id];
  if (pending instanceof Set) return keys.some((key) => pending.has(key));
  return keys.some((key) => pending[key] === true);
}

let rowCache: {
  todos: Record<string, Todo>;
  agents: Record<string, SocietyAgent>;
  pendingRequestThreadIds: PendingRequestInput | undefined;
  value: { needs: number; open: number };
} | null = null;

/**
 * The Board row's counts (design 5.1): to-dos that need you (their agent has a request waiting,
 * the same requests the Inbox counts) and every open one. Kept until its tables change, since
 * the sidebar asks on every change to the store.
 */
export function boardRowCounts(state: {
  todos: Record<string, Todo>;
  agents: Record<string, SocietyAgent>;
  pendingRequestThreadIds?: PendingRequestInput;
}): { needs: number; open: number } {
  const held = rowCache;
  if (
    held &&
    held.todos === state.todos &&
    held.agents === state.agents &&
    held.pendingRequestThreadIds === state.pendingRequestThreadIds
  )
    return held.value;
  const pending = normalizePending(state.pendingRequestThreadIds);
  let needs = 0;
  let open = 0;
  for (const t of Object.values(state.todos)) {
    if (t.state === "done" || t.deleted_at) continue;
    open++;
    const agent = t.agent_id ? state.agents[t.agent_id] : undefined;
    if (t.state === "active" && agent && !agent.settled && pendingHas(pending, agent)) needs++;
  }
  const value = { needs, open };
  rowCache = {
    todos: state.todos,
    agents: state.agents,
    pendingRequestThreadIds: state.pendingRequestThreadIds,
    value,
  };
  return value;
}
