import {
  KIN_LIST_SECTIONS,
  KIN_PLACE_DOCK,
  KIN_SECTION_SWITCHES,
  KIN_SECTIONS_PAGE,
  KIN_SWITCHABLE_SECTIONS,
  kinSectionHeldOffLine,
  kinSectionName,
  kinSectionNamed,
  kinSectionNameProblem,
  kinSectionNoun,
  kinSectionOn,
  kinSectionRenamed,
  kinDockRoom,
  kinListSectionDocked,
  kinPlaceDockDetail,
  kinPlaceDockLabel,
  kinPlaceDockSwitch,
  kinListCanBeSection,
  kinListSectionId,
  kinListSections,
  type KinDockPlace,
  type KinListSection,
  type KinSectionChange,
  type KinSwitchableSection,
} from "@t3tools/client-runtime/kin/kinShell";
import { kinFailureText, kinRetryText } from "@t3tools/client-runtime/kin/kinAnswers";
import { kinHeldFollowUps, kinHeldFollowUpsLine } from "@t3tools/client-runtime/kin/kinWatches";
import { KIN_SET_UP, kinSetUpChief } from "@t3tools/client-runtime/kin/kinSetUp";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { KIN_SET_UP_MESSAGE_PREFIX, type KinShell } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { Fragment, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListSection } from "../../../components/ui/ListSection";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { Notice } from "../../../components/ui/Notice";
import { RowPressable } from "../../../components/ui/RowPressable";
import { appAtomRegistry } from "../../../state/atom-registry";
import { kinClient } from "../state/kinClient";
import { deliverKinOutbox, kinOutbox } from "../state/kinOutboxDelivery";
import { useKinOpenChat } from "../state/useKinOpenChat";
import { kinListsOf, useKinLists } from "../state/useKinMoney";
import { useKinSectionCanSet, useKinSectionSet, useKinShell } from "../state/useKinShell";
import type { KinWorkTarget } from "../state/useKinWork";
import { KinWorkLoading, KinWorkTextField } from "./KinWorkPieces";
import { runKinCommand } from "@t3tools/client-runtime/kin/kinRunCommand";

/**
 * The shell as this screen holds it: the host's, or a save's answer until `kin.access.me` reads it
 * back, so a switch never flicks back. Null while the host hasn't said; undefined from an older host.
 */
function useHeldShell(target: KinWorkTarget) {
  const shell = useKinShell(target.environmentId);
  const set = useKinSectionSet(target);
  const [saved, setSaved] = useState<KinShell | null>(null);
  const held =
    shell === undefined
      ? undefined
      : shell === null || (saved !== null && saved.rev > shell.rev)
        ? saved
        : shell;
  return {
    held,
    /** Saves one change; the host's words on failure, null once saved. */
    change: async (from: KinShell, change: KinSectionChange): Promise<string | null> => {
      const outcome = await set(from, change);
      if (outcome.ok) {
        setSaved(outcome.value);
        // Held follow-ups are worked out at read time, so a switch changes which ones wait.
        if ("on" in change) appAtomRegistry.refresh(followUpsAtom(target));
        return null;
      }
      if (outcome.changed) setSaved(null);
      return outcome.problem;
    },
  };
}

type Held = ReturnType<typeof useHeldShell>;

const followUpsAtom = ({ environmentId, orgId }: KinWorkTarget) =>
  kinClient.followUps({ environmentId, input: { orgId } });

/** One section's switch, with its failure said above it, in place, until the next change. */
function KinSectionRow(props: {
  readonly id: KinSwitchableSection;
  readonly held: Held;
  readonly shell: KinShell;
  readonly titled: "name" | "sentence";
  readonly footer?: string;
}) {
  const words = KIN_SECTION_SWITCHES[props.id];
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const heldOff = kinSectionHeldOffLine(props.shell, props.id);
  const detail = kinSectionNamed(props.shell, heldOff ?? words.detail);
  const send = async (change: KinSectionChange) => {
    setBusy(true);
    setProblem(null);
    setProblem(await props.held.change(props.shell, change));
    setBusy(false);
  };
  const id = props.id;
  return (
    <>
      {problem === null ? null : (
        <Notice message={problem} tone="danger" onDismiss={() => setProblem(null)} />
      )}
      <ListSection {...(props.footer === undefined ? {} : { footer: props.footer })}>
        <ListToggleRow
          label={props.titled === "name" ? kinSectionName(props.shell, props.id) : words.title}
          description={detail}
          // Held off by another section: the line says which; nothing to send from here.
          disabled={busy || heldOff !== null}
          labelWholeWords
          value={kinSectionOn(props.shell, props.id)}
          onValueChange={(next) => void send({ id: props.id, on: next })}
        />
        {/* Its place in the phone's dock, on Sections only. */}
        {props.titled === "name" && (id === "money" || id === "clients") ? (
          <KinPlaceDockToggle id={id} shell={props.shell} busy={busy} onChange={send} />
        ) : null}
      </ListSection>
    </>
  );
}

