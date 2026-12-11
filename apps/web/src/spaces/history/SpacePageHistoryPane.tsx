import { useGT, useMessages, T, plural, part } from "gt-react";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useContext, useState } from "react";
import {
  restoreSpacePageRevision,
  spaceHistoryErrorMessage,
  spaceRevisionChangeCounts,
} from "@t2code/client-runtime/spaces";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t2code/client-runtime/state/runtime";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { randomUUID } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { saveOpenDocument } from "../pageActions";
import type { SpacePageHistoryTarget } from "./historyState";
import { SpaceRevisionPreview } from "./SpaceRevisionPreview";

function notNull<T>(value: T | null): value is T {
  return value !== null;
}

/** The version picked in the history list: what it held, what came after, and the way back to it. */
export function SpacePageHistoryPane({
  target,
  revision,
  current,
  restorable,
  onRestored,
}: {
  readonly target: SpacePageHistoryTarget;
  readonly revision: number;
  readonly current: boolean;
  readonly restorable: boolean;
  readonly onRestored: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const { environmentId, pageId } = target;
  const canRestore = useAtomValue(
    spacesEnvironment.restorePageRevision.permissionAtom(environmentId),
  );
  const [attempt, setAttempt] = useState<{ revision: number; message: string | null }>({
    revision,
    message: null,
  });
  const [busy, setBusy] = useState(false);
  const query = useEnvironmentQuery(
    current
      ? null
      : spacesEnvironment.pageRevisionDiff({
          environmentId,
          input: { environmentId, pageId, fromRevision: revision },
        }),
  );
  const message = attempt.revision === revision ? attempt.message : null;
  const fail = (text: string) => setAttempt({ revision, message: text });

  if (current)
    return (
      <p className="text-sm text-muted-foreground">
        <T>This is the version you are looking at now.</T>
      </p>
    );
  const diff = query.data;
  if (diff === null)
    return (
      <p role={query.error === null ? "status" : "alert"} className="text-sm text-muted-foreground">
        {query.error ?? gt`Loading this version…`}
      </p>
    );
  if (diff.status === "unavailable")
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        <T>This version is no longer kept.</T>
      </p>
    );

  const counts = spaceRevisionChangeCounts(diff);
  const before = diff.changes
    .filter((entry) => entry.change === "changed" || entry.change === "removed")
    .map((entry) => entry.before)
    .filter(notNull);
  const added = diff.changes
    .filter((entry) => entry.change === "added")
    .map((entry) => entry.after)
    .filter(notNull);
  const key = `${diff.fromRevision}:${diff.toRevision}`;

  const restore = async () => {
    setBusy(true);
    setAttempt({ revision, message: null });
    try {
      if (!(await saveOpenDocument(registry, environmentId, pageId))) {
        setBusy(false);
        fail(gt`Your latest edits are not saved yet. Try again in a moment.`);
        return;
      }
      const result = await restoreSpacePageRevision(
        { environmentId, pageId, revision, expectedRevision: diff.toRevision },
        {
          newId: randomUUID,
          getPage: async (input) => {
            const read = await executeAtomQuery(
              registry,
              spacesEnvironment.page({ environmentId, input }),
              { refresh: true, reportFailure: false },
            );
            if (read._tag !== "Success") throw squashAtomCommandFailure(read);
            return read.value;
          },
          restore: async (input) => {
            const saved = await runAtomCommand(
              registry,
              spacesEnvironment.restorePageRevision,
              { environmentId, input },
              { reportFailure: false },
            );
            if (saved._tag !== "Success") throw squashAtomCommandFailure(saved);
            return saved.value;
          },
        },
      );
      const skipped = result.skipped;
      toastManager.add({
        type: "success",
        title: gt`Version restored`,
        ...(skipped > 0
          ? {
              description: gt`${plural(
                { skipped },
                {
                  one: part`${{ skipped }} block couldn't come back`,
                  other: part`${{ skipped }} blocks couldn't come back`,
                },
              )}`,
            }
          : {}),
      });
      setBusy(false);
      onRestored();
    } catch (error) {
      setBusy(false);
      fail(resolve(spaceHistoryErrorMessage(error)));
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="text-sm text-muted-foreground">
        {diff.total === 0
          ? gt`The blocks are the same as now.`
          : gt`${{ changed: String(counts.changed) }} changed, ${{ added: String(counts.added) }} added, ${{ removed: String(counts.removed) }} removed since then`}
      </p>
      {before.length > 0 ? (
        <section aria-label={gt`In this version`} className="flex flex-col gap-1">
          <h3 className="text-xs font-medium text-muted-foreground">
            <T>In this version</T>
          </h3>
          <SpaceRevisionPreview key={`before:${key}`} pageId={pageId} blocks={before} />
        </section>
      ) : null}
      {added.length > 0 ? (
        <section aria-label={gt`Added since`} className="flex flex-col gap-1">
          <h3 className="text-xs font-medium text-muted-foreground">
            <T>Added since</T>
          </h3>
          <SpaceRevisionPreview key={`added:${key}`} pageId={pageId} blocks={added} muted />
        </section>
      ) : null}
      {diff.truncated ? (
        <p className="text-xs text-muted-foreground">
          {gt`Showing the first ${{ count: String(diff.changes.length) }} changes`}
        </p>
      ) : null}
      {message ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {message}
        </p>
      ) : null}
      <div>
        <Button
          size="sm"
          disabled={!restorable || !canRestore || busy}
          onClick={() => void restore()}
        >
          <T>Restore this version</T>
        </Button>
      </div>
    </div>
  );
}
