import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import {
  dropIndex,
  edgeScrollSpeed,
  gapShift,
  placeInGroups,
  rowMoves,
  type RowPlace,
} from "@t3tools/client-runtime/grouped-row-drag";
import {
  describeModelCapabilities,
  droppedModelIndex,
  type ListedModel,
  type ProviderModelListing,
} from "@t3tools/client-runtime/provider-models";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Animated,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewInstance,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { useBarOverlap, useSearchListBottomInset } from "../../components/ui/useBarInset";
import { cn } from "../../lib/cn";
import { deriveTwoLineRowHeight } from "../../lib/layout";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

type Place = RowPlace<ListedModel>;

type ListItem =
  | { readonly kind: "title"; readonly key: string; readonly title: string }
  | { readonly kind: "model"; readonly key: string; readonly place: Place };

/** Just before the drag takes over, so that a held row is never pressed as well. */
const HOLD_MS = 300;
const LONG_PRESS_MS = HOLD_MS - 50;

/** Scrolls the list while the dragged row is held near its top or bottom edge. */
function edgeScroller() {
  let list: LegendListRef | null = null;
  let frame: number | null = null;
  const view = { offset: 0, content: 0 };
  const stop = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
  return {
    attach: (next: LegendListRef | null) => {
      list = next;
    },
    offset: () => view.offset,
    scrolled: (offset: number) => {
      view.offset = offset;
    },
    contentResized: (height: number) => {
      view.content = height;
    },
    stop,
    follow: (speed: number, height: number, moved: () => void) => {
      stop();
      if (speed === 0) return;
      let last = performance.now();
      const step = () => {
        const now = performance.now();
        // At rest the content starts under the bar, at an offset below 0.
        const start = Math.min(0, view.offset);
        const end = Math.max(start, view.content - height);
        const next = Math.max(start, Math.min(end, view.offset + speed * Math.min(now - last, 32)));
        last = now;
        frame = null;
        if (next === view.offset) return;
        view.offset = next;
        list?.scrollToOffset({ offset: next, animated: false });
        frame = requestAnimationFrame(step);
        moved();
      };
      frame = requestAnimationFrame(step);
    },
  };
}

