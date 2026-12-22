// Fleet policy: which box runs which thread, and when boxes start and sleep.
// Pure functions over plain data. No clock, no network, no imports, so the gateway (a Cloudflare Worker) can use this file unchanged.
//
//   box:    {name, type, state: starting|up|asleep|draining|lost, since, cpu: 0..1, memUsedMb, memTotalMb, trust?, projects?: [id], born?,
//            slots: [{name, thread, projectId?, active, starting?, memMb, sizeHint?, quietSince, spare}]}
//   thread: {id, projectId, trust?, active, lastActive, sizeHint?: light|normal|heavy, pinned?: boxName, home?: boxName}
//           active = it has work to do. An active thread without a slot is waiting.
//   budget: {startsLeftToday, startsPerDay, dayEndsAt, startsLeftThisMinute?, paidStartsLeft?}
//           Boat counts a rolling 24 hours: pass dayEndsAt = now + 24 h. paidStartsLeft = extra starts you are willing to pay for.
//
//   place(thread, boxes, knobs, now, budget?) -> {box, slot?} | {box, wake: true} | {start: type} | {wait: reason}
//   tick(boxes, threads, budget, knobs, now)  -> [{do: startBox|wakeBox|sleepBox(retire: delete it)|drainBox|startSlot|stopSlot|moveSlot|stockSpare, ...}]
//
// Rules that are not knobs: threads of different trust never share a box; a slot is stopped or moved only between turns;
// nothing is placed on a lost or draining box; an active slot is never taken away.

/** Facts per box type. Core speed varies by host (2.5 to 4.3 GHz seen), not by type; `cpu` in the box shows the result. */
export const TYPES = {
  small: { vcpu: 2, memMb: 3911, dollarsHour: 0.018 },
  default: { vcpu: 4, memMb: 7941, dollarsHour: 0.036 },
  large: { vcpu: 8, memMb: 15990, dollarsHour: 0.072 },
};

