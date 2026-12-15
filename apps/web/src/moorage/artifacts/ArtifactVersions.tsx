/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId, MoorageArtifact, MoorageArtifactVersion } from "@t3tools/contracts";
import { ColumnsIcon, MessageSquareIcon, XIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";

import { Button } from "~/components/ui/button";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { useEnvironmentQuery } from "~/state/query";
import { ArtifactAge } from "./ArtifactAge";
import { artifactsEnvironment } from "./data";
import type { Artifact } from "./kinds";

const ArtifactContent = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./ArtifactContent").then((module) => ({ default: module.ArtifactContent })),
  ),
);

/** One version beside the other, read by its number. */
function Side({
  environmentId,
  version,
  shown,
  onEscape,
}: {
  readonly environmentId: EnvironmentId;
  readonly version: MoorageArtifactVersion;
  /** Already read: the one that is open. */
  readonly shown: MoorageArtifact | null;
  readonly onEscape: () => void;
}) {
  const { data, error } = useEnvironmentQuery(
    artifactsEnvironment.artifact({ environmentId, input: { number: version.number } }),
  );
  const artifact = shown ?? data;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="text-xs text-muted-foreground">
        Version {version.version} · <ArtifactAge at={version.madeAt} full />
      </p>
      {artifact === null ? (
        <div role="status" className="flex h-40 items-center rounded-lg border p-4 text-sm">
          {error ?? "Loading…"}
        </div>
      ) : (
        <Suspense fallback={<div className="h-40" />}>
          <ArtifactContent
            key={artifact.number}
            environmentId={environmentId}
            artifact={artifact}
            list={[]}
            onEscape={onEscape}
          />
        </Suspense>
      )}
    </div>
  );
}

/**
 * Every version of an artifact that was made again under its name: each opens, and any one can be
 * put beside the open one.
 */
export function ArtifactVersions({
  environmentId,
  artifact,
  onMove,
  onEscape,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  readonly onMove: (artifact: Pick<Artifact, "number">) => void;
  readonly onEscape: () => void;
}) {
  const [compared, setCompared] = useState<{ of: number; with: number } | null>(null);
  const versions = artifact.versions ?? [];
  if (versions.length < 2) return null;
  const at = versions.findIndex((version) => version.number === artifact.number);
  const current = versions[at];
  const other =
    compared?.of === artifact.number
      ? versions.find((version) => version.number === compared.with)
      : undefined;
  const compareWith = (number: number) => setCompared({ of: artifact.number, with: number });

  return (
    <section aria-label="Versions" className="border-t px-4 py-4 @lg/item:px-5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-1 text-sm font-semibold">Versions</h3>
        {versions.map((version) => {
          const open = version.number === artifact.number;
          // The open one's comments stand below; another's would be missed after a new version.
          const comments = open ? 0 : (version.openComments ?? 0);
          return (
            <Button
              key={version.number}
              size="sm"
              variant={open ? "outline" : "ghost-muted"}
              aria-current={open ? "true" : undefined}
              aria-label={`Version ${version.version}${version.removedAt === null ? "" : ", in the bin"}${comments === 0 ? "" : `, ${comments} open ${comments === 1 ? "comment" : "comments"}`}`}
              onClick={() => (open ? undefined : onMove(version))}
            >
              {version.version}
              {comments === 0 ? null : (
                <span className="flex items-center gap-0.5 text-muted-foreground">
                  <MessageSquareIcon />
                  {comments}
                </span>
              )}
            </Button>
          );
        })}
        {other === undefined ? (
          <Button
            size="sm"
            variant="ghost-muted"
            className="ml-auto"
            onClick={() => compareWith(versions[at === 0 ? 1 : Math.max(0, at - 1)]!.number)}
          >
            <ColumnsIcon />
            Compare
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost-muted"
            className="ml-auto"
            onClick={() => setCompared(null)}
          >
            <XIcon />
            Stop comparing
          </Button>
        )}
      </div>
      {other !== undefined && current !== undefined ? (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            Beside it:
            {versions
              .filter((version) => version.number !== artifact.number)
              .map((version) => (
                <Button
                  key={version.number}
                  size="xs"
                  variant={version.number === other.number ? "outline" : "ghost-muted"}
                  aria-pressed={version.number === other.number}
                  onClick={() => compareWith(version.number)}
                >
                  {version.version}
                </Button>
              ))}
          </div>
          <div className="mt-3 grid grid-cols-1 gap-4 @3xl/item:grid-cols-2">
            {[other, current]
              .toSorted((a, b) => a.version - b.version)
              .map((version) => (
                <Side
                  key={version.number}
                  environmentId={environmentId}
                  version={version}
                  shown={version.number === artifact.number ? artifact : null}
                  onEscape={onEscape}
                />
              ))}
          </div>
        </>
      ) : null}
    </section>
  );
}
