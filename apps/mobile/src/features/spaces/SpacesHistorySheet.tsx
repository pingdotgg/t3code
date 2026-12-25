import { spaceActorLabel } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageId, SpacePageRevisionEntry } from "@t2code/contracts/spaces";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { formatCompactRelativeTime } from "@t2code/client-runtime/relative-time";
import { useEnvironmentQuery } from "../../state/query";
import { spacesEnvironment, useSpacesReadAccess } from "../../state/spaces";
import { historyPreview, historyRows } from "./historySheet";

function VersionPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly entry: SpacePageRevisionEntry;
}) {
  const gt = useGT();
  const { environmentId, pageId, entry } = props;
  const query = useEnvironmentQuery(
    spacesEnvironment.pageRevisionDiff({
      environmentId,
      input: { environmentId, pageId, fromRevision: entry.revision },
    }),
  );
  const preview = query.data === null ? null : historyPreview(query.data);
  if (preview === null)
    return (
      <Text className="text-foreground-muted">
        {query.data !== null
          ? gt`This version is no longer kept.`
          : (query.error ?? gt`Loading this version…`)}
      </Text>
    );
  const { changed, added, removed } = preview.counts;
  return (
    <View className="gap-3">
      <Text className="text-sm text-foreground-muted">
        {gt`${{ changed: String(changed) }} changed, ${{ added: String(added) }} added, ${{ removed: String(removed) }} removed since this version.`}
      </Text>
      {preview.truncated ? (
        <Text className="text-sm text-foreground-muted">
          {gt`Only the first changes are shown.`}
        </Text>
      ) : null}
      <Text className="text-base font-semibold text-foreground">{gt`In this version`}</Text>
      <Text selectable className="text-foreground">
        {preview.markdown === ""
          ? gt`Nothing from this version has changed or been removed since.`
          : preview.markdown}
      </Text>
    </View>
  );
}

/** Earlier versions of the page, newest first, with a read-only look at what each one said. */
export function SpacesHistoryButton(props: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const insets = useSafeAreaInsets();
  const { environmentId, pageId } = props;
  const access = useSpacesReadAccess(environmentId);
  const supported =
    access.capability?.version === 2 &&
    access.capability.features?.pageHistory === true &&
    access.capability.features.revisionActors === true;
  const query = useEnvironmentQuery(
    supported
      ? spacesEnvironment.pageRevisions({ environmentId, input: { environmentId, pageId } })
      : null,
  );
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<SpacePageRevisionEntry | null>(null);
  const [now] = useState(Date.now);
  if (!supported) return null;
  const close = () => {
    setOpen(false);
    setSelected(null);
  };
  const rows = query.data === null ? [] : historyRows(query.data);
  return (
    <>
      <ControlPill variant="pill" label={gt`Version history`} onPress={() => setOpen(true)} />
      {open ? (
        <Sheet title={gt`Version history`} onClose={close}>
          <ScrollView
            className="flex-1 bg-sheet-solid"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="gap-4 p-5"
            contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
          >
            {selected !== null ? (
              <>
                <View className="items-start">
                  <ControlPill
                    variant="pill"
                    label={gt`Back to versions`}
                    onPress={() => setSelected(null)}
                  />
                </View>
                <VersionPreview environmentId={environmentId} pageId={pageId} entry={selected} />
              </>
            ) : rows.length === 0 ? (
              <Text className="text-foreground-muted">
                {query.error ??
                  (query.isPending ? gt`Loading versions…` : gt`No earlier versions are kept.`)}
              </Text>
            ) : (
              <ListSection>
                {rows.map(({ entry, state }) => (
                  <ListRow
                    key={entry.revision}
                    label={formatCompactRelativeTime(entry.createdAt, resolve, now)}
                    description={
                      state === "gone"
                        ? gt`Older changes are no longer kept`
                        : entry.actor === null
                          ? gt`Saved`
                          : gt`Saved by ${{ who: spaceActorLabel(entry.actor, {}, resolve) }}`
                    }
                    detail={
                      state === "current"
                        ? gt`Current version`
                        : gt`${plural(
                            { count: entry.blockCount },
                            {
                              one: part`${{ count: entry.blockCount }} block changed`,
                              other: part`${{ count: entry.blockCount }} blocks changed`,
                            },
                          )}`
                    }
                    disabled={state !== "kept"}
                    onPress={() => setSelected(entry)}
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
