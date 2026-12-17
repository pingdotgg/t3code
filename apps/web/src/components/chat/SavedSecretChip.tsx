import { secretRequestPrivacyNote } from "@t3tools/client-runtime/secret-request";
import { useMessages } from "gt-react";
import { LockIcon } from "lucide-react";
import { ContextChip, ContextChipLabel } from "../ContextChip";

export function SavedSecretChip({ name }: { name: string }) {
  const messages = useMessages();
  return (
    <ContextChip title={secretRequestPrivacyNote({ delivery: "file" }, messages)}>
      <LockIcon aria-hidden className="text-success" />
      <ContextChipLabel>{name}</ContextChipLabel>
    </ContextChip>
  );
}