/** name: [default, lowest, highest, what it trades] */
export const KNOBS = {
  boxType: [
    "small",
    ["small", "default", "large"],
    null,
    "Everyday box size: bigger boxes save starts, smaller ones waste less while a single thread runs.",
  ],
  biggestType: [
    "default",
    ["small", "default", "large"],
    null,
    "Largest size allowed for bursts: bigger means fewer starts but more threads lost when one box dies.",
  ],
  sizeUpAt: [
    2,
    1,
    20,
    "How many everyday boxes a burst must fill before one larger box is started instead: lower saves starts, higher spreads the risk.",
  ],
  targetCpu: [
    0.6,
    0.1,
    1,
    "Share of a box's CPU that may be booked: higher is cheaper, lower keeps turns fast.",
  ],
  maxCpu: [
    1,
    0.5,
    1,
    "Measured CPU level above which a box takes nobody new: 1 trusts the kernel to share fairly, lower starts more boxes to avoid slow turns.",
  ],
  targetMem: [
    0.75,
    0.4,
    0.95,
    "Share of a box's memory that may be booked: higher is cheaper, lower leaves room for a sudden build.",
  ],
  maxMem: [
    0.9,
    0.5,
    0.98,
    "Measured memory level where quiet slots are stopped at once and nobody new comes in: higher keeps threads warm, lower avoids running out.",
  ],
  osMb: [
    600,
    200,
    2000,
    "Memory kept back for the system and shared caches: more is safer, less fits more threads.",
  ],
  reserveLightMb: [
    600,
    300,
    4000,
    "Memory booked for an active light thread: more is safer, less packs tighter.",
  ],
  reserveNormalMb: [
    1000,
    300,
    6000,
    "Memory booked for an active normal thread: more is safer, less packs tighter.",
  ],
  reserveHeavyMb: [
    2500,
    500,
    12000,
    "Memory booked for an active thread known to run big builds: more is safer, less packs tighter.",
  ],
  cpuPerActive: [
    0.35,
    0.05,
    2,
    "CPU cores booked per active thread: more keeps turns fast, less packs tighter.",
  ],
  slotsPerBox: [
    6,
    1,
    64,
    "Most active threads on one box: higher is cheaper, lower means fewer threads interrupted when a box dies.",
  ],
  slotStartsPerVcpu: [
    1,
    0.25,
    8,
    "Slots a box may start at once per CPU core (the box queues the rest itself): higher serves a burst sooner, lower protects turns already running.",
  ],
  slotIdleSec: [
    60,
    5,
    3600,
    "Quiet time before a slot may be stopped when its memory is needed: shorter frees memory, longer keeps replies instant.",
  ],
  slotKeepSec: [
    900,
    5,
    86400,
    "Quiet time before a slot is stopped even with memory to spare: shorter saves a little CPU, longer keeps replies instant.",
  ],
  boxIdleSec: [
    60,
    0,
    86400,
    "Time a box stays up with nothing running while starts are plentiful: shorter saves box time, longer saves starts and waiting.",
  ],
  boxIdleMaxSec: [
    1500,
    0,
    86400,
    "The same when starts are running out: longer saves starts, shorter saves box time.",
  ],
  saveStartsBelow: [
    0.4,
    0,
    1,
    "Share of the expected starts still left at which boxes begin to stay up longer: higher saves starts earlier, lower saves box time.",
  ],
  warmSec: [
    570,
    0,
    600,
    "How long after a stop the provider hands the same machine back for free: a fact about Boat (10 min) minus a safety margin.",
  ],
  packing: [
    1,
    0,
    1,
    "1 fills the fullest box first (cheap), 0 spreads threads out (safer and faster under load).",
  ],
  affinity: [
    0.5,
    0,
    1,
    "Pull towards a box that already has the thread's repo: higher saves clone and install, lower balances load better.",
  ],
  spareSlots: [
    1,
    0,
    8,
    "T3 servers kept ready on a box that is already up: more makes new threads instant, each holds about 340 MB.",
  ],
  spareBoxes: [
    0,
    0,
    10,
    "Whole boxes kept up with nothing to do: removes the box start wait, costs a full box each.",
  ],
  maxBoxes: [
    100,
    1,
    1000,
    "Most boxes for one user: higher finishes bursts sooner, lower caps the bill.",
  ],
  startsPerTick: [
    10,
    1,
    100,
    "Box starts allowed in one decision: higher finishes bursts sooner, lower protects other users' start allowance.",
  ],
  startReserve: [
    0.05,
    0,
    0.5,
    "Share of the day's starts kept for replacing dead boxes: higher is safer, lower leaves more for new work.",
  ],
  drainBelow: [
    0,
    0,
    8,
    "A box with this many active threads or fewer is emptied when the others have room (0 = never): higher packs tighter, lower moves less. It saved nothing in simulation.",
  ],
  drainAfterSec: [
    1800,
    60,
    86400,
    "How long a box must have been up before it may be emptied to save money: shorter saves money, longer avoids churn.",
  ],
  boxMaxHours: [
    168,
    1,
    336,
    "Age at which a box is replaced (Boat keeps a stopped disk 14 days): shorter picks up new images sooner, longer keeps installed packages.",
  ],
  isolation: [
    "user",
    ["user", "project", "thread"],
    null,
    "Who may share a box: user is cheapest, project keeps one repo's secrets from another's, thread shares nothing.",
  ],
};

export function knobs(over = {}) {
  const k = {};
  for (const [name, [value, low, high]] of Object.entries(KNOBS)) {
    const v = over[name] ?? value;
    k[name] = Array.isArray(low)
      ? low.includes(v)
        ? v
        : value
      : Math.min(high, Math.max(low, Number(v)));
  }
  for (const name of Object.keys(over))
    if (!(name in KNOBS) && name !== "types") throw new Error(`unknown knob ${name}`);
  k.types = over.types ?? TYPES;
  return k;
}

const sum = (a, f) => a.reduce((n, x) => n + f(x), 0);
const live = (b) => b.state === "up" || b.state === "starting";
const active = (b) => b.slots.filter((s) => s.active);
const reserve = (hint, k) =>
  hint === "heavy" ? k.reserveHeavyMb : hint === "light" ? k.reserveLightMb : k.reserveNormalMb;
