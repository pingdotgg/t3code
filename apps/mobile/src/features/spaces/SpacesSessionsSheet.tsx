import { StackActions, useNavigation } from "@react-navigation/native";
import {
  spacePageSessionReasonLabel,
  spacePageSessionStatus,
  spacePageSessionStatusLabel,
} from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageId } from "@t2code/contracts/spaces";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { formatCompactRelativeTime } from "@t2code/client-runtime/relative-time";
import { useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { spacesEnvironment, useSpacesReadAccess } from "../../state/spaces";

const ACTIVE = new Set(["queued", "running", "needs_input"]);

/** The sessions that used this page with their live status; absent on servers that do not track them. */
export function SpacesSessionsButton(props: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId, pageId } = props;
  const access = useSpacesReadAccess(environmentId);
  const supported =
    access.capability?.version === 2 && access.capability.features?.pageSessions === true;
  const query = useEnvironmentQuery(
    supported
      ? spacesEnvironment.pageSessions({ environmentId, input: { environmentId, pageId } })
      : null,
  );
  const shells = useThreadShells();
  const [open, setOpen] = useState(false);
  const [now] = useState(Date.now);
  if (!supported) return null;
  const rows = (query.data?.items ?? []).map((session) => {
    const shell = shells.find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === session.threadId,
    );
    return { session, shell, status: spacePageSessionStatus(shell) };
  });
  const active = rows.filter((row) => ACTIVE.has(row.status)).length;
  return (
    <>
      <ControlPill
        variant="pill"
        label={active > 0 ? gt`Sessions (${{ count: String(active) }})` : gt`Sessions`}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <Sheet title={gt`Sessions on this page`} onClose={() => setOpen(false)}>
          <ScrollView
            className="flex-1 bg-sheet-solid"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="gap-4 p-5"
            contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
          >
            {rows.length === 0 ? (
              <Text className="text-foreground-muted">
                {query.error ??
                  (query.isPending
                    ? gt`Loading sessions…`
                    : gt`No sessions have used this page yet.`)}
              </Text>
            ) : (
              <ListSection>
                {rows.map(({ session, shell, status }) => (
                  <ListRow
                    key={session.threadId}
                    label={shell?.title || gt`Session`}
                    description={spacePageSessionReasonLabel(session.reasons, resolve)}
                    detail={`${spacePageSessionStatusLabel(status, resolve)} · ${formatCompactRelativeTime(session.lastAt, resolve, now)}`}
                    onPress={() => {
                      setOpen(false);
                      navigation.dispatch(
                        StackActions.push("Thread", { environmentId, threadId: session.threadId }),
                      );
                    }}
                  />
                ))}
              </ListSection>
            )}
          </ScrollView>
        </Sheet>
      ) : null}
    </>
  );
}
