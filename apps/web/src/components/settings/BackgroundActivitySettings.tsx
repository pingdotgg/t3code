import { backgroundActivityOverrideSettings } from "@t3tools/client-runtime/provider-advanced";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useScopedSettingsWriteAllowed } from "./useScopedSettings";
import { SettingsIcon } from "lucide-react";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { type ReactNode, useRef, useState } from "react";
import {
  type BackgroundActivityProfile,
  DEFAULT_UNIFIED_SETTINGS,
} from "@t3tools/contracts/settings";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  backgroundActivitySharedPolicySettings,
  durationToSeconds,
  PROVIDER_HEALTH_INTERVAL_STEP_SECONDS,
  resolveBackgroundActivityProfileOption,
} from "./SettingsPanels.logic";
import { IntervalSecondsField } from "./IntervalSecondsField";
import { SettingsGroup } from "./SettingsGroup";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const BACKGROUND_ACTIVITY_PROFILE_LABELS: Record<BackgroundActivityProfile, string> = {
  balanced: msg("Balanced"),
  performance: msg("Performance"),
  "battery-saver": msg("Battery saver"),
};

type BackgroundActivityProfileOption = BackgroundActivityProfile | "advanced";

const BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS: Record<
  BackgroundActivityProfileOption,
  string | Msg
> = {
  ...BACKGROUND_ACTIVITY_PROFILE_LABELS,
  advanced: msg({ context: "background activity power profile" })`Custom`,
};

const BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS: Record<BackgroundActivityProfile, string> = {
  balanced: msg("Checks Git and providers, and pauses when you are away or on low power."),
  performance: msg("Keeps checking Git and providers while any app is connected."),
  "battery-saver": msg("Like Balanced, and also pauses on battery."),
};

const BACKGROUND_ACTIVITY_BOOLEAN_OVERRIDES: ReadonlyArray<{
  readonly key:
    | "pauseWhenHostLocked"
    | "pauseWhenHostLowPower"
    | "pauseWhenClientLowPower"
    | "pauseWhenOnBattery";
  readonly label: string;
}> = [
  { key: "pauseWhenHostLocked", label: msg("This machine is locked") },
  { key: "pauseWhenHostLowPower", label: msg("This machine is in low power mode") },
  { key: "pauseWhenClientLowPower", label: msg("Your device is in low power mode") },
  { key: "pauseWhenOnBattery", label: msg("Running on battery") },
];

const BACKGROUND_ACTIVITY_PROFILES = ["balanced", "performance", "battery-saver"] as const;

function formatInterval(seconds: number, locale: string | undefined) {
  const wholeMinutes = seconds >= 60 && seconds % 60 === 0;
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: wholeMinutes ? "minute" : "second",
  }).format(wholeMinutes ? seconds / 60 : seconds);
}

type BackgroundInterval =
  | "automaticGitFetchInterval"
  | "providerHealthRefreshInterval"
  | "hostPowerMonitorActiveInterval"
  | "hostPowerMonitorIdleInterval";

function resetBackgroundActivitySettings() {
  return {
    backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
  };
}

function backgroundActivityProfileSettings(profile: BackgroundActivityProfile) {
  return {
    backgroundActivity: {
      schemaVersion: 1 as const,
      profile,
      overrides: {},
    },
  };
}

