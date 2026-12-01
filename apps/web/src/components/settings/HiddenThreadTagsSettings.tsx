import { useState } from "react";
import {
  checkHiddenThreadTag,
  hiddenThreadTagsUnion,
} from "@t3tools/client-runtime/state/hidden-thread-tags";
import * as Equal from "effect/Equal";
import { T, useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/**
 * The tag filter: a switch, and the tags it hides. With several environments selected, the list
 * shows every tag any of them hides, and an edit saves that list to all of them.
 */
export function HiddenThreadTagsRows() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const { targets } = useSettingsScope();
  const updateSettings = useUpdateScopedSettings();
  const saved = hiddenThreadTagsUnion(
    targets.map((target) => ({ environmentId: target.environmentId, settings: target.settings })),
  );
  // Edits build on the last list sent, so a second edit before the first echoes back keeps it.
  const [sent, setSent] = useState<ReadonlyArray<string> | null>(null);
  if (sent !== null && Equal.equals(sent, saved)) setSent(null);
  const tags = sent ?? saved;
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const save = (next: ReadonlyArray<string>) => {
    setSent(next);
    updateSettings({ hiddenThreadTags: [...next] }, { onFailed: () => setSent(null) });
  };
  const add = () => {
    const checked = checkHiddenThreadTag(draft, tags);
    switch (checked._tag) {
      case "empty":
        return;
      case "invalid":
        setProblem(gt("A tag is one line of up to 64 characters."));
        return;
      case "duplicate":
        setProblem(gt("{tag} is already in the list.", { tag: checked.tag }));
        return;
      case "valid":
        setProblem(null);
        setDraft("");
        save([...tags, checked.tag]);
    }
  };

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["hideTaggedThreads"]}
        {...searchableSetting("hide-tagged-threads")}
        description={gt(
          "Threads with the tags below do not appear in thread lists. Agents add tags when they start background threads.",
        )}
        control={
          <ScopedSwitch
            settingKeys={["hideTaggedThreads"]}
            checked={settings.hideTaggedThreads}
            onCheckedChange={(checked) => updateSettings({ hideTaggedThreads: Boolean(checked) })}
            aria-label={gt("Hide tagged threads")}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["hiddenThreadTags"]}
        {...searchableSetting("hidden-thread-tags")}
        description={gt("Tags match by exact spelling and case.")}
      >
        <div className="flex flex-col gap-2 pt-3 pb-2">
          {tags.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5" aria-label={gt("Hidden tags")}>
              {tags.map((tag) => (
                <li
                  key={tag}
                  className="flex items-center gap-1 rounded-md border bg-muted/40 ps-2 text-sm"
                >
                  <span className="max-w-64 truncate">{tag}</span>
                  <Button
                    variant="ghost-muted"
                    size="icon-sm"
                    aria-label={gt("Remove tag {tag}", { tag })}
                    onClick={() => save(tags.filter((candidate) => candidate !== tag))}
                  >
                    <XIcon />
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>No hidden tags.</T>
            </p>
          )}
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              add();
            }}
          >
            <Input
              nativeInput
              size="sm"
              className="w-full sm:w-56"
              aria-label={gt("Tag to hide")}
              placeholder={gt("Add a tag, such as {example}", { example: "studio" })}
              spellCheck={false}
              autoCapitalize="none"
              value={draft}
              aria-invalid={problem !== null || undefined}
              onChange={(event) => {
                setDraft(event.target.value);
                setProblem(null);
              }}
            />
            <Button type="submit" variant="ghost-muted" size="compact">
              <PlusIcon />
              <T>Add tag</T>
            </Button>
          </form>
          {problem !== null ? (
            <p role="alert" className="text-xs text-destructive-foreground">
              {problem}
            </p>
          ) : null}
        </div>
      </SettingsRow>
    </>
  );
}