/** The dock switch of Money, Clients or Docs: off while the section is, or while the dock is full. */
function KinPlaceDockToggle(props: {
  readonly id: KinDockPlace;
  readonly shell: KinShell;
  readonly busy: boolean;
  readonly onChange: (change: KinSectionChange) => void;
}) {
  const dock = kinPlaceDockSwitch(props.shell, props.id);
  return (
    <ListToggleRow
      label={kinPlaceDockLabel(props.shell, props.id)}
      description={dock.full ? KIN_PLACE_DOCK.full : kinPlaceDockDetail(props.shell, props.id)}
      disabled={props.busy || dock.disabled}
      labelWholeWords
      value={dock.docked}
      onValueChange={(next) => props.onChange({ id: props.id, dock: next })}
    />
  );
}

/** Docs is always on: on Sections it has only its place in the phone's dock. */
function KinDocsDockRow(props: { readonly held: Held; readonly shell: KinShell }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <>
      {problem === null ? null : (
        <Notice message={problem} tone="danger" onDismiss={() => setProblem(null)} />
      )}
      <ListSection title={kinSectionName(props.shell, "docs")}>
        <KinPlaceDockToggle
          id="docs"
          shell={props.shell}
          busy={busy}
          onChange={async (change) => {
            setBusy(true);
            setProblem(null);
            setProblem(await props.held.change(props.shell, change));
            setBusy(false);
          }}
        />
      </ListSection>
    </>
  );
}

/**
 * A section's switch alone on its own page (Settings › Deals), for the owner level only: what
 * turning it off does, and that nothing is deleted. While off,
 * a line says the settings below aren't used.
 */
export function KinSectionSwitch(props: KinWorkTarget & { readonly id: KinSwitchableSection }) {
  const words = KIN_SECTION_SWITCHES[props.id];
  const may = useKinSectionCanSet(props.environmentId);
  const held = useHeldShell(props);
  if (!may || held.held === undefined) return null;
  if (held.held === null) return <KinWorkLoading label={words.title} />;
  const shell = held.held;
  return (
    <>
      <KinSectionRow
        id={props.id}
        held={held}
        shell={shell}
        titled="sentence"
        footer={words.kept}
      />
      {kinSectionOn(shell, props.id) ? null : (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {kinSectionHeldOffLine(shell, props.id) ?? words.inactive}
        </Text>
      )}
    </>
  );
}

