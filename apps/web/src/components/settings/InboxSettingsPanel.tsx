import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArrowRightIcon,
  CornerDownRightIcon,
  GripVerticalIcon,
  InboxIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useClientSettings } from "~/hooks/useSettings";
import { cn, randomUUID } from "~/lib/utils";
import { hasDesktopNotifications } from "~/threadNotifications";
import type { InboxGroup, InboxRule } from "../inbox/inbox";
import { canSaveInboxPreviews } from "../inbox/inboxPreviewStorage";
import { useInboxSettings } from "../inbox/useInbox";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { InboxConditions } from "./InboxConditions";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function SortableRows<Item extends { id: string }>({
  items,
  onChange,
  children,
}: {
  items: readonly Item[];
  onChange: (reorder: (current: readonly Item[]) => readonly Item[]) => void;
  children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const ids = items.map((item) => item.id);
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragEnd={({ active, over }) => {
        if (!over || over.id === active.id) return;
        onChange((current) => {
          const from = current.findIndex((item) => item.id === active.id);
          const to = current.findIndex((item) => item.id === over.id);
          return from < 0 || to < 0 ? current : arrayMove([...current], from, to);
        });
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ol className="divide-y divide-border/50">{children}</ol>
      </SortableContext>
    </DndContext>
  );
}

function SortableRow({
  id,
  label,
  className,
  children,
}: {
  id: string;
  label: string;
  className: string;
  children: ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        className,
        "py-2",
        isDragging && "relative z-10 rounded-lg bg-background shadow-md",
      )}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={label}
        className="flex size-6 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
      >
        <GripVerticalIcon className="size-3.5" />
      </button>
      {children}
    </li>
  );
}

function GroupName({
  group,
  groups,
  onSave,
}: {
  group?: InboxGroup;
  groups: readonly InboxGroup[];
  onSave: (name: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const name = draft.trim();
  const duplicate = groups.some(
    (other) => other.id !== group?.id && other.name.toLowerCase() === name.toLowerCase(),
  );
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(group?.name ?? "");
        setOpen(next);
      }}
    >
      {group ? (
        <PopoverTrigger
          render={
            <InlineButton
              className="min-w-0 shrink"
              aria-label={gt`Rename ${{ name: group.name }}`}
            />
          }
        >
          <span className="truncate">{group.name}</span>
        </PopoverTrigger>
      ) : (
        <PopoverTrigger render={<Button variant="outline" size="compact" />}>
          <PlusIcon />
          <T>New group</T>
        </PopoverTrigger>
      )}
      <PopoverPopup align={group ? "start" : "end"} width="sm">
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (name && !duplicate) {
              onSave(name);
              setOpen(false);
            }
          }}
        >
          <PopoverTitle>
            <T>Group name</T>
          </PopoverTitle>
          <div className="flex items-center gap-2">
            <Input
              autoFocus
              aria-label={gt`Group name`}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button type="submit" size="sm" disabled={!name || duplicate}>
              <T>Save</T>
            </Button>
          </div>
          {duplicate && (
            <p className="text-xs text-destructive-foreground">
              <T>That name is already in use.</T>
            </p>
          )}
        </form>
      </PopoverPopup>
    </Popover>
  );
}

