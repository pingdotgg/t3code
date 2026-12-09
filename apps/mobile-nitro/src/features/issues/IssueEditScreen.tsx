import { useAtomValue } from "@effect/atom-react";
import type { IssueRichTextEditorHandle } from "@t3tools/client-runtime/issue-editor-web-view";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { IssueDetail } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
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
import { dismissKeyboard } from "../../ui/uikit.ts";
import { issueTarget, refreshIssueLists, useIssueAccess } from "./issueAccess.ts";
import { IssueRichTextEditor } from "./IssueRichTextEditor.tsx";

// Module-level, so the field is focused when it mounts and not again on each render.
function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

function openingIssueEdit(detail: IssueDetail, isTitle: boolean) {
  if (isTitle) return { value: detail.title, rich: false, revision: undefined };
  if (detail.bodyEditorHtml === undefined) {
    return { value: detail.body, rich: false, revision: undefined };
  }
  return { value: detail.bodyEditorHtml, rich: true, revision: detail.bodyEditorRevision };
}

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
  const [opening, setOpening] = useState(() => detail && openingIssueEdit(detail, isTitle));
  // A detail refresh can replace the Jira document; the open editor keeps its draft and revision.
  if (opening === null && detail !== null) setOpening(openingIssueEdit(detail, isTitle));
  const rich = opening?.rich === true;
  const original = opening?.value ?? null;
  const protectedBody = rich && (original === null || opening?.revision === undefined);
  const richEditor = useRef<IssueRichTextEditorHandle>(null);
  const [richCanSave, setRichCanSave] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? original ?? "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const allowed = access?.edit === true;
  const unchanged = draft === null || draft === original;
  const invalid = isTitle && value.trim().length === 0;
  const canSave =
    allowed &&
    !protectedBody &&
    (rich ? richCanSave : !unchanged && !invalid) &&
    original !== null &&
    !busy;

  const save = async (body: string, bodyRevision?: string) => {
    if (
      !allowed ||
      protectedBody ||
      original === null ||
      inFlight.current ||
      (isTitle && !body.trim())
    )
      return;
    if (rich && bodyRevision === undefined) return;
    inFlight.current = true;
    dismissKeyboard();
    setBusy(true);
    setError(null);
    const failure = commandError(
      await runAtomCommand(
        appAtomRegistry,
        issues.update,
        {
          ...target,
          input: {
            ...target.input,
            ...(isTitle ? { title: body.trim() } : { body }),
            ...(rich ? { bodyFormat: "html" as const, bodyRevision } : {}),
          },
        },
        { reportFailure: false },
      ),
    );
    inFlight.current = false;
    setBusy(false);
    if (failure !== null) {
      setError(failure);
      return;
    }
    refreshIssueLists(target.environmentId);
    navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: isTitle ? m(msg("Edit title")) : m(msg("Edit description")),
          subtitle: `${detail?.displayKey ?? params.issueKey} · ${params.scope}`,
        }}
      />
      <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {protectedBody ? (
          <Text key="protected" fontSize={13} color={theme.secondary} numberOfLines={0}>
            {m(
              msg`This description holds Jira content that this editor cannot keep. Edit it in Jira.`,
            )}
          </Text>
        ) : original === null ? (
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
            {rich ? (
              <IssueRichTextEditor
                initialHtml={original}
                revision={opening?.revision}
                label={m(msg`Issue description`)}
                disabled={busy || !allowed}
                autofocus
                editorRef={richEditor}
                onChange={(change) => setRichCanSave(change?.changed === true)}
                onSubmit={(change, revision) => {
                  if (change.changed) void save(change.html, revision);
                }}
              />
            ) : (
              <TextInput
                defaultValue={original}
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
            )}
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
          onPress={() => {
            if (!canSave) return;
            if (rich) richEditor.current?.submit();
            else void save(value);
          }}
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
