import { type StaticScreenProps, useNavigation, usePreventRemove } from "@react-navigation/native";
import {
  deviceSourceFields,
  type DeviceSourceForm,
  deviceSourceForm,
  type DeviceSourceKind,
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
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Keyboard } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarConfirm } from "../../components/ui/AppBar.types";
import { AppText as Text } from "../../components/ui/AppText";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { useDeviceSources } from "./useDeviceSources";

type Params = {
  readonly kind: "local" | DeviceSourceKind;
  readonly hostId: string;
  /** Set for a host that differs between environments, which is then edited on this one. */
  readonly environmentId?: string;
  readonly isNew?: boolean;
};

/** The source as the page opened on it, and the environments it differs from the others on. */
type Opened = {
  readonly host: DeviceHostConfig;
  readonly only: ReadonlySet<EnvironmentId> | undefined;
};

type Tests = ReadonlyMap<EnvironmentId, DeviceSourceTest>;

const FROM_THREAD_PROJECT = "thread-project";

function SourcePage(props: {
  readonly title: string;
  readonly guarded?: boolean;
  readonly confirm?: AppBarConfirm | undefined;
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title} guardBack={props.guarded} confirm={props.confirm}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {props.children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

export function SettingsDeviceSourceRouteScreen({ route }: StaticScreenProps<Params>) {
  const gt = useGT();
  const m = useMessages();
  const { kind, hostId, environmentId, isNew = false } = route.params;
  const devices = useDeviceSources();
  const row = devices.rows.find(
    (candidate) =>
      candidate.kind === kind &&
      (kind === "local" || candidate.hostIds.has(hostId)) &&
      (environmentId === undefined || candidate.holders.has(environmentId as EnvironmentId)),
  );
  const [fresh] = useState<DeviceHostConfig | null>(() =>
    kind === "local" || !isNew ? null : newDeviceSource(kind, hostId, m),
  );
  const host = row?.host ?? fresh;
  // Kept once read, so a source removed elsewhere doesn't take what was typed with it.
  const [opened, setOpened] = useState<Opened | null>(null);
  if (opened === null && host !== null) setOpened({ host, only: row?.only });

  if (kind === "local" || opened === null) {
    return (
      <SourcePage title={row?.title ?? gt`Device source`}>
        {row ? (
          <StatesSection devices={devices} row={row} tests={new Map()} />
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`This device host no longer exists.`}
          </Text>
        )}
      </SourcePage>
    );
  }
  return <SourceEditor devices={devices} row={row} opened={opened} isNew={isNew} />;
}

type Devices = ReturnType<typeof useDeviceSources>;
type Row = Devices["rows"][number];

/** How the source stands on each environment, or what trying the form just found there. */
function StatesSection(props: {
  readonly devices: Devices;
  readonly row: Row | undefined;
  readonly tests: Tests;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const showReason = useReasonAlert();
  const { devices, row, tests } = props;
  const several = devices.members.length > 1;
  return (
    <SettingsSection
      title={several ? gt`Environments` : gt`Status`}
      footer={
        devices.members.some(({ settings }) => settings?.enableDeviceSupport)
          ? undefined
          : gt`Turn on Use devices to open its devices.`
      }
      separated
    >
      {devices.members.map(({ environmentId, label, machine }) => {
        const environment = row?.environments.find(
          (candidate) => candidate.environmentId === environmentId,
        );
        const test = tests.get(environmentId);
        const status = environment?.status;
        const reason = test?.status === "failed" ? test.reason : status?.detail;
        const failed = test ? test.status === "failed" : status?.tone === "error";
        const text =
          test?.status === "pending"
            ? gt`Checking…`
            : test?.status === "passed"
              ? test.text
              : test?.status === "failed"
                ? gt`Failed`
                : environment
                  ? m(matrixStateLabel(deviceSourceState(environment)))
                  : row?.holders.has(environmentId)
                    ? gt`Off`
                    : gt`Not added`;
        const name = several ? label : text;
        const value =
          several && machine ? { detail: text, icon: ENVIRONMENT_MACHINE_SYMBOLS[machine] } : {};
        const { retry } = status ?? {};
        if (!reason) return <ListRowLayout key={environmentId} label={name} {...value} />;
        return (
          <ListRow
            key={environmentId}
            label={name}
            {...value}
            {...(failed ? { problem: reason } : { description: reason })}
            oneLine
            onPress={() =>
              showReason(
                label,
                reason,
                test === undefined && retry
                  ? () =>
                      void devices.list({
                        environmentId,
                        input: retry.hostId === undefined ? {} : { retryHostId: retry.hostId },
                      })
                  : undefined,
              )
            }
          />
        );
      })}
      {props.children}
    </SettingsSection>
  );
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
  const gt = useGT();
  const { label, token, sources, saving } = props;
  const { sourceId, text } = token.secret;
  const source = sources.find((candidate) => candidate.id === sourceId);
  const typed = gt({ context: "secret source: a value typed in directly" })`Value`;
  const stored = props.storedValue && token.stored && sourceId === null;
  return (
    <>
      {sources.length === 0 ? null : (
        <SettingsSelectRow
          label={gt({ context: "where a secret value comes from" })`Source`}
          value={source?.label ?? typed}
          actions={
            saving
              ? []
              : [
                  { id: "", title: typed, state: sourceId === null ? "on" : "off" },
                  ...sources.map((candidate) => ({
                    id: candidate.id,
                    title: candidate.label,
                    state: candidate.id === sourceId ? ("on" as const) : ("off" as const),
                  })),
                ]
          }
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
      )}
      <ListInputRow
        key={sourceId ?? "value"}
        label={label}
        keyboard="verbatim"
        {...(sourceId === null ? { secret: true } : {})}
        stored={stored}
        placeholder={source?.referencePlaceholder ?? gt({ context: "may be left empty" })`Optional`}
        value={text}
        disabled={saving}
        saving={saving}
        onChangeText={(next) => props.onChange({ ...token, secret: { sourceId, text: next } })}
        {...(stored
          ? {
              remove: {
                label: gt`Clear ${{ name: label }}`,
                onPress: () => props.onChange({ ...token, stored: false }),
              },
            }
          : {})}
      />
    </>
  );
}

function SourceEditor(props: {
  readonly devices: Devices;
  readonly row: Row | undefined;
  readonly opened: Opened;
  readonly isNew: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { devices, row, isNew } = props;
  const original = props.opened.host;
  const [{ initialForm, form }, setForms] = useState(() => {
    const opened = deviceSourceForm(original, devices.members);
    return { initialForm: opened, form: opened };
  });
  const [tests, setTests] = useState<Tests>(new Map());
  const [apps, setApps] = useState<DeviceEasAccount["apps"]>([]);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const leaving = useRef(false);
  // A test that finishes after the form changed says nothing about it anymore.
  const testRun = useRef(0);
  const changed = form !== initialForm;
  const lockedReason =
    devices.lockedReason("deviceHosts") ??
    (original.kind === "simlock" && row && !row.editable
      ? devices.lockedReason("simlockDeviceHosts")
      : undefined);
  const locked = lockedReason !== undefined || saving;

  usePreventRemove(changed || saving, ({ data }) => {
    if (leaving.current) return navigation.dispatch(data.action);
    if (saving) return;
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => navigation.dispatch(data.action),
      },
    ]);
  });

  const accountEnvironmentId =
    (row ? devices.members.find(({ environmentId }) => row.holders.has(environmentId)) : undefined)
      ?.environmentId ??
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
    only: props.opened.only ?? row?.only,
    form,
    members: devices.members,
    sourcesOf,
  };

  const edit = (next: Partial<DeviceSourceForm>) => {
    setForms((current) => ({ ...current, form: { ...current.form, ...next } }));
    setProblem(undefined);
    setTests(new Map());
    testRun.current += 1;
  };
  const setField = (key: string, value: string) =>
    edit({ fields: { ...form.fields, [key]: value } });

  const test = async () => {
    Keyboard.dismiss();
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
  const started = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks Expo for the account's projects, or an environment for its gateway, once as the page opens
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (original.kind === "eas") queueMicrotask(() => void test());
    if (original.kind !== "simlock" || !isNew) return;
    for (const { environmentId } of devices.members)
      void devices.probes.simlockIdentity(environmentId, {}).then(
        ({ gatewayUrl }) =>
          setForms((current) => {
            if (current.form.fields.gatewayUrl) return current;
            const filled = {
              ...current.form,
              fields: { ...current.form.fields, gatewayUrl },
            };
            // Filled in for the user, so leaving right away has nothing to discard.
            return {
              form: filled,
              initialForm: current.form === current.initialForm ? filled : current.initialForm,
            };
          }),
        () => {},
      );
  });

  const leave = () => {
    leaving.current = true;
    if (navigation.isFocused()) navigation.goBack();
  };
  const save = async () => {
    Keyboard.dismiss();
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
    if ("problem" in plan) return setProblem(plan.problem);
    setSaving(true);
    const saved = await devices.writeHosts(plan.patches);
    setSaving(false);
    if (saved) leave();
  };
  const remove = () => {
    if (!row) return;
    const names = row.environments
      .filter(({ added }) => added)
      .map(({ label }) => label)
      .join(", ");
    void Dialog.confirm({
      title: gt`Remove ${{ name: row.title }}?`,
      message: names
        ? gt`${{ environments: names }} will stop opening its devices.`
        : gt`Its devices can't be opened anymore.`,
      confirmText: gt({ context: "verb, removes a device source" })`Remove`,
      destructive: true,
      onConfirm: () => {
        setSaving(true);
        void devices.writeHosts(planDeviceSourceRemoval(row, devices.members)).then((removed) => {
          setSaving(false);
          if (removed) leave();
        });
      },
    });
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
      ? gt`The identity file and port are looked up on each environment.`
      : original.kind === "eas"
        ? isNew
          ? gt`Needs a paid Expo account. A session stops when it is idle.`
          : gt`Saving restarts this host and stops its running sessions.`
        : isNew
          ? gt`A lease ends after the lease minutes even while in use.`
          : gt`Saving restarts this host, which releases its devices.`;
  const tokenHint =
    original.kind === "eas"
      ? gt`Left empty, the environment uses its own Expo sign-in.`
      : gt`Left empty, the environment uses its own agent-device token.`;

  return (
    <SourcePage
      title={
        !isNew
          ? original.label
          : original.kind === "ssh"
            ? gt`Machine over SSH`
            : original.kind === "eas"
              ? gt`Expo Simulators`
              : gt`Simlock pool`
      }
      guarded={changed || saving}
      confirm={
        lockedReason === undefined && (changed || isNew)
          ? { label: gt`Save`, loading: saving, onPress: () => void save() }
          : undefined
      }
    >
      <SettingsSection separated problem={problem} footer={lockedReason ?? hint}>
        {deviceSourceFields(original.kind, m).map((field) => (
          <ListInputRow
            key={field.key}
            label={field.label}
            value={form.fields[field.key] ?? ""}
            {...(field.placeholder === undefined ? {} : { placeholder: field.placeholder })}
            {...(field.keyboard === "text" ? {} : { keyboard: field.keyboard })}
            disabled={locked}
            onChangeText={(value) => setField(field.key, value)}
          />
        ))}
        {original.kind === "eas" ? (
          <SettingsSelectRow
            label={gt`Expo project`}
            value={
              appId ? (apps.find((app) => app.id === appId)?.fullName ?? appId) : gt`The thread's`
            }
            actions={
              locked
                ? []
                : [
                    {
                      id: FROM_THREAD_PROJECT,
                      title: gt`From the thread's project`,
                      state: appId ? "off" : "on",
                    },
                    ...apps.map((app) => ({
                      id: app.id,
                      title: app.fullName,
                      state: app.id === appId ? ("on" as const) : ("off" as const),
                    })),
                  ]
            }
            onSelect={(id) => setField("appId", id === FROM_THREAD_PROJECT ? "" : id)}
          />
        ) : null}
      </SettingsSection>
      {form.tokens.size === 0 ? null : (
        <SettingsSection
          title={original.kind === "eas" ? gt`Expo access token` : gt`Agent token`}
          footer={[...form.tokens.values()].some(({ stored }) => stored) ? undefined : tokenHint}
          separated
        >
          {[...form.tokens].map(([environmentId, token]) => (
            <TokenRows
              key={environmentId}
              label={
                form.tokens.size === 1
                  ? gt({ context: "an access token" })`Token`
                  : (devices.members.find((member) => member.environmentId === environmentId)
                      ?.label ?? environmentId)
              }
              token={token}
              storedValue={
                savedToken(environmentId) !== "" && !isSecretReference(savedToken(environmentId))
              }
              sources={sourcesOf(environmentId)}
              saving={locked}
              onChange={(next) => edit({ tokens: new Map(form.tokens).set(environmentId, next) })}
            />
          ))}
        </SettingsSection>
      )}
      <StatesSection devices={devices} row={row} tests={tests}>
        <ListActionRow
          label={original.kind === "eas" ? gt`Check account` : gt`Test connection`}
          loading={testing}
          disabled={locked || !testable}
          onPress={() => void test()}
        />
      </StatesSection>
      {row && lockedReason === undefined ? (
        <SettingsSection>
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt({ context: "verb, removes a device source" })`Remove`}
            disabled={saving}
            onPress={remove}
          />
        </SettingsSection>
      ) : null}
    </SourcePage>
  );
}