const slotNeed = (s, k) => (s.active || s.starting ? reserve(s.sizeHint, k) : s.memMb || 0);
const quietFor = (s, now) => (s.active || s.starting ? 0 : now - (s.quietSince ?? now));

/** Shares of the box. mem and cpu are booked for active threads; memNow and cpuNow are measured.
 *  With `evict`, spares and quiet slots count as free, because they can be stopped to make room. */
export function load(box, k, now = 0, evict = false) {
  const t = k.types[box.type],
    total = box.memTotalMb || t.memMb,
    keep = evict
      ? box.slots.filter(
          (s) => !s.spare && (s.active || s.starting || quietFor(s, now) < k.slotIdleSec * 1000),
        )
      : box.slots;
  const gone = sum(box.slots, (s) => s.memMb || 0) - sum(keep, (s) => s.memMb || 0),
    n = active(box).length;
  return {
    mem: (k.osMb + sum(keep, (s) => slotNeed(s, k))) / total,
    cpu: (n * k.cpuPerActive) / t.vcpu,
    memNow: ((box.memUsedMb || 0) - gone) / total,
    cpuNow: box.cpu || 0,
    active: n,
    starting: box.slots.filter((s) => s.starting).length,
  };
}

export function mayShare(thread, box, k) {
  if ((thread.trust ?? "") !== (box.trust ?? thread.trust ?? "")) return false;
  const used = box.slots.filter((s) => s.thread && s.thread !== thread.id);
  if (k.isolation === "thread")
    return (
      !used.length &&
      (!box.projects?.length ||
        box.slots.some((s) => s.thread === thread.id) ||
        thread.home === box.name)
    );
  if (k.isolation === "project")
    return (
      used.every((s) => s.projectId === thread.projectId) &&
      (box.projects ?? []).every((p) => p === thread.projectId)
    );
  return true;
}

/** Books by plan, not by the moment: a neighbour's short build is no reason to pay for another box. Measured use only vetoes when it is extreme. */
function fits(thread, box, k, now, tight = false) {
  const l = load(box, k, now, true),
    t = k.types[box.type],
    own = box.slots.find((s) => s.thread === thread.id);
  if (own?.active) return true;
  if (l.active >= k.slotsPerBox) return false;
  if (l.active === 0) return true; // an empty box always takes one thread, whatever its size
  const mem =
      l.mem +
      (reserve(thread.sizeHint, k) -
        (own && quietFor(own, now) < k.slotIdleSec * 1000 ? own.memMb || 0 : 0)) /
        (box.memTotalMb || t.memMb),
    cpu = l.cpu + k.cpuPerActive / t.vcpu;
  return tight
    ? mem <= k.maxMem && l.memNow <= k.maxMem && cpu <= 1
    : mem <= k.targetMem && cpu <= k.targetCpu && l.memNow <= k.maxMem && l.cpuNow <= k.maxCpu;
}

function score(thread, box, k, now) {
  const l = load(box, k, now, true),
    own = box.slots.some((s) => s.thread === thread.id),
    full = Math.max(l.mem, l.cpu, l.active / k.slotsPerBox);
  return (
    (own ? 4 : thread.home === box.name ? 2 * k.affinity : 0) +
    (box.projects?.includes(thread.projectId) ? k.affinity : 0) +
    (box.slots.some((s) => s.spare) ? 0.2 : 0) +
    (k.packing * 2 - 1) * full * 0.5 -
    (box.state === "starting" ? 0.3 : 0) -
    (l.starting / k.types[box.type].vcpu) * 0.3
  );
}

