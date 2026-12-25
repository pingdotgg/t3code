import { useGT, useMessages } from "gt-react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import type { SpaceRootReorder } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceAllPagesResult, SpaceSummary } from "@t2code/contracts/spaces";
import { LegendList } from "@legendapp/list/react-native";
import { useState } from "react";
import { Modal, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { uuidv4 } from "../../lib/uuid";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentQuery } from "../../state/query";
import { spacesEnvironment, useSpacesReadAccess } from "../../state/spaces";
import { pageDuplicateAvailable } from "./pageCopy";
import { useDuplicateSpacePage } from "./SpacesDuplicateControls";
import { STARTER_TEMPLATES, buildStarterBlocks } from "./starterTemplates";

type Row =
  | { readonly kind: "header"; readonly key: string; readonly label: string }
  | {
      readonly kind: "starter";
      readonly key: string;
      readonly starter: (typeof STARTER_TEMPLATES)[number];
    }
  | {
      readonly kind: "template";
      readonly key: string;
      readonly item: SpaceAllPagesResult["items"][number];
    }
  | { readonly kind: "note"; readonly key: string; readonly label: string };

/** Starters build blocks on the client; marked templates are copied, with their sub-pages, by the server. */
function SpacesTemplatePicker(props: {
  readonly environmentId: EnvironmentId;
  readonly space: SpaceSummary;
  readonly owner: SpaceRootReorder;
  readonly disabled: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();

  const { environmentId, space, owner } = props;
  const resolve = useMessages();
  const navigation = useNavigation();
  const duplicatePage = useDuplicateSpacePage(environmentId);
  const templates = useEnvironmentQuery(
    spacesEnvironment.templates({ environmentId, input: { environmentId, limit: 50 } }),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const items = templates.data?.items ?? [];
  const rows: Row[] = [
    { kind: "header", key: "starters", label: gt`Starters` },
    ...STARTER_TEMPLATES.map((starter) => ({ kind: "starter" as const, key: starter.id, starter })),
    { kind: "header", key: "templates", label: gt`Your templates` },
    ...items.map((item) => ({ kind: "template" as const, key: item.page.id, item })),
    ...(items.length === 0
      ? [
          {
            kind: "note" as const,
            key: "none",
            label: templates.isPending
              ? gt`Loading templates…`
              : templates.error
                ? gt`Could not load your templates.`
                : gt`No templates yet. Mark a page as a template on desktop.`,
          },
        ]
      : []),
  ];
  const unavailable = props.disabled || busy;
  const startFromStarter = (starter: (typeof STARTER_TEMPLATES)[number]) => {
    setBusy(true);
    setError(null);
    owner
      .createRootPage(space, resolve(starter.title) ?? "", buildStarterBlocks(starter, uuidv4))
      .then(props.onClose, (cause: unknown) =>
        setError(cause instanceof Error ? cause.message : gt`Could not create the page`),
      )
      .finally(() => setBusy(false));
  };
  const startFromTemplate = async (item: SpaceAllPagesResult["items"][number]) => {
    setBusy(true);
    const copy = await duplicatePage({
      pageId: item.page.id,
      title: item.page.title,
      includeSubpages: true,
      destinationSpaceId: space.id,
    });
    setBusy(false);
    if (!copy) return;
    props.onClose();
    navigation.dispatch(
      StackActions.push("SpacesPage", { environmentId, spaceId: copy.spaceId, pageId: copy.id }),
    );
  };
  return (
    <Modal visible transparent animationType="none" onRequestClose={props.onClose}>
      <View className="flex-1 justify-center bg-black/40">
        <View className="m-4 max-h-[85%] gap-3 rounded-xl bg-background p-4">
          <Text accessibilityRole="header" className="text-lg font-bold text-foreground">
            {gt`New page from a template`}
          </Text>
          {error ? (
            <Text accessibilityRole="alert" className="text-destructive">
              {error}
            </Text>
          ) : null}
          <LegendList
            renderScrollComponent={NativeScrollView}
            style={{ maxHeight: 360 }}
            data={rows}
            extraData={{ unavailable, error }}
            keyExtractor={(row) => row.key}
            renderItem={({ item: row }) =>
              row.kind === "header" ? (
                <Text accessibilityRole="header" className="pb-1 pt-2 font-bold text-foreground">
                  {row.label}
                </Text>
              ) : row.kind === "note" ? (
                <Text className="py-1 text-foreground-muted">{row.label}</Text>
              ) : (
                <View className="py-1">
                  <ControlPill
                    variant="pill"
                    label={
                      row.kind === "starter"
                        ? (resolve(row.starter.title) ?? "")
                        : `${row.item.page.icon ? `${row.item.page.icon} ` : ""}${row.item.page.title || gt`Untitled page`}`
                    }
                    disabled={unavailable}
                    onPress={() =>
                      row.kind === "starter"
                        ? startFromStarter(row.starter)
                        : void startFromTemplate(row.item)
                    }
                  />
                </View>
              )
            }
          />
          <ControlPill variant="pill" label={gt`Cancel`} disabled={busy} onPress={props.onClose} />
        </View>
      </View>
    </Modal>
  );
}

/** "From template" beside Create root page; absent when the server cannot duplicate pages. */
export function SpacesTemplateButton(props: {
  readonly environmentId: EnvironmentId;
  readonly space: SpaceSummary;
  readonly owner: SpaceRootReorder;
  readonly disabled: boolean;
}) {
  const gt = useGT();

  const access = useSpacesReadAccess(props.environmentId);
  const [open, setOpen] = useState(false);
  if (!pageDuplicateAvailable(access.capability)) return null;
  return (
    <>
      <ControlPill
        variant="pill"
        label={gt`From template`}
        disabled={props.disabled}
        onPress={() => setOpen(true)}
      />
      {open && access.current() ? (
        <SpacesTemplatePicker {...props} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}
