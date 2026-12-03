import {
  KIN_STREAMS,
  KinChatError,
  kinAccessAllows,
  type KinPersonAccess,
  type KinRefreshes,
  type KinRefreshesAnnounceInput,
  type KinRefreshesSubscribeInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { KinConnections } from "../connections/ConnectionsService.ts";
import * as LeadProvision from "../lead/KinLeadProvision.ts";
import { accessOf } from "../people/KinAccess.ts";
import { KinIdentity, type PersonIdentity } from "./KinIdentity.ts";
import { KinRecords } from "../work/KinRecords.ts";
import { countryNeeded } from "../work/companyProfile.ts";
import * as Money from "../work/ownerMoney.ts";
import { visibleValueRevision } from "../numbers/KinNumbers.ts";
import { theOwner } from "../work/ownerWork.ts";
import { KinRefreshHub, KinRefreshObserver, type KinRevisions } from "./KinRefreshHub.ts";

const notFound = new KinChatError({
  reason: "not_found",
  message: "Avalon Flow couldn't find that.",
});

type Reads = {
  readonly kind: Effect.Effect<KinPersonAccess | undefined>;
  readonly view: Effect.Effect<string | null>;
  readonly lists: Effect.Effect<string | null>;
  readonly connections: Effect.Effect<string | null> | undefined;
  readonly numbers: Effect.Effect<string>;
};
/**
 * One person's reads for one settled burst, shared by their devices. A burst's revisions are a new
 * object (`KinRefreshHub`), and a change of role or of whom one leads moves `people` or `leads`, so
 * it is always a new burst and read afresh.
 */
const burstReads = new WeakMap<object, WeakMap<KinRevisions, Map<string, Reads>>>();

const same = (a: KinRefreshes, b: KinRefreshes) =>
  a.company === b.company &&
  a.recipes === b.recipes &&
  a.memory === b.memory &&
  a.people === b.people &&
  a.leads === b.leads &&
  a.timeZone === b.timeZone &&
  a.visualHosts === b.visualHosts &&
  a.workChoices === b.workChoices &&
  a.moneyBudgets === b.moneyBudgets &&
  a.moneyStatements === b.moneyStatements &&
  a.billSenders === b.billSenders &&
  a.pulse === b.pulse &&
  a.budget === b.budget &&
  a.connections === b.connections &&
  a.workLists === b.workLists &&
  a.recommendations === b.recommendations &&
  a.imports === b.imports &&
  a.stop === b.stop &&
  a.watches === b.watches &&
  a.pins === b.pins &&
  a.shell === b.shell &&
  a.numbers === b.numbers &&
  a.boot === b.boot;

/**
 * The revisions this viewer may see. Owner-level people read every topic. A member reads the time zone, profiles, Needs attention, the stop switch, their
 * lead list, work lists and their own connections (moved only when those views change) and, while
 * a new company waits on its country, the company topic.
 */
export const subscribeRefreshes = (
  people: ReadonlyArray<PersonIdentity>,
  input: KinRefreshesSubscribeInput,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const person = people.find((candidate) => candidate.orgId === input.orgId);
      if (person === undefined) return yield* notFound;
      const { owner } = yield* KinIdentity;
      if (person.orgId !== owner.orgId) return yield* notFound;
      const hub = yield* KinRefreshHub;
      const changes = hub.changes(input.orgId);
      const kind = accessOf(person.orgId, person.personId).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const view = Effect.all([
        LeadProvision.profiles(person),
        LeadProvision.contacts(person),
        LeadProvision.messageable(person),
        kind,
      ]).pipe(
        Effect.map((shown) => JSON.stringify(shown)),
        // An unreadable list counts as changed; the client's own read then reports the failure.
        Effect.orElseSucceed(() => null),
      );
      // The view includes open team lists even for someone without the Money place.
      const listsView = Money.lists([person], { orgId: input.orgId, archived: true }).pipe(
        Effect.map((shown) => JSON.stringify(shown)),
        Effect.orElseSucceed(() => null),
      );
      const connectionsService = Option.getOrUndefined(yield* Effect.serviceOption(KinConnections));
      const connectionsView = connectionsService?.mine([person], { orgId: input.orgId }).pipe(
        Effect.map((shown) => JSON.stringify(shown)),
        Effect.orElseSucceed(() => null),
      );
      const numbersView = visibleValueRevision(person).pipe(Effect.orElseSucceed(() => "refused"));
      const bursts = burstReads.get(hub) ?? new WeakMap<KinRevisions, Map<string, Reads>>();
      burstReads.set(hub, bursts);
      const readsOf = Effect.fn("KinRefreshes.readsOf")(function* (now: KinRevisions) {
        const people = bursts.get(now) ?? new Map<string, Reads>();
        bursts.set(now, people);
        const key = `${input.orgId}:${person.personId}`;
        const held = people.get(key);
        if (held !== undefined) return held;
        const services = yield* Effect.context<
          | Effect.Services<typeof kind>
          | Effect.Services<typeof view | typeof listsView | typeof numbersView>
        >();
        const reads: Reads = {
          kind: yield* Effect.cached(Effect.provide(kind, services)),
          view: yield* Effect.cached(Effect.provide(view, services)),
          lists: yield* Effect.cached(Effect.provide(listsView, services)),
          connections:
            connectionsView === undefined ? undefined : yield* Effect.cached(connectionsView),
          numbers: yield* Effect.cached(Effect.provide(numbersView, services)),
        };
        people.set(key, reads);
        return reads;
      });
      const waiting = countryNeeded(input.orgId).pipe(Effect.orElseSucceed(() => false));
      // Counted per person for the run, so a reconnect with nothing moved reads the same numbers.
      const counter = (name: string) => `${input.orgId}:${person.personId}:${name}`;
      let heard: KinRevisions | undefined;
      let leads = 0;
      let lists = 0;
      let connections: number | undefined;
      let numbers = 0;
      let company = 0;
      let waited = false;
      return changes.pipe(
        Stream.mapEffect((now) =>
          Effect.gen(function* () {
            const reads = yield* readsOf(now);
            const access = yield* reads.kind;
            if (kinAccessAllows(access, "owner_level")) {
              heard = undefined;
              return {
                ...now,
                boot: hub.boot,
                streams: KIN_STREAMS,
              } satisfies KinRefreshes;
            }
            if (heard === undefined || heard.leads !== now.leads || heard.people !== now.people)
              leads = hub.counted(counter("leads"), yield* reads.view);
            if (
              heard === undefined ||
              heard.workLists !== now.workLists ||
              heard.shell !== now.shell
            )
              // A refusal that stands is no change.
              lists = hub.counted(counter("workLists"), (yield* reads.lists) ?? "refused");
            if (
              reads.connections !== undefined &&
              (heard === undefined || heard.connections !== now.connections)
            ) {
              const key = counter("connections");
              const shown = yield* reads.connections;
              // A failed read says nothing: a move here would tell of someone else's change.
              if (shown !== null) connections = hub.counted(key, shown);
              else connections ??= hub.lastCount(key);
            }
            if (heard === undefined || heard.company !== now.company) {
              const still = yield* waiting;
              waited ||= still;
              company = hub.counted(counter("company"), String(still));
            }
            if (heard === undefined || heard.numbers !== now.numbers || heard.people !== now.people)
              numbers = hub.counted(counter("numbers"), yield* reads.numbers);
            heard = now;
            // Everyone's profile is readable by the whole org. Pulse moves only say "read your
            // Needs attention again"; the read shows them only what they may see.
            return {
              timeZone: now.timeZone,
              people: now.people,
              leads,
              pulse: now.pulse,
              workLists: lists,
              ...(connections === undefined ? {} : { connections }),
              stop: now.stop,
              // Moves say "read again"; the reads show a teammate only their own watches.
              watches: now.watches,
              pins: now.pins,
              shell: now.shell,
              numbers,
              // Only a company that waited on its country: no other gains a byte.
              ...(waited ? { company } : {}),
              boot: hub.boot,
              streams: KIN_STREAMS,
            } satisfies KinRefreshes;
          }),
        ),
        Stream.changesWith(same),
      );
    }),
  );

/**
 * The owner's announcement of writes the server didn't make, such as the `kin` CLI's, which commit
 * in another process: their topics move and Work's listeners read again, through the same hub.
 */
export const announceRefreshes = Effect.fn("KinRefreshes.announce")(function* (
  people: ReadonlyArray<PersonIdentity>,
  input: KinRefreshesAnnounceInput,
) {
  yield* theOwner(people, input.orgId);
  const observer = yield* KinRefreshObserver;
  for (const topic of new Set(input.topics)) yield* observer.touch(input.orgId, topic);
  if (input.records) yield* (yield* KinRecords).announce(input.orgId);
  return {};
});
