import { KIN_RETRY } from "@t3tools/client-runtime/kin/kinAnswers";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  KIN_CONNECTIONS_COPY as COPY,
  KIN_CONNECTIONS_LIST as LIST,
  KIN_MAIL_COPY as MAIL,
  KIN_MY_MAILBOX_COPY,
  kinCompanyMail,
  kinCompanyMailLine,
  kinMailNeedingSignIn,
  kinConnectionProvider,
  kinIsMailConnection,
  kinConnectionStatus,
} from "@t3tools/client-runtime/kin/kinConnections";
import type { KinConnection } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppBar } from "../../../components/ui/AppBar";
import { EmptyState } from "../../../components/ui/EmptyState";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListSection } from "../../../components/ui/ListSection";
import { Notice } from "../../../components/ui/Notice";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { kinClient } from "../state/kinClient";
import {
  decodeConnectionsTarget,
  KinConnectionsMissing,
  type KinConnectionsParams,
  type KinConnectionsTarget,
} from "./kinConnectionTarget";
import { KinVisualHosts } from "../KinVisualHosts";
import { KinOtherConnections } from "./KinConnectionServiceScreen";

/** Settings → Connections: the owner's connections; one opens as its record. */
export function KinConnectionsScreen({ route }: StaticScreenProps<KinConnectionsParams>) {
  const target = decodeConnectionsTarget(route.params);
  return target === null ? (
    <KinConnectionsMissing title={COPY.title} />
  ) : (
    <ConnectionsList params={route.params} target={target} />
  );
}

const needsLook = (connection: KinConnection) => {
  const tone = kinConnectionStatus(connection).tone;
  return tone === "error" || tone === "attention" ? 0 : 1;
};

function ConnectionRow(props: {
  readonly connection: KinConnection;
  readonly onPress: () => void;
}) {
  const { connection } = props;
  const status = kinConnectionStatus(connection);
  return (
    <ListRow
      icon={
        status.tone === "error"
          ? "exclamationmark.triangle"
          : status.tone === "attention"
            ? "exclamationmark.circle"
            : connection.paused
              ? "pause"
              : "link"
      }
      label={connection.accountLabel ?? connection.label}
      description={
        kinIsMailConnection(connection)
          ? kinCompanyMailLine(connection).text
          : [kinConnectionProvider(connection), status.detail].join(" · ")
      }
      detail={status.label}
      onPress={props.onPress}
    />
  );
}

function ConnectionsList(props: {
  readonly params: KinConnectionsParams;
  readonly target: KinConnectionsTarget;
}) {
  const navigation = useNavigation();
  const { target } = props;
  const route = { params: props.params };
  const listAtom = kinClient.connections({
    environmentId: target.environmentId,
    input: { orgId: target.orgId },
  });
  const result = useAtomValue(listAtom);
  const reload = useAtomRefresh(listAtom);
  const view = Option.getOrNull(AsyncResult.value(result));
  const add = () => navigation.navigate("KinConnectionAdd", route.params);
  // Mail leads, as on the web, and within each group whatever needs you comes first.
  const sorted = [...(view?.connections ?? [])].sort(
    (a, b) => needsLook(a) - needsLook(b) || a.label.localeCompare(b.label),
  );
  const mail = kinCompanyMail(sorted);
  const stopped = kinMailNeedingSignIn(mail);
  const firstStopped = stopped[0];
  const others = sorted.filter((connection) => !kinIsMailConnection(connection));
  const openConnection = (connection: KinConnection) =>
    navigation.navigate("KinConnection", {
      ...route.params,
      connectionId: connection.connectionId,
    });

  return (
    <View collapsable={false} className="flex-1 bg-screen">
      <AppBar title={COPY.title} onBack={() => navigation.goBack()} />
      <ScreenContent surface="screen">
        <ScreenScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 20 }}
        >
          {firstStopped === undefined ? null : (
            <Notice
              tone="danger"
              message={
                stopped.length === 1
                  ? `${LIST.stopped(firstStopped.accountLabel ?? firstStopped.label)}. ${LIST.stoppedDetail}`
                  : `${LIST.stoppedSeveral(stopped.length)}. ${LIST.stoppedSeveralDetail}`
              }
              {...(stopped.length === 1
                ? {
                    action: {
                      label: COPY.signInAgain,
                      onPress: () => openConnection(firstStopped),
                    },
                  }
                : {})}
            />
          )}
          <ListSection title={LIST.ownMail}>
            <ListRow
              icon="envelope"
              label={KIN_MY_MAILBOX_COPY.title}
              onPress={() => navigation.navigate("KinMyMailbox", route.params)}
            />
          </ListSection>
          {view === null ? (
            AsyncResult.isFailure(result) ? (
              <Notice
                tone="danger"
                message={COPY.loadFailed}
                action={{ label: KIN_RETRY, onPress: reload }}
              />
            ) : (
              <AppActivityIndicator />
            )
          ) : view.connections.length === 0 ? (
            <>
              <EmptyState variant="plain" title={COPY.emptyTitle} detail={COPY.emptyDetail} />
              <ListSection>
                <ListActionRow tone="accent" icon="plus" label={COPY.add} onPress={add} />
              </ListSection>
            </>
          ) : (
            <>
              {[
                { key: "mail", title: LIST.companyMail, list: mail },
                { key: "other", title: MAIL.otherServices, list: others },
              ].map((group) =>
                group.list.length === 0 ? null : (
                  <ListSection key={group.key} title={group.title}>
                    {group.list.map((connection, index) => (
                      <View
                        key={connection.connectionId}
                        className={index === 0 ? undefined : "border-t border-border-subtle"}
                      >
                        <ConnectionRow
                          connection={connection}
                          onPress={() => openConnection(connection)}
                        />
                      </View>
                    ))}
                  </ListSection>
                ),
              )}
              <ListSection footer={COPY.intro}>
                <ListActionRow tone="accent" icon="plus" label={COPY.add} onPress={add} />
              </ListSection>
            </>
          )}
          <KinOtherConnections params={props.params} target={target} />
          <KinVisualHosts environmentId={target.environmentId} orgId={target.orgId} />
        </ScreenScrollView>
      </ScreenContent>
    </View>
  );
}