/** A provider's models: a tap shows or hides one, and holding it drags it within its group. */
export function ProviderModelList(props: {
  readonly query: string;
  readonly onQuery: (query: string) => void;
  readonly listing: ProviderModelListing;
  readonly counts: string;
  readonly note: string;
  readonly canHide: boolean;
  readonly canStar: boolean;
  /** Whether custom models can be changed, or null where the provider has none. */
  readonly customModels: boolean | null;
  readonly onAdd: () => void;
  readonly onEdit: (slug: string) => void;
  readonly onMove: (slug: string, to: number) => void;
  readonly onHideAll: (hidden: boolean) => void;
  readonly onHide: (row: ListedModel) => void;
  readonly onStar: (row: ListedModel) => void;
}) {
  const gt = useGT();
  const { canHide, canStar, customModels } = props;
  const [drag, setDrag] = useState<{
    readonly slug: string;
    readonly to: number;
    readonly listing: ProviderModelListing;
  } | null>(null);
  // Rows keep their places under the held one, so a change to the list waits for the drop.
  const listing = drag?.listing ?? props.listing;
  const { shown, filtering, favoriteCount, builtIn, allBuiltInHidden } = listing;
  const search = listing.filterable
    ? {
        value: props.query,
        onChangeText: props.onQuery,
        placeholder: gt`Filter models`,
        clearAccessibilityLabel: gt`Clear search`,
      }
    : undefined;
  const paddingBottom = useSearchListBottomInset(search);
  const barOverlap = useBarOverlap();
  const { appearance } = useAppearancePreferences();
  const { fontScale } = useWindowDimensions();
  const rowHeight = deriveTwoLineRowHeight({ baseFontSize: appearance.baseFontSize, fontScale });

  const container = useRef<ViewInstance | null>(null);
  const [scroller] = useState(edgeScroller);
  /** Where the row was when it was lifted, in the container, and how the finger moved since. */
  const lift = useRef({ top: 0, offset: 0, height: 0, from: 0, translation: 0 });
  const lifted = useRef<string | null>(null);
  /** The model whose row is hidden, which the list shows again only some frames after the drop. */
  const [hiddenPlace, setHiddenPlace] = useState<Place | null>(null);
  const [previewTop] = useState(() => new Animated.Value(0));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the scroll frames of a drag the page left behind
  useEffect(() => scroller.stop, [scroller]);

  const titles = {
    favorite: gt`Favorites`,
    visible: favoriteCount > 0 ? gt({ context: "group of all visible models" })`All` : null,
    hidden: gt`Hidden from picker`,
  };
  const items = placeInGroups(shown).flatMap((place): ListItem[] => {
    const { model, group } = place.row;
    const title = place.index === 0 ? titles[group] : null;
    return [
      ...(title === null ? [] : [{ kind: "title" as const, key: `group:${group}`, title }]),
      { kind: "model", key: `model:${model.slug}`, place },
    ];
  });
  const draggedAt = items.findIndex(
    (item) => item.kind === "model" && item.place.row.model.slug === drag?.slug,
  );
  const draggedItem = items[draggedAt];
  const dragged = draggedItem?.kind === "model" ? draggedItem.place : null;

  const floating = dragged ?? hiddenPlace;

  const landing = (place: Place) => {
    const { offset, from, translation } = lift.current;
    return dropIndex(place, translation - from + scroller.offset() - offset, rowHeight);
  };
  const update = (place: Place) => {
    const { top, height, from, translation } = lift.current;
    previewTop.setValue(
      Math.max(barOverlap, Math.min(height - rowHeight, top + translation - from)),
    );
    const to = landing(place);
    const { slug } = place.row.model;
    setDrag((current) =>
      current?.slug === slug && current.to === to ? current : { slug, to, listing },
    );
  };
  const start = (place: Place, view: ViewInstance, translation: number) => {
    const { slug } = place.row.model;
    lifted.current = slug;
    view.measureInWindow((_x, rowTop) => {
      container.current?.measureInWindow((_left, y, _width, height) => {
        if (lifted.current !== slug) return;
        lift.current = {
          top: rowTop - y,
          offset: scroller.offset(),
          height,
          from: translation,
          translation,
        };
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        update(place);
      });
    });
  };
  const move = (place: Place, translation: number) => {
    if (lifted.current !== place.row.model.slug) return;
    lift.current.translation = translation;
    update(place);
    const { top, height, from } = lift.current;
    const middle = top + translation - from + rowHeight / 2;
    scroller.follow(edgeScrollSpeed(middle, barOverlap, height - paddingBottom), height, () =>
      update(place),
    );
  };
  const end = (place: Place, translation: number, cancelled: boolean) => {
    // A touch that never became a drag ends here too.
    if (lifted.current !== place.row.model.slug) return;
    lifted.current = null;
    scroller.stop();
    lift.current.translation = translation;
    const to = landing(place);
    setDrag(null);
    if (cancelled || to === place.index) return;
    const { slug } = place.row.model;
    const target = droppedModelIndex(listing.rows, props.listing.rows, slug, to);
    if (target !== null) props.onMove(slug, target);
  };

  // The lifted row is the same one, so that nothing in it moves when it is picked up.
  const modelRow = (place: Place, canMove: boolean, lifted: boolean) => (
    <ModelRow
      place={place}
      flagMissingReasoning={listing.flagMissingReasoning}
      canHide={canHide}
      canStar={canStar}
      canEdit={customModels === true}
      canMove={canMove}
      lifted={lifted}
      onEdit={props.onEdit}
      onHide={props.onHide}
      onStar={props.onStar}
      onMove={props.onMove}
    />
  );
  return (
    <SettingsScreen title={gt`Models`} search={search ?? null}>
      <View ref={container} collapsable={false} className="flex-1">
        <LegendList
          ref={(next) => scroller.attach(next)}
          renderScrollComponent={NativeScrollView}
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingTop: 16, paddingBottom }}
          data={items}
          // The live listing, so that a drop during a change is saved against the current models.
          extraData={{
            listing: props.listing,
            canHide,
            canStar,
            customModels,
            drag,
            dragged,
            rowHeight,
          }}
          estimatedItemSize={rowHeight}
          getItemType={(item) => item.kind}
          keyExtractor={(item) => item.key}
          // Rows hold their drag gesture, so each keeps its own view, also when it scrolls away.
          recycleItems={false}
          alwaysRender={{ indices: dragged === null ? [] : [draggedAt] }}
          scrollEnabled={dragged === null}
          onScroll={({ nativeEvent }) => scroller.scrolled(nativeEvent.contentOffset.y)}
          onContentSizeChange={(_width, height) => scroller.contentResized(height)}
          scrollEventThrottle={16}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          ListHeaderComponent={
            filtering ? null : (
              <View className="px-5 pb-2">
                <SettingsSection separated title={props.counts} footer={props.note}>
                  {customModels === null ? null : (
                    <ListActionRow
                      icon="plus"
                      label={gt`Add custom model`}
                      disabled={!customModels}
                      onPress={props.onAdd}
                    />
                  )}
                  {builtIn.length === 0 ? null : (
                    <ListActionRow
                      icon={allBuiltInHidden ? "eye" : "eye.slash"}
                      label={allBuiltInHidden ? gt`Show all` : gt`Hide all`}
                      disabled={!canHide}
                      onPress={() => props.onHideAll(!allBuiltInHidden)}
                    />
                  )}
                </SettingsSection>
              </View>
            )
          }
          ListEmptyComponent={
            <Text className="px-7 pt-4 text-base text-foreground-muted">
              {filtering ? gt`No models match.` : gt`No models reported for this provider yet.`}
            </Text>
          }
          renderItem={({ item }) => {
            if (item.kind === "title") {
              return (
                <Text
                  textRole="footnote"
                  accessibilityRole="header"
                  className="px-7 pb-2 pt-4 font-t3-medium text-foreground-muted"
                >
                  {item.title}
                </Text>
              );
            }
            const { place } = item;
            const { row, count } = place;
            return (
              <DragRow
                enabled={canHide && !filtering && !row.hidden && count > 1}
                height={rowHeight}
                shift={gapShift(place, dragged, drag?.to ?? 0, rowHeight)}
                dragging={dragged !== null}
                lifted={place === dragged}
                onHidden={(hidden) => setHiddenPlace(hidden ? place : null)}
                onStart={(view, translation) => start(place, view, translation)}
                onMove={(translation) => move(place, translation)}
                onEnd={(translation, cancelled) => end(place, translation, cancelled)}
              >
                {modelRow(place, canHide && !filtering && !row.hidden, false)}
              </DragRow>
            );
          }}
        />
        {floating === null ? null : (
          <Animated.View
            pointerEvents="none"
            className="absolute left-5 right-5 rounded-xl bg-grouped-card shadow-md"
            style={{ top: 0, height: rowHeight, transform: [{ translateY: previewTop }] }}
          >
            {modelRow(floating, false, true)}
          </Animated.View>
        )}
      </View>
    </SettingsScreen>
  );
}

