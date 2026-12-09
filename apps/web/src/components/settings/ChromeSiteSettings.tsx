import { useGT } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** A pattern, not prose: the same in every language. */
const SITE_EXAMPLE = "*.example.com";

/** What a typed site becomes in the list: an origin as typed, a host or `*.domain` lowercased. */
const normalizeSite = (raw: string): string | null => {
  const value = raw.trim().replace(/\/+$/, "");
  if (value === "") return null;
  if (value.includes("://")) {
    const url = URL.parse(value);
    return url !== null && (url.protocol === "http:" || url.protocol === "https:")
      ? url.origin
      : null;
  }
  return /^(\*\.)?[a-z0-9.-]+(:\d+)?$/i.test(value) ? value.toLowerCase() : null;
};

function SiteList(props: {
  readonly sites: ReadonlyArray<string>;
  readonly onRemove: (site: string) => void;
}) {
  const gt = useGT();
  if (props.sites.length === 0) return null;
  return (
    <ul className="grid gap-1 text-xs">
      {props.sites.map((site) => (
        <li key={site} className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 truncate font-medium text-foreground">{site}</span>
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            onClick={() => props.onRemove(site)}
          >
            {gt({ context: "verb, removes a site from a list" })`Remove`}
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** Which sites agents may use in the user's Chrome without asking, and which never. */
export function ChromeSiteSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [draft, setDraft] = useState("");
  const allowed = settings.chromeAllowedSites;
  const blocked = settings.chromeBlockedSites;
  const pending = normalizeSite(draft);

  const block = () => {
    if (pending === null) return;
    if (!blocked.includes(pending)) updateSettings({ chromeBlockedSites: [...blocked, pending] });
    setDraft("");
  };

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["chromeAllowedSites"]}
        {...searchableSetting("chrome-allowed-sites")}
        title={gt`Always allowed sites`}
        description={gt`Agents use these sites in your Chrome without asking. Other sites ask the first time in each agent session.`}
      >
        <SiteList
          sites={allowed}
          onRemove={(site) =>
            updateSettings({ chromeAllowedSites: allowed.filter((entry) => entry !== site) })
          }
        />
      </SettingsRow>
      <SettingsRow
        serverScoped
        settingKeys={["chromeBlockedSites"]}
        {...searchableSetting("chrome-blocked-sites")}
        title={gt`Blocked sites`}
        description={gt`Agents never use these sites in your Chrome, even in tabs you share. Enter a site such as https://bank.example, a host, or *.example.com for every subdomain.`}
      >
        <form
          className="flex min-w-0 items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            block();
          }}
        >
          <Input
            size="sm"
            aria-label={gt`Site to block`}
            aria-invalid={(draft.trim() !== "" && pending === null) || undefined}
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            placeholder={SITE_EXAMPLE}
            className="min-w-0 flex-1"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" disabled={pending === null}>
            {gt({ context: "verb, adds a site to the block list" })`Block`}
          </Button>
        </form>
        <SiteList
          sites={blocked}
          onRemove={(site) =>
            updateSettings({ chromeBlockedSites: blocked.filter((entry) => entry !== site) })
          }
        />
      </SettingsRow>
    </>
  );
}
