import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isFileQuoteReviewComment } from "@t3tools/shared/reviewCommentFormat";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { pendingReviewCommentsAtom, removeReviewComment } from "../../state/reviewComments.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** apps/mobile's review comment chips in the draft: each opens review, or comes out of the draft. */
export function PendingReviewComments(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenReview: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const comments = useAtomValue(pendingReviewCommentsAtom(props.threadRef));
  if (comments.length === 0) return null;
  const quoteIcon = Platform.OS === "ios" ? "quote.bubble" : "text.bubble";
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {comments.map(({ record }) => (
        <GlassSurface
          key={record.contextId}
          cornerRadius={18}
          layout={{ flexDirection: "row", alignItems: "center", height: 36 }}
        >
          <Pressable
            onPress={props.onOpenReview}
            layout={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 12 }}
          >
            <Icon
              name={isFileQuoteReviewComment(record) ? quoteIcon : "text.bubble"}
              size={12}
              color={theme.foreground}
            />
            <Text
              fontSize={12}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="label"
            >
              {record.label}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => removeReviewComment(props.threadRef, record.contextId)}
            accessibilityTitle={m(msg`Remove ${{ name: record.label }}`)}
            layout={{ width: 32, height: 36, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="xmark" size={10} color={theme.secondary} />
          </Pressable>
        </GlassSurface>
      ))}
    </View>
  );
}
