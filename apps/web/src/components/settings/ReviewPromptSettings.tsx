import { T, useGT } from "gt-react";
import { useState } from "react";

import {
  DEFAULT_REVIEW_PROMPT_TEMPLATE,
  REVIEW_PROMPT_PLACEHOLDERS,
} from "../kanban/kanbanReviewPrompt";
import { useKanbanStore } from "../kanban/kanbanStore";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** The first message the board's Start review sends, kept with the board on this computer. */
export function ReviewPromptSettingsSection() {
  const gt = useGT();
  const saved = useKanbanStore((state) => state.reviewPromptTemplate);
  const setTemplate = useKanbanStore((state) => state.setReviewPromptTemplate);
  const screenshots = useKanbanStore((state) => state.reviewScreenshots);
  const setScreenshots = useKanbanStore((state) => state.setReviewScreenshots);
  const [draft, setDraft] = useState(saved ?? DEFAULT_REVIEW_PROMPT_TEMPLATE);
  const current = saved ?? DEFAULT_REVIEW_PROMPT_TEMPLATE;
  return (
    <SettingsSection
      id="review-prompt"
      title={gt`Review prompt`}
      description={
        <T>The first message a review thread sends when you click Start review on the board.</T>
      }
    >
      <div className="flex flex-col gap-2 px-4 py-3">
        <Textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          aria-label={gt`Review prompt template`}
          rows={7}
        />
        <p className="text-xs text-muted-foreground">
          <T>Placeholders:</T>{" "}
          <span className="font-mono">
            {REVIEW_PROMPT_PLACEHOLDERS.map((name) => `{{${name}}}`).join(" ")}
          </span>
        </p>
        <div className="flex justify-end gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={saved === null}
            onClick={() => {
              setTemplate(null);
              setDraft(DEFAULT_REVIEW_PROMPT_TEMPLATE);
            }}
          >
            <T>Reset to default</T>
          </Button>
          <Button
            size="sm"
            disabled={draft.trim().length === 0 || draft === current}
            onClick={() => setTemplate(draft === DEFAULT_REVIEW_PROMPT_TEMPLATE ? null : draft)}
          >
            <T>Save</T>
          </Button>
        </div>
      </div>
      <SettingsRow
        title={gt`Screenshots of the changed pages`}
        description={gt`The agent opens the pages the request touches in the preview, on desktop and on the iPhone 12 Pro size, and adds the screenshots to its summary.`}
        control={
          <Switch
            checked={screenshots}
            onCheckedChange={(checked) => setScreenshots(Boolean(checked))}
            aria-label={gt`Screenshots of the changed pages`}
          />
        }
      />
    </SettingsSection>
  );
}
