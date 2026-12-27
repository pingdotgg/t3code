import {
  bwsReferencePrivacyNote,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import { useMessages } from "gt-react";
import { LockIcon } from "lucide-react";
import { ContextChip, ContextChipLabel } from "../ContextChip";

export function SavedSecretChip({
  name,
  copyMarkdown,
  bws,
}: {
  name: string;
  copyMarkdown?: string;
  bws?: boolean;
}) {
  const messages = useMessages();
  return (
    <ContextChip
      data-markdown-copy={copyMarkdown}
      className={copyMarkdown ? "select-all" : undefined}
      title={
        bws
          ? bwsReferencePrivacyNote(messages)
          : secretRequestPrivacyNote({ delivery: "file" }, messages)
      }
    >
      <LockIcon aria-hidden className="text-success" />
      <ContextChipLabel>{name}</ContextChipLabel>
    </ContextChip>
  );
}
