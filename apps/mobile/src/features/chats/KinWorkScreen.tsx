import { kinTasksNarrowedTo } from "@t3tools/client-runtime/kin/kinTasksList";
import { kinDocsUnderOf } from "@t3tools/client-runtime/kin/kinDocs";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  KIN_WORK_DEFAULT_FILTER,
  KIN_WORK_LOAD_FAILED,
  KIN_WORK_TITLE,
  kinWorkEntrySummary,
  kinWorkHostClients,
  kinWorkOffline,
  kinWorkOnlyOwner,
  type KinWorkRef,
  type KinWorkViewId,
} from "@t3tools/client-runtime/kin/kinWork";
import { KIN_CLIENTS_OLDER_HOST } from "@t3tools/client-runtime/kin/kinWorkClients";
import {
  KIN_WORK_HOME,
  kinClientsLine,
  kinDocsLine,
  kinMoneyLine,
  kinWorkPlaceParam,
  type KinWorkPlace,
} from "@t3tools/client-runtime/kin/kinWorkHome";
import type { KinWorkLive } from "@t3tools/client-runtime/kin/kinWorkStream";
import { EnvironmentId, KinOrgId, KinPersonId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { KinDocsList } from "./KinDocsList";
import { KinTasksList } from "./KinTasksList";
import { KinClientsList } from "./KinWorkLists";
import { KinMoneyArea } from "./KinWorkMoney";
import { KinListBanner } from "./components/KinListBanner";
import { KinLoadFailed } from "./components/KinLoadFailed";
import { KinLoading } from "./components/KinScreenState";
import { KinMissingLink } from "./components/KinWorkPieces";
import { useKinTab, kinTabFoot } from "./components/KinTab";
import { useKinIsOwnerLevel, useKinViewerScope } from "./state/kinChatOnly";
import { retryKinAccess } from "./state/kinClient";
import { useKinOpenPlace } from "./state/kinHomeTab";
import { useKinMoneySummary } from "./state/useKinMoney";
import {
  kinWorkLiveAtom,
  useKinWork,
  useKinWorkChoices,
  useKinWorkDirectory,
  type KinWorkTarget,
} from "./state/useKinWork";
import { useKinClientCounts, useKinDocsRecent } from "./state/useKinWorkHome";
import { kinWorkRefParam, kinWorkViewParam, type KinWorkParams } from "./state/kinWorkParams";
import { useKinSectionNamed, useKinSectionOn, useKinShell } from "./state/useKinShell";
import {
  kinSectionNamed,
  kinSectionOffNotice,
  kinSectionOn,
  type KinDockPlace,
} from "@t3tools/client-runtime/kin/kinShell";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeOrgId = Schema.decodeUnknownOption(KinOrgId);
const decodePerson = Schema.decodeUnknownOption(KinPersonId);

/**
 * The ways in from the chat list over coding threads, where there is no dock: one row per place,
 * each saying what is in it. A place the host keeps from this viewer has no row.
 */
export function KinWorkEntry(target: KinWorkTarget) {
  const state = useKinWork(target);
  // A teammate, or a host that couldn't be read: no way in rather than a dead one.
  if (state._tag === "refused" || state._tag === "failed") return null;
  return <KinPlaceEntries {...target} live={state._tag === "ready" ? state.live : null} />;
}

function KinPlaceEntries(props: KinWorkTarget & { readonly live: KinWorkLive | null }) {
  const open = useKinOpenPlace(props);
  const summary = props.live?.summary ?? null;
  // A place whose section the company turned off has no row.
  const moneyOn = useKinSectionOn(props.environmentId, "money");
  const clientsOn = useKinSectionOn(props.environmentId, "clients");
  return (
    <>
      <KinWorkEntryRow summary={kinWorkEntrySummary(summary)} onPress={() => open("tasks")} />
      {moneyOn ? <KinMoneyEntry {...props} /> : null}
      {kinWorkHostClients(summary) && clientsOn ? <KinClientsEntry {...props} /> : null}
      <KinDocsEntry {...props} />
    </>
  );
}

/**
 * On a docked Chats list, a row for each of this person's places the company took out of the dock,
 * opening it as a page. `places` are the ones the host says they reach.
 */
export function KinOutOfDockEntries(
  props: KinWorkTarget & { readonly places: ReadonlyArray<KinDockPlace> },
) {
  return (
    <>
      {props.places.map((place) =>
        place === "money" ? (
          <KinMoneyEntry key={place} {...props} />
        ) : place === "clients" ? (
          <KinClientsEntry key={place} {...props} />
        ) : (
          <KinDocsEntry key={place} {...props} />
        ),
      )}
    </>
  );
}

function KinMoneyEntry(props: KinWorkTarget) {
  const open = useKinOpenPlace(props);
  const money = useKinMoneySummary(props, { enabled: true }).state;
  const scope = useKinViewerScope(props.environmentId);
  if (money._tag === "refused" || money._tag === "failed") return null;
  return (
    <KinPlaceEntryRow
      environmentId={props.environmentId}
      place="money"
      summary={money._tag === "ready" ? kinMoneyLine(money.value, scope) : null}
      onPress={() => open("money")}
    />
  );
}

function KinClientsEntry(props: KinWorkTarget) {
  const open = useKinOpenPlace(props);
  const named = useKinSectionNamed(props.environmentId);
  const counts = useKinClientCounts(props, true);
  return (
    <KinPlaceEntryRow
      environmentId={props.environmentId}
      place="clients"
      summary={counts === null ? null : named(kinClientsLine(counts.clients, counts.projects))}
      onPress={() => open("clients")}
    />
  );
}

function KinDocsEntry(props: KinWorkTarget) {
  const open = useKinOpenPlace(props);
  const docs = useKinDocsRecent(props);
  if (docs.refused) return null;
  return (
    <KinPlaceEntryRow
      environmentId={props.environmentId}
      place="docs"
      summary={docs.docs === null ? null : kinDocsLine(docs.docs.total, docs.docs.changed)}
      onPress={() => open("docs")}
    />
  );
}

export const KIN_PLACE_SYMBOL = {
  tasks: "checkmark.circle",
  money: "banknote",
  clients: "person.2",
  docs: "doc.text",
} as const satisfies Record<KinWorkPlace, AppSymbolName>;

function KinPlaceEntryRow(props: {
  readonly environmentId: KinWorkTarget["environmentId"];
  readonly place: KinWorkPlace;
  readonly summary: string | null;
  readonly onPress: () => void;
}) {
  const title = useKinSectionNamed(props.environmentId)(KIN_WORK_HOME.places[props.place]);
  const summary = props.summary ?? "…";
  return (
    <>
      <KinListBanner
        title={title}
        summary={summary}
        symbol={KIN_PLACE_SYMBOL[props.place]}
        accessibilityLabel={`${title}. ${summary}`}
        accessibilityHint={`Opens ${title}`}
        onPress={props.onPress}
      />
      <View className="ml-5 h-px bg-border-subtle" />
    </>
  );
}

/** Also drawn from fixtures in the component catalog. */
export function KinWorkEntryRow(props: { readonly summary: string; readonly onPress: () => void }) {
  return (
    <>
      <KinListBanner
        title={KIN_WORK_HOME.places.tasks}
        summary={props.summary}
        symbol={KIN_PLACE_SYMBOL.tasks}
        accessibilityLabel={`${KIN_WORK_HOME.places.tasks}. ${props.summary}`}
        accessibilityHint="Opens what is open and who has it"
        onPress={props.onPress}
      />
      <View className="ml-5 h-px bg-border-subtle" />
    </>
  );
}

/** A place of Work as a page, from a link or over coding threads. */
export function KinWorkScreen({ route }: StaticScreenProps<KinWorkParams>) {
  const environmentId = Option.getOrNull(decodeEnvironmentId(route.params.environmentId));
  const orgId = Option.getOrNull(decodeOrgId(route.params.orgId));
  if (environmentId === null || orgId === null) {
    const place = kinWorkPlaceParam(route.params.show);
    const kind =
      place.place === "money"
        ? "date"
        : place.place === "docs"
          ? "doc"
          : place.place === "clients"
            ? place.projects
              ? "project"
              : "client"
            : "task";
    return (
      <KinWorkMessage title={KIN_WORK_TITLE}>
        <KinMissingLink
          title="This link doesn't open anything"
          kind={kind}
          environmentId={environmentId}
          orgId={orgId}
        />
      </KinWorkMessage>
    );
  }
  return (
    <KinPlace
      environmentId={environmentId}
      orgId={orgId}
      place={kinWorkPlaceParam(route.params.show)}
      party={kinWorkRefParam(route.params.party, route.params.partyName)}
      project={kinWorkRefParam(route.params.project, route.params.projectName)}
      person={Option.getOrNull(decodePerson(route.params.person))}
      view={kinWorkViewParam(route.params.view)}
    />
  );
}

/** Every state that isn't the list, inside the scroll view that clears the floating bar. */
function KinWorkMessage(props: { readonly title: string; readonly children: React.ReactNode }) {
  const navigation = useNavigation();
  const tab = useKinTab();
  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar title={props.title} {...(tab ? {} : { onBack: () => navigation.goBack() })} />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            padding: 16,
            paddingBottom: kinTabFoot(tab?.bottomClearance ?? 0),
            gap: 20,
          }}
        >
          {props.children}
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}

