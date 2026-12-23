import { useAtomValue } from "@effect/atom-react";
import {
  readUnsentLineComment,
  saveUnsentLineComment,
  threadLineCommentScope,
} from "@t3tools/client-runtime/unsent-line-comments";
import {
  getReviewUnifiedLineNumber,
  getSelectedReviewCommentLines,
  isFileReviewSectionId,
} from "@t3tools/shared/reviewCommentFormat";
import { msg, plural, part } from "gt-i18n";
import { useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { addReviewComment } from "../../state/reviewComments.ts";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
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
  const m = useMessages();
  const theme = useTheme();
  const dark = theme.appearance === "dark";
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadReviewComment"];
  const target = useAtomValue(reviewCommentSelectionAtom).target;
  const [unsentScope] = useState(() =>
    target === null ? null : threadLineCommentScope(params, target),
  );
  const [savedText] = useState(
    () => (unsentScope === null ? undefined : readUnsentLineComment(unsentScope)?.text) ?? "",
  );
  const [comment, setComment] = useState(savedText);
  // The keyboard can still send a late correction while the sheet closes.
  const sent = useRef(false);
  const diffTheme = createNativeReviewDiffTheme(theme, dark);

  if (target === null) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar title={{ text: m(msg("Add comment")) }} />
        <ListMessage
          icon="text.bubble"
          title={m(msg("No selection"))}
          detail={m(msg("Select a diff line or range first."))}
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
        ? m(msg`Line ${{ line: first }}`)
        : m(msg("File comment"))
      : first !== null && last !== null && first < last
        ? m(msg`Lines ${{ first }}-${{ last }}`)
        : m(
            msg`${plural({ count: lines.length }, { one: part`${{ count: lines.length }} lines selected`, other: part`${{ count: lines.length }} lines selected` })}`,
          );
  const isFileTarget = isFileReviewSectionId(target.sectionId);
  const canSubmit = comment.trim().length > 0;
  const quoteIcon = Platform.OS === "ios" ? "quote.bubble" : "text.bubble";

  const commit = (text: string) => {
    dismissKeyboard();
    if (!addReviewComment(params, target, text)) {
      alert(
        m(msg("Too many context items")),
        m(msg("Remove some context from the draft and try again.")),
      );
      return;
    }
    sent.current = true;
    if (unsentScope !== null) saveUnsentLineComment(unsentScope, "");
    appAtomRegistry.set(reviewCommentSelectionAtom, EMPTY_REVIEW_COMMENT_SELECTION);
    navigation.goBack();
  };

  const submit = () => {
    if (!canSubmit) return;
    commit(comment);
  };

  const quote = () => {
    commit(comment);
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Add comment")), subtitle: selectionLabel }} />
      <ScrollPage
        lazy
        gap={12}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={16}
        background={theme.screen}
      >
        <Text
          key="path"
          fontSize={13}
          color={theme.secondary}
          numberOfLines={2}
          layout={{ paddingLeft: 4 }}
        >
          {target.filePath}
        </Text>
        <View
          key="preview"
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
              <Text
                fontSize={12}
                color={diffTheme.text}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ flex: 1 }}
              >
                {isFileTarget
                  ? line.content
                  : `${line.change === "add" ? "+" : line.change === "delete" ? "-" : " "} ${line.content}`}
              </Text>
            </View>
          ))}
          {lines.length > PREVIEW_MAX_LINES ? (
            <Text
              fontSize={12}
              color={diffTheme.mutedText}
              layout={{ paddingLeft: 54, paddingTop: 4 }}
            >
              {m(
                msg`${plural({ count: lines.length - PREVIEW_MAX_LINES }, { one: part`${{ count: lines.length - PREVIEW_MAX_LINES }} more line`, other: part`${{ count: lines.length - PREVIEW_MAX_LINES }} more lines` })}`,
              )}
            </Text>
          ) : null}
        </View>
        <Text key="label" fontSize={12} color={theme.secondary} layout={{ paddingLeft: 16 }}>
          {m(msg({ context: "noun, field label" })`Comment`)}
        </Text>
        <View
          key="input"
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8 }}
        >
          <TextInput
            multiline
            defaultValue={savedText}
            placeholder={m(msg("Leave a comment..."))}
            onTextChanged={(change) => {
              setComment(change.text);
              if (unsentScope !== null && !sent.current)
                saveUnsentLineComment(unsentScope, change.text);
            }}
            layout={{ height: undefined, minHeight: 132, maxHeight: 320 }}
          />
        </View>
        <View key="actions" layout={{ flexDirection: "row", gap: 8 }}>
          <View layout={{ flex: 1 }}>
            <Button
              label={m(msg({ context: "verb, quotes selected code into the prompt" })`Quote`)}
              icon={quoteIcon}
              tone="secondary"
              fullWidth
              onPress={quote}
            />
          </View>
          <View layout={{ flex: 1 }}>
            <PrimaryButton
              tone="primary"
              label={m(msg({ context: "verb, submit button" })`Comment`)}
              enabled={canSubmit}
              onPress={submit}
            />
          </View>
        </View>
      </ScrollPage>
    </View>
  );
}
