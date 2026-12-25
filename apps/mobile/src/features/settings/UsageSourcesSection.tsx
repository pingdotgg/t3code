import { settleFormSave, startFormSave } from "@t3tools/client-runtime/environment-form";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import {
  addUsageSourceTo,
  buildUsageSourceRows,
  hasUsageSourceInput,
  sameSentUsageSource,
  toggleUsageSourceEnvironment,
  type UsageSourceForm,
  usageSourceForm,
  usageSourceKindLabel,
  usageSourceLock,
  usageSourceView,
} from "@t3tools/client-runtime/usage-sources";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { type SheetFormHandle, SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { EnvironmentMatrix } from "./components/EnvironmentMatrix";
import { FormEnvironments } from "./FormEnvironments";
import { SecretValueSections } from "./ProviderSecretSheets";
import { pushSettingsPage } from "./settings-navigation";
import { updateUsageSources } from "./usageSources";

/** Where quotas are read from besides the providers themselves, each once for all environments. */
export function UsageSourcesSection(props: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly online: ReadonlyArray<ProvidersEnvironment>;
  /** Hides the list. An open sheet stays, with what was typed in it. */
  readonly hidden: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environments, online } = props;
  const rows = buildUsageSourceRows(environments);
  const [adding, setAdding] = useState(false);
  return (
    <>
      {props.hidden ? null : (
        <EnvironmentMatrix
          title={gt`Usage providers`}
          rows={rows}
          environments={online}
          renderIcon={() => (
            <View className="size-[22px] items-center justify-center">
              <SymbolView
                name="chart.bar.xaxis"
                size={18}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </View>
          )}
          note={({ kind }) => ({ tone: "muted", text: usageSourceKindLabel(kind, m) })}
          onOpen={({ key }) =>
            pushSettingsPage(navigation, "SettingsUsageSource", { sourceKey: key })
          }
        >
          {rows.length > 0 ? null : (
            <Text textRole="body" className="px-4 py-3 text-foreground-muted">
              {online.some(({ config }) => config === null)
                ? gt`Loading…`
                : gt`No usage sources configured.`}
            </Text>
          )}
          {online.some((environment) => usageSourceLock(environment) === null) ? (
            <ListActionRow
              icon="plus"
              label={gt`Add usage source`}
              onPress={() => setAdding(true)}
            />
          ) : null}
        </EnvironmentMatrix>
      )}
      {adding ? (
        <AddUsageSourceSheet environments={environments} onClose={() => setAdding(false)} />
      ) : null}
    </>
  );
}

/** Adds a hub or an HTTP endpoint to one or several environments. */
function AddUsageSourceSheet(props: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = props;
  const [form, setForm] = useState(() => usageSourceForm(environments));
  const [closed, setClosed] = useState(false);
  const scroll = useRef<SheetFormHandle | null>(null);
  const { targets, secretSources, problems, source } = usageSourceView(form, environments, m);
  const { fixed } = targets;
  const saving = form.choice.saving.size > 0;
  // A save whose reply was lost completes when its environment reconnects and reports the source.
  const done = closed || (targets.complete && targets.landed);
  const change = (patch: Partial<UsageSourceForm>) =>
    setForm((current) => ({ ...current, ...patch }));
  const http = form.kind === "http";
  const save = async () => {
    Keyboard.dismiss();
    if (saving) return;
    if (targets.complete) {
      setClosed(true);
      return;
    }
    if (source === null || targets.chosen.length === 0) {
      change({ attempted: true });
      scroll.current?.scrollToSection(0);
      return;
    }
    setForm((current) => ({
      ...current,
      attempted: true,
      choice: startFormSave(current.choice, targets.chosen),
    }));
    const { sent, outcome } = await addUsageSourceTo(
      targets.chosen,
      source,
      (environmentId) =>
        appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.usageLimitSources,
      updateUsageSources,
      form.choice.attempt?.draft,
    );
    setForm((current) => ({
      ...current,
      choice: settleFormSave(current.choice, sent, targets.reached, outcome, sameSentUsageSource),
    }));
    if (outcome.failed.length === 0 && targets.waiting.length === 0) setClosed(true);
    else scroll.current?.scrollToSection(0);
  };
  return (
    <Sheet
      title={gt`Add usage source`}
      fullHeight
      open={!done}
      dismissDisabled={saving}
      onCloseRequest={
        hasUsageSourceInput(form) && !targets.complete
          ? () =>
              Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
                { text: gt`Keep editing`, style: "cancel" },
                {
                  text: gt`Discard changes`,
                  style: "destructive",
                  onPress: () => setClosed(true),
                },
              ])
          : undefined
      }
      confirm={{
        label: gt`Add`,
        loading: saving,
        disabled: targets.chosen.length === 0 && targets.waiting.length > 0,
        onPress: () => void save(),
      }}
      onClose={props.onClose}
    >
      <SheetFormScrollView ref={scroll}>
        {targets.listed.length > 1 ||
        targets.failure !== null ||
        targets.listed.some(({ blocked }) => blocked !== null) ? (
          <FormEnvironments
            targets={targets}
            attempted={form.attempted}
            saving={saving}
            note={({ blocked }) => blocked}
            onToggle={(environmentId) =>
              setForm((current) => toggleUsageSourceEnvironment(current, environmentId))
            }
          />
        ) : null}
        <ListSection
          title={gt`Type`}
          separated
          footer={
            http
              ? gt`Reads an endpoint the environment can reach.`
              : gt`Shows every account the hub pools.`
          }
        >
          <ListChoiceRow
            label={gt`CLIProxyAPI hub`}
            selected={!http}
            disabled={fixed}
            onPress={() => change({ kind: "cliproxy" })}
          />
          <ListChoiceRow
            label={gt`HTTP quota source`}
            selected={http}
            disabled={fixed}
            onPress={() => change({ kind: "http" })}
          />
        </ListSection>
        <ListSection separated problem={form.attempted ? problems.get("url") : undefined}>
          <ListInputRow
            label={gt`URL`}
            accessibilityLabel={http ? gt`Endpoint URL` : gt`Hub URL`}
            keyboard="url"
            placeholder="https://hub.example.ts.net:8318"
            value={form.url}
            disabled={fixed}
            onChangeText={(url) => change({ url })}
          />
          <ListInputRow
            label={gt`Label`}
            accessibilityLabel={gt`Label (optional)`}
            placeholder={gt({ context: "a field that can be left empty" })`Optional`}
            value={form.label}
            disabled={fixed}
            onChangeText={(label) => change({ label })}
          />
        </ListSection>
        <SecretValueSections
          title={http ? gt`Bearer token (optional)` : gt`Management key`}
          setting={{
            label: http ? gt`Bearer token (optional)` : gt`Management key`,
            description: gt`Stored on the environment and never returned to the app.`,
            placeholder: undefined,
            secret: true,
            stored: false,
          }}
          draft={form.key}
          sources={secretSources}
          problem={form.attempted ? problems.get("key") : undefined}
          saving={fixed}
          onChange={(key) => change({ key })}
        />
      </SheetFormScrollView>
    </Sheet>
  );
}