/** One place of Work: a tab of the Kin home inside a `KinTabContext`, or a pushed page. */
export function KinPlace(
  props: KinWorkTarget & {
    readonly place: ReturnType<typeof kinWorkPlaceParam>;
    readonly party: KinWorkRef | null;
    readonly project: KinWorkRef | null;
    /** Narrows Tasks to what this person holds. */
    readonly person?: KinPersonId | null;
    /** Tasks' view to start on. */
    readonly view?: KinWorkViewId | undefined;
  },
) {
  const target = { environmentId: props.environmentId, orgId: props.orgId };
  const state = useKinWork(target);
  const ready = state._tag === "ready";
  const hostClients = kinWorkHostClients(ready ? state.live.summary : null);
  const directory = useKinWorkDirectory(target, ready);
  const { place } = props;
  const choices = useKinWorkChoices(target, ready && hostClients && place.place === "tasks");
  const shell = useKinShell(props.environmentId);
  const ownerLevel = useKinIsOwnerLevel(props.environmentId);
  const clientsOn = kinSectionOn(shell, "clients");
  const title = kinSectionNamed(shell, KIN_WORK_HOME.places[place.place]);
  const retry = () => {
    retryKinAccess(target.environmentId);
    appAtomRegistry.refresh(kinWorkLiveAtom(target));
  };
  // The company turned this place's section off: it says so, for everyone.
  const sectionOff =
    place.place === "clients" || place.place === "money"
      ? kinSectionOffNotice(shell, place.place, ownerLevel)
      : null;
  if (sectionOff !== null)
    return (
      <KinWorkMessage title={title}>
        <EmptyState variant="plain" {...sectionOff} />
      </KinWorkMessage>
    );
  if (state._tag === "ready") {
    const shared = { ...target, live: state.live, stale: state.stale, directory };
    // An older server has tasks only, and a link to anything else says why.
    if (place.place !== "tasks" && !hostClients) {
      return (
        <KinWorkMessage title={title}>
          <EmptyState variant="plain" {...KIN_CLIENTS_OLDER_HOST} />
        </KinWorkMessage>
      );
    }
    if (place.place === "docs") {
      const under = kinDocsUnderOf(props.party, props.project);
      return (
        <KinDocsList
          key={`${target.environmentId}:${target.orgId}:${JSON.stringify(under)}`}
          {...shared}
          {...(under === null ? {} : { initialShow: { _tag: "under", under } })}
        />
      );
    }
    if (place.place === "clients")
      return <KinClientsList {...shared} projects={place.projects} party={props.party} />;
    if (place.place === "money") return <KinMoneyArea {...shared} />;
    return (
      <KinTasksList
        {...shared}
        title={title}
        choices={hostClients && clientsOn ? choices : null}
        initial={
          props.party !== null || props.project !== null
            ? kinTasksNarrowedTo(props, props.view)
            : {
                ...KIN_WORK_DEFAULT_FILTER,
                ...(props.person == null
                  ? {}
                  : { owner: { _tag: "person", personId: props.person } }),
                ...(props.view === undefined ? {} : { view: props.view }),
                groupBy: "me",
              }
        }
      />
    );
  }
  return (
    <KinWorkMessage title={title}>
      {state._tag === "refused" ? (
        <EmptyState variant="plain" {...kinWorkOnlyOwner(place.place)} />
      ) : state._tag === "offline" ? (
        <EmptyState variant="plain" {...kinWorkOffline(place.place)} />
      ) : state._tag === "failed" ? (
        <KinLoadFailed title={KIN_WORK_LOAD_FAILED} cause={null} onRetry={retry} />
      ) : (
        <KinLoading label={`Loading ${title}`} onRetry={retry} />
      )}
    </KinWorkMessage>
  );
}
