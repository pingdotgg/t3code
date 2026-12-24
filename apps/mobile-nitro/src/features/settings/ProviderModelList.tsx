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
  type ListedModel,
  type listProviderModels,
} from "@t3tools/client-runtime/provider-models";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import {
  AnimationCurve,
  GestureRecognizerState,
  List,
  ListDataSource,
  type ListRenderers,
  LongPressGestureRecognizer,
  PanGestureRecognizer,
  Text,
  View,
  type ViewRef,
} from "nitro-ui-renderer";
import {
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { dismissKeyboard, impactHaptic } from "../../ui/uikit.ts";
import { useScreenSize } from "../thread/embedWidth.ts";

type Place = RowPlace<ListedModel>;

const IOS = Platform.OS === "ios";
const HOLD_SECONDS = 0.3;
/** A held row whose finger never shows up in the drag recognizer is put back after this long. */
const LOST_TOUCH_MS = 1500;
/** Rows are drawn this many at a time, one batch beyond the screen on each side. */
const BATCH = 10;

function layOutRows(
  places: ReadonlyArray<Place>,
  titles: Readonly<Record<ListedModel["group"], string | null>>,
  rowHeight: number,
  titleHeight: number,
) {
  let height = 0;
  const rows = places.map((place) => {
    const title = place.index === 0 ? titles[place.row.group] : null;
    const titleTop = height;
    const top = title === null ? height : height + titleHeight;
    height = top + rowHeight;
    return { place, title, titleTop, top };
  });
  return { rows, height };
}

/** A row that is being held, and where it and the page were when it was lifted. */
interface Held {
  readonly slug: string;
  readonly pan: PanGestureRecognizer;
  readonly since: number;
  readonly rowTop: number;
  readonly pageTop: number;
  touched: boolean;
  panning: boolean;
  translation: number;
  frame: number;
}

/**
 * apps/mobile's ProviderModelList: a tap shows or hides a model, and holding it drags it within its
 * group. The page is one list item that draws only the rows near the screen, so that a dragged row
 * keeps its view, and with it the touch, however far the list scrolls.
 */
export function ProviderModelList(props: {
  readonly header: ReactNode;
  readonly empty: string;
  readonly listing: ReturnType<typeof listProviderModels>;
  readonly canHide: boolean;
  readonly canStar: boolean;
  readonly canEdit: boolean;
  readonly onMove: (slug: string, to: number) => void;
  readonly onEdit: (slug: string) => void;
  readonly onHide: (row: ListedModel) => void;
  readonly onStar: (row: ListedModel) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  const screen = useScreenSize();
  const { listing, canHide } = props;
  const { shown, filtering, favoriteCount } = listing;
  // UIKit insets the list for the bars itself; Android's list lies between them.
  const bars = { top: IOS ? insets.top : 0, bottom: IOS ? bottomInset : 0 };
  const side = IOS ? rem(1.25) : 16;
  const rowHeight = Math.max(60, Math.ceil((size("body") + size("footnote")) * 1.4) + 20);
  const titleHeight = Math.max(44, Math.ceil(size("footnote") * 1.4) + 24);
  const batchHeight = BATCH * rowHeight;

  const titles = {
    favorite: m(msg("Favorites")),
    visible: favoriteCount > 0 ? m(msg({ context: "group of all visible models" })`All`) : null,
    hidden: m(msg("Hidden from picker")),
  };
  const places = placeInGroups(shown);
  const { rows, height } = layOutRows(places, titles, rowHeight, titleHeight);

  const container = useRef<ViewRef | null>(null);
  const page = useRef<ViewRef | null>(null);
  const rowArea = useRef<ViewRef | null>(null);
  const preview = useRef<ViewRef | null>(null);
  const scrollTo = useRef<((alignment: number | null) => void) | null>(null);
  const [scrolledBatch, setBatch] = useState(0);
  const batch = Math.min(scrolledBatch, Math.floor(height / batchHeight));
  const held = useRef<Held | null>(null);
  const [drag, setDrag] = useState<{ readonly slug: string; readonly to: number } | null>(null);
  const dragged = places.find(({ row }) => row.model.slug === drag?.slug) ?? null;
  const movable = ({ row, count }: Place) => canHide && !filtering && !row.hidden && count > 1;

  const top = (view: ViewRef | null) =>
    (view?.getFrameInWindow().y ?? 0) - (container.current?.getFrameInWindow().y ?? 0);
  const release = () => {
    if (held.current !== null) cancelAnimationFrame(held.current.frame);
    held.current = null;
    scrollTo.current?.(null);
    setDrag(null);
  };
  const placePreview = (hold: Held) => {
    const limit = (container.current?.getFrame().height ?? screen.height) - rowHeight;
    const y = Math.max(bars.top, Math.min(limit, hold.rowTop + hold.translation));
    preview.current?.setTranslation(0, y, 0);
  };
  /** Moves the preview along and opens the gap. Null when the row cannot be moved any more. */
  const follow = (hold: Held): { readonly place: Place; readonly to: number } | null => {
    const place = places.find(({ row }) => row.model.slug === hold.slug);
    if (place === undefined || !movable(place)) return null;
    placePreview(hold);
    const distance = hold.translation + hold.pageTop - top(page.current);
    const to = dropIndex(place, distance, rowHeight);
    const { slug } = hold;
    setDrag((current) => (current?.slug === slug && current.to === to ? current : { slug, to }));
    return { place, to };
  };
  const scrollSpeed = (hold: Held) => {
    const viewport = container.current?.getFrame().height ?? screen.height;
    return hold.panning
      ? edgeScrollSpeed(
          hold.rowTop + hold.translation + rowHeight / 2,
          bars.top,
          viewport - bottomInset,
        )
      : 0;
  };
  const latest = useRef({ follow, scrollSpeed });
  useLayoutEffect(() => {
    latest.current = { follow, scrollSpeed };
    // The preview is drawn once a row is held, and must not show at the top first.
    if (held.current !== null) placePreview(held.current);
  });

  const lift = (place: Place, row: ViewRef, pan: PanGestureRecognizer) => {
    // TalkBack's long press comes without a finger to follow.
    if (held.current !== null || (!IOS && pan.numberOfTouches === 0)) return;
    dismissKeyboard();
    impactHaptic();
    const hold: Held = {
      slug: place.row.model.slug,
      pan,
      since: performance.now(),
      rowTop: top(row),
      pageTop: top(page.current),
      touched: false,
      panning: false,
      translation: 0,
      frame: 0,
    };
    held.current = hold;
    let last = hold.since;
    /** Where the page is scrolled to, once the edge has scrolled it. */
    let offset: number | null = null;
    const step = () => {
      if (held.current !== hold) return;
      const now = performance.now();
      const elapsed = Math.min(now - last, 32);
      last = now;
      if (!hold.panning) {
        // A finger lifted without moving ends no drag, so watch for it here.
        const touching = pan.numberOfTouches > 0;
        if (hold.touched ? !touching : !touching && now - hold.since > LOST_TOUCH_MS) {
          release();
          return;
        }
        hold.touched ||= touching;
      }
      if (latest.current.follow(hold) === null) {
        release();
        return;
      }
      const speed = latest.current.scrollSpeed(hold);
      if (speed !== 0) {
        const viewport = container.current?.getFrame().height ?? screen.height;
        const range = (page.current?.getFrame().height ?? 0) - (viewport - bars.top - bars.bottom);
        if (range > 0) {
          offset ??= bars.top - top(page.current);
          offset = Math.max(0, Math.min(range, offset + speed * elapsed));
          scrollTo.current?.(offset / range);
        }
      }
      hold.frame = requestAnimationFrame(step);
    };
    latest.current.follow(hold);
    hold.frame = requestAnimationFrame(step);
  };
  const panned = (recognizer: PanGestureRecognizer) => {
    const hold = held.current;
    if (hold === null || container.current === null) return;
    switch (recognizer.state) {
      case GestureRecognizerState.Began:
      case GestureRecognizerState.Changed:
        hold.panning = true;
        hold.translation = recognizer.translation(container.current).y;
        follow(hold);
        break;
      case GestureRecognizerState.Ended: {
        hold.translation = recognizer.translation(container.current).y;
        const drop = follow(hold);
        release();
        if (drop !== null && drop.to !== drop.place.index) props.onMove(hold.slug, drop.to);
        break;
      }
      case GestureRecognizerState.Cancelled:
      case GestureRecognizerState.Failed:
        release();
        break;
    }
  };
  useEffect(
    () => () => {
      if (held.current !== null) cancelAnimationFrame(held.current.frame);
      held.current = null;
    },
    [held],
  );
  // Android's list takes a vertical move before a row could, so there the drag is followed from
  // around the list. On iOS the row's recognizer wins, and one around the list would not.
  const containerPan = useDragRecognizer(held, panned);

  const node = (
    <View
      ref={page}
      layout={{
        paddingTop: IOS ? rem(1) : 16,
        paddingBottom: 24,
        paddingLeft: insets.left + side,
        paddingRight: insets.right + side,
      }}
    >
      {props.header}
      {shown.length > 0 ? null : (
        <Text
          fontSize={14}
          color={theme.secondary}
          numberOfLines={0}
          layout={{ paddingLeft: 4, paddingRight: 4 }}
        >
          {props.empty}
        </Text>
      )}
      <View ref={rowArea} layout={{ height }}>
        {rows.map(({ place, title, titleTop, top: rowTop }) => {
          const lifted = place === dragged;
          const near =
            rowTop + rowHeight >= (batch - 1) * batchHeight &&
            titleTop <= (batch + 1) * batchHeight + screen.height;
          if (!near && !lifted) return null;
          const { row } = place;
          return [
            title === null ? null : (
              <View
                key={`group:${row.group}`}
                layout={{
                  position: "absolute",
                  top: titleTop,
                  left: 0,
                  right: 0,
                  height: titleHeight,
                  justifyContent: "flex-end",
                  paddingLeft: 12,
                  paddingBottom: 8,
                }}
              >
                <Text fontSize={size("footnote")} fontWeight="medium" color={theme.muted}>
                  {title}
                </Text>
              </View>
            ),
            <DragRow
              key={`model:${row.model.slug}`}
              top={rowTop}
              height={rowHeight}
              place={place}
              enabled={movable(place)}
              shift={gapShift(place, dragged, drag?.to ?? 0, rowHeight)}
              dragging={dragged !== null}
              lifted={lifted}
              held={held}
              onLift={(view, pan) => lift(place, view, IOS ? pan : containerPan)}
              onPan={panned}
            >
              <ModelRow
                place={place}
                height={rowHeight}
                flagMissingReasoning={listing.flagMissingReasoning}
                canHide={canHide}
                canStar={props.canStar}
                canEdit={props.canEdit}
                canMove={movable(place)}
                lifted={lifted}
                onMove={props.onMove}
                onEdit={props.onEdit}
                onHide={props.onHide}
                onStar={props.onStar}
              />
            </DragRow>,
          ];
        })}
      </View>
    </View>
  );

  return (
    <View
      ref={container}
      layout={{ flex: 1, overflow: "hidden" }}
      style={{ background: IOS ? theme.sheetSolid : theme.screen }}
      {...(IOS ? {} : { gestureRecognizers: [containerPan] })}
    >
      <KeyboardInset layout={{ flex: 1 }}>
        <PageList
          ref={scrollTo}
          enabled={dragged === null}
          onScroll={() => {
            const next = Math.max(0, Math.floor(-top(rowArea.current) / batchHeight));
            if (next !== scrolledBatch) setBatch(next);
          }}
        >
          {node}
        </PageList>
        {/* KeyboardInset rides its last child on the keyboard; an empty one leaves only the inset. */}
        <View layout={{ height: 0 }} />
      </KeyboardInset>
      {dragged === null ? null : (
        <View
          ref={preview}
          isUserInteractionEnabled={false}
          layout={{
            position: "absolute",
            top: 0,
            left: insets.left + side,
            right: insets.right + side,
            height: rowHeight,
            justifyContent: "center",
            paddingLeft: 16,
            paddingRight: 16,
            borderWidth: 1,
          }}
          style={{
            background: theme.screen,
            borderColor: theme.border,
            cornerRadius: 12,
            boxShadow: [{ offsetX: 0, offsetY: 4, blurRadius: 16, color: theme.composerShadow }],
          }}
        >
          <Text
            fontSize={size("body")}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
          >
            {dragged.row.model.name}
          </Text>
        </View>
      )}
    </View>
  );
}

type PageItem = { page: null };

/** A list with the page as its only item, as only a list can be scrolled from code. */
function PageList(props: {
  /** Scrolls to a fraction of the way down, or lets go of the page again. */
  readonly ref: Ref<(alignment: number | null) => void>;
  readonly enabled: boolean;
  readonly onScroll: () => void;
  readonly children: ReactNode;
}) {
  const [dataSource] = useState(() => {
    const source = new ListDataSource<PageItem>();
    source.replaceData([{ type: "page", key: "page", data: null }]);
    return source;
  });
  const [alignment, setAlignment] = useState<number | null>(null);
  useImperativeHandle(props.ref, () => setAlignment, []);
  const { children } = props;
  const renderers = useMemo<ListRenderers<PageItem>>(() => ({ page: () => children }), [children]);
  return (
    <List
      dataSource={dataSource}
      renderers={renderers}
      isUserInteractionEnabled={IOS || props.enabled}
      onScroll={props.onScroll}
      layout={{ flex: 1 }}
      {...(alignment === null ? {} : { anchorItem: { type: "page", key: "page", alignment } })}
    />
  );
}

/** Follows the finger once a row is held; before that every move is a scroll. */
function useDragRecognizer(
  held: { readonly current: Held | null },
  onPan: (recognizer: PanGestureRecognizer) => void,
): PanGestureRecognizer {
  const latest = useRef(onPan);
  useLayoutEffect(() => {
    latest.current = onPan;
  });
  return useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.minimumNumberOfTouches = 1;
    pan.maximumNumberOfTouches = 1;
    pan.gestureRecognizerShouldBegin = () => held.current?.pan === pan;
    pan.onPan = (recognizer) => {
      if (held.current?.pan === pan) latest.current(recognizer);
    };
    return pan;
  }, [held]);
}

