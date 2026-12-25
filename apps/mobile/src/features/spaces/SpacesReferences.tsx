import { useMessages, msg, T, Var, useGT } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import type { SpaceSearchWindow } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { LegendList } from "@legendapp/list/react-native";
import { TextInput, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { useDebouncedValue } from "../../state/queries";
import { useSpacesReferenceController } from "../../state/spaces";
import { MobileSpaceReferenceNavigation } from "./references";

export function SpacesReferenceOpen({
  model,
  environmentId,
}: {
  model: MobileSpaceReferenceNavigation;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();

  const state = useSyncExternalStore(model.subscribe, model.getSnapshot);
  const [attempt, setAttempt] = useState(0);
  const destinationEnvironment = state.selection?.environmentId ?? environmentId;
  const owner = useSpacesReferenceController(destinationEnvironment, attempt);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Dispose pending navigation metadata when its mounted source view is removed.
  useEffect(() => model.mount(), [model]);
  if (!state.selection) return null;
  return (
    <View className="gap-2 px-4 py-2">
      <Text selectable className="text-foreground-muted">
        <T>
          Selected reference · <Var>{state.selection.target.kind}</Var> ·<Var> </Var>
        </T>
        {state.selection.target.kind === "page"
          ? state.selection.target.pageId
          : state.selection.target.blockId}
      </Text>
      <ControlPill
        variant="pill"
        label={state.busy ? gt`Resolving current source…` : gt`Open current source`}
        disabled={state.busy || !owner?.canResolve()}
        onPress={() => {
          if (owner) void model.open(owner, destinationEnvironment);
        }}
      />
      {!owner?.current() ? (
        <ControlPill
          variant="pill"
          label={gt`Retry source connection`}
          onPress={() => setAttempt((value) => value + 1)}
        />
      ) : null}
      {!owner?.canResolve() ? (
        <Text className="text-foreground-muted">
          <T>
            Current-source navigation requires this destination environment’s read access,
            compatible connection and reference-resolution support.
          </T>
        </Text>
      ) : null}
      {state.title ? (
        <Text className="text-foreground">
          <T>
            Last resolved title: <Var>{state.title}</Var>
          </T>
        </Text>
      ) : null}
      {state.error ? (
        <Text accessibilityRole="alert" className="text-destructive">
          {state.error}
        </Text>
      ) : null}
    </View>
  );
}

const SEARCH_DEBOUNCE_MS = 250;

const searchMessages = {
  idle: "Enter a search query.",
  "invalid-query": "Query exceeds the supported byte or term limit.",
  unsupported: "This environment does not advertise compatible search support.",
  unavailable: "Results are stale or unavailable. Search again.",
  building: "Search index is building. Search again shortly.",
  error: msg("Search failed. Search again."),
};

export function SpacesSearch({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();

  const resolve = useMessages();
  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const [query, setQuery] = useState("");
  const sent = useDebouncedValue(query, SEARCH_DEBOUNCE_MS);
  const [attempt, setAttempt] = useState(0);
  const [retry, setRetry] = useState(0);
  const owner = useSpacesReferenceController(environmentId, attempt);
  const request = useRef(0);
  const [state, setState] = useState<{
    owner: typeof owner;
    query: string;
    retry: number;
    window: SpaceSearchWindow;
  } | null>(null);
  const [loadingNext, setLoadingNext] = useState(false);
  const [model] = useState(
    () =>
      new MobileSpaceReferenceNavigation({
        current: () => navigation.isFocused(),
        open: (target) =>
          navigation.push("SpacesPage", {
            environmentId: target.environmentId,
            spaceId: target.spaceId,
            pageId: target.pageId,
            ...(target.blockId ? { block: target.blockId } : {}),
          }),
      }),
  );
  const saved =
    query.trim() &&
    sent.trim() &&
    state?.owner === owner &&
    state.query === sent &&
    state.retry === retry
      ? state
      : null;
  const window = saved?.window;
  const ready = window?.status === "ready" && window.current() ? window : null;
  const busy = loadingNext || (!!owner && !!query.trim() && !!sent.trim() && !saved);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Runs the debounced query against the environment's search window; stale replies are dropped by request id.
  useEffect(() => {
    const id = ++request.current;
    if (!owner || !sent.trim()) return;
    void owner.search(sent).then((result) => {
      if (id === request.current && owner.current())
        setState({ owner, query: sent, retry, window: result });
    });
  }, [owner, sent, retry]);
  async function loadNext() {
    if (!owner || !ready) return;
    const id = ++request.current;
    setLoadingNext(true);
    const result = await ready.next();
    setLoadingNext(false);
    if (id === request.current && owner.current())
      setState({ owner, query: sent, retry, window: result });
  }
  return (
    <View className="gap-2 border-b border-border py-2">
      <Text className="px-4 text-base font-bold text-foreground">
        <T>Search this environment</T>
      </Text>
      <TextInput
        accessibilityLabel={gt`Search Spaces`}
        autoCapitalize="none"
        autoCorrect={false}
        className="mx-4 rounded border border-border px-3 py-2 text-foreground"
        value={query}
        onChangeText={setQuery}
        returnKeyType="search"
      />
      <View className="flex-row flex-wrap gap-2 px-4">
        {ready?.result.nextCursor ? (
          <ControlPill
            variant="pill"
            label={gt`Next results`}
            disabled={busy}
            onPress={() => void loadNext()}
          />
        ) : null}
        {window && !ready ? (
          <ControlPill
            variant="pill"
            label={gt`Search again`}
            disabled={!owner?.current()}
            onPress={() => setRetry((value) => value + 1)}
          />
        ) : null}
        {!owner?.current() ? (
          <ControlPill
            variant="pill"
            label={gt`Retry search connection`}
            onPress={() => setAttempt((value) => value + 1)}
          />
        ) : null}
      </View>
      {!owner?.current() ? (
        <Text className="px-4 text-foreground-muted">
          <T>Search requires a live compatible connection and read access.</T>
        </Text>
      ) : null}
      {busy ? (
        <Text className="px-4 text-foreground-muted">
          <T>Searching…</T>
        </Text>
      ) : null}
      {window && window.status !== "ready" ? (
        <Text
          accessibilityRole={window.status === "error" ? "alert" : undefined}
          className="px-4 text-foreground-muted"
        >
          {resolve(searchMessages[window.status])}
        </Text>
      ) : null}
      {window?.status === "ready" && !ready ? (
        <Text className="px-4 text-foreground-muted">
          <T>Results changed. Search again.</T>
        </Text>
      ) : null}
      {ready ? (
        // oxlint-disable-next-line t2code/require-registered-list-scroll -- A bounded result window inside the page reader or composer sheet, which own the header's scroll view.
        <LegendList
          ListHeaderComponent={
            <Text className="px-4 text-foreground-muted">
              <T>
                Titles and snippets belong to this search window. Open current source resolves the
                latest identity and title.
              </T>
            </Text>
          }
          style={{ maxHeight: 240 }}
          data={ready.result.items}
          extraData={ready.result}
          keyExtractor={(hit, index) => JSON.stringify([hit.page.id, hit.blockId, index])}
          ListEmptyComponent={
            <Text className="px-4 text-foreground-muted">
              {ready.result.nextCursor
                ? gt`No results in this window. Next results continues the bounded search.`
                : gt`No results in this window; search has ended.`}
            </Text>
          }
          renderItem={({ item, index }) => (
            <View className="gap-1 px-4 py-2">
              <Text selectable className="text-foreground">
                {item.page.icon ? `${item.page.icon} ` : ""}
                {item.page.title || gt`Untitled page`} · {item.blockId ? gt`Block` : gt`Page`}
              </Text>
              <Text selectable className="text-foreground-muted">
                {item.snippet}
              </Text>
              <ControlPill
                variant="pill"
                label={gt`Select source`}
                disabled={!ready.current()}
                onPress={() => {
                  const target = ready.target(index);
                  if (target) model.select({ environmentId, target }, () => ready.current());
                }}
              />
            </View>
          )}
        />
      ) : null}
      <SpacesReferenceOpen model={model} environmentId={environmentId} />
    </View>
  );
}
