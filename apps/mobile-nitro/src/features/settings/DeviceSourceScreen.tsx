import {
  deviceSourceFields,
  type DeviceSourceForm,
  deviceSourceForm,
  deviceSourceState,
  type DeviceSourceTest,
  type DeviceTokenDraft,
  newDeviceSource,
  planDeviceSourceRemoval,
  planDeviceSourceSave,
  sshHostFromForm,
  testDeviceSource,
} from "@t3tools/client-runtime/device-sources";
import { matrixStateLabel } from "@t3tools/client-runtime/environment-matrix";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { SecretRequestSource } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DeviceEasAccount, DeviceHostConfig } from "@t3tools/contracts/device";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { deviceEnvironment } from "../../state/device.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { confirm, dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../home/ThreadListRow.tsx";
import { ActionRow, FieldRow, Note, SettingsPage, StatusRow, ValueRow } from "./controls.tsx";
import { showReason } from "./ProblemRow.tsx";
import { answerOf, useDeviceSources } from "./useDeviceSources.ts";

type Devices = ReturnType<typeof useDeviceSources>;
type Row = Devices["rows"][number];
type Tests = ReadonlyMap<EnvironmentId, DeviceSourceTest>;

interface Editing {
  readonly original: DeviceHostConfig;
  /** The environments it differs from the others on, as the page opened. */
  readonly only: ReadonlySet<EnvironmentId> | undefined;
  readonly initialForm: DeviceSourceForm;
  readonly form: DeviceSourceForm;
}

const FROM_THREAD_PROJECT = "thread-project";
// A page that Back closed before "Keep editing" was chosen opens again with what it held.
const held = new Map<string, Editing>();

function SourcePage(props: {
  readonly title: string;
  readonly confirm?: ComponentProps<typeof NavigationBar>["confirm"];
  readonly children: ReactNode;
}) {
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: props.title }}
        {...(props.confirm === undefined ? {} : { confirm: props.confirm })}
      />
      <SettingsPage lazy>{props.children}</SettingsPage>
    </View>
  );
}

export function DeviceSourceScreen() {
  const m = useMessages();
  const params = useRoute().params as SettingsRoutes["DeviceSource"];
  const { kind, hostId, environmentId, isNew = false } = params;
  const devices = useDeviceSources();
  const row = devices.rows.find(
    (candidate) =>
      candidate.kind === kind &&
      (kind === "local" || candidate.hostIds.has(hostId)) &&
      (environmentId === undefined || candidate.holders.has(environmentId)),
  );
  const [fresh] = useState<DeviceHostConfig | null>(() =>
    kind === "local" || !isNew ? null : newDeviceSource(kind, hostId, m),
  );
  const host = row?.host ?? fresh;
  // Kept once read, so a source removed elsewhere doesn't take what was typed with it.
  const [opened, setOpened] = useState<Pick<Editing, "original" | "only"> | null>(null);
  if (opened === null && host !== null) setOpened({ original: host, only: row?.only });

  if (kind === "local" || opened === null) {
    return (
      <SourcePage title={row?.title ?? m(msg("Device source"))}>
        {row ? (
          <GroupedSection key="states" {...statesHeading(devices, m)} separated>
            {stateRows(devices, row, new Map(), m)}
          </GroupedSection>
        ) : (
          <Note key="gone">{m(msg("This device host no longer exists."))}</Note>
        )}
      </SourcePage>
    );
  }
  return <SourceEditor devices={devices} row={row} opened={opened} isNew={isNew} />;
}

type Resolve = ReturnType<typeof useMessages>;

const statesHeading = (devices: Devices, m: Resolve) => ({
  title: devices.members.length > 1 ? m(msg("Environments")) : m(msg("Status")),
  ...(devices.members.some(({ settings }) => settings?.enableDeviceSupport)
    ? {}
    : { footer: m(msg("Turn on Use devices to open its devices.")) }),
});