/** A row that holding lifts. Until then a finger that moves scrolls the list. */
function DragRow(props: {
  readonly enabled: boolean;
  readonly height: number;
  readonly shift: number;
  readonly dragging: boolean;
  readonly lifted: boolean;
  readonly onHidden: (hidden: boolean) => void;
  readonly onStart: (view: ViewInstance, translation: number) => void;
  readonly onMove: (translation: number) => void;
  readonly onEnd: (translation: number, cancelled: boolean) => void;
  readonly children: ReactNode;
}) {
  const { shift, dragging, lifted } = props;
  const view = useRef<ViewInstance | null>(null);
  const onStart = useEffectEvent((translation: number) => {
    if (view.current !== null) props.onStart(view.current, translation);
  });
  const onMove = useEffectEvent((translation: number) => props.onMove(translation));
  const onEnd = useEffectEvent((translation: number, cancelled: boolean) =>
    props.onEnd(translation, cancelled),
  );
  const onHidden = useEffectEvent((hidden: boolean) => props.onHidden(hidden));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list commits its rows apart from this page, so only the row knows when it is drawn again
  useLayoutEffect(() => {
    if (!lifted) return;
    onHidden(true);
    return () => onHidden(false);
  }, [lifted]);
  // Built once, as a gesture replaced in the middle of a drag could lose it.
  const [gestures] = useState(() => {
    const pan = () =>
      Gesture.Pan()
        .activateAfterLongPress(HOLD_MS)
        .shouldCancelWhenOutside(false)
        .runOnJS(true)
        .onStart((event) => onStart(event.translationY))
        .onUpdate((event) => onMove(event.translationY))
        .onFinalize((event, success) => onEnd(event.translationY, !success));
    return { on: pan(), off: pan().enabled(false) };
  });
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: dragging
          ? withTiming(shift, { duration: 160, reduceMotion: ReduceMotion.System })
          : shift,
      },
    ],
    opacity: lifted ? 0 : 1,
  }));
  return (
    <GestureDetector gesture={props.enabled ? gestures.on : gestures.off}>
      <Reanimated.View ref={view} collapsable={false} style={[{ height: props.height }, style]}>
        <View className="mx-5 flex-1">{props.children}</View>
      </Reanimated.View>
    </GestureDetector>
  );
}

