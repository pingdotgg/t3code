import { parseCustomUrlSchemeRule } from "@t3tools/shared/customUrlSchemes";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { useGT } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useUpdateScopedSettings } from "./useScopedSettings";

const MAX_RULES = 50;

export function CustomUrlSchemeRulesSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const rules = useClientSettings((settings) => settings.customUrlSchemeRules);
  const updateSettings = useUpdateScopedSettings();
  const [draft, setDraft] = useState("");
  const parsed = parseCustomUrlSchemeRule(draft);
  const trimmed = draft.trim();
  const error =
    trimmed === "" || parsed.ok
      ? null
      : parsed.error === "blocked-scheme"
        ? gt`This scheme can never be allowed.`
        : parsed.error === "needs-exact-rule"
          ? gt`This scheme needs an exact rule: a host and path with no wildcards.`
          : gt`Use the form myapp://host/path/*`;
  const canAdd = parsed.ok && !rules.includes(trimmed) && rules.length < MAX_RULES;
  const add = () => {
    if (!canAdd) return;
    updateSettings({ customUrlSchemeRules: [...rules, trimmed] });
    setDraft("");
  };

  return (
    <SettingsRow
      {...searchableSetting("custom-url-scheme-rules")}
      devicePreference
      description={gt`Chat links that start with another app's scheme, like myapp://open/thing, do nothing unless a rule allows them. * matches any text. Add ?* or #* to also allow a query or fragment. T3 Code asks before a rule's first link opens each time it starts.`}
      status={error ?? undefined}
      resetAction={
        rules.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Remove all custom link rules`}
            onClick={() => updateSettings({ customUrlSchemeRules: [] })}
          />
        ) : null
      }
    >
      <div className="mt-3 flex flex-col gap-2">
        {rules.map((rule) => (
          <div key={rule} className="flex items-center justify-between gap-2">
            <code className="min-w-0 truncate font-mono text-xs">{rule}</code>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Remove rule ${rule}`}
              onClick={() =>
                updateSettings({ customUrlSchemeRules: rules.filter((other) => other !== rule) })
              }
            >
              <Trash2 />
            </Button>
          </div>
        ))}
        <div className="flex gap-2">
          <Input
            nativeInput
            size="sm"
            className="min-w-0 flex-1"
            aria-label={gt`New custom link rule`}
            placeholder="portfolio://ws/*"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={200}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") add();
            }}
          />
          <Button size="sm" variant="outline" disabled={!canAdd} onClick={add}>
            {gt`Add`}
          </Button>
        </div>
      </div>
    </SettingsRow>
  );
}
