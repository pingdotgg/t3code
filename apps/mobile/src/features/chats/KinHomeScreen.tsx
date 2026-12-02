import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { KIN_TEAMMATE_WELCOME } from "@t3tools/client-runtime/kin/kinChatListRows";
import {
  kinDockSelection,
  kinDockShown,
  type KinDestination,
} from "@t3tools/client-runtime/kin/kinNavigation";
import {
  kinDockPlaces,
  kinDockWithLists,
  kinIsListSection,
  kinListOfSection,
  kinSectionName,
  kinSectionRenamed,
} from "@t3tools/client-runtime/kin/kinShell";
import { kinAttentionBadge } from "@t3tools/client-runtime/kin/kinAttention";
import { kinBadgeCount } from "@t3tools/client-runtime/kin/kinInboxModel";
import {
  kinAccessEndedCopy,
  kinDockTabs,
  type KinDockTab,
} from "@t3tools/client-runtime/kin/kinJoin";
import { KinListId, type SessionGrantInput } from "@t3tools/contracts";
import { KIN_APP_COPY } from "@t3tools/client-runtime/kin/kinAppCopy";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Activity, useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentCatalog } from "../../connection/catalog";
import { KIN_ONLY } from "../../lib/kinOnly";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession } from "../../state/session";
import { KinChatsList } from "./KinChatsScreen";
import { kinMountedTabs } from "./kinHomeTabs";
import { KinListTab } from "./KinListScreen";
import { KinDock, kinDockClearance, type KinDockProps } from "./components/KinDock";
import { useKinTasksNeedsYou } from "./state/useKinAttention";
import { KinPlace } from "./KinWorkScreen";
import { KinTabContext, kinTabFoot } from "./components/KinTab";
import { kinHomeTabAtom } from "./state/kinHomeTab";
import { kinPlacesAtom, useKinAccessEnded, useKinAppShell } from "./state/kinChatOnly";
import { kinCachedDockAtom, saveKinDockAtom } from "./state/kinClient";
import { useKinHost } from "./state/useKinHost";
import { useKinInbox } from "./state/useKinInbox";
import { kinListsOf, useKinLists } from "./state/useKinMoney";
import { useKinShell } from "./state/useKinShell";
import type { KinWorkTarget } from "./state/useKinWork";

const ACCESS_ENDED = kinAccessEndedCopy("phone");

const noSessionAtom = Atom.make(null);

/**
 * Kin as the whole app: Chats, then each place of Work as a tab of the dock the coding workspace
 * uses, with Settings a button on Chats. A teammate, who can't read Work, gets Chats alone.
 */
export function KinHomeScreen(props: {
  /** The host predates the phone app requirement: one line says so, and nothing is held. */
  readonly hostOlder?: boolean;
}) {
  const hostOlder = props.hostOlder === true;
  const host = useKinHost();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const session = useAtomValue(
    host._tag === "host"
      ? environmentSession.sessionStateValueAtom(host.environmentId)
      : noSessionAtom,
  );
  const orgId =
    host._tag === "host" && host.probe._tag === "ready"
      ? (host.probe.orgs.me[0]?.orgId ?? null)
      : null;
  const workTarget =
    host._tag === "host" && orgId !== null ? { environmentId: host.environmentId, orgId } : null;

  if (KIN_ONLY && !catalog.isReady) return <View className="flex-1 bg-screen" />;
  if (KIN_ONLY && catalog.entries.size === 0) return <KinWelcome />;
  const chatsOnly =
    session !== null &&
    kinDockTabs(session, true, { money: false, clients: false, docs: false }).length === 1;
  if (workTarget === null || chatsOnly) {
    return (
      <KinHomeTabs tabs={["chats"]} known={chatsOnly} workTarget={null} hostOlder={hostOlder} />
    );
  }
  return <KinHomeWithWork session={session} workTarget={workTarget} hostOlder={hostOlder} />;
}

/**
 * The dock for a viewer who may read Work: a place the host refuses them leaves it. Until the host
 * has said who this is (a cold start offline), the dock this device last drew stands in.
 */
