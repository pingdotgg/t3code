import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SPACE_BACKLINKS_COUNT_MAX, type SpacePageId } from "@t2code/contracts/spaces";
import { part, plural, useGT } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { useEnvironmentQuery } from "../../state/query";
import { spacesEnvironment, useSpacesReadAccess } from "../../state/spaces";

/** "Linked from N pages" at the end of a page; it lists the pages that mention this one. Absent when none do. */
export function SpacesBacklinksRow(props: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
}) {
  const gt = useGT();
  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const insets = useSafeAreaInsets();
  const { environmentId, pageId } = props;
  const access = useSpacesReadAccess(environmentId);
  const supported =
    access.capability?.version === 2 && access.capability.features?.backlinks === true;
  const { data } = useEnvironmentQuery(
    supported
      ? spacesEnvironment.pageBacklinks({ environmentId, input: { environmentId, pageId } })
      : null,
  );
  const [open, setOpen] = useState(false);
  if (!supported || data === null || data.total === 0) return null;
  const { total } = data;
  return (
    <View className="items-start px-4 py-3">
      <ControlPill
        variant="pill"
        label={
          total >= SPACE_BACKLINKS_COUNT_MAX
            ? gt`Linked from ${{ count: "1,000+" }} pages`
            : gt`${plural(
                { count: total },
                {
                  one: part`Linked from ${{ count: total }} page`,
                  other: part`Linked from ${{ count: total }} pages`,
                },
              )}`
        }
        onPress={() => setOpen(true)}
      />
      {open ? (
        <Sheet title={gt`Linked from`} onClose={() => setOpen(false)}>
          <ScrollView
            className="flex-1 bg-sheet-solid"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="gap-4 p-5"
            contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
          >
            <ListSection>
              {data.items.map(({ page, mentions }) => (
                <ListRow
                  key={page.id}
                  label={`${page.icon ? `${page.icon} ` : ""}${page.title || gt`Untitled`}`}
                  {...(mentions > 1
                    ? {
                        detail: gt`${plural(
                          { count: mentions },
                          {
                            other: part`${{ count: mentions }} mentions`,
                          },
                        )}`,
                      }
                    : {})}
                  onPress={() => {
                    setOpen(false);
                    navigation.push("SpacesPage", {
                      environmentId,
                      spaceId: page.spaceId,
                      pageId: page.id,
                    });
                  }}
                />
              ))}
            </ListSection>
            {data.total > data.items.length ? (
              <Text className="text-sm text-foreground-muted">
                {gt`Showing the most recently edited pages.`}
              </Text>
            ) : null}
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}
