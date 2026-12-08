import { WORKSTREAM_MODELS } from "@t3tools/contracts";
import { useEffect, useRef } from "react";
import {
  threadKey,
  placementPrepass,
  readWorkstreamTag,
  shouldPlace,
  placementDue,
  coveredActivity,
  briefTrigger,
} from "@t3tools/client-runtime/mtalk/workstreams";
import {
  useConnectedEnvironmentIds,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { getClientSettings } from "../../hooks/useSettings";
import { commands, useWorkstreamState } from "./state";
import { useWorkstreams } from "./hooks";
import { useWorkstreamMoves } from "./operations";
import type { WorkstreamStatus, EnvironmentId } from "@t3tools/contracts";

export function WorkstreamEngine() {
  const data = useWorkstreams();
  const ids = useConnectedEnvironmentIds();
  const primary = usePrimaryEnvironmentId();
  const providers = useEnvironmentProviders();
  const readEvidence = useAtomCommand(commands.evidence, { reportFailure: false });
  const digest = useAtomCommand(commands.digest, { reportFailure: false });
  const status = useAtomCommand(commands.status, { reportFailure: false });
  const place = useAtomCommand(commands.place, { reportFailure: false });
  const readBrief = useAtomCommand(commands.briefRead, { reportFailure: false });
  const writeBrief = useAtomCommand(commands.briefWrite, { reportFailure: false });
  const move = useWorkstreamMoves();
  const running = useRef(false);
  const evidenceCovered = useRef(new Map<EnvironmentId, Set<string>>());
  const digestCovered = useRef(new Map<string, string>());
  const observed = useRef(new Map<string, { signature: string; at: number }>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a client clock evaluates debounce and age thresholds; no server work runs without a client
  useEffect(() => {
    if (!data.enabled) return;
    const timer = setInterval(() => useWorkstreamState.setState({ now: Date.now() }), 30_000);
    return () => clearInterval(timer);
  }, [data.enabled]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- provider sign-in and connection changes choose one organizer, local first
  useEffect(() => {
    if (!data.enabled) return;
    let cancelled = false;
    const ordered = ids
      .filter((id) => providers.has(id))
      .sort((a, b) => Number(b === primary) - Number(a === primary));
    void Promise.all(
      ordered.map(async (id) => ({ id, result: await status({ environmentId: id, input: {} }) })),
    ).then((responses) => {
      if (cancelled) return;
      const available = responses.flatMap(({ id, result }) =>
        result._tag === "Success" ? [{ id, status: result.value }] : [],
      );
      const organizer =
        available.find((a) => a.status.state === "ready") ??
        available.find((a) => a.status.state === "paused");
      const fallback: WorkstreamStatus = {
        state: "unconfigured",
        selection: null,
        model: null,
        unavailableUntil: null,
        placements: [],
        accounts: [],
      };
      const cached = WORKSTREAM_MODELS.flatMap((choice) =>
        [...providers.values()].flatMap((list) =>
          list
            .filter(
              (p) =>
                p.driver === choice.driver &&
                p.enabled &&
                p.installed &&
                p.auth.status !== "unauthenticated" &&
                p.supportsTextGeneration !== false,
            )
            .map((p) => ({
              state: "paused" as const,
              selection: { instanceId: p.instanceId, model: choice.model },
              model: choice.label,
              unavailableUntil: null,
              accounts: [],
              placements: [],
            })),
        ),
      )[0];
      useWorkstreamState.setState((s) => ({
        organizer: organizer?.id ?? null,
        status:
          organizer?.status ??
          (available.length
            ? fallback
            : s.status && s.status.state !== "unconfigured"
              ? { ...s.status, state: "paused" }
              : (cached ?? fallback)),
        accounts: available.length
          ? [...new Set(available.flatMap((a) => a.status.accounts))]
          : s.accounts,
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [data.enabled, ids, primary, providers, status]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bounded reads fill only missing evidence and changed message digests, outside shell sync
  useEffect(() => {
    if (!data.enabled) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void Promise.all(
        ids.map(async (id) => {
          const threads = data.threads.filter((t) => t.environmentId === id && !t.excluded);
          const known = evidenceCovered.current.get(id);
          if (threads.some((t) => !known?.has(t.threadId))) {
            const result = await readEvidence({ environmentId: id, input: {} });
            if (!cancelled && result._tag === "Success") {
              evidenceCovered.current.set(id, new Set(threads.map((t) => t.threadId)));
              useWorkstreamState.setState((s) => ({
                evidence: [...s.evidence.filter((e) => e.environmentId !== id), ...result.value],
              }));
            }
          }
          const signatures = new Map(
            data.shells.map((t) => [
              threadKey({ environmentId: t.environmentId, threadId: t.id }),
              `${t.latestUserAuthoredMessageAt ?? t.latestUserMessageAt}:${t.latestRun?.completedAt}:${t.latestRun?.status}`,
            ]),
          );
          const changed = threads.filter(
            (t) => digestCovered.current.get(threadKey(t)) !== signatures.get(threadKey(t)),
          );
          if (!changed.length) return;
          const result = await digest({
            environmentId: id,
            input: { threadIds: changed.map((t) => t.threadId) },
          });
          if (!cancelled && result._tag === "Success") {
            for (const t of changed)
              digestCovered.current.set(threadKey(t), signatures.get(threadKey(t)) ?? "");
            const keys = new Set(result.value.map(threadKey));
            useWorkstreamState.setState((s) => ({
              digests: [...s.digests.filter((d) => !keys.has(threadKey(d))), ...result.value],
            }));
          }
        }),
      );
    }, 1000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [data.enabled, ids, readEvidence, digest, data.shells, data.threads]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- live activity schedules model placement and brief requests, with server-side duplicate refusal
  useEffect(() => {
    if (
      !data.enabled ||
      !data.organizer ||
      data.status?.state === "unconfigured" ||
      data.status === null
    )
      return;
    if (running.current) return;
    running.current = true;
    const now = data.now;
    const seen = observed.current;
    const placementSignature = data.threads
      .filter((t) => !t.excluded && !t.scheduled && readWorkstreamTag(t.tags) === undefined)
      .map((t) => `${threadKey(t)}:${t.finished}`)
      .sort()
      .join("\n");
    const previous = seen.get("@placement");
    if (!previous || previous.signature !== placementSignature)
      seen.set("@placement", { signature: placementSignature, at: now });
    const due = placementDue(true, now, seen.get("@placement")!.at);
    const remembered = new Map(data.status.placements.map((p) => [threadKey(p), p]));
    const candidates = data.threads.filter((t) =>
      shouldPlace(t, remembered.get(threadKey(t)), now),
    );
    const organizer: EnvironmentId = data.organizer;
    const run = async () => {
      if (
        due &&
        (candidates.length || placementPrepass(data.threads, data.accounts).length) &&
        (data.digests.length || placementPrepass(data.threads, data.accounts).length)
      ) {
        const result = await place({
          environmentId: organizer,
          input: { threads: data.threads, accounts: data.accounts, digests: data.digests },
        });
        if (!getClientSettings().workstreamsEnabled) return;
        if (result._tag === "Success") {
          for (const p of result.value) {
            const t = data.threads.find((t) => threadKey(t) === threadKey(p));
            if (t && p.name !== null && readWorkstreamTag(t.tags) === undefined)
              await move([t], p.name, true);
          }
          const latest = await status({ environmentId: organizer, input: {} });
          if (latest._tag === "Success") useWorkstreamState.setState({ status: latest.value });
        }
      }
      for (const w of data.workstreams) {
        if (!getClientSettings().workstreamsEnabled) return;
        if (!(w.name in data.briefs)) {
          const result = await readBrief({ environmentId: organizer, input: { name: w.name } });
          if (result._tag === "Success")
            useWorkstreamState.setState((s) => ({
              briefs: { ...s.briefs, [w.name]: result.value },
            }));
          continue;
        }
        if (data.status?.state !== "ready") continue;
        const newest = w.threads
          .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 12);
        if (newest.some((t) => !data.digests.some((d) => threadKey(d) === threadKey(t)))) continue;
        const activity = coveredActivity(w.threads, w.prs);
        const signature = JSON.stringify(activity);
        if (seen.get(w.name)?.signature !== signature) seen.set(w.name, { signature, at: now });
        if (
          !briefTrigger({
            enabled: true,
            name: w.name,
            settled: w.section === "settled",
            brief: data.briefs[w.name] ?? null,
            activity,
            now,
            changedAt: seen.get(w.name)!.at,
          })
        )
          continue;
        const result = await writeBrief({
          environmentId: organizer,
          input: {
            name: w.name,
            activity,
            digests: w.threads
              .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
              .slice(0, 12)
              .flatMap((t) => {
                const d = data.digests.find((d) => threadKey(d) === threadKey(t));
                return d ? [d] : [];
              }),
            prs: w.prs,
            refresh: false,
          },
        });
        useWorkstreamState.setState((s) => ({
          briefs: result._tag === "Success" ? { ...s.briefs, [w.name]: result.value } : s.briefs,
          briefErrors: { ...s.briefErrors, [w.name]: result._tag !== "Success" },
        }));
      }
    };
    void run().then(
      () => {
        running.current = false;
      },
      () => {
        running.current = false;
      },
    );
  }, [
    data.enabled,
    data.organizer,
    data.status,
    data.now,
    data.threads,
    data.accounts,
    data.digests,
    data.workstreams,
    data.briefs,
    place,
    move,
    status,
    readBrief,
    writeBrief,
  ]);
  return null;
}
