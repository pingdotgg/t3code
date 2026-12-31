import { useAtomValue } from "@effect/atom-react";
import type { AccessEnvironment } from "@t3tools/client-runtime/access-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  createSharedThreadsAtom,
  type SharedThread,
  sharedThreadDetails,
  sharedThreadLine,
  type UnreadSharedThreads,
} from "@t3tools/client-runtime/shared-threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { useNowMinuteMs } from "../../lib/clock";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useStopGuestSharing } from "../threads/ThreadGuestShareBar";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { SettingsSection } from "./components/SettingsSection";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

const sharedThreadsAtom = createSharedThreadsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  guestShares: serverEnvironment.guestShares,
});

const readAgain = (environmentId: EnvironmentId) =>
  appAtomRegistry.refresh(serverEnvironment.guestShares({ environmentId, input: {} }));

const RowIcon = (props: { readonly name: AppSymbolName }) => (
  <SymbolView
    name={props.name}
    size={22}
    tintColorClassName="accent-icon-muted"
    type="monochrome"
  />
);

/** The threads with a guest link that still works, on every environment in view. */
export function SharedThreadsSection(props: {
  readonly environments: ReadonlyArray<AccessEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  const selectDetail = useSelectWorkspaceDetail();
  const nowMs = useNowMinuteMs();
  const { environments } = props;
  const { threads, unread } = useAtomValue(
    sharedThreadsAtom(environments.map(({ environmentId }) => environmentId)),
  );
  const { stopSharing, busy } = useStopGuestSharing(({ environmentId }) =>
    readAgain(environmentId),
  );
  if (threads.length === 0 && unread.length === 0) return null;

  const open = (thread: SharedThread) => {
    const { environmentId, threadId, shareId } = thread;
    Dialog.alert(thread.title, sharedThreadDetails(thread, Date.now(), m), [
      { text: gt`Close`, style: "cancel" },
      {
        text: gt`Open thread`,
        onPress: () =>
          selectDetail({
            name: "Thread",
            params: { environmentId: String(environmentId), threadId: String(threadId) },
          }),
      },
      ...(thread.canStop
        ? [
            {
              text: gt`Stop sharing`,
              style: "destructive" as const,
              onPress: () => stopSharing({ environmentId, threadId }, shareId),
            },
          ]
        : []),
    ]);
  };
  const failed = gt`Couldn't load shared threads`;
  const explain = ({ environmentId, error }: UnreadSharedThreads) =>
    Dialog.alert(failed, errorDisplayMessage(error, m) ?? gt`The environment request failed.`, [
      { text: gt`Close`, style: "cancel" },
      { text: gt`Try again`, onPress: () => readAgain(environmentId) },
    ]);

  return (
    <SettingsSection separated title={gt`Shared threads`}>
      {threads.map((thread) => (
        <MatrixListRow
          key={thread.key}
          leading={<RowIcon name="person.2" />}
          title={thread.title}
          note={{
            tone: "muted",
            text: sharedThreadLine(thread, environments.length > 1, nowMs, m),
          }}
          oneLine
          chevron
          disabled={busy}
          onPress={() => open(thread)}
        />
      ))}
      {unread.map((environment) => (
        <MatrixListRow
          key={environment.environmentId}
          leading={<RowIcon name="exclamationmark.triangle" />}
          title={environment.label}
          note={{ tone: "muted", text: environment.retrying ? gt`Checking…` : failed }}
          oneLine
          chevron
          disabled={environment.retrying}
          onPress={() => explain(environment)}
        />
      ))}
    </SettingsSection>
  );
}
