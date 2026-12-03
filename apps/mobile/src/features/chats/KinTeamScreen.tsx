import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  KIN_TEAM_COPY,
  KIN_TEAM_ADD,
  KIN_TEAM_GROUPS as GROUPS,
  KIN_TEAM_LIST,
  KIN_TEAM_LOAD_FAILED,
  KIN_TEAM_ONLY_OWNER,
  KIN_TEAM_SEARCH_FROM,
  KIN_TEAM_TITLE,
  kinTeamEntrySummary,
  kinTeamFooter,
  kinTeamGroups,
  kinTeamSearch,
  kinTeamView,
  type KinTeammate,
} from "@t3tools/client-runtime/kin/kinTeam";
import { KIN_ONLY } from "../../lib/kinOnly";
import { EnvironmentId, KinOrgId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { KinAvatar } from "./components/KinAvatar";
import { KinListBanner } from "./components/KinListBanner";
import { useKinOpenCounts } from "./state/useKinProfiles";
import { refreshKinTeam, useKinTeam, type KinTeamTarget } from "./state/useKinTeam";
import { KinLoadFailed } from "./components/KinLoadFailed";
import { KinFoldSection, KinGateView } from "./components/KinWorkPieces";
import { KinReachListSection } from "./KinReachSections";

export type KinTeamParams = { readonly environmentId: string; readonly orgId: string };

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);

/** The way in from the chat list, for the owner only. Its second line counts who has joined. */
export function KinTeamEntry(target: KinTeamTarget) {
  const navigation = useNavigation();
  const team = useKinTeam(target);
  // A failure with nothing read: the host refused, or is away and the page couldn't load either.
  if (!team.allowed || team.failed) return null;
  const summary = kinTeamEntrySummary(team.list, team.ownerPersonId);
  return (
    <>
      <KinListBanner
        title={KIN_TEAM_TITLE}
        summary={summary}
        symbol="person.2"
        accessibilityLabel={`${KIN_TEAM_TITLE}. ${summary}`}
        accessibilityHint="Opens your team and its invite links"
        onPress={() => navigation.navigate("KinTeam", target)}
      />
      <View className="ml-5 h-px bg-border-subtle" />
    </>
  );
}

/** Who is on the team, whether each has joined, and the way to add someone. */
export function KinTeamScreen({ route }: StaticScreenProps<KinTeamParams>) {
  const navigation = useNavigation();
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  if (environmentId === null || orgId === null) {
    return (
      <View collapsable={false} className="flex-1 bg-screen">
        <AppBar title={KIN_TEAM_TITLE} onBack={() => navigation.goBack()} />
        <ScreenContent surface="screen">
          <ScreenScrollView
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ padding: 16 }}
          >
            <EmptyState
              variant="plain"
              title="This link doesn't open anything"
              detail="Open Team from your Avalon Flow chats."
            />
          </ScreenScrollView>
        </ScreenContent>
      </View>
    );
  }
  return <KinTeamBody environmentId={environmentId} orgId={orgId} />;
}

