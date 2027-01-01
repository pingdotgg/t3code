import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useCallback, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, issues } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { issueTarget, refreshIssueLists, useIssueAccess } from "./issueAccess.ts";

/** apps/mobile's IssueEditScreen: the issue's title or description, saved with Save. */
export function IssueEditScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["IssueEdit"];
  const target = issueTarget(params);
  const detailResult = useAtomValue(issues.detail(target));
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const detailError = detailResult._tag === "Failure" ? formatQueryError(detailResult.cause) : null;
  const access = useIssueAccess(params, detail);
  const isTitle = params.field === "title";
  const original = detail ? (isTitle ? detail.title : detail.body) : null;
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? original ?? "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const inputRef = useRef<TextInputRef | null>(null);
  const focusOnMount = useCallback((input: TextInputRef | null) => {
    inputRef.current = input;
    input?.focus();
  }, []);
  const allowed = access?.edit === true;
  const unchanged = draft === null || draft === original;
  const invalid = isTitle && value.trim().length === 0;
  const canSave = allowed && !unchanged && !invalid && original !== null && !busy;

  const save = async () => {
    if (!canSave || inFlight.current) return;
    const input = inputRef.current;
    // Blur before locking so the native input can commit any active IME composition.
    input?.blur();
    inFlight.current = true;
    if (input !== null) input.isUserInteractionEnabled = false;
    setBusy(true);
    setError(null);
    const savedValue = input?.text ?? value;
    const failure = commandError(
      await runAtomCommand(
        appAtomRegistry,
        issues.update,
        {
          ...target,
          input: {
            ...target.input,
            ...(isTitle ? { title: savedValue.trim() } : { body: savedValue }),
          },
        },
        { reportFailure: false },
      ),
    );
    inFlight.current = false;
    if (input !== null && inputRef.current === input) input.isUserInteractionEnabled = true;
    setBusy(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    refreshIssueLists(target.environmentId);
    if (navigation.isFocused()) navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: isTitle ? m(msg("Edit title")) : m(msg("Edit description")),
          subtitle: `${detail?.displayKey ?? params.issueKey} · ${params.scope}`,
        }}
      />
      <ScrollPage lazy gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {original === null ? (
          <View
            key="pending"
            layout={{ height: isTitle ? 48 : 192 }}
            style={{ background: theme.groupedCard, cornerRadius: 20 }}
          />
        ) : (
          <View
            key="field"
            layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: isTitle ? 0 : 8 }}
            style={{ background: theme.groupedCard, cornerRadius: 20 }}
          >
            <TextInput
              defaultValue={original}
              isUserInteractionEnabled={!busy}
              onBeforeTextChange={(edit) => (inFlight.current ? edit.text : edit.proposedText)}
              multiline={!isTitle}
              placeholder={
                isTitle
                  ? m(msg({ context: "issue title field" })`Title`)
                  : m(msg("Write in Markdown…"))
              }
              onTextChanged={(change) => setDraft(change.text)}
              ref={focusOnMount}
              layout={isTitle ? { height: 48 } : { minHeight: 192 }}
            />
          </View>
        )}
        {detail && !allowed ? (
          <Text key="blocked" fontSize={13} color={theme.secondary} numberOfLines={0}>
            {access?.blocked ?? m(msg("You can't edit this issue."))}
          </Text>
        ) : null}
        {(error ?? detailError) ? (
          <Text key="error" fontSize={14} color={theme.danger} numberOfLines={0}>
            {error ?? detailError ?? ""}
          </Text>
        ) : null}
        <Pressable
          key="save"
          onPress={() => void save()}
          layout={{ height: 50, justifyContent: "center", alignItems: "center" }}
          style={{
            background: canSave ? theme.prominentAction : theme.groupedCard,
            cornerRadius: 25,
          }}
        >
          <Text
            fontSize={17}
            fontWeight="semibold"
            color={canSave ? theme.prominentActionForeground : theme.tertiary}
          >
            {busy ? m(msg("Saving…")) : m(msg("Save"))}
          </Text>
        </Pressable>
      </ScrollPage>
    </View>
  );
}
