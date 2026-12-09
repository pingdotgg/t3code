import {
  issueTransitionSubmission,
  type IssueTransitionDrafts,
} from "@t3tools/client-runtime/issue-transitions";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, issues } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TextButton } from "../forge/ForgeUI.tsx";
import { issueTarget, refreshIssueLists } from "./issueAccess.ts";

const validationMessages = {
  required: msg("This field is required."),
  "invalid-choice": msg("Choose a valid value."),
  "invalid-value": msg("Enter a value."),
  "invalid-number": msg("Enter a valid number."),
  "invalid-date": msg("Use YYYY-MM-DD."),
  "invalid-datetime": msg("Enter a valid date and time."),
};

export function IssueTransitionScreen() {
  const { issue, transition, issueUrl } = useRoute().params as DetailRoutes["IssueTransition"];
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const m = useMessages();
  const theme = useTheme();
  const [drafts, setDrafts] = useState<IssueTransitionDrafts>({});
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const submission = issueTransitionSubmission(transition, drafts);
  const setDraft = (id: string, value: string | ReadonlyArray<string>) => {
    setDrafts((held) => ({ ...held, [id]: value }));
    setError(null);
  };
  const submit = async () => {
    setAttempted(true);
    if (inFlight.current || submission.blocked || Object.keys(submission.errors).length > 0) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const target = issueTarget(issue);
    const result = await runAtomCommand(
      appAtomRegistry,
      issues.setState,
      {
        ...target,
        input: {
          ...target.input,
          state: transition.to.name,
          transitionId: transition.id,
          fields: submission.fields,
        },
      },
      { reportFailure: false },
    );
    const failure = commandError(result);
    inFlight.current = false;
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
      <NavigationBar title={{ text: transition.name, subtitle: transition.to.name }} />
      <ScrollPage paddingHorizontal={16} paddingTop={12} paddingBottom={24} gap={16}>
        {transition.fields.map((field) => {
          const draft = drafts[field.id];
          const value = typeof draft === "string" ? draft : "";
          const selectedValues = typeof draft === "string" ? [] : (draft ?? []);
          const validation = attempted ? submission.errors[field.id] : undefined;
          const label = field.required
            ? m(msg`${{ label: field.label }} (required)`)
            : m(msg`${{ label: field.label }} (optional)`);
          return (
            <View key={field.id} layout={{ gap: 6 }}>
              <GroupedSection title={label}>
                {field.type === "unsupported" ? (
                  <GroupedRow title={m(msg("This field needs Jira's editor."))} />
                ) : field.type === "select" || field.type === "multiselect" ? (
                  field.options.map((option) => {
                    const selected =
                      field.type === "select"
                        ? value === option.value
                        : selectedValues.includes(option.value);
                    return (
                      <GroupedRow
                        key={option.value}
                        title={option.label}
                        disabled={busy}
                        selected={selected}
                        accessory={
                          selected ? (
                            <Icon name="checkmark" size={16} color={theme.primary} />
                          ) : null
                        }
                        onPress={() =>
                          setDraft(
                            field.id,
                            field.type === "select"
                              ? selected
                                ? ""
                                : option.value
                              : selected
                                ? selectedValues.filter((entry) => entry !== option.value)
                                : [...selectedValues, option.value],
                          )
                        }
                      />
                    );
                  })
                ) : (
                  <View layout={{ paddingLeft: 16, paddingRight: 16 }}>
                    <TextInput
                      defaultValue={value}
                      isUserInteractionEnabled={!busy}
                      onBeforeTextChange={(edit) =>
                        inFlight.current ? edit.text : edit.proposedText
                      }
                      multiline={field.type === "multiline"}
                      placeholder={
                        field.type === "date"
                          ? m(msg("YYYY-MM-DD"))
                          : field.type === "datetime"
                            ? m(msg("YYYY-MM-DDTHH:mm±HH:mm"))
                            : field.label
                      }
                      onTextChanged={(change) => setDraft(field.id, change.text)}
                      layout={field.type === "multiline" ? { minHeight: 120 } : { height: 52 }}
                    />
                  </View>
                )}
              </GroupedSection>
              {validation === undefined ? null : (
                <Text fontSize={13} color={theme.danger}>
                  {m(validationMessages[validation])}
                </Text>
              )}
            </View>
          );
        })}
        {submission.blocked ? (
          <Text key="blocked" fontSize={14} color={theme.secondary} numberOfLines={0}>
            {m(msg("A required field needs Jira's editor. Complete this transition in Jira."))}
          </Text>
        ) : (
          <TextButton
            key="apply"
            label={m(msg("Apply transition"))}
            busy={busy}
            onPress={() => void submit()}
          />
        )}
        {error === null ? null : (
          <Text key="error" fontSize={14} color={theme.danger} numberOfLines={0}>
            {error}
          </Text>
        )}
        <TextButton key="jira" label={m(msg("Open in Jira"))} onPress={() => openUrl(issueUrl)} />
      </ScrollPage>
    </View>
  );
}