/** Clients' own name in one row; Rename opens the form, with the way back to Kin's. */
function KinSectionRename(props: { readonly held: Held; readonly shell: KinShell }) {
  const words = KIN_SECTIONS_PAGE.rename;
  const renamed = kinSectionRenamed(props.shell);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(renamed ? kinSectionName(props.shell, "clients") : "");
  const [noun, setNoun] = useState(renamed ? kinSectionNoun(props.shell, "clients") : "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const notReady = kinSectionNameProblem(name, noun);
  const save = async (plural: string, one: string) => {
    setBusy(true);
    setProblem(null);
    const failed = await props.held.change(props.shell, { id: "clients", name: plural, noun: one });
    setBusy(false);
    setProblem(failed);
  };
  if (!editing)
    return (
      <ListSection>
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={`${words.rename}: ${kinSectionName(props.shell, "clients")}`}
          onPress={() => setEditing(true)}
          className="bg-grouped-card"
        >
          <ListRowLayout
            label={words.nameRow}
            description={kinSectionName(props.shell, "clients")}
            accessory={
              <Text textRole="body" className="text-accent-foreground">
                {words.rename}
              </Text>
            }
          />
        </RowPressable>
      </ListSection>
    );
  return (
    <ListSection title={words.title} footer={words.detail}>
      <View className="gap-3 p-3">
        {problem === null ? null : <Notice message={problem} tone="danger" />}
        <KinWorkTextField
          label={words.name}
          value={name}
          placeholder={words.namePlaceholder}
          maxLength={40}
          disabled={busy}
          autoFocus
          onChangeText={setName}
        />
        <KinWorkTextField
          label={words.noun}
          value={noun}
          placeholder={words.nounPlaceholder}
          maxLength={40}
          disabled={busy}
          onChangeText={setNoun}
        />
        {notReady === null || name.trim() === "" ? null : (
          <Text textRole="footnote" className="text-foreground-muted">
            {notReady}
          </Text>
        )}
        <View className="flex-row flex-wrap gap-2">
          <Button
            label={words.save}
            size="compact"
            loading={busy}
            disabled={busy || name.trim() === "" || notReady !== null}
            onPress={() => save(name, noun)}
          />
          {renamed ? (
            <Button
              label={words.backToKins}
              size="compact"
              tone="outline"
              disabled={busy}
              onPress={() => save("", "")}
            />
          ) : null}
          <Button
            label={words.cancel}
            size="compact"
            tone="outline"
            disabled={busy}
            onPress={() => setEditing(false)}
          />
        </View>
      </View>
    </ListSection>
  );
}

/** Settings › Sections on the phone: each section the company can switch, and Clients' name. */
export function KinSectionsSettings(props: KinWorkTarget) {
  const may = useKinSectionCanSet(props.environmentId);
  const held = useHeldShell(props);
  // A failed read says nothing extra; the switches still work.
  const waiting = kinHeldFollowUps(
    Option.getOrNull(AsyncResult.value(useAtomValue(followUpsAtom(props))))?.followUps ?? [],
  );
  // The host sets sections for the owner level only; anyone else reaching the address sees none.
  if (!may) return null;
  if (held.held === undefined)
    return (
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {KIN_SECTIONS_PAGE.olderHost}
      </Text>
    );
  if (held.held === null) return <KinWorkLoading label={KIN_SECTIONS_PAGE.title} />;
  const shell = held.held;
  return (
    <>
      <Text textRole="footnote" className="px-2 text-foreground-muted">
        {KIN_SECTIONS_PAGE.intro}
      </Text>
      <KinSetUpRow {...props} />
      {KIN_SWITCHABLE_SECTIONS.map((id) => {
        const line = kinSectionOn(shell, id) ? null : kinHeldFollowUpsLine(waiting[id]);
        return (
          <Fragment key={id}>
            <KinSectionRow
              id={id}
              held={held}
              shell={shell}
              titled="name"
              {...(line === null ? {} : { footer: line })}
            />
            {/* With Clients; a fresh form per saved name, so "Use Kin's name" empties the fields. */}
            {id === "clients" ? (
              <KinSectionRename
                key={`${kinSectionName(shell, "clients")}/${kinSectionNoun(shell, "clients")}`}
                held={held}
                shell={shell}
              />
            ) : null}
          </Fragment>
        );
      })}
      <KinDocsDockRow held={held} shell={shell} />
      <KinListSectionsSettings {...props} held={held} shell={shell} />
    </>
  );
}

/**
 * "Set up for my kind of company…": sends the owner's own ask to their Chief of staff and opens
 * that chat. Nothing changes here; the Chief of staff proposes each change on its own card.
 */
function KinSetUpRow(props: KinWorkTarget) {
  const { environmentId, orgId } = props;
  const leads = useAtomValue(kinClient.leads({ environmentId, input: { orgId } }));
  const openChat = useKinOpenChat();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const chief = AsyncResult.isSuccess(leads) ? kinSetUpChief(leads.value.leads) : undefined;
  const ask = async () => {
    if (chief === undefined || chief === null) return;
    setBusy(true);
    setProblem(null);
    const chat = await runKinCommand(appAtomRegistry, kinClient.chatWithAgent, {
      environmentId,
      input: { orgId, agentId: chief.agentId },
    });
    const queued =
      chat._tag === "Success"
        ? await kinOutbox.enqueue({
            environmentId,
            chatId: chat.value.chatId,
            body: KIN_SET_UP.ask,
            idPrefix: KIN_SET_UP_MESSAGE_PREFIX,
          })
        : null;
    setBusy(false);
    if (chat._tag !== "Success") {
      setProblem(kinFailureText(squashAtomCommandFailure(chat), KIN_SET_UP.failed));
      return;
    }
    if (queued?._tag !== "queued") {
      setProblem(kinRetryText(KIN_SET_UP.failed));
      return;
    }
    void deliverKinOutbox();
    openChat(environmentId, orgId, chat.value.chatId);
  };
  return (
    <>
      {problem === null ? null : (
        <Notice message={problem} tone="danger" onDismiss={() => setProblem(null)} />
      )}
      <ListSection
        title={KIN_SET_UP.title}
        footer={chief === null ? KIN_SET_UP.noChief : KIN_SET_UP.detail}
      >
        <ListActionRow
          label={KIN_SET_UP.action}
          loading={busy}
          disabled={chief === undefined || chief === null}
          onPress={() => void ask()}
        />
      </ListSection>
    </>
  );
}

/**
 * The company's own lists shown as sections: each one's switch, its place in the phone's dock while
 * there is room, and the way out of the sidebar; then the lists that can be shown as one.
 */
function KinListSectionsSettings(
  props: KinWorkTarget & { readonly held: Held; readonly shell: KinShell },
) {
  const lists = useKinLists(props, { enabled: true });
  const defs = kinListsOf(lists);
  const sections = kinListSections(props.shell);
  const shown = new Set(sections.map((section) => section.list));
  const offered = defs.filter((def) => kinListCanBeSection(def) && !shown.has(def.list));
  const name = (list: string) => defs.find((def) => def.list === list)?.name ?? list;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const send = async (change: KinSectionChange) => {
    setBusy(true);
    setProblem(null);
    setProblem(await props.held.change(props.shell, change));
    setBusy(false);
  };
  return (
    <>
      {problem === null ? null : (
        <Notice message={problem} tone="danger" onDismiss={() => setProblem(null)} />
      )}
      {sections.map((section, index) => (
        <KinListSectionRows
          key={section.id}
          section={section}
          name={name(section.list)}
          shell={props.shell}
          busy={busy}
          {...(index === 0 ? { title: KIN_LIST_SECTIONS.title } : {})}
          onChange={(change) => void send(change)}
        />
      ))}
      {/* Nothing to choose from: the part stays away, as before lists could be sections. */}
      {offered.length === 0 ? null : (
        <ListSection title={KIN_LIST_SECTIONS.add}>
          {offered.map((def) => (
            <ListActionRow
              key={def.list}
              label={def.name}
              accessibilityLabel={`${KIN_LIST_SECTIONS.add}: ${def.name}`}
              disabled={busy}
              onPress={() => void send({ id: kinListSectionId(def.list), on: true })}
            />
          ))}
        </ListSection>
      )}
    </>
  );
}

function KinListSectionRows(props: {
  readonly section: KinListSection;
  readonly name: string;
  readonly shell: KinShell;
  readonly busy: boolean;
  readonly title?: string;
  readonly onChange: (change: KinSectionChange) => void;
}) {
  const { section } = props;
  // A docked section may always leave the dock; a new one needs a place Money or Clients left.
  // One marked for the dock that doesn't fit reads as off, and nothing is saved until it is touched.
  const docked = kinListSectionDocked(props.shell, section.id);
  const dockFull = kinDockRoom(props.shell).full && !docked;
  return (
    <ListSection
      {...(props.title === undefined ? {} : { title: props.title })}
      footer={KIN_LIST_SECTIONS.removeDetail}
    >
      <ListToggleRow
        label={props.name}
        disabled={props.busy}
        value={section.on}
        onValueChange={(on) => props.onChange({ id: section.id, on })}
      />
      <ListToggleRow
        label={KIN_LIST_SECTIONS.dock}
        {...(dockFull ? { description: KIN_LIST_SECTIONS.dockFull } : {})}
        disabled={props.busy || dockFull}
        value={docked}
        onValueChange={(dock) => props.onChange({ id: section.id, dock })}
      />
      <ListActionRow
        label={KIN_LIST_SECTIONS.removeOnPhone}
        tone="danger"
        disabled={props.busy}
        onPress={() => props.onChange({ id: section.id, remove: true })}
      />
    </ListSection>
  );
}