function KinTeamBody(target: KinTeamTarget) {
  const navigation = useNavigation();
  const team = useKinTeam(target);
  useKinOpenCounts(target);
  const { list } = team;
  const add = () => navigation.navigate("KinInvite", target);
  const [query, setQuery] = useState("");
  const { environmentId, orgId } = target;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the team again when this screen comes back to the front, so "Joined" is current after a link was sent
  useEffect(
    () => navigation.addListener("focus", () => void refreshKinTeam({ environmentId, orgId })),
    [navigation, environmentId, orgId],
  );
  const rows = list === null ? [] : kinTeamView(list, team.edits, team.ownerPersonId);
  const grouped = kinTeamGroups(rows);
  const [invitesOpen, setInvitesOpen] = useState(false);
  const open = (row: KinTeammate) =>
    // Your own row is your profile; there is no access of yours to manage.
    row.state === "you" && row.personId !== null
      ? navigation.navigate("KinProfile", { ...target, personId: row.personId })
      : navigation.navigate("KinTeammate", { ...target, teammate: row.key });
  const teamRows = (list: ReadonlyArray<KinTeammate>) =>
    list.map((row, index) => (
      <View key={row.key} className={index === 0 ? undefined : "border-t border-border-subtle"}>
        <KinTeamRow row={row} onPress={() => open(row)} />
      </View>
    ));
  // A long team gets a search in the bar; the list is already all here, so it filters in place.
  const searchable = grouped.people.length > KIN_TEAM_SEARCH_FROM;
  const shown = searchable ? kinTeamSearch(grouped.people, query) : grouped.people;
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar
        title={KIN_TEAM_TITLE}
        onBack={() => navigation.goBack()}
        {...(list === null
          ? {}
          : { refresh: { accessibilityLabel: "Refresh", onPress: team.refresh } })}
        {...(team.allowed
          ? {
              actions: [
                { accessibilityLabel: KIN_TEAM_ADD, icon: "person.badge.plus", onPress: add },
              ],
            }
          : {})}
        {...(searchable
          ? {
              search: {
                value: query,
                onChangeText: setQuery,
                placeholder: KIN_TEAM_LIST.search,
                closeAccessibilityLabel: "Close search",
                clearAccessibilityLabel: "Clear search",
              },
            }
          : {})}
      />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 20 }}
        >
          {team.gate !== null ? (
            <KinGateView gate={team.gate} refused={KIN_TEAM_ONLY_OWNER} label={KIN_TEAM_TITLE} />
          ) : list === null ? (
            team.failed ? (
              <KinLoadFailed title={KIN_TEAM_LOAD_FAILED} cause={null} onRetry={team.refresh} />
            ) : (
              <View
                className="items-center py-12"
                accessible
                accessibilityRole="progressbar"
                accessibilityLabel={KIN_TEAM_COPY.loading}
              >
                <AppActivityIndicator />
              </View>
            )
          ) : rows.every((row) => row.state === "you") ? (
            <EmptyState
              variant="plain"
              title={GROUPS.aloneTitle}
              detail={GROUPS.aloneDetail}
              action={
                <Button
                  tone="primary"
                  icon="person.badge.plus"
                  label={KIN_TEAM_ADD}
                  onPress={add}
                />
              }
            />
          ) : (
            <>
              {team.edits.problem === null ? null : <ErrorBanner message={team.edits.problem} />}
              {/* Add teammate is the bar's add button, so it never sits under a long list. */}
              <ListSection
                title={KIN_TEAM_LIST.heading(grouped.people.length)}
                footer={
                  searchable
                    ? `${
                        query.trim() === ""
                          ? KIN_TEAM_LIST.everyone(grouped.people.length)
                          : shown.length === 0
                            ? KIN_TEAM_LIST.noMatch
                            : KIN_TEAM_LIST.matching(shown.length, grouped.people.length)
                      }\n\n${kinTeamFooter(KIN_ONLY)}`
                    : kinTeamFooter(KIN_ONLY)
                }
              >
                {teamRows(shown)}
              </ListSection>
              {grouped.invited.length === 0 ? null : (
                <KinFoldSection
                  title={`${GROUPS.invited} · ${grouped.invited.length}`}
                  summary={null}
                  open={invitesOpen}
                  onOpenChange={setInvitesOpen}
                >
                  {teamRows(grouped.invited)}
                  <View className="border-t border-border-subtle">
                    <ListActionRow
                      tone="accent"
                      label={GROUPS.hideInvites}
                      onPress={() => setInvitesOpen(false)}
                    />
                  </View>
                </KinFoldSection>
              )}
              <KinReachListSection environmentId={environmentId} orgId={orgId} />
            </>
          )}
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

function KinTeamRow(props: { readonly row: KinTeammate; readonly onPress: () => void }) {
  const { row } = props;
  return (
    <ListRow
      label={row.name}
      description={[
        // Who they are, written one way on every row; how they stand only when it isn't simply here.
        row.line === "" ? row.detail : row.line,
        row.line !== "" && (row.state === "no_access" || row.state === "invited") ? row.detail : "",
        row.load,
      ]
        .filter((part) => part !== "")
        .join(" · ")}
      leading={<KinAvatar avatar={row.avatar} size="small" />}
      onPress={props.onPress}
    />
  );
}
