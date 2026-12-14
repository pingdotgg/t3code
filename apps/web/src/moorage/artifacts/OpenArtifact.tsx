/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { type EnvironmentId, MoorageArtifactNotFoundError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { XIcon } from "lucide-react";
import { useEffect, useEffectEvent, type ComponentProps, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { useEnvironmentQuery } from "~/state/query";
import { ArtifactView } from "./ArtifactView";
import { artifactsEnvironment } from "./data";

const isGone = Schema.is(MoorageArtifactNotFoundError);

function Message({
  children,
  onClose,
}: {
  readonly children: ReactNode;
  readonly onClose: () => void;
}) {
  return (
    <div className="flex items-start justify-between bg-background p-1">
      <div
        role="status"
        className="flex flex-col items-start gap-3 p-4 text-sm text-muted-foreground"
      >
        {children}
      </div>
      <Button size="icon-sm" variant="ghost" aria-label="Close artifact" onClick={onClose}>
        <XIcon />
      </Button>
    </div>
  );
}

/** One artifact by its number, read from the server that keeps it. Key it by number. */
export function OpenArtifact({
  number,
  onGone,
  ...view
}: Omit<ComponentProps<typeof ArtifactView>, "artifact"> & {
  readonly environmentId: EnvironmentId;
  readonly number: number;
  readonly onGone?: () => void;
}) {
  const { environmentId, onClose } = view;
  const { data, failure, error, refresh } = useEnvironmentQuery(
    artifactsEnvironment.artifact({ environmentId, input: { number } }),
  );
  const gone = isGone(failure);
  const tellGone = useEffectEvent(() => onGone?.());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the server's answer says that it is gone, and the host then needs no window for it
  useEffect(() => {
    if (gone) tellGone();
  }, [gone]);

  if (gone) return <Message onClose={onClose}>This artifact is gone.</Message>;
  if (data !== null) return <ArtifactView {...view} artifact={data} />;
  return (
    <Message onClose={onClose}>
      {error === null ? (
        "Loading…"
      ) : (
        <>
          {error}
          <Button size="sm" variant="outline" onClick={refresh}>
            Retry
          </Button>
        </>
      )}
    </Message>
  );
}
