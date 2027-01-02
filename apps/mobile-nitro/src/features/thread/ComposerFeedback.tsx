import {
  type CodexFeedbackSubmission,
  codexFeedbackNotice,
} from "@t3tools/client-runtime/state/threads";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText } from "../../ui/uikit.ts";
import { useCodexFeedbackSubmissions } from "./composerLocalCommands.ts";

/** apps/mobile's ComposerFeedback: a card per Codex `/feedback` upload above the composer. */
export function ComposerFeedback(props: { readonly composerKey: string }) {
  const { submissions, dismiss } = useCodexFeedbackSubmissions(props.composerKey);
  return submissions.map((submission) => (
    <FeedbackCard
      key={submission.id}
      submission={submission}
      onDismiss={() => dismiss(submission.id)}
    />
  ));
}

function FeedbackCard(props: {
  readonly submission: CodexFeedbackSubmission;
  readonly onDismiss: () => void;
}) {
  const { submission } = props;
  const theme = useTheme();
  const m = useMessages();
  const notice = codexFeedbackNotice(submission, m);
  if (!notice) return null;
  return (
    <View
      layout={{ gap: 8, padding: 16 }}
      style={{ background: theme.card, cornerRadius: 20, cornerCurve: "continuous" }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text fontSize={14} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
          {notice.title}
        </Text>
        {submission.status === "uploading" ? null : (
          <Pressable
            onPress={props.onDismiss}
            accessibilityTitle={m(msg("Dismiss feedback notice"))}
            layout={{
              width: 32,
              height: 32,
              margin: -8,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Icon name="xmark" size={14} color={theme.iconMuted} />
          </Pressable>
        )}
      </View>
      {notice.description ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={0}>
          {notice.description}
        </Text>
      ) : null}
      {submission.status === "sent" ? (
        <Pressable
          onPress={() => void copyText(submission.feedbackId).catch(() => undefined)}
          layout={{ minHeight: 36, justifyContent: "center", alignItems: "center" }}
        >
          <Text fontSize={15} fontWeight="medium" color={theme.primaryText}>
            {m(msg("Copy ID"))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
