import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import { use, type ReactElement } from "react";

import type { SentNote } from "~/lib/noteContext";
import { useQuietThreadShell } from "~/state/entities";
import { noteLinkOptions, type NoteLinkTarget } from "../../notes/notesSearch.logic";
import { Button } from "../../ui/button";
import { TimelineRowCtx } from "../timelineRowContext";
import { sentNoteLinkTarget } from "./noteLinkTargets";

export function OpenNoteAction({ target }: { target: NoteLinkTarget }): ReactElement {
  return (
    <Button size="sm" variant="ghost" render={<Link {...noteLinkOptions(target)} />}>
      <T>Open note</T>
    </Button>
  );
}

export function OpenSentNoteAction({
  note,
}: {
  note: Pick<SentNote, "host" | "scope" | "key">;
}): ReactElement | null {
  const { threadRef } = use(TimelineRowCtx);
  const shell = useQuietThreadShell(threadRef);
  if (threadRef === null) return null;

  const target = sentNoteLinkTarget({
    environmentId: threadRef.environmentId,
    note,
    links: shell?.issues ?? [],
  });
  return target ? <OpenNoteAction target={target} /> : null;
}
