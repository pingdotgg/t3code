import { useGT } from "gt-react";

import {
  DEFAULT_GITHUB_ACTIVITY_ENABLED,
  DEFAULT_GITHUB_ACTIVITY_PALETTE,
  GITHUB_ACTIVITY_LEVELS,
  type GitHubActivityPalette,
  useGitHubActivityEnabled,
  useGitHubActivityPalette,
} from "../../githubActivityPreferences";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function PaletteSwatch(props: { readonly palette: GitHubActivityPalette }) {
  return (
    <span aria-hidden className="flex gap-px">
      {GITHUB_ACTIVITY_LEVELS[props.palette].slice(1).map((color) => (
        <span
          key={color}
          className="size-2 rounded-xs ring-1 ring-foreground/10 ring-inset"
          style={{ backgroundColor: color }}
        />
      ))}
    </span>
  );
}

export function GitHubActivitySettingsRows() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [enabled, setEnabled] = useGitHubActivityEnabled();
  const [palette, setPalette] = useGitHubActivityPalette();

  return (
    <>
      <SettingsRow
        {...searchableSetting("github-activity")}
        description={gt`Your contribution graph, at the bottom of the sidebar.`}
        resetAction={
          enabled !== DEFAULT_GITHUB_ACTIVITY_ENABLED ? (
            <SettingResetButton
              ariaLabel={gt`Reset GitHub activity to default`}
              onClick={() => setEnabled(DEFAULT_GITHUB_ACTIVITY_ENABLED)}
            />
          ) : null
        }
        control={
          <Switch
            checked={enabled}
            onCheckedChange={(checked) => setEnabled(Boolean(checked))}
            aria-label={gt`Show GitHub activity`}
          />
        }
      />
      {enabled ? (
        <SettingsRow
          {...searchableSetting("github-activity-colors")}
          description={gt`Your theme's colors, or the green GitHub uses.`}
          resetAction={
            palette !== DEFAULT_GITHUB_ACTIVITY_PALETTE ? (
              <SettingResetButton
                ariaLabel={gt`Reset GitHub activity colors to default`}
                onClick={() => setPalette(DEFAULT_GITHUB_ACTIVITY_PALETTE)}
              />
            ) : null
          }
          control={
            <ToggleGroup
              aria-label={gt`GitHub activity colors`}
              variant="segmented"
              value={[palette]}
              onValueChange={(next) => {
                if (next[0] === "theme" || next[0] === "green") setPalette(next[0]);
              }}
            >
              <Toggle value="theme">
                <PaletteSwatch palette="theme" />
                {gt({ context: "use the app theme's colors" })`Theme`}
              </Toggle>
              <Toggle value="green">
                <PaletteSwatch palette="green" />
                {gt({ context: "GitHub's green color" })`Green`}
              </Toggle>
            </ToggleGroup>
          }
        />
      ) : null}
    </>
  );
}
