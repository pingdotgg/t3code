import { useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import { Platform, View } from "react-native";

import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { NativeScrollEdgeEffectsContext } from "../../native/NativeScrollViewMarker";

// Below this (keyboard up on iPad, phone landscape) the hero cannot fit above the composer,
// so the project and environment pickers move into the composer controls instead.
const SHORT_DRAFT_VIEWPORT_HEIGHT = 380;

interface DraftChromeParts {
  readonly hero: ReactNode;
  readonly cloneBanner: ReactNode;
  readonly contextControls: ReactNode;
  readonly workspaceControls: ReactNode;
}

type DraftChromeStore = ReturnType<typeof createDraftChromeStore>;

function createDraftChromeStore() {
  let parts: DraftChromeParts = {
    hero: null,
    cloneBanner: null,
    contextControls: null,
    workspaceControls: null,
  };
  const listeners = new Set<() => void>();
  return {
    getParts: () => parts,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: (next: DraftChromeParts) => {
      if (
        next.hero === parts.hero &&
        next.cloneBanner === parts.cloneBanner &&
        next.contextControls === parts.contextControls &&
        next.workspaceControls === parts.workspaceControls
      ) {
        return;
      }
      parts = next;
      for (const listener of listeners) listener();
    },
  };
}

/**
 * The thread screen draws the draft's hero and composer controls through `draftMode`, and a new
 * `draftMode` re-renders the whole screen and its composer. These functions stay the same for the
 * draft's lifetime and return slots that read the draft's latest parts, so a draft change
 * re-renders only the slot that shows it.
 */
export function createDraftChrome() {
  const store = createDraftChromeStore();
  const hero = <DraftHeroSlot store={store} />;
  const controls = <DraftControlsSlot store={store} short={false} />;
  const shortControls = <DraftControlsSlot store={store} short />;
  return {
    publish: store.publish,
    content: (headerInset: number, bottomInset: number, viewportHeight: number) =>
      viewportHeight < SHORT_DRAFT_VIEWPORT_HEIGHT ? null : (
        <DraftHeroViewport headerInset={headerInset} bottomInset={bottomInset}>
          {hero}
        </DraftHeroViewport>
      ),
    controls: (viewportHeight: number) =>
      viewportHeight < SHORT_DRAFT_VIEWPORT_HEIGHT ? shortControls : controls,
  };
}

export function DraftChromeBinding({
  chrome,
  ...parts
}: DraftChromeParts & { readonly chrome: ReturnType<typeof createDraftChrome> }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the draft's hero and controls to the store the thread screen's slots read
  useLayoutEffect(() => {
    chrome.publish(parts);
  });
  return null;
}

function DraftHeroSlot({ store }: { readonly store: DraftChromeStore }) {
  return useSyncExternalStore(store.subscribe, store.getParts).hero;
}

function DraftControlsSlot({
  store,
  short,
}: {
  readonly store: DraftChromeStore;
  readonly short: boolean;
}) {
  const parts = useSyncExternalStore(store.subscribe, store.getParts);
  return (
    <View className="pb-1">
      {parts.cloneBanner}
      {short ? parts.contextControls : null}
      {parts.workspaceControls}
    </View>
  );
}

// The nested hero scroll view does not receive UIKit's automatic navigation inset in split columns.
function DraftHeroViewport(props: {
  readonly headerInset: number;
  readonly bottomInset: number;
  readonly children: ReactNode;
}) {
  return (
    <NativeScrollEdgeEffectsContext
      value={{ top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" }}
    >
      <View
        collapsable={false}
        style={{
          position: "absolute",
          top: props.headerInset,
          bottom: props.bottomInset,
          left: 0,
          right: 0,
          overflow: "hidden",
        }}
      >
        <ScrollView
          alwaysBounceVertical={false}
          className="flex-1"
          contentInsetAdjustmentBehavior="never"
          contentContainerClassName="grow items-center"
          contentContainerStyle={{ paddingVertical: 24 }}
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={{ flex: 1 }}
          testID="new-task-hero-scroll"
        >
          <View style={{ flexGrow: 1 }} />
          {props.children}
          <View style={{ flexGrow: 2 }} />
        </ScrollView>
      </View>
    </NativeScrollEdgeEffectsContext>
  );
}
