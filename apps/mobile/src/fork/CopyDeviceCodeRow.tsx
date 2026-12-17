/* oxlint-disable t3code/no-untranslated-copy -- fork-only mobile Copy code row stays English outside upstream catalogs (FORK.md) */
import * as Clipboard from "expo-clipboard";
import { useState } from "react";

import { ListActionRow } from "../components/ui/ListActionRow";

/** One-tap copy button for device-code sign-in flows (such as Codex CLI on remote servers). */
export function CopyDeviceCodeRow(props: { readonly code: string; readonly disabled?: boolean }) {
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const copied = copiedCode === props.code;
  return (
    <ListActionRow
      icon={copied ? "checkmark" : "doc.on.doc"}
      label={copied ? "Code copied" : "Copy code"}
      disabled={props.disabled}
      onPress={() => {
        void Clipboard.setStringAsync(props.code).then(() => setCopiedCode(props.code));
      }}
    />
  );
}