/** How the source stands on each environment, or what trying the form just found there. */
function stateRows(devices: Devices, row: Row | undefined, tests: Tests, m: Resolve) {
  const several = devices.members.length > 1;
  return devices.members.map(({ environmentId, label, machine }) => {
    const environment = row?.environments.find(
      (candidate) => candidate.environmentId === environmentId,
    );
    const test = tests.get(environmentId);
    const status = environment?.status;
    const reason = test?.status === "failed" ? test.reason : status?.detail;
    const failed = test ? test.status === "failed" : status?.tone === "error";
    const text =
      test?.status === "pending"
        ? m(msg("Checking…"))
        : test?.status === "passed"
          ? test.text
          : test?.status === "failed"
            ? m(msg("Failed"))
            : environment
              ? m(matrixStateLabel(deviceSourceState(environment)))
              : row?.holders.has(environmentId)
                ? m(msg("Off"))
                : m(msg("Not added"));
    const { retry } = status ?? {};
    const again =
      test === undefined && retry
        ? () =>
            void devices.onEach(m(msg("Could not try again")), [
              {
                environmentId,
                ask: () =>
                  answerOf(deviceEnvironment.list, {
                    environmentId,
                    input: retry.hostId === undefined ? {} : { retryHostId: retry.hostId },
                  }),
              },
            ])
        : undefined;
    return (
      <StatusRow
        key={environmentId}
        title={several ? label : text}
        {...(several ? { value: text } : {})}
        {...(several && machine ? { icon: ENVIRONMENT_MACHINE_SYMBOLS[machine] } : {})}
        {...(reason ? { line: reason } : {})}
        {...(failed ? { lineTone: "danger" as const } : {})}
        {...(reason ? { onPress: () => void showReason(label, reason, again) } : {})}
      />
    );
  });
}

function TokenRows(props: {
  readonly label: string;
  readonly token: DeviceTokenDraft;
  /** Whether the environment holds a value, which it doesn't send. */
  readonly storedValue: boolean;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly saving: boolean;
  readonly onChange: (token: DeviceTokenDraft) => void;
}) {
  const m = useMessages();
  const { label, token, sources, saving } = props;
  const { sourceId, text } = token.secret;
  const source = sources.find((candidate) => candidate.id === sourceId);
  const typed = m(msg({ context: "secret source: a value typed in directly" })`Value`);
  const stored = props.storedValue && token.stored && sourceId === null;
  return (
    <>
      {sources.length === 0 ? null : (
        <ValueRow
          label={m(msg({ context: "where a secret value comes from" })`Source`)}
          value={source?.label ?? typed}
          chevron="down"
          disabled={saving}
          menu={
            <MenuOverlay
              accessibilityTitle={m(msg({ context: "where a secret value comes from" })`Source`)}
              items={[
                { id: "", title: typed, group: "source", on: sourceId === null },
                ...sources.map((candidate) => ({
                  id: candidate.id as string,
                  title: candidate.label,
                  group: "source",
                  on: candidate.id === sourceId,
                })),
              ]}
              onSelect={(id) =>
                props.onChange({
                  ...token,
                  secret: {
                    sourceId: sources.find((candidate) => candidate.id === id)?.id ?? null,
                    text: "",
                  },
                })
              }
            />
          }
        />
      )}
      <FieldRow
        key={`${sourceId ?? "value"}:${String(stored)}`}
        label={label}
        placeholder={
          source?.referencePlaceholder ?? m(msg({ context: "may be left empty" })`Optional`)
        }
        defaultValue={text}
        verbatim
        secret={sourceId === null}
        stored={stored}
        disabled={saving}
        onChange={(next) => props.onChange({ ...token, secret: { sourceId, text: next } })}
      />
      {stored ? (
        <ActionRow
          icon="xmark"
          title={m(msg`Clear ${{ name: label }}`)}
          disabled={saving}
          onPress={() => props.onChange({ ...token, stored: false })}
        />
      ) : null}
    </>
  );
}