function Destination({
  groups,
  value,
  onChange,
}: {
  groups: readonly InboxGroup[];
  value: string;
  onChange: (groupId: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="col-start-3 row-start-2 flex min-w-0 items-center gap-1.5 @min-[30rem]:col-start-4 @min-[30rem]:row-start-1">
      <ArrowRightIcon className="size-4 shrink-0 text-muted-foreground" />
      <Select
        value={value}
        onValueChange={(id) => {
          if (id) onChange(id);
        }}
      >
        <SelectTrigger size="compact" aria-label={gt`Destination group`} className="min-w-0">
          <InboxIcon />
          <SelectValue>{groups.find((group) => group.id === value)?.name}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {groups.map((group) => (
            <SelectItem key={group.id} value={group.id}>
              <span className="truncate">{group.name}</span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

const GROUP_ROW =
  "grid grid-cols-[1.5rem_minmax(0,1fr)_3.5rem_3.5rem_1.75rem] items-center gap-1 px-2 @min-[30rem]:grid-cols-[1.5rem_minmax(0,1fr)_4.5rem_4.5rem_1.75rem] @min-[30rem]:gap-2";
const RULE_ROW =
  "grid grid-cols-[1.5rem_1.5rem_minmax(0,1fr)_1.75rem] items-center gap-1.5 px-2 text-xs @min-[30rem]:grid-cols-[1.5rem_1.5rem_minmax(0,1fr)_12rem_1.75rem] [&>button]:row-span-2 @min-[30rem]:[&>button]:row-span-1";

function RuleMarker({
  first,
  last,
  children,
}: {
  first?: boolean;
  last?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "relative col-start-2 row-span-2 row-start-1 flex items-center justify-center self-stretch @min-[30rem]:row-span-1",
        !first &&
          "before:absolute before:-top-2.5 before:bottom-[calc(50%+0.75rem)] before:w-px before:bg-border/70",
        !last &&
          "after:absolute after:top-[calc(50%+0.75rem)] after:-bottom-2.5 after:w-px after:bg-border/70",
      )}
    >
      <span className="flex size-6 items-center justify-center rounded-full border border-border/70 font-medium tabular-nums text-muted-foreground">
        {children}
      </span>
    </span>
  );
}

export function InboxSettingsPanel() {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const { settings, updateSettings, counts, loading, hasMore, available, partial, error } =
    useInboxSettings();
  const { groups, rules, fallbackGroupId } = settings;
  const mode = useClientSettings((current) => current.notificationMode);
  const notificationsEnabled = hasDesktopNotifications(mode);
  const previewStorageAvailable = canSaveInboxPreviews();
  const canSavePreviews = settings.backgroundSync && previewStorageAvailable;
  const unavailable = !available || (error !== null && !partial);
  const countNotice = unavailable
    ? gt`Group counts are unavailable.`
    : partial || hasMore
      ? gt`Counts include only the inbox items loaded so far.`
      : loading
        ? gt`Loading group counts…`
        : null;
  const changeGroup = (id: string, patch: Partial<InboxGroup>) =>
    updateSettings((current) => ({
      ...current,
      groups: current.groups.map((group) => (group.id === id ? { ...group, ...patch } : group)),
    }));
  const changeRule = (id: string, patch: Partial<InboxRule>) =>
    updateSettings((current) => {
      if (
        patch.groupId !== undefined &&
        !current.groups.some((group) => group.id === patch.groupId)
      )
        return current;
      return {
        ...current,
        rules: current.rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
      };
    });
  const removeGroup = async (group: InboxGroup) => {
    const remaining = groups.filter((other) => other.id !== group.id);
    const destination = remaining.find((other) => other.id === fallbackGroupId) ?? remaining[0];
    if (!destination) return;
    const confirmed = await requestConfirmDialog(
      gt`Delete ${{ group: group.name }}? Its rules and items will move to ${{ destination: destination.name }}.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    updateSettings((current) => {
      const nextGroups = current.groups.filter((other) => other.id !== group.id);
      if (
        nextGroups.length === current.groups.length ||
        !nextGroups.some((other) => other.id === destination.id)
      )
        return current;
      return {
        ...current,
        groups: nextGroups,
        fallbackGroupId:
          current.fallbackGroupId === group.id ? destination.id : current.fallbackGroupId,
        rules: current.rules.map((rule) =>
          rule.groupId === group.id ? { ...rule, groupId: destination.id } : rule,
        ),
      };
    });
  };
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...searchable("inbox-groups")}
        variant="plain"
        description={gt`Notify sends system alerts. Count includes the group in the inbox total.`}
        headerAction={
          <GroupName
            groups={groups}
            onSave={(name) =>
              updateSettings((current) => ({
                ...current,
                groups: [...current.groups, { id: randomUUID(), name, notify: true, count: true }],
              }))
            }
          />
        }
      >
        <div className="@container flex flex-col gap-3">
          {(!notificationsEnabled ||
            typeof Notification === "undefined" ||
            Notification.permission !== "granted") && (
            <Alert variant="warning" size="compact" controlAlignment="first-line">
              <TriangleAlertIcon />
              <AlertTitle>
                <T>System notifications are off</T>
              </AlertTitle>
              <AlertDescription>
                <span>
                  <T>
                    Enable{" "}
                    <Link className="font-medium underline" to="/settings/notifications">
                      notifications
                    </Link>{" "}
                    and allow them on this device.
                  </T>
                </span>
              </AlertDescription>
            </Alert>
          )}
          {(countNotice || error) && (
            <div role="status" className="flex flex-col gap-1 px-3 text-xs text-muted-foreground">
              {countNotice && <span>{countNotice}</span>}
              {error && <span className="wrap-anywhere">{error}</span>}
            </div>
          )}
          <SettingsGroup>
            <div
              className={cn(
                GROUP_ROW,
                "py-2 text-center text-xs font-medium text-muted-foreground",
              )}
            >
              <span className="col-start-2 text-start">
                <T>Name</T>
              </span>
              <span className="wrap-anywhere">
                <T>Notify</T>
              </span>
              <span className="wrap-anywhere">
                <T>Count</T>
              </span>
            </div>
            <SortableRows
              items={groups}
              onChange={(reorder) =>
                updateSettings((current) => ({ ...current, groups: reorder(current.groups) }))
              }
            >
              {groups.map((group) => (
                <SortableRow
                  key={group.id}
                  id={group.id}
                  label={gt`Reorder ${{ name: group.name }}`}
                  className={GROUP_ROW}
                >
                  <div className="flex min-w-0 items-center gap-2 text-sm">
                    <GroupName
                      group={group}
                      groups={groups}
                      onSave={(name) => changeGroup(group.id, { name })}
                    />
                    {!unavailable && (countNotice === null || (counts.get(group.id) ?? 0) > 0) && (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {counts.get(group.id)}
                      </span>
                    )}
                  </div>
                  <div className="flex justify-center">
                    <Switch
                      size="sm"
                      checked={group.notify}
                      aria-label={gt`Notify for ${{ name: group.name }}`}
                      onCheckedChange={(notify) => changeGroup(group.id, { notify })}
                    />
                  </div>
                  <div className="flex justify-center">
                    <Switch
                      size="sm"
                      checked={group.count}
                      aria-label={gt`Count ${{ name: group.name }}`}
                      onCheckedChange={(count) => changeGroup(group.id, { count })}
                    />
                  </div>
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    disabled={groups.length === 1}
                    onClick={() => void removeGroup(group)}
                    aria-label={gt`Delete ${{ name: group.name }}`}
                  >
                    <Trash2Icon />
                  </Button>
                </SortableRow>
              ))}
            </SortableRows>
          </SettingsGroup>
        </div>
      </SettingsSection>
      <SettingsSection
        {...searchable("inbox-rules")}
        description={gt`The first rule whose conditions all match wins. Rules without conditions are skipped.`}
      >
        <div className="@container divide-y divide-border/50">
          {rules.length > 0 && (
            <SortableRows
              items={rules}
              onChange={(reorder) =>
                updateSettings((current) => ({ ...current, rules: reorder(current.rules) }))
              }
            >
              {rules.map((rule, index) => (
                <SortableRow
                  key={rule.id}
                  id={rule.id}
                  label={gt`Reorder rule ${{ number: index + 1 }}`}
                  className={RULE_ROW}
                >
                  <RuleMarker first={index === 0}>{index + 1}</RuleMarker>
                  <InboxConditions
                    conditions={rule.conditions}
                    onChange={(conditions) => changeRule(rule.id, { conditions })}
                  />
                  <Destination
                    groups={groups}
                    value={rule.groupId}
                    onChange={(groupId) => changeRule(rule.id, { groupId })}
                  />
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt`Delete rule ${{ number: index + 1 }}`}
                    onClick={() =>
                      updateSettings((current) => ({
                        ...current,
                        rules: current.rules.filter((other) => other.id !== rule.id),
                      }))
                    }
                  >
                    <Trash2Icon />
                  </Button>
                </SortableRow>
              ))}
            </SortableRows>
          )}
          <div className="flex py-2 ps-9.5">
            <InlineButton
              tone="muted"
              onClick={() =>
                updateSettings((current) => ({
                  ...current,
                  rules: [
                    ...current.rules,
                    { id: randomUUID(), groupId: current.fallbackGroupId, conditions: [] },
                  ],
                }))
              }
            >
              <RuleMarker first={rules.length === 0}>
                <PlusIcon className="size-3" />
              </RuleMarker>
              <span className="ps-1 text-xs">
                <T>Add rule</T>
              </span>
            </InlineButton>
          </div>
          <div className={cn(RULE_ROW, "py-2")}>
            <RuleMarker last>
              <CornerDownRightIcon className="size-3" />
            </RuleMarker>
            <span className="col-start-3 font-medium">
              <T>All other items</T>
            </span>
            <Destination
              groups={groups}
              value={fallbackGroupId}
              onChange={(id) =>
                updateSettings((current) =>
                  current.groups.some((group) => group.id === id)
                    ? { ...current, fallbackGroupId: id }
                    : current,
                )
              }
            />
          </div>
        </div>
      </SettingsSection>
      <SettingsSection
        title={gt`Extra items`}
        description={gt`Include your own work alongside GitHub notifications.`}
      >
        <SettingsRow
          {...searchable("inbox-own-pull-requests")}
          description={gt`Include your open pull requests from any GitHub repository.`}
          control={
            <Switch
              checked={settings.ownPullRequests}
              aria-label={searchable("inbox-own-pull-requests").title}
              onCheckedChange={(ownPullRequests) =>
                updateSettings((current) => ({ ...current, ownPullRequests }))
              }
            />
          }
        />
        <SettingsRow
          {...searchable("inbox-own-issues")}
          description={gt`Include your open issues from any GitHub repository.`}
          control={
            <Switch
              checked={settings.ownIssues}
              aria-label={searchable("inbox-own-issues").title}
              onCheckedChange={(ownIssues) =>
                updateSettings((current) => ({ ...current, ownIssues }))
              }
            />
          }
        />
      </SettingsSection>
      <SettingsSection title={gt`Background activity`} hideTitle>
        <SettingsRow
          {...searchable("inbox-background-sync")}
          description={gt`Keep counts and alerts up to date outside the inbox. Turn this off to clear saved items.`}
          control={
            <Switch
              checked={settings.backgroundSync}
              aria-label={searchable("inbox-background-sync").title}
              onCheckedChange={(backgroundSync) =>
                updateSettings((current) => ({ ...current, backgroundSync }))
              }
            />
          }
        />
        <SettingsRow
          {...searchable("inbox-save-previews")}
          description={
            previewStorageAvailable
              ? gt`Keep encrypted copies of discussions and diffs on this device for offline reading after restart.`
              : gt`To save previews, use HTTPS or localhost and allow site storage.`
          }
          control={
            <Switch
              checked={canSavePreviews && settings.savePreviews === true}
              disabled={!canSavePreviews}
              aria-label={searchable("inbox-save-previews").title}
              onCheckedChange={(savePreviews) =>
                updateSettings((current) => ({ ...current, savePreviews }))
              }
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
