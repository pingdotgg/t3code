import {
  CrossReviewFilesMode,
  CrossReviewSettingsPatch,
  crossReviewersFor,
  isCrossReviewProviderReady,
  type CrossReviewMaxRounds,
  type CrossReviewSettings,
  type EnvironmentId,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { CrossReviewerPicker, withCrossReviewer } from "../chat/CrossReviewReviewer";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const DEFAULTS = DEFAULT_UNIFIED_SETTINGS.crossReview;
const ROUND_CHOICES: ReadonlyArray<CrossReviewMaxRounds> = [1, 2, 3, 4, 5, "untilClean"];

const FILE_MODE_LABELS: Record<CrossReviewFilesMode, string> = {
  off: msg("Don't save"),
  local: msg("Keep out of git"),
  git: msg("Commit with the project"),
};
const FILE_MODE_DESCRIPTIONS: Record<CrossReviewFilesMode, string> = {
  off: msg("Reviews stay in K2 Code."),
  local: msg("Each review is saved as Markdown in the project. Git ignores it on this machine."),
  git: msg("Each review is saved as Markdown in the project, for git to track."),
};

const isValidPatch = Schema.is(CrossReviewSettingsPatch);

export function CrossReviewSettingsSection() {
  const { scope, connectedEnvironments, environment } = useSettingsScope();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (candidate) => candidate.serverConfig?.environment.capabilities.crossReview !== true,
    )
  )
    return null;
  return <CrossReviewRows environmentId={environment?.environmentId ?? null} />;
}