function ModelRow(props: {
  readonly place: Place;
  readonly flagMissingReasoning: boolean;
  readonly canHide: boolean;
  readonly canStar: boolean;
  readonly canEdit: boolean;
  readonly canMove: boolean;
  /** Drawn on its own, over the list. */
  readonly lifted: boolean;
  readonly onEdit: (slug: string) => void;
  readonly onHide: (row: ListedModel) => void;
  readonly onStar: (row: ListedModel) => void;
  readonly onMove: (slug: string, to: number) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { place, canStar, canMove, lifted } = props;
  const { row, index, count } = place;
  const { model, hidden, group } = row;
  const favorite = group === "favorite";
  const last = index === count - 1;
  const topRadius = lifted ? 12 : index === 0 ? LIST_SECTION_RADIUS : 0;
  const bottomRadius = lifted ? 12 : last ? LIST_SECTION_RADIUS : 0;
  const details = [
    ...(model.name.toLowerCase() === model.slug.toLowerCase() ? [] : [model.slug]),
    ...describeModelCapabilities(model, props.flagMissingReasoning, m),
    ...(model.isCustom ? [gt({ context: "badge, user-added model" })`custom`] : []),
  ].join(" · ");
  const moves = canMove ? rowMoves(place) : [];
  // A press that lasted this long was meant as a drag, also when the row never moved.
  const hold = canMove && count > 1 ? { delayLongPress: LONG_PRESS_MS, onLongPress: () => {} } : {};
  const disabled = model.isCustom ? !props.canEdit : !props.canHide;
  return (
    <View
      className="flex-1 flex-row items-center overflow-hidden border-continuous bg-grouped-card"
      style={{
        borderTopLeftRadius: topRadius,
        borderTopRightRadius: topRadius,
        borderBottomLeftRadius: bottomRadius,
        borderBottomRightRadius: bottomRadius,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          favorite
            ? gt`Remove ${{ name: model.name }} from favorites`
            : gt`Add ${{ name: model.name }} to favorites`
        }
        accessibilityState={{ selected: favorite, disabled: !canStar }}
        disabled={!canStar}
        onPress={() => props.onStar(row)}
        {...hold}
        className={cn(
          "w-14 items-center justify-center self-stretch active:opacity-60",
          !canStar && "opacity-45",
        )}
      >
        <SymbolView
          name={favorite ? "star.fill" : "star"}
          size={18}
          tintColorClassName={favorite ? "accent-warning-foreground" : "accent-icon-subtle"}
          type="monochrome"
        />
      </Pressable>
      <Pressable
        accessibilityRole={model.isCustom ? "button" : "checkbox"}
        accessibilityLabel={[
          model.isCustom ? gt`Edit ${{ name: model.name }}` : model.name,
          details,
        ]
          .filter(Boolean)
          .join(", ")}
        {...(model.isCustom
          ? { accessibilityHint: gt`Custom models are always shown in the picker` }
          : {})}
        accessibilityState={{ disabled, ...(model.isCustom ? {} : { checked: !hidden }) }}
        accessibilityActions={moves.map(({ id, title }) => ({ name: id, label: m(title) }))}
        onAccessibilityAction={({ nativeEvent }) => {
          const target = moves.find(({ id }) => id === nativeEvent.actionName);
          if (target) props.onMove(model.slug, target.to);
        }}
        disabled={disabled}
        onPress={() => (model.isCustom ? props.onEdit(model.slug) : props.onHide(row))}
        {...hold}
        className="flex-1 flex-row items-center gap-3 self-stretch pr-4 active:opacity-60"
      >
        <View className="min-w-0 flex-1 gap-0.5">
          <Text
            textRole="body"
            numberOfLines={1}
            className={hidden ? "text-foreground-muted" : "text-foreground"}
          >
            {model.name}
          </Text>
          {details === "" ? null : (
            <Text
              textRole="footnote"
              className="text-foreground-muted"
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {details}
            </Text>
          )}
        </View>
        <View className={cn("size-6 items-center justify-center", disabled && "opacity-45")}>
          {model.isCustom ? (
            disabled ? null : (
              <SymbolView
                name="chevron.right"
                size={16}
                tintColorClassName="accent-chevron"
                type="monochrome"
                weight="semibold"
              />
            )
          ) : hidden ? null : (
            <SymbolView
              name="checkmark"
              size={18}
              tintColorClassName="accent-primary-text"
              type="monochrome"
              weight="semibold"
            />
          )}
        </View>
      </Pressable>
      {last || lifted ? null : (
        <View
          pointerEvents="none"
          className="absolute bottom-0 left-14 right-0 bg-border-subtle"
          style={{ height: StyleSheet.hairlineWidth }}
        />
      )}
    </View>
  );
}
