import { minuteTick } from "../clock.ts";
import * as DateTime from "effect/DateTime";
import {
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type WrappedSummary,
} from "@t3tools/contracts";
import { Atom, AsyncResult, type AtomRegistry } from "effect/reactivity";
import type { createEnvironmentCatalogAtoms } from "./connections.ts";
import { runAtomCommand } from "./runtime.ts";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import { sessionDeniesScope, type createEnvironmentSessionAtoms } from "./session.ts";

// Discoverability must not trigger an annual history scan when the app starts.
export function createWrappedInvitationAtom(
  presentations: ReturnType<typeof createEnvironmentPresentationAtoms>,
  sessions: ReturnType<typeof createEnvironmentSessionAtoms>,
) {
  return Atom.make((get) => {
    const today = () => DateTime.toDate(DateTime.nowUnsafe()).toDateString();
    const day = today();
    get.addFinalizer(
      minuteTick.subscribe(() => {
        if (today() !== day) get.refreshSelf();
      }),
    );
    const now = DateTime.toDate(DateTime.nowUnsafe());
    const inSeason =
      (now.getFullYear() === 2026 && now.getMonth() === 11) ||
      (now.getFullYear() === 2027 && now.getMonth() === 0 && now.getDate() <= 15);
    if (!inSeason) return false;
    for (const [id, machine] of get(presentations.presentationsAtom)) {
      if (
        !machine.entry.enabled ||
        machine.connection.phase !== "connected" ||
        !machine.serverConfig?.environment.capabilities.wrapped2026
      )
        continue;
      const access = get(sessions.sessionStateAtom(id));
      if (
        AsyncResult.isSuccess(access) &&
        sessionGrantsScope(access.value, AuthOrchestrationReadScope)
      )
        return true;
    }
    return false;
  });
}

export function createWrappedAtom(
  presentations: ReturnType<typeof createEnvironmentPresentationAtoms>,
  server: ReturnType<typeof createServerEnvironmentAtoms>,
  sessions: ReturnType<typeof createEnvironmentSessionAtoms>,
  registry: AtomRegistry.AtomRegistry,
  catalog: Pick<ReturnType<typeof createEnvironmentCatalogAtoms>, "retryNow">,
) {
  return Atom.family((timeZone: string) =>
    Atom.make((get) => {
      const machines = get(presentations.presentationsAtom);
      const summaries: WrappedSummary[] = [];
      let pending = false;
      let expected = 0;
      const retries: Array<() => void> = [];
      for (const [environmentId, presentation] of machines) {
        if (!presentation.entry.enabled) continue;
        const { phase, awaitingApproval } = presentation.connection;
        if (phase !== "connected") {
          expected++;
          if (
            !awaitingApproval &&
            (phase === "reconnecting" || phase === "error" || phase === "offline")
          ) {
            retries.push(() => {
              void runAtomCommand(registry, catalog.retryNow, environmentId, {
                reportFailure: false,
              });
            });
          }
          continue;
        }
        if (!presentation.serverConfig?.environment.capabilities.wrapped2026) continue;
        const access = get(sessions.sessionStateAtom(environmentId));
        if (sessionDeniesScope(access, AuthOrchestrationReadScope)) continue;
        expected++;
        if (access._tag === "Initial") {
          pending = true;
          continue;
        }
        if (access._tag === "Failure") {
          retries.push(() => registry.refresh(sessions.sessionStateAtom(environmentId)));
          continue;
        }
        const query = server.wrapped({ environmentId, input: { timeZone } });
        const result = get(query);
        if (result._tag === "Initial" || result.waiting) pending = true;
        if (AsyncResult.isSuccess(result)) summaries.push(result.value);
        else retries.push(() => registry.refresh(query));
      }
      return {
        summaries,
        pending,
        expected,
        retry: retries.length
          ? () => {
              for (const retry of retries) retry();
            }
          : null,
      };
    }),
  );
}

export function summarizeWrapped(servers: readonly WrappedSummary[]) {
  const byDate = new Map<string, number>();
  const counts = new Map<string, number>();
  const hours = Array<number>(24).fill(0);
  let mobile = 0,
    threads = 0,
    unknownSurface = 0;
  let origin: WrappedSummary | null = null;
  for (const s of servers) {
    for (const [day, n] of Object.entries(s.days)) byDate.set(day, (byDate.get(day) ?? 0) + n);
    for (const { model, count } of s.models) counts.set(model, (counts.get(model) ?? 0) + count);
    s.hours.forEach((n, i) => {
      hours[i] = (hours[i] ?? 0) + n;
    });
    threads += s.threads;
    mobile += s.mobile;
    unknownSurface += s.unknownSurface;
    if (
      s.firstThread &&
      (!origin?.firstThread || Date.parse(s.firstThread) < Date.parse(origin.firstThread))
    )
      origin = s;
  }
  const active = Array.from(byDate.keys()).sort();
  const first = active[0],
    last = active.at(-1);
  const total = hours.reduce((a, b) => a + b, 0);
  if (!first || !last || !total) return null;
  const start = Date.parse(first),
    end = Date.parse(last);
  const dates = Array.from({ length: (end - start) / 86400000 + 1 }, (_, i) =>
    DateTime.formatIsoDate(DateTime.makeUnsafe(start + 86400000 * i)),
  );
  const days = dates.map((day) => byDate.get(day) ?? 0);
  let streak = 0,
    run = 0,
    finish = 0;
  days.forEach((n, i) => {
    run = n ? run + 1 : 0;
    if (run > streak) {
      streak = run;
      finish = i;
    }
  });
  const peak = Math.max(...days);
  const models = Array.from(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const high = Math.max(...hours),
    h = hours.indexOf(high);
  const time =
    hours.lastIndexOf(high) !== h || high * 16 < total
      ? 5
      : h < 4 || h >= 20
        ? 4
        : h < 9
          ? 0
          : h < 12
            ? 1
            : h < 17
              ? 2
              : 3;
  const lead = models[0]?.[1] ?? 0,
    second = models[1]?.[1] ?? 0;
  const complete = models.reduce((sum, [, n]) => sum + n, 0) === total;
  const mix = !complete
    ? null
    : models.length === 1
      ? 0
      : lead * 10 >= total * 7
        ? 1
        : (lead + second) * 20 >= total * 17
          ? 2
          : 3;
  const pair = total >= 30 && active.length >= 5 ? { time, mix } : null;
  return {
    first,
    last,
    total,
    threads,
    mobile,
    unknownSurface,
    dates,
    days,
    streak,
    finish,
    active: active.length,
    peak,
    hours,
    models,
    pair,
    origin,
    hourIndex: h,
    high,
    top: complete && lead > second ? models[0]?.[0] : undefined,
  };
}