function CrossReviewRows({ environmentId }: { readonly environmentId: EnvironmentId | null }) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const allSettings = useScopedSettings();
  const settings = allSettings.crossReview;
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["crossReview"]);
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environmentId === null ? undefined : providersByEnvironment.get(environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const update = (patch: Partial<CrossReviewSettings>) => updateSettings({ crossReview: patch });
  const instanceEntries = providerInstanceEntriesFor(providers, allSettings, null).filter((entry) =>
    providers.some(
      (provider) =>
        provider.instanceId === entry.instanceId && isCrossReviewProviderReady(provider),
    ),
  );
  const reviewers = crossReviewersFor(
    providers.filter((provider) =>
      instanceEntries.some((entry) => entry.instanceId === provider.instanceId),
    ),
    null,
    settings.reviewers,
  );
  const sameKind = (instanceId: string) => {
    const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
    return instanceEntries.filter((entry) => entry.driverKind === driver);
  };
  const roundsLabel = (rounds: CrossReviewMaxRounds) =>
    rounds === "untilClean"
      ? gt`Until reviewers find nothing new`
      : gt`${plural({ count: rounds }, { one: part`${{ count: rounds }} round`, other: part`${{ count: rounds }} rounds` })}`;

  return (
    <SettingsSection id="cross-review" title={gt`Cross-review`}>
      <SettingsRow
        serverScoped
        settingKeys={["crossReview"]}
        settingField="reviewers"
        mixed={mixed}
        {...setting("cross-review-reviewers")}
        description={
          <T>
            The model and effort each provider reviews with. A thread's own provider sits out unless
            the next setting is on.
          </T>
        }
        resetAction={
          settings.reviewers.length > 0 ? (
            <SettingResetButton
              ariaLabel={gt`Review with each provider's default model`}
              tooltip={gt`Review with each provider's default model`}
              onClick={() => update({ reviewers: [] })}
            />
          ) : null
        }
      >
        {environmentId === null || mixed ? null : reviewers.length === 0 ? (
          <p className="pb-2 text-muted-foreground text-xs">
            <T>No provider is ready to review. Turn one on in Providers.</T>
          </p>
        ) : (
          <ul className="space-y-1.5 pb-2">
            {reviewers.map((reviewer) => (
              <li key={reviewer.instanceId}>
                <CrossReviewerPicker
                  environmentId={environmentId}
                  selection={reviewer}
                  instanceEntries={sameKind(reviewer.instanceId)}
                  providers={providers}
                  settings={allSettings}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onChange={(next) =>
                    update({ reviewers: withCrossReviewer(settings.reviewers, providers, next) })
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </SettingsRow>
      <SettingsRow
        serverScoped
        settingKeys={["crossReview"]}
        settingField="includeImplementer"
        mixed={mixed}
        {...setting("cross-review-include-implementer")}
        description={
          <T>
            The thread's own model also reviews, in a thread of its own, so it reads the change
            without its earlier reasoning.
          </T>
        }
        control={
          <ScopedSwitch
            settingKeys={["crossReview"]}
            checked={settings.includeImplementer}
            onCheckedChange={(includeImplementer) => update({ includeImplementer })}
            aria-label={gt`Also review with the thread's model`}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["crossReview"]}
        settingField="maxRounds"
        mixed={mixed}
        {...setting("cross-review-rounds")}
        description={
          <T>
            How many times reviewers look again after the agent applies their findings. A
            cross-review also ends when they find nothing new.
          </T>
        }
        resetAction={
          settings.maxRounds !== DEFAULTS.maxRounds ? (
            <SettingResetButton
              ariaLabel={gt`Reset cross-review rounds to default`}
              onClick={() => update({ maxRounds: DEFAULTS.maxRounds })}
            />
          ) : null
        }
        control={
          <Select
            value={mixed ? null : String(settings.maxRounds)}
            onValueChange={(value) => {
              const choice = ROUND_CHOICES.find((candidate) => String(candidate) === value);
              if (choice !== undefined) update({ maxRounds: choice });
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-auto" aria-label={gt`Rounds`}>
              <SelectValue>{mixed ? gt`Mixed` : roundsLabel(settings.maxRounds)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {ROUND_CHOICES.map((choice) => (
                <SelectItem key={choice} hideIndicator value={String(choice)}>
                  {roundsLabel(choice)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["crossReview"]}
        settingField="askEachStep"
        mixed={mixed}
        {...setting("cross-review-ask-each-step")}
        description={
          <T>
            Pause when reviews come in and after each round, so you choose which findings reach the
            agent and whether to review again.
          </T>
        }
        control={
          <ScopedSwitch
            settingKeys={["crossReview"]}
            checked={settings.askEachStep}
            onCheckedChange={(askEachStep) => update({ askEachStep })}
            aria-label={gt`Ask before each step`}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["crossReview"]}
        settingField="files"
        mixed={mixed}
        {...setting("cross-review-files")}
        description={m(FILE_MODE_DESCRIPTIONS[settings.files])}
        resetAction={
          settings.files !== DEFAULTS.files ? (
            <SettingResetButton
              ariaLabel={gt`Reset review files to default`}
              onClick={() => update({ files: DEFAULTS.files })}
            />
          ) : null
        }
        control={
          <Select
            value={mixed ? null : settings.files}
            onValueChange={(files) => {
              if (files !== null) update({ files });
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-auto" aria-label={gt`Review files`}>
              <SelectValue>
                {(files: CrossReviewFilesMode | null) =>
                  files === null ? gt`Mixed` : m(FILE_MODE_LABELS[files])
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {CrossReviewFilesMode.literals.map((files) => (
                <SelectItem key={files} hideIndicator value={files}>
                  {m(FILE_MODE_LABELS[files])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {settings.files === "off" ? null : (
        <ReviewFolderRow
          key={settings.folder}
          folder={settings.folder}
          mixed={mixed}
          onCommit={(folder) => update({ folder })}
        />
      )}
    </SettingsSection>
  );
}

function ReviewFolderRow(props: {
  readonly folder: string;
  readonly mixed: boolean;
  readonly onCommit: (folder: string) => void;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const [draft, setDraft] = useState(props.folder);
  const trimmed = draft.trim();
  const valid = isValidPatch({ folder: trimmed });
  const commit = () => {
    if (trimmed === props.folder) return;
    if (valid) props.onCommit(trimmed);
    else setDraft(props.folder);
  };
  return (
    <SettingsRow
      serverScoped
      settingKeys={["crossReview"]}
      settingField="folder"
      mixed={props.mixed}
      {...setting("cross-review-folder")}
      description={
        valid
          ? gt`A path inside the project. Each cross-review gets a folder of its own here.`
          : gt`Use a path inside the project, such as docs/reviews.`
      }
      resetAction={
        props.folder !== DEFAULTS.folder ? (
          <SettingResetButton
            ariaLabel={gt`Reset review folder to default`}
            onClick={() => props.onCommit(DEFAULTS.folder)}
          />
        ) : null
      }
      control={
        <Input
          size="sm"
          className="w-full sm:w-48"
          value={draft}
          aria-invalid={!valid}
          aria-label={gt`Review folder`}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) commit();
          }}
        />
      }
    />
  );
}