function KinHomeWithWork(props: {
  readonly session: SessionGrantInput | null;
  readonly workTarget: KinWorkTarget;
  readonly hostOlder: boolean;
}) {
  const { environmentId } = props.workTarget;
  const places = useAtomValue(kinPlacesAtom(props.workTarget));
  const shell = useKinShell(environmentId);
  // A place the company took out of the dock is left out here, and so of the cached dock too.
  const live =
    props.session === null || !places.answered ? null : kinDockPlaces(places.destinations, shell);
  const cachedResult = useAtomValue(kinCachedDockAtom(environmentId));
  const cached = AsyncResult.getOrElse(cachedResult, () => null);
  const dock = kinDockShown({ live, cached });
  const save = useAtomSet(saveKinDockAtom);
  const liveKey = live?.join(",") ?? null;
  // A string, so the write runs once per change of dock, not once per render.
  const toSave =
    liveKey !== null && cachedResult._tag === "Success" && liveKey !== cached?.join(",")
      ? liveKey
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the live dock to device storage so a cold start offline keeps its places
  useEffect(() => {
    if (toSave !== null) save({ environmentId, tabs: kinDockTabsOf(toSave) });
  }, [toSave, environmentId, save]);
  // List sections docked by the company fill the places left, once the host has said and their
  // names are read; the device keeps only Kin's own places for a cold start.
  const withLists = kinDockWithLists(dock.tabs, dock.known ? shell : null);
  const lists = useKinLists(props.workTarget, { enabled: withLists.length > dock.tabs.length });
  const names = new Map(kinListsOf(lists).map((def) => [def.list, def.name]));
  const tabs = withLists.filter((tab) => {
    const list = kinListOfSection(tab);
    return list === null || names.has(list);
  });
  const titles = Object.fromEntries([
    ...tabs.flatMap((tab) => {
      const name = names.get(kinListOfSection(tab) ?? "");
      return name === undefined ? [] : [[tab, name]];
    }),
    // The company's word for Clients ("Patients"), as every screen says it.
    ...(kinSectionRenamed(shell) ? [["clients", kinSectionName(shell, "clients")]] : []),
  ]);
  return (
    <KinHomeTabs
      tabs={tabs}
      titles={titles}
      known={dock.known}
      workTarget={props.workTarget}
      hostOlder={props.hostOlder}
    />
  );
}

const kinDockTabsOf = (key: string) => key.split(",") as ReadonlyArray<KinDestination>;
const isListId = Schema.is(KinListId);

function KinHomeTabs(props: {
  readonly tabs: ReadonlyArray<KinDockTab>;
  /** A list section's tab is called by the list's own name. */
  readonly titles?: Readonly<Record<string, string>>;
  /** The host has said which places these are; a cached or not-yet-known dock moves nobody. */
  readonly known: boolean;
  readonly workTarget: KinWorkTarget | null;
  readonly hostOlder: boolean;
}) {
  const navigation = useNavigation();
  const { tabs, workTarget } = props;
  const teammate = useKinAppShell() === "chatOnly";
  const accessEnded = useKinAccessEnded().length > 0;
  const insets = useSafeAreaInsets();
  const held = useAtomValue(kinHomeTabAtom);
  const { shown: tab, leave } = kinDockSelection<KinDockTab>({
    held: held.tab,
    tabs,
    known: props.known,
  });
  // A tab stays mounted once visited, paused while hidden, so it comes back where it was left.
  const [mounted, setMounted] = useState<ReadonlyArray<KinDockTab>>(() => [tab]);
  const nextMounted = kinMountedTabs(mounted, tab, tabs);
  if (nextMounted !== mounted) setMounted(nextMounted);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the host took the open place away: let it go, so switching it back on doesn't reopen it
  useEffect(() => {
    if (leave) {
      appAtomRegistry.set(kinHomeTabAtom, { tab: "chats" });
    }
  }, [leave]);
  const docked = tabs.length > 1;
  const bottomClearance = docked ? kinDockClearance(insets.bottom) : 0;
  const [hostOlderDismissed, setHostOlderDismissed] = useState(false);
  const unread = useKinUnreadBadge();
  const select = (next: KinDockTab) => appAtomRegistry.set(kinHomeTabAtom, { tab: next });
  const settings: AppBarAction = {
    accessibilityLabel: "Settings",
    icon: "gearshape",
    onPress: () => navigation.navigate("SettingsKin"),
  };
  const renderTab = (id: KinDockTab) => {
    const list = kinListOfSection(id);
    if (list !== null && isListId(list) && workTarget !== null) {
      return <KinListTab {...workTarget} list={list} />;
    }
    if (id !== "chats" && !kinIsListSection(id) && workTarget !== null) {
      return (
        <KinPlace
          {...workTarget}
          place={{ place: id, projects: false }}
          party={null}
          project={null}
        />
      );
    }
    return accessEnded ? (
      <KinHomeMessage title="Avalon Flow" bottomClearance={bottomClearance} actions={[settings]}>
        <EmptyState
          variant="plain"
          title={ACCESS_ENDED.title}
          detail={ACCESS_ENDED.detail}
          actionLabel={ACCESS_ENDED.action}
          onAction={() => navigation.navigate("KinJoin")}
        />
      </KinHomeMessage>
    ) : (
      <KinChatsList
        bottomClearance={bottomClearance}
        actions={[settings]}
        {...(teammate ? { empty: KIN_TEAMMATE_WELCOME } : {})}
      />
    );
  };
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      {/* Home's route carries the coding workspace's brand title, and a tab's bar keeps what the
          last tab set (a place's search), so each tab starts from a clean bar. */}
      <NativeStackScreenOptions
        key={tab}
        options={{
          headerTitle: undefined,
          headerSearchBarOptions: undefined,
          unstable_headerToolbarItems: undefined,
        }}
      />
      <KinTabContext value={docked ? { bottomClearance } : null}>
        {nextMounted.map((id) => (
          <Activity key={id} mode={id === tab ? "visible" : "hidden"}>
            <View className="flex-1">{renderTab(id)}</View>
          </Activity>
        ))}
      </KinTabContext>
      {props.hostOlder && !hostOlderDismissed ? (
        <View
          pointerEvents="box-none"
          className="absolute inset-x-4"
          style={{ bottom: (docked ? bottomClearance : insets.bottom) + 12 }}
        >
          <Notice
            floating
            icon="info.circle"
            message={KIN_APP_COPY.hostOlder}
            onDismiss={() => setHostOlderDismissed(true)}
          />
        </View>
      ) : null}
      {!docked ? null : workTarget === null ? (
        <KinDock
          tabs={tabs}
          selectedTab={tab}
          onSelect={select}
          {...(unread === null ? {} : { badges: { chats: unread } })}
        />
      ) : (
        <KinBadgedDock
          {...workTarget}
          {...(props.titles === undefined ? {} : { titles: props.titles })}
          tabs={tabs}
          selectedTab={tab}
          onSelect={select}
          {...(unread === null ? {} : { badges: { chats: unread } })}
        />
      )}
    </View>
  );
}

