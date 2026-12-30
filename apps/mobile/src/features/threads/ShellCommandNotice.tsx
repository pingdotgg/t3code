import { parseShellCommand } from "@t3tools/shared/composerInlineTokens";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";
import { useComposerDraft } from "../../state/use-composer-drafts";

export function ShellCommandNotice(props: { readonly threadKey: string }) {
  const gt = useGT();
  const draft = useComposerDraft(props.threadKey);
  if (draft.attachments.length > 0 || draft.context !== undefined) return null;
  if (parseShellCommand(draft.text) === null) return null;
  return (
    <View className="px-4 pb-3">
      <Notice
        message={gt`Shell command. Send runs it and shares the output with the agent.`}
        icon="terminal"
        floating
      />
    </View>
  );
}
