import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { T } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { fnv1a32 } from "~/lib/diffRendering";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { inboxDiff, InboxPatch } from "./InboxOffline";
import { Spinner } from "../ui/spinner";
import type { InboxItem } from "./inbox";

// Compare edits against each revision's own base. Line numbers and unchanged
// context often move on rebase even when the proposed edits are identical.
function inboxChanges(patch: string, baseline: readonly number[]) {
  const seen = new Map<number, number>();
  for (const edit of baseline) seen.set(edit, (seen.get(edit) ?? 0) + 1);
  const edits: number[] = [];
  const files: string[] = [];
  for (const file of patch.split(/^(?=diff --git )/m)) {
    if (!file.trim()) continue;
    const [header, ...hunks] = file.split(/^(?=@@ )/m);
    if (!header) continue;
    const path = header.split("\n", 1)[0]!;
    function changed(text: string) {
      const id = fnv1a32(text, fnv1a32(path));
      edits.push(id);
      const count = seen.get(id);
      if (!count) return true;
      if (count === 1) seen.delete(id);
      else seen.set(id, count - 1);
      return false;
    }
    if (!hunks.length) {
      if (changed(header.replace(/^index .*$/gm, ""))) files.push(header);
      continue;
    }
    const updated = hunks.filter((hunk) => {
      const blocks = hunk.match(/^(?:[+-].*(?:\n|$))+/gm);
      let fresh = false;
      for (const block of blocks ?? []) if (changed(block.replace(/\n$/, ""))) fresh = true;
      return fresh;
    });
    if (updated.length) files.push(header + updated.join(""));
  }
  return { edits, files, removed: seen.size > 0 };
}

async function readPatch(item: InboxItem, signal: AbortSignal) {
  const { environmentId, projectId, number, host, repository, accountId } = item;
  if (!projectId) return null;
  let patch = "";
  let cursor: string | null = null;
  let partial = false;
  for (let page = 0; page < 5; page++) {
    const input = {
      projectId,
      number,
      host,
      repository,
      expectedAccountId: accountId,
      ...(cursor ? { cursor } : {}),
    };
    const query = inboxDiff({ environmentId, input });
    const result = await executeAtomQuery(appAtomRegistry, query, {
      refresh: true,
      reportFailure: false,
      signal,
    });
    if (result._tag !== "Success" || !result.value) return null;
    const data = result.value;
    partial ||= data.truncated || !!data.omittedFileStats?.length;
    patch += data.patch + "\n";
    cursor = data.nextCursor;
    if (!cursor || patch.length >= 2_000_000) break;
  }
  return { patch, partial: partial || !!cursor };
}

export async function readInboxEdits(item: InboxItem) {
  const data = await readPatch(item, AbortSignal.timeout(30_000));
  if (!data || data.partial) return null;
  const { edits } = inboxChanges(data.patch, []);
  return edits.length <= 4096 ? edits : null;
}

export function InboxChanges({ item }: { item: InboxItem }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof readPatch>>>();
  const read = useEffectEvent((signal: AbortSignal) => readPatch(item, signal));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load a fresh diff for this tab, ignoring responses after it closes.
  useEffect(() => {
    const controller = new AbortController();
    void read(AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])).then((value) => {
      if (!controller.signal.aborted) setData(value);
    });
    return () => {
      controller.abort();
    };
  }, []);
  if (data === undefined) return <Spinner />;
  if (!data)
    return (
      <div className="p-4 text-muted-foreground">
        <T>Diff unavailable</T>
      </div>
    );
  const { files, removed } = inboxChanges(data.patch, item.edits ?? []);
  return (
    <div className="h-full space-y-3 overflow-auto p-4 text-sm">
      <h2 className="font-medium">
        <T>Changes since Done</T>
      </h2>
      {data.partial ? (
        <p className="text-warning-foreground">
          <T>Some files are missing from this diff.</T>
        </p>
      ) : null}
      {removed && !data.partial ? (
        <p className="text-muted-foreground">
          <T>Some previous edits were changed or removed.</T>
        </p>
      ) : null}
      {!files.length && !removed && !data.partial ? (
        <p>
          <T>No new changes</T>
        </p>
      ) : null}
      {files.map((file) => (
        <InboxPatch key={file.split("\n", 1)[0]} patch={file} />
      ))}
    </div>
  );
}
