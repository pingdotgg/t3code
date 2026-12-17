import { placeInGroups, rowMoves, type RowPlace } from "@t3tools/client-runtime/grouped-row-drag";
import {
  describeModelCapabilities,
  type ListedModel,
  type listProviderModels,
} from "@t3tools/client-runtime/provider-models";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import {
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  type ListReorderEvent,
  Text,
  View,
} from "nitro-ui-renderer";
import { createContext, type ReactNode, use, useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { Note } from "./controls.tsx";

type Place = RowPlace<ListedModel>;

const IOS = Platform.OS === "ios";
const CARD_RADIUS = IOS ? 24 : 28;

type Rows = { header: ReactNode; title: string; empty: string; model: Place };

const sameText = (left: { readonly data: string }, right: { readonly data: string }) =>
  left.data === right.data;

const createRows = () =>
  new ListDataSource<Rows>({
    isContentEqualByType: {
      header: (left, right) => left.data === right.data,
      title: sameText,
      empty: sameText,
      model: ({ data: left }, { data: right }) =>
        left.row.model === right.row.model &&
        left.row.group === right.row.group &&
        left.row.hidden === right.row.hidden &&
        left.row.saved === right.row.saved &&
        left.index === right.index &&
        left.count === right.count,
    },
  });

interface ModelListProps {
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
}

const ModelListContext = createContext<ModelListProps | null>(null);

const renderers: ListRenderers<Rows> = {
  header: ({ item }) => <View>{item.data}</View>,
  title: ({ item }) => <GroupTitle>{item.data}</GroupTitle>,
  empty: ({ item }) => <Note>{item.data}</Note>,
  model: ({ item }) => <ModelRow place={item.data} />,
};

/** apps/mobile's ProviderModelList: a tap shows or hides a model, and holding it drags it within its group. */
export function ProviderModelList(props: ModelListProps) {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  const { listing, canHide, header, empty } = props;
  const { shown, filtering, favoriteCount } = listing;
  const [rows] = useState(createRows);
  const canReorder = canHide && !filtering;
  const side = IOS ? rem(1.25) : 16;
  const rowHeight = useRowHeight();

  const titles = {
    favorite: m(msg("Favorites")),
    visible: favoriteCount > 0 ? m(msg({ context: "group of all visible models" })`All`) : null,
    hidden: m(msg("Hidden from picker")),
  };
  // The native List owns its rows outside React, so each render hands it the current ones.
  useEffect(() => {
    rows.replaceData([
      ...(header === null ? [] : [{ type: "header" as const, key: "header", data: header }]),
      ...(shown.length > 0 ? [] : [{ type: "empty" as const, key: "empty", data: empty }]),
      ...placeInGroups(shown).flatMap((place): ListItem<Rows>[] => {
        const { model, group, hidden } = place.row;
        const title = place.index === 0 ? titles[group] : null;
        return [
          ...(title === null ? [] : [{ type: "title" as const, key: group, data: title }]),
          {
            type: "model",
            key: model.slug,
            data: place,
            height: rowHeight,
            reorderGroup: group,
            reorderable: !hidden,
          },
        ];
      }),
    ]);
  });

  const reorder = ({ item, from, to }: ListReorderEvent<Rows>) => {
    if (item.type !== "model") return;
    props.onMove(item.data.row.model.slug, item.data.index + to - from);
  };

  return (
    <ModelListContext value={props}>
      <KeyboardInset layout={{ flex: 1 }}>
        <List<Rows>
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={rowHeight}
          reorderCornerRadius={CARD_RADIUS}
          contentPadding={{
            top: IOS ? rem(1) : 16,
            bottom: 24,
            left: insets.left + side,
            right: insets.right + side,
          }}
          layout={{ flex: 1 }}
          style={{ background: IOS ? theme.sheetSolid : theme.screen }}
          {...(canReorder ? { onReorder: reorder } : {})}
        />
        {/* KeyboardInset rides its last child on the keyboard; an empty one leaves only the inset. */}
        <View layout={{ height: 0 }} />
      </KeyboardInset>
    </ModelListContext>
  );
}

function GroupTitle(props: { readonly children: string }) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <Text
      fontSize={size("footnote")}
      fontWeight="medium"
      color={theme.muted}
      layout={{ paddingLeft: 12, paddingTop: 16, paddingBottom: 8 }}
    >
      {props.children}
    </Text>
  );
}

function useRowHeight(): number {
  const size = useTextRoles();
  return Math.max(60, Math.ceil((size("body") + size("footnote")) * 1.4) + 20);
}

function ModelRow({ place }: { readonly place: Place }) {
  const props = use(ModelListContext);
  return props === null ? null : <ModelRowContent {...props} place={place} />;
}

function ModelRowContent(props: ModelListProps & { readonly place: Place }) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const height = useRowHeight();
  const { place, canStar, canHide, listing } = props;
  const { row, index, count } = place;
  const { model, hidden, group } = row;
  const canMove = canHide && !listing.filtering && !hidden && count > 1;
  const favorite = group === "favorite";
  const details = [
    ...(model.name.toLowerCase() === model.slug.toLowerCase() ? [] : [model.slug]),
    ...describeModelCapabilities(model, listing.flagMissingReasoning, m),
    ...(row.saved ? [m(msg({ context: "badge, user-added model" })`custom`)] : []),
  ].join(" · ");
  const disabled = model.isCustom ? !props.canEdit : !canHide;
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
      disabled={disabled}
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
  const first = index === 0;
  const last = index === count - 1;
  return (
    <View
      layout={{ height, flexDirection: "row", alignItems: "center", overflow: "hidden" }}
      style={{
        background: theme.groupedCard,
        ...(first || last
          ? {
              cornerRadius: CARD_RADIUS,
              maskedCorners: [
                ...(first ? (["topLeft", "topRight"] as const) : []),
                ...(last ? (["bottomLeft", "bottomRight"] as const) : []),
              ],
            }
          : {}),
      }}
    >
      <Pressable
        disabled={!canStar}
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
      {row.saved && !model.isCustom ? (
        <Pressable
          disabled={!props.canEdit}
          onPress={() => props.onEdit(model.slug)}
          accessibilityTitle={m(msg`Edit ${{ name: model.name }}`)}
          layout={{ width: 48, height, alignItems: "center", justifyContent: "center" }}
          style={{ opacity: props.canEdit ? 1 : 0.45 }}
        >
          <Icon name="square.and.pencil" size={17} color={theme.iconSubtle} />
        </Pressable>
      ) : null}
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
