import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TextButton } from "../forge/ForgeUI.tsx";

export interface IssueCandidate {
  readonly key: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly leading: ReactNode;
  readonly selected: boolean;
}

function CandidateRow(props: {
  readonly candidate: IssueCandidate;
  readonly last: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const { candidate } = props;
  const row = (
    <View>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 56,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 8,
          paddingBottom: 8,
        }}
      >
        {candidate.leading}
        <View layout={{ flex: 1, gap: 2 }}>
          <Text
            fontSize={16}
            color={props.disabled ? theme.tertiary : theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
          >
            {candidate.title}
          </Text>
          {candidate.subtitle === undefined ? null : (
            <Text fontSize={13} color={theme.muted} numberOfLines={2}>
              {candidate.subtitle}
            </Text>
          )}
        </View>
        <Icon
          name={candidate.selected ? "checkmark.circle.fill" : "circle"}
          size={22}
          color={candidate.selected ? theme.icon : theme.iconMuted}
        />
      </View>
      {props.last ? null : (
        <View layout={{ height: 1, marginLeft: 16 }} style={{ background: theme.separator }} />
      )}
    </View>
  );
  return props.disabled ? row : <Pressable onPress={props.onPress}>{row}</Pressable>;
}

/** apps/mobile's IssueCandidatesSheet: the searchable checklist behind the label and assignee pickers. */
export function IssueCandidatesScreen(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly noun: "labels" | "people";
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly candidates: ReadonlyArray<IssueCandidate>;
  readonly allowed: boolean;
  readonly notice?: string | null;
  readonly pending: boolean;
  readonly loadError: string | null;
  readonly onRetry: () => void;
  readonly truncated: boolean;
  readonly onToggle: (key: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const labels = props.noun === "labels";
  const searching = props.query.trim().length > 0;
  const count = props.candidates.length;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: props.title,
          ...(props.subtitle === undefined ? {} : { subtitle: props.subtitle }),
        }}
        search={{
          placeholder: labels ? m(msg("Search labels")) : m(msg("Search people")),
          onChange: props.onQueryChange,
        }}
      />
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {props.notice ? (
          <View key="notice" layout={{ gap: 8, paddingBottom: 12, alignItems: "flex-start" }}>
            <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
              {props.notice}
            </Text>
          </View>
        ) : null}
        {props.loadError && count > 0 ? (
          <View key="error" layout={{ gap: 8, paddingBottom: 12, alignItems: "flex-start" }}>
            <Text fontSize={14} color={theme.danger} numberOfLines={0}>
              {props.loadError}
            </Text>
            <TextButton label={m(msg("Retry"))} onPress={props.onRetry} />
          </View>
        ) : null}
        {count === 0 ? (
          props.pending ? (
            <View
              key="pending"
              layout={{ height: 224 }}
              style={{ background: theme.groupedCard, cornerRadius: 20, opacity: 0.6 }}
            />
          ) : (
            <View
              key="empty"
              layout={{
                alignItems: "center",
                gap: 8,
                paddingTop: 48,
                paddingLeft: 16,
                paddingRight: 16,
              }}
            >
              <Text fontSize={17} fontWeight="semibold" color={theme.foreground}>
                {props.loadError
                  ? labels
                    ? m(msg("Couldn't load labels"))
                    : m(msg("Couldn't load people"))
                  : searching
                    ? labels
                      ? m(msg("No matching labels"))
                      : m(msg("No matching people"))
                    : labels
                      ? m(msg("This tracker has no labels"))
                      : m(msg("Nobody can be assigned here"))}
              </Text>
              <Text fontSize={15} color={theme.secondary} numberOfLines={0} textAlign="center">
                {props.loadError ??
                  (searching
                    ? m(msg("Try another name."))
                    : m(msg("Add them on the tracker to use them here.")))}
              </Text>
              {props.loadError ? (
                <TextButton label={m(msg("Retry"))} onPress={props.onRetry} />
              ) : null}
            </View>
          )
        ) : null}
        {count > 0 ? (
          // One card: a candidate list is short, and alpha.17 rounds all four corners or none.
          <View
            key="candidates"
            layout={{ overflow: "hidden" }}
            style={{ background: theme.groupedCard, cornerRadius: 20 }}
          >
            {props.candidates.map((candidate, index) => (
              <CandidateRow
                key={candidate.key}
                candidate={candidate}
                last={index === count - 1}
                disabled={!props.allowed}
                onPress={() => props.onToggle(candidate.key)}
              />
            ))}
          </View>
        ) : null}
        {props.truncated ? (
          <Text
            key="truncated"
            fontSize={13}
            color={theme.secondary}
            numberOfLines={0}
            layout={{ paddingTop: 16 }}
          >
            {labels
              ? m(msg("More labels exist than are listed here."))
              : m(msg("More people exist than are listed here."))}
          </Text>
        ) : null}
      </ScrollPage>
    </View>
  );
}