/**
 * The dock, with unread messages counted on Chats, and on Tasks what Needs you holds: the same
 * number as that heading (`useKinTasksNeedsYou`).
 */
function KinBadgedDock(props: KinWorkTarget & KinDockProps) {
  const count = useKinTasksNeedsYou({ environmentId: props.environmentId, orgId: props.orgId });
  const badge = count === null ? null : kinAttentionBadge(count);
  return (
    <KinDock
      tabs={props.tabs}
      selectedTab={props.selectedTab}
      onSelect={props.onSelect}
      {...(props.titles === undefined ? {} : { titles: props.titles })}
      badges={{ ...props.badges, ...(badge === null ? {} : { tasks: badge }) }}
    />
  );
}

/** The Chats list's unread total, the same count as the app icon's badge. */
function useKinUnreadBadge() {
  const { host, state } = useKinInbox();
  const known = state._tag === "ready" ? kinBadgeCount(state.inbox.value) : null;
  // Offline before the inbox is read again, the badge keeps the last number it showed.
  const key = host._tag === "host" ? host.environmentId : null;
  const [last, setLast] = useState({ key, count: known });
  if (known !== null && (known !== last.count || key !== last.key)) setLast({ key, count: known });
  const count = known ?? (last.key === key ? last.count : null);
  return count === null ? null : kinAttentionBadge(count);
}

/** A tab's state that isn't its list, inside the scroll view that clears the floating bar. */
function KinHomeMessage(props: {
  readonly title: string;
  readonly bottomClearance: number;
  readonly actions?: ReadonlyArray<AppBarAction> | undefined;
  readonly children: React.ReactNode;
}) {
  return (
    <>
      <AppBar title={props.title} actions={props.actions} />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            padding: 16,
            paddingBottom: kinTabFoot(props.bottomClearance),
            gap: 12,
          }}
        >
          {props.children}
        </ScreenScrollView>
      </ScreenContent>
    </>
  );
}

/** First run of a Kin-only app: the two ways in, and nothing about coding. */
function KinWelcome() {
  const navigation = useNavigation();
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <NativeStackScreenOptions options={{ headerTitle: undefined }} />
      <AppBar title="Avalon Flow" />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 16 }}
        >
          <EmptyState
            variant="plain"
            title="Welcome to Avalon Flow"
            detail="Joining a team? Use the link they sent you. Running Avalon Flow for your own team? Connect this phone to the computer it runs on."
            action={
              <View className="items-center gap-3">
                <Button
                  tone="primary"
                  label="I have a join link"
                  onPress={() => navigation.navigate("KinJoin")}
                />
                <Button
                  tone="secondary"
                  label="Set up Avalon Flow for my team"
                  onPress={() => navigation.navigate("ConnectionsNew")}
                />
              </View>
            }
          />
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}
