import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t2code/client-runtime/environment";
import {
  spaceAgentButtonConfig,
  spaceAgentButtonLabel,
  spacePageSessionStatus,
  spacePageSessionStatusLabel,
  spaceRowAgentRunKey,
  spaceRowAgentRunMap,
} from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type {
  SpaceDataSourceId,
  SpaceDatabaseProperty,
  SpacePageId,
} from "@t2code/contracts/spaces";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ControlPill } from "../../../components/ui/ControlPill";
import { useThreadShell } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { spacesEnvironment, useSpacesReadAccess } from "../../../state/spaces";
import { rowRunAvailability } from "./rowAgentRun";
import { SpacesRowAgentRunSheet } from "./SpacesRowAgentRunSheet";

/** A Run agent property of a row: the button, and the status of its latest run once there is one. */
export function SpacesRowAgentButton(props: {
  readonly environmentId: EnvironmentId;
  readonly dataSourceId: SpaceDataSourceId;
  readonly pageId: SpacePageId;
  readonly property: SpaceDatabaseProperty;
  readonly template: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const { environmentId, dataSourceId, pageId, property } = props;
  const access = useSpacesReadAccess(environmentId);
  const flag =
    access.capability?.version === 2 && access.capability.features?.databaseAgentButtons === true;
  const canOperate = useAtomValue(spacesEnvironment.runRowAgent.permissionAtom(environmentId));
  const runs = useEnvironmentQuery(
    flag
      ? spacesEnvironment.rowAgentRuns({ environmentId, input: { environmentId, dataSourceId } })
      : null,
  ).data;
  const run =
    runs === null
      ? undefined
      : spaceRowAgentRunMap(runs).get(spaceRowAgentRunKey(pageId, property.id));
  const shell = useThreadShell(
    run === undefined ? null : scopeThreadRef(environmentId, run.threadId),
  );
  const [open, setOpen] = useState(false);
  const config = spaceAgentButtonConfig(property);
  if (!flag || config === null) return null;
  const label = spaceAgentButtonLabel(config, resolve);
  const availability = rowRunAvailability({
    databaseAgentButtons: flag,
    canOperate,
    template: props.template,
    prompt: config.prompt,
  });
  const note =
    availability === "template"
      ? gt`Not available in templates`
      : availability === "no_prompt"
        ? gt`Add a prompt in this property's settings on desktop first.`
        : availability === "forbidden"
          ? gt`You don't have access to run agents.`
          : null;
  const openSession =
    run !== undefined && shell !== null
      ? () =>
          navigation.dispatch(
            StackActions.push("Thread", { environmentId, threadId: run.threadId }),
          )
      : undefined;
  return (
    <View className="items-start gap-1">
      <Text className="text-sm text-foreground-muted">{property.name}</Text>
      <View className="flex-row flex-wrap items-center gap-2">
        <ControlPill
          variant="pill"
          label={label}
          disabled={availability !== "ready"}
          onPress={() => setOpen(true)}
        />
        {run === undefined ? null : (
          <Pressable
            accessibilityRole={openSession ? "link" : undefined}
            accessibilityLabel={gt`Open the session, ${{
              status: spacePageSessionStatusLabel(
                spacePageSessionStatus(shell ?? undefined),
                resolve,
              ),
            }}`}
            disabled={openSession === undefined}
            className="rounded-full bg-subtle px-3 py-1.5 active:opacity-70"
            onPress={openSession}
          >
            <Text className="text-xs text-foreground">
              {spacePageSessionStatusLabel(spacePageSessionStatus(shell ?? undefined), resolve)}
            </Text>
          </Pressable>
        )}
      </View>
      {note === null ? null : <Text className="text-xs text-foreground-muted">{note}</Text>}
      {open ? (
        <SpacesRowAgentRunSheet
          environmentId={environmentId}
          dataSourceId={dataSourceId}
          pageId={pageId}
          propertyId={property.id}
          label={label}
          prompt={config.prompt}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}
