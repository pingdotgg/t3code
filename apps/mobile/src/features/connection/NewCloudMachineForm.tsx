import { cloudEnvironmentLabel, offeredProvisionProviders } from "@t3tools/client-runtime/cloud";
import type { EnvironmentId, ProvisionProvider } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useEnvironmentServerConfig, useProjects } from "../../state/entities";
import {
  CLOUD_MACHINE_PLATFORMS,
  cloudMachineAccountDetail,
  cloudMachineAccountOptions,
  cloudMachineBlockReason,
  cloudMachineRepositoryOptions,
  defaultCloudMachineAccount,
  defaultCloudMachineRepository,
  type CloudMachineAccountOption,
} from "./cloudMachineOptions";
import { createCloudMachineProgressText, useCreateCloudMachine } from "./useCreateCloudMachine";

/**
 * Picks what a cloud machine needs — a repository to clone, where to run it, and which account
 * its agent signs in as — and starts it through `creation`, which the host screen owns so it
 * can decide what happens once the machine is ready.
 */
export function NewCloudMachineForm(props: {
  readonly managerId: EnvironmentId;
  readonly managerLabel: string;
  /** The repository to start on, such as the project a new thread was asked for. */
  readonly initialRepository?: string;
  readonly creation: ReturnType<typeof useCreateCloudMachine>;
}) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const serverConfig = useEnvironmentServerConfig(props.managerId);
  const repositories = useMemo(
    () =>
      cloudMachineRepositoryOptions(
        projects.filter((project) => project.environmentId === props.managerId),
      ),
    [projects, props.managerId],
  );
  const accounts = useMemo(
    () => cloudMachineAccountOptions(serverConfig?.providers ?? []),
    [serverConfig?.providers],
  );
  const [repository, setRepository] = useState<string | null>(props.initialRepository ?? null);
  const providers = offeredProvisionProviders(serverConfig);
  const [provider, setProvider] = useState<ProvisionProvider | null>(null);
  const [account, setAccount] = useState<CloudMachineAccountOption | null>(null);
  const selectedAccount = account ?? defaultCloudMachineAccount(accounts);
  const selectedRepository = repository ?? defaultCloudMachineRepository(repositories);
  const selectedProvider = provider ?? providers[0] ?? null;
  const selection = {
    repository: selectedRepository,
    provider: selectedProvider,
    account: selectedAccount,
  };
  const blockReason = cloudMachineBlockReason(selection, m);
  const { state, create, dismissError } = props.creation;
  const working = state.kind === "working";

  return (
    <>
      <Text className="px-5 pb-3 text-sm text-foreground-muted">
        {gt`${{ managerLabel: props.managerLabel }} starts the machine and this device joins it. It keeps running when this app is closed.`}
      </Text>

      <ScrollView className="flex-1" contentContainerClassName="gap-5 px-5 pb-8">
        <Section title={gt`Repository`}>
          {repositories.length === 0 ? (
            <Empty text={gt`No project on this manager has a git remote to clone.`} />
          ) : (
            repositories.map((option, index) => (
              <Choice
                key={option.repository}
                title={option.repository}
                subtitle={option.projectTitles.join(", ")}
                selected={selectedRepository === option.repository}
                borderTop={index !== 0}
                disabled={working}
                onPress={() => setRepository(option.repository)}
              />
            ))
          )}
        </Section>

        <Section title={gt`Run on`}>
          {providers.map((candidate, index) => (
            <Choice
              key={candidate}
              title={cloudEnvironmentLabel(candidate)}
              subtitle={m(CLOUD_MACHINE_PLATFORMS[candidate])}
              selected={selectedProvider === candidate}
              borderTop={index !== 0}
              disabled={working}
              onPress={() => setProvider(candidate)}
            />
          ))}
        </Section>

        <Section
          title={gt({
            context: "section title, the provider account an agent signs in as",
          })`Account`}
        >
          {accounts.length === 0 ? (
            <Empty text={gt`No provider account on this manager is ready to run an agent.`} />
          ) : (
            accounts.map((option, index) => (
              <Choice
                key={option.instanceId}
                title={option.label}
                {...(cloudMachineAccountDetail(option, m)
                  ? { subtitle: cloudMachineAccountDetail(option, m) as string }
                  : {})}
                selected={selectedAccount?.instanceId === option.instanceId}
                borderTop={index !== 0}
                disabled={working}
                onPress={() => setAccount(option)}
              />
            ))
          )}
        </Section>

        {state.kind === "failed" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Dismiss error`}
            onPress={dismissError}
            className="rounded-[20px] bg-card p-4"
          >
            <Text className="text-sm text-danger">{state.message}</Text>
          </Pressable>
        ) : null}
      </ScrollView>

      <View className="gap-3 border-t border-border px-5 pt-4">
        {working && selectedProvider !== null ? (
          <View className="flex-row items-center gap-3">
            <ActivityIndicator colorClassName="accent-icon" size="small" />
            <Text className="flex-1 text-sm text-foreground-muted">
              {createCloudMachineProgressText(state.phase, selectedProvider, m)}
            </Text>
          </View>
        ) : blockReason !== null ? (
          <Text className="text-sm text-foreground-muted">{blockReason}</Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Create cloud machine`}
          disabled={working || blockReason !== null}
          onPress={() => {
            if (
              selection.repository === null ||
              selection.provider === null ||
              selection.account === null
            )
              return;
            void create({
              repository: selection.repository,
              provider: selection.provider,
              account: selection.account,
            });
          }}
          className="min-h-12 items-center justify-center rounded-full bg-primary active:opacity-80 disabled:opacity-50"
        >
          <Text className="text-base font-t3-bold text-primary-foreground">
            {working ? gt`Starting…` : gt`Create machine`}
          </Text>
        </Pressable>
      </View>
    </>
  );
}

function Section(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View collapsable={false} className="gap-2">
      <Text className="px-1 text-sm font-t3-bold uppercase text-foreground-muted">
        {props.title}
      </Text>
      <View collapsable={false} className="overflow-hidden rounded-[20px] bg-card">
        {props.children}
      </View>
    </View>
  );
}

function Empty(props: { readonly text: string }) {
  return <Text className="p-4 text-sm text-foreground-muted">{props.text}</Text>;
}

function Choice(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly selected: boolean;
  readonly borderTop: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected, disabled: props.disabled }}
      accessibilityLabel={props.title}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "flex-row items-center gap-3 px-4 py-3.5 active:opacity-70 disabled:opacity-50",
        props.borderTop && "border-t border-border",
      )}
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-base leading-snug text-foreground" numberOfLines={1}>
          {props.title}
        </Text>
        {props.subtitle ? (
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            {props.subtitle}
          </Text>
        ) : null}
      </View>
      {props.selected ? (
        <SymbolView name="checkmark" size={14} tintColorClassName="accent-icon" type="monochrome" />
      ) : null}
    </Pressable>
  );
}