/** Size for a new box, given how many threads are waiting for one. */
export function pickType(thread, waiting, k) {
  const order = Object.keys(k.types),
    per = (type) => {
      const t = k.types[type];
      return Math.max(
        1,
        Math.min(
          k.slotsPerBox,
          Math.floor((t.memMb * k.targetMem - k.osMb) / reserve(thread.sizeHint, k)),
          Math.floor((t.vcpu * k.targetCpu) / k.cpuPerActive),
        ),
      );
    };
  if (k.isolation === "thread") waiting = 1;
  let type = k.boxType;
  const up = () => {
    const next = order[order.indexOf(type) + 1];
    return next && order.indexOf(next) <= order.indexOf(k.biggestType) ? next : null;
  };
  while (up() && k.types[type].memMb * k.targetMem - k.osMb < reserve(thread.sizeHint, k))
    type = up();
  while (up() && waiting >= per(type) * k.sizeUpAt && per(up()) > per(type)) type = up();
  return type;
}

/** Share of the starts we would expect to have left at this point of the day. 1 = on track or better, 0 = none left. */
export function startsHealth(budget, now) {
  if (!budget?.startsPerDay) return 1;
  const left = Math.max(0.02, Math.min(1, (budget.dayEndsAt - now) / 86_400_000));
  return Math.max(0, Math.min(1, budget.startsLeftToday / (budget.startsPerDay * left)));
}
const maySpend = (budget, k, urgent) =>
  !budget?.startsPerDay ||
  ((budget.startsLeftThisMinute ?? 1) > 0 &&
    (budget.startsLeftToday > (urgent ? 0 : budget.startsPerDay * k.startReserve) ||
      (budget.paidStartsLeft ?? 0) > 0));
export const boxIdleMs = (k, budget, now) =>
  1000 *
  (k.boxIdleSec +
    (Math.max(k.boxIdleSec, k.boxIdleMaxSec) - k.boxIdleSec) *
      (1 - Math.min(1, startsHealth(budget, now) / Math.max(1e-6, k.saveStartsBelow))));
const isWarm = (box, k, now) => box.state === "asleep" && now - box.since < k.warmSec * 1000;

/** Where should this thread run now? */
export function place(thread, boxes, k, now, budget, waiting = 1) {
  const has = boxes.find(
    (b) => live(b) && b.slots.some((s) => s.thread === thread.id && (s.active || s.starting)),
  );
  if (has) return { box: has.name };
  const mine = boxes.filter(
      (b) => mayShare(thread, b, k) && (!thread.pinned || b.name === thread.pinned),
    ),
    best = (list) =>
      list
        .map((b) => [score(thread, b, k, now), b])
        .sort((x, y) => y[0] - x[0] || (x[1].name < y[1].name ? -1 : 1))[0]?.[1];
  const room = (tight) => mine.filter((b) => live(b) && fits(thread, b, k, now, tight));
  const go = best(room(false));
  if (go)
    return go.slots.some((s) => s.thread === thread.id)
      ? { box: go.name, slot: go.slots.find((s) => s.thread === thread.id).name }
      : { box: go.name };
  const warm = best(mine.filter((b) => isWarm(b, k, now)));
  if (warm) return { box: warm.name, wake: true };
  const tight = best(room(true)),
    awake = boxes.filter((b) => live(b) || b.state === "draining").length,
    urgent =
      thread.urgent ||
      (!!thread.home && boxes.some((b) => b.name === thread.home && b.state === "lost"));
  if (awake >= k.maxBoxes || !maySpend(budget, k, urgent))
    return tight
      ? { box: tight.name }
      : { wait: awake >= k.maxBoxes ? "box limit" : "no starts left" };
  const cold = best(
    mine.filter(
      (b) =>
        b.state === "asleep" &&
        !isWarm(b, k, now) &&
        (b.name === thread.pinned || now - (b.born ?? b.since) < k.boxMaxHours * 3_600_000) &&
        (b.name === thread.home ||
          b.name === thread.pinned ||
          (k.affinity > 0 && b.projects?.includes(thread.projectId))),
    ),
  );
  if (cold) return { box: cold.name, wake: true };
  if (thread.pinned) return { wait: "its box is not available" };
  return { start: pickType(thread, waiting, k) };
}

