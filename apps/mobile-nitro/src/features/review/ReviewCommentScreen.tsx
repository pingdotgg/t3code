import { useAtomValue } from "@effect/atom-react";
import {
  getReviewUnifiedLineNumber,
  getSelectedReviewCommentLines,
} from "@t3tools/shared/reviewCommentFormat";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { addReviewComment } from "../../state/reviewComments.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { PrimaryButton } from "../pull-requests/PullRequestUI.tsx";
import { createNativeReviewDiffTheme } from "./nativeReviewDiffAdapter.ts";
import {
  EMPTY_REVIEW_COMMENT_SELECTION,
  reviewCommentSelectionAtom,
} from "./reviewCommentSelection.ts";

const PREVIEW_MAX_LINES = 8;

/**
 * apps/mobile's ReviewCommentComposerSheet: the selected lines and a comment, added to the
 * thread's next message. Image attachments are not ported.
 */
export function ReviewCommentScreen() {
  const theme = useTheme();
  const dark = useColorScheme() === "dark";
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadReviewComment"];
  const target = useAtomValue(reviewCommentSelectionAtom).target;
  const [comment, setComment] = useState("");
  const diffTheme = createNativeReviewDiffTheme(theme, dark);

  if (target === null) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar title={{ text: "Add comment" }} />
        <ListMessage
          icon="text.bubble"
          title="No selection"
          detail="Select a diff line or range first."
        />
      </View>
    );
  }

  const lines = getSelectedReviewCommentLines(target);
  const first = lines[0] === undefined ? null : getReviewUnifiedLineNumber(lines[0]);
  const last = lines.at(-1) === undefined ? null : getReviewUnifiedLineNumber(lines.at(-1)!);
  const selectionLabel =
    lines.length === 1
      ? first !== null
        ? `Line ${first}`
        : "File comment"
      : first !== null && last !== null && first < last
        ? `Lines ${first}-${last}`
        : `${lines.length} lines selected`;
  const canSubmit = comment.trim().length > 0;

  const submit = () => {
    if (!canSubmit) return;
    dismissKeyboard();
    if (!addReviewComment(params, target, comment)) {
      alert("Too many context items", "Remove some context from the draft and try again.");
      return;
    }
    appAtomRegistry.set(reviewCommentSelectionAtom, EMPTY_REVIEW_COMMENT_SELECTION);
    navigation.goBack();
  };

  return (
    <ScrollView style={{ background: theme.screen }}>
      <NavigationBar title={{ text: "Add comment", subtitle: selectionLabel }} />
      <ScrollViewContent
        layout={{ paddingTop: 16, paddingBottom: 24, paddingLeft: 16, paddingRight: 16, gap: 12 }}
      >
        <Text fontSize={13} color={theme.secondary} numberOfLines={2} layout={{ paddingLeft: 4 }}>
          {target.filePath}
        </Text>
        <View
          layout={{ overflow: "hidden", paddingTop: 6, paddingBottom: 6 }}
          style={{ background: diffTheme.background, cornerRadius: 18 }}
        >
          {lines.slice(0, PREVIEW_MAX_LINES).map((line) => (
            <View
              key={line.id}
              layout={{ flexDirection: "row", gap: 8, paddingLeft: 10, paddingRight: 10 }}
              style={
                line.change === "add"
                  ? { background: diffTheme.addBackground }
                  : line.change === "delete"
                    ? { background: diffTheme.deleteBackground }
                    : {}
              }
            >
              <Text
                fontSize={12}
                color={diffTheme.mutedText}
                layout={{ width: 36 }}
                textAlign="end"
              >
                {String(getReviewUnifiedLineNumber(line) ?? "")}
              </Text>
              <Text fontSize={12} color={diffTheme.text} numberOfLines={1} layout={{ flex: 1 }}>
                {`${line.change === "add" ? "+" : line.change === "delete" ? "-" : " "} ${line.content}`}
              </Text>
            </View>
          ))}
          {lines.length > PREVIEW_MAX_LINES ? (
            <Text
              fontSize={12}
              color={diffTheme.mutedText}
              layout={{ paddingLeft: 54, paddingTop: 4 }}
            >
              {`${lines.length - PREVIEW_MAX_LINES} more lines`}
            </Text>
          ) : null}
        </View>
        <Text fontSize={12} color={theme.secondary} layout={{ paddingLeft: 16 }}>
          Comment
        </Text>
        <View
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
        >
          <TextInput
            multiline
            defaultValue=""
            placeholder="Leave a comment..."
            onTextChanged={(change) => setComment(change.text)}
            layout={{ height: undefined, minHeight: 132, maxHeight: 320 }}
          />
        </View>
        <PrimaryButton label="Comment" enabled={canSubmit} onPress={submit} />
      </ScrollViewContent>
    </ScrollView>
  );
}
