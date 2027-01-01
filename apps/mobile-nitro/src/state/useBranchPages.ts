import { useAtomValue } from "@effect/atom-react";
import {
  appendBranchPageCursor,
  summarizeBranchRefPages,
  type VcsRefTarget,
} from "@t3tools/client-runtime/state/vcs";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";

import { useMessages } from "../i18n/messages.ts";
import { formatQueryError } from "./forge.ts";
import { appAtomRegistry } from "./registry.ts";
import { workspaceConnections } from "./threadList.ts";
import { vcsEnvironment } from "./vcs.ts";

const FIRST_PAGE: ReadonlyArray<number | undefined> = [undefined];

export function useBranchPages({
  environmentId,
  cwd,
  query = "",
  refKind,
}: VcsRefTarget & { readonly refKind?: "local" }) {
  const m = useMessages();
  const key = JSON.stringify([environmentId, cwd, query, refKind]);
  const [pagination, setPagination] = useState({ key, cursors: FIRST_PAGE });
  const cursors = pagination.key === key ? pagination.cursors : FIRST_PAGE;
  const { pages, resultsAtom } = useMemo(() => {
    const pages =
      environmentId !== null && cwd
        ? cursors.map((cursor) =>
            vcsEnvironment.listRefs({
              environmentId,
              input: {
                cwd,
                limit: 100,
                ...(refKind ? { refKind } : {}),
                ...(query ? { query } : {}),
                ...(cursor === undefined ? {} : { cursor }),
              },
            }),
          )
        : [];
    return {
      pages,
      resultsAtom: Atom.make((get) => summarizeBranchRefPages(pages.map((page) => get(page)))),
    };
  }, [cursors, cwd, environmentId, query, refKind]);
  const { results, data, failed, loadingInitial, loadingMore } = useAtomValue(resultsAtom);
  const connection = useAtomValue(
    workspaceConnections.environmentsAtom,
    (environments) =>
      environments.find((entry) => entry.environmentId === environmentId)?.connectionState,
  );
  const offline = connection !== "connected" && connection !== "connecting";
  const failedIndex = results.findIndex(AsyncResult.isFailure);
  const error =
    failed !== undefined
      ? formatQueryError(failed.cause, m)
      : offline && results.length > 0
        ? m(msg("The environment is not connected."))
        : null;
  const loading = error === null && (loadingInitial || loadingMore);
  const cursor = loading || error ? null : (data?.nextCursor ?? null);
  const refs = data?.refs ?? [];
  return {
    // Older hosts ignore refKind.
    branches: refKind === "local" ? refs.filter((ref) => !ref.isRemote) : refs,
    loaded: data !== null,
    loading,
    error,
    retry: () => {
      const page = pages[failedIndex] ?? pages[0];
      if (page) appAtomRegistry.refresh(page);
    },
    nextCursor: cursor !== null && !cursors.includes(cursor) ? cursor : null,
    loadMore: () => {
      if (cursor === null) return;
      setPagination((current) => {
        const loaded = current.key === key ? current.cursors : FIRST_PAGE;
        return { key, cursors: appendBranchPageCursor(loaded, cursor) };
      });
    },
  };
}
