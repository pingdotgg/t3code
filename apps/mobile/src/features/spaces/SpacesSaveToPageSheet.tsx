import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { spaceSaveToPageModes } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageSummary, SpaceId } from "@t2code/contracts/spaces";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { spacesEnvironment } from "../../state/spaces";
import { saveMessageToPage, suggestedPageTitle, type SaveToPageResult } from "./saveMessageToPage";
import { defaultSaveSpace } from "./saveToPage";
import { useSavePageChoices } from "./useSavePageChoices";

const SPACE_ROWS = 20;

/** Saves a chat answer at the end of a page or as a new page, then offers to open it. */
export function SpacesSaveToPageSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly markdown: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { environmentId, markdown } = props;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const capability = useAtomValue(environmentPresentations.presentationAtom(environmentId))
    ?.serverConfig?.environment.capabilities.spaces;
  const canAppend = useAtomValue(spacesEnvironment.appendBlocks.permissionAtom(environmentId));
  const canCreate = useAtomValue(spacesEnvironment.createPage.permissionAtom(environmentId));
  const modes = spaceSaveToPageModes(capability);
  const append = modes.append && canAppend;
  const create = modes.create && canCreate;
  const [mode, setMode] = useState<"append" | "new">(append || !modes.create ? "append" : "new");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<SpacePageSummary | null>(null);
  const [title, setTitle] = useState("");
  const [spaceId, setSpaceId] = useState<SpaceId | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SaveToPageResult | null>(null);
  const choices = useSavePageChoices(
    environmentId,
    query,
    {
      search: capability?.features?.search === true,
      recents: capability?.features?.recents === true,
    },
    mode === "append" && result === null,
  );
  const spaces = useEnvironmentQuery(
    mode === "new" && capability
      ? spacesEnvironment.list({ environmentId, input: { environmentId, limit: SPACE_ROWS } })
      : null,
  );
  const space =
    spaces.data?.items.find((candidate) => candidate.id === spaceId) ??
    defaultSaveSpace(spaces.data?.items ?? []);
  const maxTitleBytes = capability?.limits.maxTitleBytes ?? 512;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Fills the new page's title from the message once the Markdown module has loaded.
  useEffect(() => {
    let active = true;
    void suggestedPageTitle(markdown, maxTitleBytes).then((suggested) => {
      if (active) setTitle((current) => (current === "" ? suggested : current));
    });
    return () => {
      active = false;
    };
  }, [markdown, maxTitleBytes]);
  const ready = !busy && (mode === "append" ? append && page !== null : create && space !== null);
  const save = async () => {
    const target =
      mode === "append"
        ? page === null
          ? null
          : {
              kind: "page" as const,
              page: { id: page.id, spaceId: page.spaceId, title: page.title },
            }
        : space === null
          ? null
          : { kind: "new" as const, space, title: title.trim() };
    if (target === null) return;
    setBusy(true);
    setResult(await saveMessageToPage({ environmentId, markdown, target }));
    setBusy(false);
  };
  const openPage = (saved: { readonly id: SpacePageSummary["id"]; readonly spaceId: SpaceId }) => {
    props.onClose();
    navigation.dispatch(
      StackActions.push("SpacesPage", { environmentId, spaceId: saved.spaceId, pageId: saved.id }),
    );
  };
  const savedTitle = (value: string) => value || gt`Untitled page`;
  return (
    <Sheet title={gt`Save to page`} onClose={props.onClose} dismissDisabled={busy}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        {result === null ? (
          <>
            <View className="flex-row gap-2">
              {append ? (
                <ControlPill
                  variant={mode === "append" ? "primary" : "pill"}
                  label={gt`Add to a page`}
                  onPress={() => setMode("append")}
                />
              ) : null}
              {modes.create ? (
                <ControlPill
                  variant={mode === "new" ? "primary" : "pill"}
                  label={gt`New page`}
                  onPress={() => setMode("new")}
                />
              ) : null}
            </View>
            {mode === "append" ? (
              <>
                <TextInput
                  accessibilityLabel={gt`Search pages`}
                  placeholder={gt`Search pages`}
                  value={query}
                  onChangeText={setQuery}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <ListSection title={query.trim() === "" ? gt`Recent pages` : gt`Pages`}>
                  {choices.map((choice, index) => (
                    <ListChoiceRow
                      key={choice.id}
                      label={`${choice.icon ? `${choice.icon} ` : ""}${savedTitle(choice.title)}`}
                      selected={page?.id === choice.id}
                      separated={index > 0}
                      onPress={() => setPage(choice)}
                    />
                  ))}
                </ListSection>
              </>
            ) : (
              <>
                <TextInput
                  accessibilityLabel={gt`Page title`}
                  placeholder={gt`Page title`}
                  value={title}
                  onChangeText={setTitle}
                />
                {(spaces.data?.items.length ?? 0) > 1 ? (
                  <ListSection title={gt`Space`}>
                    {(spaces.data?.items ?? []).map((candidate, index) => (
                      <ListChoiceRow
                        key={candidate.id}
                        label={candidate.title}
                        selected={space?.id === candidate.id}
                        separated={index > 0}
                        onPress={() => setSpaceId(candidate.id)}
                      />
                    ))}
                  </ListSection>
                ) : null}
              </>
            )}
            <View className="flex-row">
              <ControlPill
                variant="primary"
                label={busy ? gt`Saving` : gt`Save`}
                disabled={!ready}
                onPress={() => void save()}
              />
            </View>
          </>
        ) : result.status === "failed" ? (
          <>
            <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
              {result.message}
            </Text>
            <View className="flex-row">
              <ControlPill variant="pill" label={gt`Try again`} onPress={() => setResult(null)} />
            </View>
          </>
        ) : (
          <>
            <Text accessibilityLiveRegion="polite" className="text-foreground">
              {result.status === "saved"
                ? gt`Saved to ${{ page: savedTitle(result.page.title) }}`
                : result.message}
            </Text>
            {result.status === "saved" && result.truncated ? (
              <Text className="text-foreground-muted">
                {gt`Only part of the message fit on the page.`}
              </Text>
            ) : null}
            <View className="flex-row gap-2">
              <ControlPill
                variant="primary"
                label={gt`Open page`}
                onPress={() => openPage(result.page)}
              />
              <ControlPill variant="pill" label={gt`Done`} onPress={props.onClose} />
            </View>
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}