function BackgroundActivityAdvancedDialog({
  open,
  onOpenChange,
  finalFocus,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly finalFocus: () => HTMLElement | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const canWriteSettings = useScopedSettingsWriteAllowed();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const activeProfile = resolvedBackgroundActivity.profile;
  const commitInterval =
    (key: BackgroundInterval) => (seconds: number, options: { onFailed: () => void }) =>
      updateSettings(
        backgroundActivityOverrideSettings(
          settings.backgroundActivity,
          resolvedBackgroundActivity,
          { [key]: Duration.seconds(seconds) },
        ),
        options,
      );
  const canReset = !Equal.equals(
    settings.backgroundActivity,
    DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
  );

  return (
    <Dialog open={open && canWriteSettings} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>
            <T>Background activity</T>
          </DialogTitle>
          <DialogDescription>
            <T>How often this machine checks for changes, and when it stops.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-6">
            <SettingsGroup variant="plain">
              <DialogRow
                title={<T>Start from</T>}
                control={
                  <Select
                    value={activeProfile}
                    onValueChange={(value) => {
                      if (
                        value === "balanced" ||
                        value === "performance" ||
                        value === "battery-saver"
                      ) {
                        updateSettings({
                          backgroundActivity: backgroundActivitySharedPolicySettings(
                            settings,
                            value,
                          ),
                        });
                      }
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Shared background policy`}>
                      <SelectValue>
                        {m(BACKGROUND_ACTIVITY_PROFILE_LABELS[activeProfile])}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {BACKGROUND_ACTIVITY_PROFILES.map((profile) => (
                        <SelectItem key={profile} value={profile}>
                          {m(BACKGROUND_ACTIVITY_PROFILE_LABELS[profile])}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
            </SettingsGroup>
            <section className="flex flex-col gap-1">
              <h3 className="text-sm font-medium">
                <T>Check every, in seconds</T>
              </h3>
              <SettingsGroup>
                <DialogRow
                  title={<T>Git</T>}
                  description={<T>Remote branches.</T>}
                  control={
                    <IntervalSecondsField
                      labels={{
                        decrease: gt`Decrease Git fetch interval`,
                        input: gt`Git fetch interval in seconds`,
                        increase: gt`Increase Git fetch interval`,
                      }}
                      value={durationToSeconds(
                        resolvedBackgroundActivity.automaticGitFetchInterval,
                      )}
                      min={0}
                      step={5}
                      onCommit={commitInterval("automaticGitFetchInterval")}
                    />
                  }
                />
                <DialogRow
                  title={<T>Providers</T>}
                  description={<T>Whether they work, their version and sign-in.</T>}
                  control={
                    <IntervalSecondsField
                      labels={{
                        decrease: gt`Decrease provider health interval`,
                        input: gt`Provider health interval in seconds`,
                        increase: gt`Increase provider health interval`,
                      }}
                      value={durationToSeconds(
                        resolvedBackgroundActivity.providerHealthRefreshInterval,
                      )}
                      min={0}
                      step={PROVIDER_HEALTH_INTERVAL_STEP_SECONDS}
                      onCommit={commitInterval("providerHealthRefreshInterval")}
                    />
                  }
                />
              </SettingsGroup>
            </section>
            <section className="flex flex-col gap-1">
              <h3 className="text-sm font-medium">
                <T>Pause when</T>
              </h3>
              <SettingsGroup>
                {BACKGROUND_ACTIVITY_BOOLEAN_OVERRIDES.map(({ key, label }) => (
                  <DialogRow
                    key={key}
                    title={m(label)}
                    control={
                      <Switch
                        checked={resolvedBackgroundActivity[key]}
                        onCheckedChange={(checked) =>
                          updateSettings(
                            backgroundActivityOverrideSettings(
                              settings.backgroundActivity,
                              resolvedBackgroundActivity,
                              { [key]: Boolean(checked) },
                            ),
                          )
                        }
                        aria-label={m(label)}
                      />
                    }
                  />
                ))}
              </SettingsGroup>
            </section>
            <section className="flex flex-col gap-1">
              <h3 className="text-sm font-medium">
                <T>Power checks</T>
              </h3>
              <p className="text-xs text-muted-foreground">
                <T>Seconds between checks for a change in power status.</T>
              </p>
              <SettingsGroup>
                <DialogRow
                  title={<T>While you use T3 Code</T>}
                  control={
                    <IntervalSecondsField
                      labels={{
                        decrease: gt`Decrease active host power interval`,
                        input: gt`Active host power interval in seconds`,
                        increase: gt`Increase active host power interval`,
                      }}
                      value={durationToSeconds(
                        resolvedBackgroundActivity.hostPowerMonitorActiveInterval,
                      )}
                      min={5}
                      step={5}
                      onCommit={commitInterval("hostPowerMonitorActiveInterval")}
                    />
                  }
                />
                <DialogRow
                  title={<T>While idle</T>}
                  control={
                    <IntervalSecondsField
                      labels={{
                        decrease: gt`Decrease idle host power interval`,
                        input: gt`Idle host power interval in seconds`,
                        increase: gt`Increase idle host power interval`,
                      }}
                      value={durationToSeconds(
                        resolvedBackgroundActivity.hostPowerMonitorIdleInterval,
                      )}
                      min={5}
                      step={30}
                      onCommit={commitInterval("hostPowerMonitorIdleInterval")}
                    />
                  }
                />
              </SettingsGroup>
            </section>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="ghost"
            disabled={!canReset}
            onClick={() => updateSettings(resetBackgroundActivitySettings())}
          >
            <T>Reset all</T>
          </Button>
          <Button onClick={() => onOpenChange(false)}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function DialogRow({
  title,
  description,
  control,
}: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly control: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center justify-between gap-4 py-2">
      <div className="min-w-0">
        <div className="text-sm">{title}</div>
        {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      </div>
      <div className="flex shrink-0 items-center">{control}</div>
    </div>
  );
}

export function BackgroundActivitySettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { scope, environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const isEnvironmentScope = scope.environmentIds.length === 1 && environmentId !== null;
  const [backgroundActivityDialogOpen, setBackgroundActivityDialogOpen] = useState(false);
  const profileTriggerRef = useRef<HTMLButtonElement>(null);
  const configureButtonRef = useRef<HTMLButtonElement>(null);
  const mixedBackgroundActivity = useScopedSettingsMixed(["backgroundActivity"]);
  const resolvedBackgroundActivity = resolveServerBackgroundActivitySettings(settings);
  const activeBackgroundActivityProfile = resolvedBackgroundActivity.profile;
  const backgroundActivityProfileOption = resolveBackgroundActivityProfileOption(settings);
  const backgroundActivityDescription =
    backgroundActivityProfileOption === "advanced"
      ? gt`Your own intervals, starting from ${{ profile: m(BACKGROUND_ACTIVITY_PROFILE_LABELS[activeBackgroundActivityProfile]) }}.`
      : m(BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS[resolvedBackgroundActivity.profile]);
  const gitSeconds = durationToSeconds(resolvedBackgroundActivity.automaticGitFetchInterval);
  const providerSeconds = durationToSeconds(
    resolvedBackgroundActivity.providerHealthRefreshInterval,
  );
  const canResetBackgroundActivity = !Equal.equals(
    settings.backgroundActivity,
    DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={["backgroundActivity"]}
      id={searchableSetting("background-activity").id}
      title={searchableSetting("background-activity").title}
      description={mixedBackgroundActivity ? undefined : backgroundActivityDescription}
      status={
        mixedBackgroundActivity ? null : (
          <span className="flex flex-wrap gap-x-4 gap-y-0.5 tabular-nums">
            <span>
              {gitSeconds === 0
                ? gt`Git: off`
                : gt`Git: every ${{ interval: formatInterval(gitSeconds, locale) }}`}
            </span>
            <span>
              {providerSeconds === 0
                ? gt`Providers: off`
                : gt`Providers: every ${{ interval: formatInterval(providerSeconds, locale) }}`}
            </span>
          </span>
        )
      }
      resetAction={
        canResetBackgroundActivity ? (
          <SettingResetButton
            ariaLabel={gt`Reset background activity to default`}
            onClick={() => updateSettings(resetBackgroundActivitySettings())}
          />
        ) : null
      }
      control={
        <>
          <Select
            value={mixedBackgroundActivity ? null : backgroundActivityProfileOption}
            onValueChange={(value) => {
              if (value === "advanced") {
                if (isEnvironmentScope) setBackgroundActivityDialogOpen(true);
                return;
              }
              if (value === "balanced" || value === "performance" || value === "battery-saver") {
                updateSettings(backgroundActivityProfileSettings(value));
              }
            }}
          >
            <SelectTrigger
              ref={profileTriggerRef}
              size="sm"
              aria-label={gt`Background activity profile`}
            >
              <SelectValue>
                {(value: BackgroundActivityProfileOption | null) =>
                  value === null
                    ? gt({ context: "values differ across targets" })`Mixed`
                    : m(BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS[value])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {BACKGROUND_ACTIVITY_PROFILES.map((profile) => (
                <SelectItem key={profile} value={profile}>
                  {m(BACKGROUND_ACTIVITY_PROFILE_LABELS[profile])}
                </SelectItem>
              ))}
              <SelectItem value="advanced" disabled={!isEnvironmentScope}>
                {isEnvironmentScope
                  ? m(BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS.advanced)
                  : gt`Custom (one environment)`}
              </SelectItem>
            </SelectPopup>
          </Select>
          {backgroundActivityProfileOption === "advanced" && isEnvironmentScope ? (
            <SharedTooltipTrigger
              render={
                <Button
                  ref={configureButtonRef}
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={gt`Configure advanced background activity`}
                  onClick={() => setBackgroundActivityDialogOpen(true)}
                >
                  <SettingsIcon className="size-4" />
                </Button>
              }
              label={
                <>
                  <T>Configure background activity</T>
                </>
              }
            />
          ) : null}
          <BackgroundActivityAdvancedDialog
            open={backgroundActivityDialogOpen && isEnvironmentScope}
            onOpenChange={setBackgroundActivityDialogOpen}
            finalFocus={() => configureButtonRef.current ?? profileTriggerRef.current}
          />
        </>
      }
    />
  );
}
