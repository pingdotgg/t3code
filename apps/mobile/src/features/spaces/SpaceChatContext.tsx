import { T, Var, useGT } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import type {
  BlockContextRecord,
  PageContextRecord,
  SpaceContextSelector,
} from "@t2code/contracts/composerContext";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useState } from "react";
import { Switch, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { spacesEnvironment } from "../../state/spaces";
import { useThreadSelection } from "../../state/use-thread-selection";
import { MobileSpaceReferenceNavigation } from "./references";
import { editedInSession } from "./saveToPage";
import { SpacesReferenceOpen } from "./SpacesReferences";

export function SpaceChatContext({
  entry,
  current,
  onIncludeChildPages,
  onOpen,
}: {
  entry: SpaceContextSelector | PageContextRecord | BlockContextRecord;
  current?: () => boolean;
  onIncludeChildPages?: (include: boolean) => void;
  onOpen: () => void;
}) {
  const gt = useGT();
  const { selectedThreadRef } = useThreadSelection();
  const sessionsEnabled =
    useAtomValue(environmentPresentations.presentationAtom(entry.environmentId))?.serverConfig
      ?.environment.capabilities.spaces?.features?.pageSessions === true &&
    selectedThreadRef?.environmentId === entry.environmentId;
  const sessions = useEnvironmentQuery(
    sessionsEnabled && selectedThreadRef
      ? spacesEnvironment.pageSessions({
          environmentId: entry.environmentId,
          input: { environmentId: entry.environmentId, threadId: selectedThreadRef.threadId },
        })
      : null,
  );

  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const [model] = useState(
    () =>
      new MobileSpaceReferenceNavigation({
        current: () => navigation.isFocused(),
        open: (target) => {
          onOpen();
          navigation.push("SpacesPage", {
            environmentId: target.environmentId,
            spaceId: target.spaceId,
            pageId: target.pageId,
            ...(target.blockId ? { block: target.blockId } : {}),
          });
        },
      }),
  );
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Navigation metadata belongs to the selected chip, never to its durable document session.
  useEffect(() => {
    let active = true;
    const release = model.mount();
    model.select(
      {
        environmentId: entry.environmentId,
        target:
          entry.kind === "page"
            ? { kind: "page", pageId: entry.pageId }
            : { kind: "block", blockId: entry.blockId },
      },
      () => active && (current?.() ?? true),
    );
    return () => {
      active = false;
      release();
    };
  }, [model, entry, current]);
  return (
    <View className="gap-3">
      {"snapshot" in entry ? (
        <>
          <Text className="text-foreground-muted">
            <T>
              Stored snapshot ·<Var> </Var>
            </T>
            {entry.snapshot.truncated ? gt`shortened to fit capture limits` : gt`preserved as sent`}
            <T>. Opening current source does not change this snapshot.</T>
          </Text>
          <Text selectable className="text-foreground">
            {entry.snapshot.text}
          </Text>
        </>
      ) : (
        <>
          <Text className="text-foreground-muted">
            <T>
              Current <Var>{entry.kind}</Var> content is captured when sent. Child pages are
              <Var> </Var>
            </T>
            {entry.includeChildPages ? gt`included within capture limits` : "excluded"}.
          </Text>
          {onIncludeChildPages ? (
            <View className="flex-row items-center justify-between gap-3">
              <Text className="text-foreground">
                <T>Include child pages</T>
              </Text>
              <Switch
                accessibilityLabel={gt`Include child pages`}
                value={entry.includeChildPages}
                onValueChange={onIncludeChildPages}
              />
            </View>
          ) : null}
        </>
      )}
      {editedInSession(sessions.data, "pageId" in entry ? entry.pageId : undefined) ? (
        <Text className="text-foreground-muted">
          <T>Edited in this session</T>
        </Text>
      ) : null}
      <SpacesReferenceOpen model={model} environmentId={entry.environmentId} />
      <Text className="text-foreground-muted">
        <T>A block outside the loaded window requires manual First/Next browsing.</T>
      </Text>
    </View>
  );
}
