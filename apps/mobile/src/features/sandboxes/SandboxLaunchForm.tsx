import { useAtomValue } from "@effect/atom-react";
import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import { resolveEffectiveProfile } from "@t3tools/client-runtime/state/sandbox-logic";
import {
  partitionVisibleSandboxPlugins,
  sandboxMarksAtom,
  sandboxProfileSummary,
  type SandboxMarkInfo,
} from "@t3tools/client-runtime/state/sandbox-marks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SandboxEnsureInput,
  SandboxEntry,
  SandboxProfileInfo,
} from "@t3tools/contracts/sandbox";
import { generateSandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { Image } from "expo-image";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { uuidv4 } from "../../lib/uuid";
import { MenuSelectRow, TextFieldRow } from "./SandboxFormRows";
import {
  EMPTY_NEW_SANDBOX_DRAFT,
  newSandboxEnsureInput,
  sandboxNameError,
  sandboxRepoLabel,
  type NewSandboxDraft,
} from "./sandbox-presentation";
import { useSandboxPreferences } from "./useSandboxHost";
import { useSandboxProfileNote } from "./useSandboxProfileNote";
import { useSandboxProfileSettings } from "./useSandboxStatus";

function Mark({ mark }: { readonly mark: SandboxMarkInfo | undefined }) {
  const { colors, colorScheme } = useControlTheme();
  if (!mark) return <SymbolView name="cube" size={19} tintColorClassName="accent-icon-muted" />;
  return (
    <Image
      accessible={false}
      source={{ uri: mark.src }}
      contentFit="contain"
      tintColor={mark.mono ? colors["--color-foreground"] : undefined}
      style={{
        width: 20,
        height: 20,
        borderRadius: 3,
        backgroundColor: mark.lightBackground && colorScheme === "dark" ? "white" : "transparent",
      }}
    />
  );
}

type Summary = ReturnType<typeof sandboxProfileSummary>;

function MarkStack({ plugins }: { readonly plugins: ReadonlyArray<Summary["tools"][number]> }) {
  return (
    <View className="shrink-0 flex-row items-center gap-1.5">
      {plugins.map(({ id, mark }) => (
        <Mark key={id} mark={mark} />
      ))}
    </View>
  );
}

export function SandboxLaunchForm(props: {
  readonly hostId: EnvironmentId | null;
  readonly profiles: readonly SandboxProfileInfo[];
  readonly defaultProfile: string | null;
  readonly profileReason?: Parameters<typeof useSandboxProfileNote>[0];
  readonly sandboxes: readonly SandboxEntry[];
  readonly projectRepo?: string | null;
  readonly allowCodeInput?: boolean;
  readonly canCreate: boolean;
  readonly busy: boolean;
  readonly pending: boolean;
  readonly onCreate: (input: SandboxEnsureInput) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { profiles, busy } = props;
  const { controlPlaneUrl, nameStyle } = useSandboxPreferences();
  const url = normalizeSandboxControlPlaneUrl(controlPlaneUrl);
  const marks = useAtomValue(sandboxMarksAtom(url ?? ""));
  const note = useSandboxProfileNote(props.profileReason ?? (() => null));
  const [draft, setDraft] = useState(EMPTY_NEW_SANDBOX_DRAFT);
  const [seed, setSeed] = useState(uuidv4);
  const [editingName, setEditingName] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [waitSetup, setWaitSetup] = useState(false);
  const [skipStart, setSkipStart] = useState(false);
  const edit = (change: Partial<NewSandboxDraft>) =>
    setDraft((current) => ({ ...current, ...change }));
  const profileName = resolveEffectiveProfile(
    profiles,
    props.defaultProfile,
    draft.profile ?? undefined,
  );
  const profile = profiles.find((candidate) => candidate.name === profileName);
  const details = useSandboxProfileSettings(
    url && profile ? props.hostId : null,
    profileName ?? "",
  );
  if (!profile)
    return (
      <Text className="px-2 text-foreground-muted">
        {props.pending ? gt`Loading…` : gt`No sandbox profile is configured`}
      </Text>
    );
  const providers = profile.providers ?? [];
  const provider = providers.find((p) => p.name === draft.provider) ?? providers[0];
  const providerName = provider?.name ?? profile.provider;
  const { repos, cpu, memory, idleLabel, agents, tools } = sandboxProfileSummary(
    profile,
    props.projectRepo,
    details.data?.profile === profile.name ? details.data.settings : undefined,
    marks,
  );
  const resources = [
    typeof cpu === "number" && cpu > 0 ? `${cpu} vCPU` : null,
    typeof memory === "number" && memory > 0 ? `${memory / 1024} GiB` : null,
    idleLabel,
  ]
    .filter(Boolean)
    .join("  ·  ");
  const taken = new Set(props.sandboxes.map(({ name }) => name));
  const suggestion = generateSandboxName(seed, taken, nameStyle);
  const regenerate = () => {
    const next = uuidv4();
    setSeed(generateSandboxName(next, taken, nameStyle) === suggestion ? uuidv4() : next);
    edit({ name: "" });
    setEditingName(false);
  };
  const nameError = sandboxNameError(draft.name, m);
  const canCreate = props.canCreate && !busy && !nameError && !profile.error;
  const canSkip = profile.plugins.includes("start");
  const showCode = props.allowCodeInput && !profile.defaultRepo;
  const create = () => {
    if (!canCreate) return;
    const input = newSandboxEnsureInput(
      {
        ...draft,
        repo: showCode ? draft.repo : profile.defaultRepo ? "" : (props.projectRepo ?? ""),
        branch: props.allowCodeInput ? draft.branch : "",
      },
      profile.name,
      providers,
    );
    void props.onCreate({
      ...input,
      ...(!input.name ? { nameSeed: seed } : {}),
      ...(waitSetup ? { waitSetup: true } : {}),
      ...(canSkip && skipStart ? { skipStart: true } : {}),
    });
  };
  const { visibleAgents, visibleTools, overflow } = partitionVisibleSandboxPlugins(
    agents,
    tools,
    4,
  );
  return (
    <View className="gap-5">
      <ListSection>
        <MenuSelectRow
          label={gt`Profile`}
          value={profile.name}
          disabled={busy}
          actions={profiles.map((p) => ({
            id: p.name,
            title: p.name,
            subtitle: [p.provider, note(p.name)].filter(Boolean).join(" · "),
            state: p.name === profile.name ? "on" : "off",
          }))}
          onSelect={(name) => {
            if (name === profile.name) return;
            edit({ profile: name, provider: null, repo: "", branch: "" });
            setWaitSetup(false);
            setSkipStart(false);
          }}
        />
        {providerName ? (
          <MenuSelectRow
            borderTop
            label={gt`Runs on`}
            disabled={busy}
            leading={<Mark mark={marks.get(providerName.toLowerCase())} />}
            value={provider?.description ?? profile.provider}
            actions={providers.map((p, index) => ({
              id: p.name,
              title: p.description,
              ...(index === 0 ? { subtitle: gt`The profile's default` } : {}),
              state: p.name === provider?.name ? "on" : "off",
            }))}
            onSelect={(name) => edit({ provider: name })}
          />
        ) : null}
        {repos.size || resources ? (
          <View className="gap-1 border-t border-border-subtle px-4 py-3">
            {[...repos].map((repo) => (
              <View className="flex-row items-center gap-2" key={repo}>
                <Mark
                  mark={marks.get(
                    repo.includes("github.com") || !repo.includes(":") ? "github" : "git",
                  )}
                />
                <Text textRole="body" className="shrink text-foreground">
                  {sandboxRepoLabel(repo)}
                </Text>
              </View>
            ))}
            {resources ? (
              <Text textRole="footnote" className="text-foreground-muted">
                {resources}
              </Text>
            ) : null}
          </View>
        ) : null}
        {profile.plugins.length ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Plugins`}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
            className="min-h-14 flex-row items-center gap-2 border-t border-border-subtle px-4 py-3 active:opacity-70"
          >
            {visibleAgents.length ? <MarkStack plugins={visibleAgents} /> : null}
            {visibleAgents.length && visibleTools.length ? (
              <View className="h-4 w-px bg-border-subtle" />
            ) : null}
            {visibleTools.length ? <MarkStack plugins={visibleTools} /> : null}
            {overflow.length ? (
              <View className="rounded-md bg-subtle px-1.5 py-0.5">
                <Text textRole="caption" className="font-t3-medium text-foreground-muted">
                  +{overflow.length}
                </Text>
              </View>
            ) : null}
            <View className="ml-auto flex-row items-center gap-1">
              {waitSetup || skipStart ? (
                <Text textRole="footnote" className="text-foreground">
                  {Number(waitSetup) + Number(skipStart)}
                </Text>
              ) : null}
              <SymbolView
                name={expanded ? "chevron.up" : "slider.horizontal.3"}
                size={18}
                tintColorClassName="accent-icon-muted"
              />
            </View>
          </Pressable>
        ) : null}
        <TextFieldRow
          borderTop
          label={gt`Name`}
          value={editingName ? draft.name : suggestion}
          placeholder={suggestion}
          selectTextOnFocus
          disabled={busy}
          error={nameError}
          onChange={(name) => {
            setEditingName(true);
            edit({ name });
          }}
          trailing={
            <IconButton
              accessibilityLabel={gt`Regenerate name`}
              icon="arrow.clockwise"
              onPress={regenerate}
              disabled={busy}
            />
          }
        />
      </ListSection>
      {profile.error ? <Text className="px-2 text-danger-foreground">{profile.error}</Text> : null}
      {expanded ? (
        <ListSection title={gt`This launch only`}>
          <ListToggleRow
            label={gt`Wait for setup scripts`}
            value={waitSetup}
            disabled={busy}
            onValueChange={setWaitSetup}
          />
          {canSkip ? (
            <ListToggleRow
              label={gt`Skip start command`}
              value={skipStart}
              disabled={busy}
              onValueChange={setSkipStart}
            />
          ) : null}
        </ListSection>
      ) : null}
      {props.allowCodeInput ? (
        <ListSection title={gt`Code`}>
          {showCode ? (
            <TextFieldRow
              label={gt`Repository to clone`}
              value={draft.repo}
              disabled={busy}
              onChange={(repo) => edit({ repo })}
              placeholder={gt`Optional, such as owner/repo or a Git URL`}
              keyboardType="url"
            />
          ) : null}
          <TextFieldRow
            borderTop={showCode}
            label={gt`Branch`}
            value={draft.branch}
            disabled={busy}
            onChange={(branch) => edit({ branch })}
            placeholder={gt`Optional, the default branch otherwise`}
          />
        </ListSection>
      ) : null}
      <Button
        label={gt`Create & open`}
        tone="primary"
        fullWidth
        disabled={!canCreate}
        loading={busy}
        onPress={create}
      />
      {expanded ? (
        <ListSection title={gt`Plugins`}>
          {[...agents, ...tools].map(({ id, mark, name, fields }) => (
            <ListRowLayout
              key={id}
              leading={<Mark mark={mark} />}
              label={name}
              description={fields.map(({ key, value }) => `${key} = ${value}`).join("\n")}
            />
          ))}
        </ListSection>
      ) : null}
    </View>
  );
}