/** What should change right now? Call it on every event and on a slow timer. Applies each decision to its own copy before making the next. */
export function tick(boxes, threads, budget, k, now) {
  const out = [],
    B = boxes.map((b) => ({
      ...b,
      slots: b.slots.map((s) => ({ ...s })),
      projects: [...(b.projects ?? [])],
    })),
    left = budget && { ...budget },
    byId = new Map(threads.map((t) => [t.id, t]));
  const where = (id) => B.find((b) => live(b) && b.slots.some((s) => s.thread === id)),
    spend = () => {
      if (left?.startsPerDay) {
        left.startsLeftToday > 0 ? left.startsLeftToday-- : left.paidStartsLeft--;
        if (left.startsLeftThisMinute !== undefined) left.startsLeftThisMinute--;
      }
    };
  const drop = (b, s, why) => {
    out.push({ do: "stopSlot", box: b.name, slot: s.name, thread: s.thread, why });
    b.slots.splice(b.slots.indexOf(s), 1);
    b.memUsedMb = Math.max(0, (b.memUsedMb || 0) - (s.memMb || 0));
  };
  let started = 0,
    made = 0;

  // 1. Find a place for everyone who is waiting, oldest first.
  const waiting = threads
    .filter(
      (t) =>
        t.active &&
        !B.some(
          (b) =>
            b.state !== "lost" &&
            b.slots.some((s) => s.thread === t.id && (s.active || s.starting)),
        ),
    )
    .sort((a, b) => a.lastActive - b.lastActive);
  waiting.forEach((t, i) => {
    const p = place(
      t,
      B,
      k,
      now,
      left,
      waiting.length -
        i +
        sum(
          B.filter((x) => x.state === "starting" && now - (x.born ?? x.since) < 30_000),
          (x) => active(x).length,
        ),
    );
    let b = p.box && B.find((x) => x.name === p.box);
    if (p.start) {
      if (started >= k.startsPerTick) return;
      started++;
      spend();
      b = {
        name: `new-${++made}`,
        type: p.start,
        state: "starting",
        since: now,
        cpu: 0,
        memUsedMb: 0,
        memTotalMb: k.types[p.start].memMb,
        trust: t.trust,
        projects: [],
        slots: [],
      };
      B.push(b);
      out.push({ do: "startBox", box: b.name, type: p.start, trust: t.trust });
    } else if (p.wake) {
      if (!isWarm(b, k, now)) {
        if (started >= k.startsPerTick) return;
        started++;
        spend();
        b.slots = [];
      }
      out.push({ do: "wakeBox", box: b.name, free: isWarm(b, k, now) });
      b.state = "starting";
      b.since = now;
    } else if (!b) return;
    const own = b.slots.find((s) => s.thread === t.id),
      spare = !own && b.slots.find((s) => s.spare),
      need = reserve(t.sizeHint, k),
      total = b.memTotalMb || k.types[b.type].memMb;
    // Make room by stopping the slots that have been quiet longest.
    for (const s of b.slots
      .filter(
        (s) => s !== own && s !== spare && (s.spare || quietFor(s, now) >= k.slotIdleSec * 1000),
      )
      .sort((x, y) => (x.quietSince ?? 0) - (y.quietSince ?? 0))) {
      if (load(b, k, now).mem + need / total <= k.targetMem) break;
      drop(b, s, "room needed");
    }
    out.push({
      do: "startSlot",
      box: b.name,
      thread: t.id,
      ...(own ? { slot: own.name } : spare ? { slot: spare.name, spare: true } : {}),
    });
    const s = own ?? spare ?? { name: `slot-${t.id}`, memMb: 0 };
    if (!own && !spare) b.slots.push(s);
    Object.assign(s, {
      thread: t.id,
      projectId: t.projectId,
      active: true,
      starting: !own && !spare,
      sizeHint: t.sizeHint,
      spare: false,
    });
    if (!b.projects.includes(t.projectId)) b.projects.push(t.projectId);
  });

  for (const b of B) {
    if (b.state !== "up" && b.state !== "draining") continue;
    const busy = active(b).length || b.slots.some((s) => s.starting),
      quiet = b.slots
        .filter((s) => !s.active && !s.starting && !s.spare)
        .sort((x, y) => (x.quietSince ?? 0) - (y.quietSince ?? 0));
    // 2. Real memory use is too high: stop quiet slots now, longest quiet first, whatever their age.
    for (const s of [...quiet, ...b.slots.filter((x) => x.spare)]) {
      if ((b.memUsedMb || 0) / (b.memTotalMb || k.types[b.type].memMb) <= k.maxMem) break;
      drop(b, s, "memory is full");
    }
    // 3. Quiet for very long. (If the whole box is quiet it goes to sleep instead, with its slots in place.)
    if (busy)
      for (const s of quiet)
        if (b.slots.includes(s) && quietFor(s, now) >= k.slotKeepSec * 1000) drop(b, s, "quiet");
    // 4. Nothing running: sleep. The later the starts run out, the longer it stays up.
    const last = Math.max(b.since, ...b.slots.map((s) => s.quietSince ?? 0)),
      others = B.filter((x) => x.state === "up" && !active(x).length).length;
    if (
      !busy &&
      (b.state === "draining" || (now - last >= boxIdleMs(k, left, now) && others > k.spareBoxes))
    ) {
      out.push({
        do: "sleepBox",
        box: b.name,
        retire: now - (b.born ?? b.since) >= k.boxMaxHours * 3_600_000,
      });
      b.state = "asleep";
      b.since = now;
    }
  }

  // 5. Empty a box that is old, or nearly idle while the others have room. Active turns finish where they are.
  const up = B.filter((b) => b.state === "up");
  for (const b of up) {
    const old = now - (b.born ?? b.since) >= k.boxMaxHours * 3_600_000,
      n = active(b).length,
      rest = up.filter((x) => x !== b && x.state === "up");
    const roomElsewhere = () =>
      n > 0 &&
      n <= k.drainBelow &&
      rest.length > 0 &&
      now - (b.born ?? b.since) >= k.drainAfterSec * 1000 &&
      active(b).every((s) => {
        const t = byId.get(s.thread) ?? {
          id: s.thread,
          projectId: s.projectId,
          trust: b.trust,
          sizeHint: s.sizeHint,
        };
        return (
          !t.pinned &&
          rest.some((x) => active(x).length > n && mayShare(t, x, k) && fits(t, x, k, now))
        );
      });
    if (k.isolation === "thread" ? !old : !old && !roomElsewhere()) continue;
    if (threads.some((t) => t.pinned === b.name)) continue;
    b.state = "draining";
    out.push({ do: "drainBox", box: b.name, why: old ? "old" : "nearly idle" });
    for (const s of b.slots.filter(
      (s) => !s.active && !s.starting && !s.spare && quietFor(s, now) < k.slotIdleSec * 1000,
    )) {
      // likely to be used again soon
      const t = byId.get(s.thread),
        to = t && rest.find((x) => x.state === "up" && mayShare(t, x, k) && fits(t, x, k, now));
      if (to) {
        out.push({ do: "moveSlot", thread: s.thread, from: b.name, to: to.name });
        b.slots.splice(b.slots.indexOf(s), 1);
        to.slots.push({ ...s, starting: false });
      }
    }
  }

  // 6. Spare slots, only on boxes that are up and busy anyway. Then spare boxes.
  if (k.isolation === "user")
    for (const b of B)
      if (b.state === "up" && active(b).length && !b.slots.some((s) => s.starting)) {
        const have = B.filter((x) => x.state === "up").reduce(
            (n, x) => n + x.slots.filter((s) => s.spare).length,
            0,
          ),
          l = load(b, k, now);
        if (have >= k.spareSlots) break;
        if (l.mem < k.targetMem - 0.1 && l.cpu < k.targetCpu) {
          out.push({ do: "stockSpare", box: b.name });
          b.slots.push({ name: "spare", spare: true, memMb: 340 });
        }
      }
  for (
    let n = B.filter(
      (b) => live(b) && !active(b).length && !b.slots.some((s) => s.starting),
    ).length;
    n < k.spareBoxes && started < k.startsPerTick && maySpend(left, k);
    n++
  ) {
    started++;
    spend();
    out.push({ do: "startBox", box: `new-${++made}`, type: k.boxType, spare: true });
  }
  return out;
}