function DragRow(props: {
  readonly top: number;
  readonly height: number;
  readonly place: Place;
  readonly enabled: boolean;
  readonly shift: number;
  readonly dragging: boolean;
  readonly lifted: boolean;
  readonly held: { readonly current: Held | null };
  readonly onLift: (view: ViewRef, pan: PanGestureRecognizer) => void;
  readonly onPan: (recognizer: PanGestureRecognizer) => void;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const view = useRef<ViewRef | null>(null);
  const { shift, dragging, enabled, onLift } = props;
  const first = props.place.index === 0;
  const last = props.place.index === props.place.count - 1;
  useEffect(() => {
    const row = view.current;
    if (row === null) return;
    if (dragging) {
      row.animate(0.16, AnimationCurve.EaseOut, () => row.setTranslation(0, shift, 0));
    } else {
      row.setTranslation(0, shift, 0);
    }
  }, [shift, dragging]);
  const pan = useDragRecognizer(props.held, props.onPan);
  const latest = useRef({ enabled, onLift });
  useLayoutEffect(() => {
    latest.current = { enabled, onLift };
  });
  const gestureRecognizers = useMemo(() => {
    const hold = new LongPressGestureRecognizer();
    hold.minimumPressDuration = HOLD_SECONDS;
    // Lifts the row and then declines: a long press that began would keep the drag from beginning.
    hold.gestureRecognizerShouldBegin = () => {
      if (latest.current.enabled && view.current !== null) {
        latest.current.onLift(view.current, pan);
      }
      return false;
    };
    return IOS ? [hold, pan] : [hold];
  }, [pan]);
  return (
    <View
      ref={view}
      gestureRecognizers={gestureRecognizers}
      layout={{
        position: "absolute",
        top: props.top,
        left: 0,
        right: 0,
        height: props.height,
        overflow: "hidden",
      }}
      style={{
        opacity: props.lifted ? 0 : 1,
        background: theme.groupedCard,
        ...(first || last
          ? {
              cornerRadius: IOS ? 24 : 28,
              maskedCorners: [
                ...(first ? (["topLeft", "topRight"] as const) : []),
                ...(last ? (["bottomLeft", "bottomRight"] as const) : []),
              ],
            }
          : {}),
      }}
    >
      {props.children}
      {last ? null : (
        <View
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", left: 52, right: 0, bottom: 0, height: 1 }}
          style={{ background: theme.separator }}
        />
      )}
    </View>
  );
}

function ModelRow(props: {
  readonly place: Place;
  readonly height: number;
  readonly flagMissingReasoning: boolean;
  readonly canHide: boolean;
  readonly canStar: boolean;
  readonly canEdit: boolean;
  readonly canMove: boolean;
  readonly lifted: boolean;
  readonly onMove: (slug: string, to: number) => void;
  readonly onEdit: (slug: string) => void;
  readonly onHide: (row: ListedModel) => void;
  readonly onStar: (row: ListedModel) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const { place, height, canStar, canMove, lifted } = props;
  const { row, index, count } = place;
  const { model, hidden, group } = row;
  const favorite = group === "favorite";
  const details = [
    ...(model.name === model.slug ? [] : [model.slug]),
    ...describeModelCapabilities(model, props.flagMissingReasoning, m),
    ...(model.isCustom ? [m(msg({ context: "badge, user-added model" })`custom`)] : []),
  ].join(" · ");
  const disabled = model.isCustom ? !props.canEdit : !props.canHide;
  const move = (id: string) => {
    const target = rowMoves(place).find((entry) => entry.id === id);
    if (target) props.onMove(model.slug, target.to);
  };
  // A Nitro View reports no checked state, so the label says it.
  const label = [
    model.isCustom ? m(msg`Edit ${{ name: model.name }}`) : model.name,
    details,
    model.isCustom ? "" : hidden ? m(msg("Hidden from picker")) : m(msg("Shown in picker")),
  ]
    .filter(Boolean)
    .join(", ");
  const body = (
    <Pressable
      disabled={disabled || lifted}
      onPress={() => (model.isCustom ? props.onEdit(model.slug) : props.onHide(row))}
      accessibilityTitle={label}
      layout={{
        flex: 1,
        height,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingRight: 18,
      }}
    >
      <View layout={{ flex: 1, gap: 2 }}>
        <Text
          fontSize={size("body")}
          color={hidden ? theme.muted : theme.foreground}
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {model.name}
        </Text>
        {details === "" ? null : (
          <Text
            fontSize={size("footnote")}
            color={theme.muted}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {details}
          </Text>
        )}
      </View>
      <View
        layout={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
        style={{ opacity: disabled ? 0.45 : 1 }}
      >
        {model.isCustom ? (
          disabled ? null : (
            <Icon name="chevron.right" size={16} color={theme.chevron} />
          )
        ) : hidden ? null : (
          <Icon name="checkmark" size={17} color={theme.primaryText} />
        )}
      </View>
    </Pressable>
  );
  return (
    <View layout={{ height, flexDirection: "row", alignItems: "center" }}>
      <Pressable
        disabled={!canStar || lifted}
        onPress={() => props.onStar(row)}
        accessibilityTitle={
          favorite
            ? m(msg`Remove ${{ name: model.name }} from favorites`)
            : m(msg`Add ${{ name: model.name }} to favorites`)
        }
        layout={{ width: 52, height, alignItems: "center", justifyContent: "center" }}
        style={{ opacity: canStar ? 1 : 0.45 }}
      >
        <Icon
          name={favorite ? "star.fill" : "star"}
          size={18}
          color={favorite ? theme.warningForeground : theme.iconSubtle}
        />
      </Pressable>
      {canMove && IOS ? (
        // For VoiceOver's actions alone: without `hasActions` the row does not swipe.
        <SwipeActions
          actions={() =>
            rowMoves(place).map(({ id, title }) => ({
              id,
              title: m(title),
              accessibilityLabel: m(title),
              systemImage: "",
              tone: "secondary" as const,
            }))
          }
          hasActions={false}
          resetKey={`${model.slug}:${index}:${count}`}
          background={theme.groupedCard}
          onAction={move}
          layout={{ flex: 1, height }}
        >
          {body}
        </SwipeActions>
      ) : (
        body
      )}
      {canMove && !IOS ? (
        // TalkBack gets the moves as a menu beside the row, too narrow for a finger to hit.
        <View layout={{ width: 1, height }}>
          <MenuOverlay
            items={rowMoves(place).map(({ id, title }) => ({
              id,
              title: m(title),
              group: "",
              on: false,
            }))}
            accessibilityTitle={m(msg`Move ${{ name: model.name }}`)}
            onSelect={move}
          />
        </View>
      ) : null}
    </View>
  );
}