function SourceEditor(props: {
  readonly devices: Devices;
  readonly row: Row | undefined;
  readonly opened: Pick<Editing, "original" | "only">;
  readonly isNew: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const params = useRoute().params as SettingsRoutes["DeviceSource"];
  const { devices, row, isNew } = props;
  const [editing, setEditing] = useState<Editing>(() => {
    const kept = held.get(params.hostId);
    held.delete(params.hostId);
    if (kept) return kept;
    const form = deviceSourceForm(props.opened.original, devices.members);
    return { ...props.opened, initialForm: form, form };
  });
  const { original, form } = editing;
  // Inputs are uncontrolled: a new revision replaces one whose text was filled in for the user.
  const [revision, setRevision] = useState(0);
  const [tests, setTests] = useState<Tests>(new Map());
  const [apps, setApps] = useState<DeviceEasAccount["apps"]>([]);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const leaving = useRef(false);
  // A test that finishes after the form changed says nothing about it anymore.
  const testRun = useRef(0);
  const changed = form !== editing.initialForm;
  const lockedReason =
    devices.lockedReason("deviceHosts") ??
    (original.kind === "simlock" && row && !row.editable
      ? devices.lockedReason("simlockDeviceHosts")
      : undefined);
  const locked = lockedReason !== undefined || saving;

  useLayoutEffect(() => {
    if (!changed) return;
    return navigation.addListener("beforeRemove", (event) => {
      if (leaving.current) return;
      const { action } = event.data;
      // UIKit reports Back only once the page is gone, so it closes and "Keep editing" opens it
      // again, as on a provider's page.
      const closed = Platform.OS === "ios" && action.type === "POP";
      if (!closed) event.preventDefault();
      void showAlert(m(msg("Discard changes?")), m(msg("Your unsaved changes will be lost.")), [
        { title: m(msg("Keep editing")), style: "cancel" },
        { title: m(msg("Discard changes")), style: "destructive" },
      ]).then((choice) => {
        if (choice === 1) {
          if (!closed) navigation.dispatch(action);
        } else if (closed) {
          held.set(params.hostId, editing);
          navigation.push("DeviceSource", params);
        }
      });
    });
  }, [changed, editing, navigation, m, params]);

  const accountEnvironmentId =
    devices.members.find(({ environmentId }) => row?.holders.has(environmentId))?.environmentId ??
    devices.members[0]?.environmentId ??
    null;
  const savedToken = (environmentId: EnvironmentId | "") =>
    environmentId === ""
      ? original.kind === "eas"
        ? original.accessToken
        : ""
      : (devices.members
          .find((member) => member.environmentId === environmentId)
          ?.settings?.simlockDeviceHosts.find((host) => host.id === original.id)?.agentToken ?? "");
  const sourcesOf = (environmentId: EnvironmentId | "") => {
    const id = environmentId === "" ? accountEnvironmentId : environmentId;
    return id === null ? [] : devices.secretSources(id, savedToken(environmentId));
  };
  const input = {
    original,
    isNew,
    // Its row can go away, which must not widen the save to environments with another source.
    only: editing.only ?? row?.only,
    form,
    members: devices.members,
    sourcesOf,
  };

  const edit = (change: (form: DeviceSourceForm) => Partial<DeviceSourceForm>) => {
    setEditing((current) => ({
      ...current,
      form: { ...current.form, ...change(current.form) },
    }));
    setProblem(undefined);
    setTests(new Map());
    testRun.current += 1;
  };
  const setField = (key: string, value: string) =>
    edit(({ fields }) => ({ fields: { ...fields, [key]: value } }));

  const test = async () => {
    dismissKeyboard();
    const run = ++testRun.current;
    const found = await testDeviceSource(
      {
        ...input,
        accountEnvironmentId,
        probes: devices.probes,
        report: (environmentId, result) => {
          if (run !== testRun.current) return;
          setTests((current) => new Map(current).set(environmentId, result));
        },
      },
      m,
    );
    if (found && run === testRun.current) setApps(found);
  };
  // As the page opens: Expo answers with the account's projects, and an environment with the
  // gateway its own agent-device uses.
  const open = useEffectEvent(() => {
    if (original.kind === "eas") void test();
    if (original.kind !== "simlock" || !isNew) return;
    for (const { environmentId } of devices.members) {
      void devices.probes.simlockIdentity(environmentId, {}).then(
        ({ gatewayUrl }) => {
          setEditing((current) => {
            if (current.form.fields.gatewayUrl) return current;
            const form = {
              ...current.form,
              fields: { ...current.form.fields, gatewayUrl },
            };
            // Filled in for the user, so leaving right away has nothing to discard.
            const untouched = current.form === current.initialForm;
            return { ...current, form, ...(untouched ? { initialForm: form } : {}) };
          });
          setRevision((current) => current + 1);
        },
        () => {},
      );
    }
  });
  useEffect(() => queueMicrotask(open), []);

  const leave = () => {
    leaving.current = true;
    if (navigation.isFocused()) navigation.goBack();
  };
  const save = async () => {
    if (saving) return;
    dismissKeyboard();
    const plan = (() => {
      try {
        return planDeviceSourceSave(input, m);
      } catch (error) {
        return {
          problem:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : String(error),
        };
      }
    })();
    if ("problem" in plan) {
      setProblem(plan.problem);
      return;
    }
    setSaving(true);
    const saved = await devices.writeHosts(plan.patches);
    setSaving(false);
    if (saved) leave();
  };
  const remove = async () => {
    if (!row) return;
    const names = row.environments
      .filter(({ added }) => added)
      .map(({ label }) => label)
      .join(", ");
    const confirmed = await confirm({
      title: m(msg`Remove ${{ name: row.title }}?`),
      message: names
        ? m(msg`${{ environments: names }} will stop opening its devices.`)
        : m(msg("Its devices can't be opened anymore.")),
      confirmText: m(msg({ context: "verb, removes a device source" })`Remove`),
      destructive: true,
    });
    if (!confirmed) return;
    setSaving(true);
    const removed = await devices.writeHosts(planDeviceSourceRemoval(row, devices.members));
    setSaving(false);
    if (removed) leave();
  };

  const { appId } = form.fields;
  const testable =
    original.kind === "ssh"
      ? sshHostFromForm(original, form.fields) !== null
      : original.kind === "simlock"
        ? Boolean(form.fields.gatewayUrl?.trim())
        : true;
  const testing = [...tests.values()].some(({ status }) => status === "pending");
  const hint =
    original.kind === "ssh"
      ? m(msg("The identity file and port are looked up on each environment."))
      : original.kind === "eas"
        ? isNew
          ? m(msg("Needs a paid Expo account. A session stops when it is idle."))
          : m(msg("Saving restarts this host and stops its running sessions."))
        : isNew
          ? m(msg("A lease ends after the lease minutes even while in use."))
          : m(msg("Saving restarts this host, which releases its devices."));

  return (
    <SourcePage
      title={
        !isNew
          ? original.label
          : original.kind === "ssh"
            ? m(msg("Machine over SSH"))
            : original.kind === "eas"
              ? m(msg("Expo Simulators"))
              : m(msg("Simlock pool"))
      }
      {...(lockedReason === undefined && (changed || isNew)
        ? {
            confirm: {
              label: m(msg("Save")),
              busyLabel: saving ? m(msg("Saving…")) : undefined,
              onPress: () => void save(),
            },
          }
        : {})}
    >
      <GroupedSection key="fields" separated problem={problem} footer={lockedReason ?? hint}>
        {deviceSourceFields(original.kind, m).map((field) => (
          <FieldRow
            key={`${field.key}:${field.key === "gatewayUrl" ? revision : 0}`}
            label={field.label}
            defaultValue={form.fields[field.key] ?? ""}
            {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
            verbatim={field.keyboard !== "text"}
            disabled={locked}
            onChange={(value) => setField(field.key, value)}
          />
        ))}
        {original.kind === "eas" ? (
          <ValueRow
            label={m(msg("Expo project"))}
            value={
              appId
                ? (apps.find((app) => app.id === appId)?.fullName ?? appId)
                : m(msg("The thread's"))
            }
            chevron="down"
            disabled={locked}
            menu={
              <MenuOverlay
                accessibilityTitle={m(msg("Expo project"))}
                items={[
                  {
                    id: FROM_THREAD_PROJECT,
                    title: m(msg("From the thread's project")),
                    group: "project",
                    on: !appId,
                  },
                  ...apps.map((app) => ({
                    id: app.id,
                    title: app.fullName,
                    group: "project",
                    on: app.id === appId,
                  })),
                ]}
                onSelect={(id) => setField("appId", id === FROM_THREAD_PROJECT ? "" : id)}
              />
            }
          />
        ) : null}
      </GroupedSection>
      {form.tokens.size === 0 ? null : (
        <GroupedSection
          key="tokens"
          title={original.kind === "eas" ? m(msg("Expo access token")) : m(msg("Agent token"))}
          {...([...form.tokens.values()].some(({ stored }) => stored)
            ? {}
            : {
                footer:
                  original.kind === "eas"
                    ? m(msg("Left empty, the environment uses its own Expo sign-in."))
                    : m(msg("Left empty, the environment uses its own agent-device token.")),
              })}
          separated
        >
          {[...form.tokens].map(([environmentId, token]) => {
            const saved = savedToken(environmentId);
            return (
              <TokenRows
                key={environmentId}
                label={
                  form.tokens.size === 1
                    ? m(msg({ context: "an access token" })`Token`)
                    : (devices.members.find((member) => member.environmentId === environmentId)
                        ?.label ?? environmentId)
                }
                token={token}
                storedValue={saved !== "" && !isSecretReference(saved)}
                sources={sourcesOf(environmentId)}
                saving={locked}
                onChange={(next) =>
                  edit(({ tokens }) => ({ tokens: new Map(tokens).set(environmentId, next) }))
                }
              />
            );
          })}
        </GroupedSection>
      )}
      <GroupedSection key="states" {...statesHeading(devices, m)} separated>
        {stateRows(devices, row, tests, m)}
        <ActionRow
          title={original.kind === "eas" ? m(msg("Check account")) : m(msg("Test connection"))}
          busy={testing}
          spinner
          disabled={locked || !testable}
          onPress={() => void test()}
        />
      </GroupedSection>
      {row && lockedReason === undefined ? (
        <GroupedSection key="remove">
          <ActionRow
            icon="trash"
            title={m(msg({ context: "verb, removes a device source" })`Remove`)}
            destructive
            disabled={saving}
            onPress={() => void remove()}
          />
        </GroupedSection>
      ) : null}
    </SourcePage>
  );
}
