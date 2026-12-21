import type { MessageResolver } from "../../i18n/messages";
import { msg, T, useGT, useMessages } from "gt-react";
import { isElectron } from "../../env";
import { useClientSettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import {
  FORK_RELEASE_TAG,
  forkUpdateActionLabel,
  resolveForkUpdateAction,
  runForkUpdateAction,
  useForkReleaseStatus,
  type ForkUpdateAction,
} from "../../lib/forkRelease";
import { ThreadMotionSettings } from "./ThreadMotionSettings";
import { PeekFilesByDefaultSetting } from "./PeekFilesByDefaultSetting";
import { useTypeToCite } from "../../lib/forkTypeToCite";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  SettingsUnavailableGroup,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { AdvancedSettings } from "./AdvancedSettings";
import { NewThreadMachineSettings } from "./NewThreadMachineSettings";
import { PanelTabSettings } from "./PanelTabSettings";
import { SidebarDisplaySettings } from "./SidebarDisplaySettings";
import { YosiGroupImportSetting } from "./YosiGroupImportSetting";

const FORK_REPOSITORY_URL = "https://github.com/Dylan-Grinboju/t3code";

const FORK_FEATURES = [
  {
    title: msg("Thread animations"),
    description: msg(
      "In Chat, turn on Thread animations for the sidebar, Settings and conversations. One slider controls all three.",
    ),
  },
  {
    title: msg("Panel animations"),
    description: msg(
      "Under Appearance, set how long Bot settings, Bot work and Shift-click Peek take to open and close. Task cards use the same timing when you expand or collapse their details.",
    ),
  },
  {
    title: msg("Waiting reviews"),
    description: msg(
      "See how many reviews need you beside the bot’s name. Expand the strip above the composer to draft an update request.",
    ),
  },
  {
    title: msg("Manual bot sync"),
    description: msg(
      "Set a background sync command in Bot settings. Click Sync now in that bot’s header to run the command on its host. The header shows when it finishes and lets you retry a failed sync.",
    ),
  },
  {
    title: msg("Task cards in chat"),
    description: msg(
      "Expand a front-desk card to load previews for its first three Jira links. Hover a Jira link or pull request to see its preview. Select text to cite it, answer a decision in place, or click Start to launch a work thread and View thread to open it.",
    ),
  },
  {
    title: msg("Native review skills"),
    description: msg(
      "Review skills can run their own native reviewers from a chat or bot without creating extra T3 projects. In Review Inbox, open Work or follow the review link to read its dedicated conversation. It stays out of the sidebar, including after settlement.",
    ),
  },
  {
    title: msg("Persistent bots"),
    description: msg(
      "Right-click a chat in the sidebar or open its title menu to make it a bot, then search skills by name. Its skill governs delegation, conversation handoffs and reporting, and is read once per session; after editing it, use Reload skill in Bot settings to start a fresh session with your next message. You can also ask an agent to make a chat a bot for you. Only persistent bots appear above the other sidebar threads. In Quiet, open Work to see background workers or conversations that need your input. You can keep chatting while background workers run, and open a worker as a normal conversation even after it finishes. Compact bot rows show live status and expand when they need you. Use Bot settings to change the objective, pick an icon and color, review the suggested per-bot state path or switch to Activity for tool details and integration cards. When the skill file changes after your last message, click Reload in the chat header. Use thread Automations to schedule checks.",
    ),
    details: msg(
      "The completed-turn limit in Bot settings defaults to 0, which disables turn-based restarts. Archived chats are hidden in Bot Work.",
    ),
  },
  {
    title: msg("CLI permissions for integrations"),
    description: msg(
      "Local integrations can use t3 auth session issue --runtime-mode-ceiling auto to open Auto threads. Without that option, MCP connections keep requiring approval.",
    ),
  },
  {
    title: msg("Sidebar status strip"),
    description: msg(
      "With the sidebar closed, a thin strip of thread status icons can stay along the left edge. Set it under Sidebar above.",
    ),
  },
  {
    title: msg("Hover to reveal the sidebar"),
    description: msg(
      "Move the pointer to the left edge of the window and the sidebar slides in over the chat. It stays open over the project filter and hides when the pointer leaves both.",
    ),
  },
  {
    title: msg("Hide sidebar toolbar"),
    description: msg(
      "Under Sidebar above, hide the row above the bots and use the Search and project filter icons at the top of the sidebar.",
    ),
  },
  {
    title: msg("Usage bars"),
    description: msg(
      "The sidebar footer shows Codex weekly, Claude session and Claude weekly limits. The bar is what's left (or what's used, set above), the line is where even spending would be, and the number on the right is the bar's percent, amber when you're spending faster than even. Hover for a forecast; click to open Usage.",
    ),
  },
  {
    title: msg("Maximized panels keep the chat"),
    description: msg(
      "Double-click a right panel tab to maximize it, then drag the floating chat by its dots to any edge or drag its sides to resize; position and width are remembered on this device. Click its title to show or fold the conversation, or focus the title and press Enter or Space. Minimize it into a robot at the same edge with the minus button or by shrinking it, and click the robot to restore it; the first tab opens the chat full size.",
    ),
  },
  {
    title: msg("Machines in the new thread picker"),
    description: msg(
      "Hide a connected machine's projects from New thread in… until you type. In the picker, Ctrl+Tab (or the footer button) steps through one machine at a time.",
    ),
  },
  {
    title: msg("Thread links"),
    description: msg(
      "Thread details list the GitHub pull requests and Jira issues mentioned in the thread, newest first. The Pull requests section shows the linked PR with its status and actions alongside other PRs mentioned in chat. Each PR appears once. Hide links from the card's right-click menu. Jira previews start loading when links in chat or thread details come into view. Hover to see the status, summary, assignee and last update using the environment’s signed-in Atlassian CLI.",
    ),
  },
  {
    title: msg("Shelf and Peek"),
    description: msg(
      "The shelf below thread details keeps screenshots and text you pin beside Cite. Select a text pin to return to its source. Pins stay on this device. Shift-click a file or thread reference to peek. Under Chat, turn on Peek files by default to swap click and Shift-click for files.",
    ),
  },
  {
    title: msg("Full screen right panel"),
    description: msg(
      "With Always open the right panel full screen on under Panel tabs above, the right panel opens maximized whenever it shows a tab, and with Open subagents as tabs on, a new subagent opens the panel that way with the main chat in view. Restore panel size un-maximizes it until the panel closes.",
    ),
  },
  {
    title: msg("Back and Forward through tabs"),
    description: msg(
      "Turn on Back and Forward through tabs under Panel tabs to retrace browser pages, panel tabs and chats in the order you visited them. Use the mouse side buttons, navigation shortcuts or a swipe. Closed tabs are skipped.",
    ),
  },
  {
    title: msg("Panel tab size"),
    description: msg(
      "Make the tabs along the top of the right panel taller with larger text. Set it under Panel tabs above.",
    ),
  },
  {
    title: msg("Subagents in other projects"),
    description: msg(
      "An agent's delegate_task can start a subagent in another project on the same machine, so it works in that repository and still reports back to the thread that started it.",
    ),
  },
  {
    title: msg("Threads as tabs"),
    description: msg(
      "Open threads as right panel tabs beside the main chat: Thread in the panel's + menu (N) starts one in the main thread's checkout, which you can change from the tab while it is empty (New worktree… makes it the main chat, then pick it under Run context), and Open as tab in a sidebar thread's right-click menu opens an existing one, from any project on the same machine. With Open subagents as tabs on under Panel tabs above, subagent threads an agent starts open as tabs of their parent, including ones an agent starts in another project. Subagent tabs close once their threads are archived or deleted. The details button in a tab's title bar opens that thread's own details card (git, automations, lineage, shelf). The arrow on a tab makes it the main chat, and the X beside the main chat's title closes it, putting the next thread tab in its place.",
    ),
  },
  {
    title: msg("Chat tab status"),
    description: msg(
      "Thread, subagent and side-chat tabs follow the sidebar status: a green bubble for an unread completion clears when you view the chat. Working, Connecting and Waiting appear as labels; approval and input requests keep their sidebar colors until you respond.",
    ),
  },
  {
    title: msg("Rendered markdown in pull requests"),
    description: msg(
      "In a pull request's Code tab, markdown files have a Preview button in their header that shows the file as rendered at the pull request's latest version.",
    ),
  },
  {
    title: msg("Right Arrow accepts prompt suggestions"),
    description: msg(
      "When the empty composer shows a suggested prompt, Right Arrow fills it in, the same as Tab.",
    ),
  },
  {
    title: msg("Citation and Peek cues"),
    description: msg(
      "Cite a passage to see it land in the composer. Press Escape in Peek to briefly outline the reference you opened.",
    ),
  },
  {
    title: msg("Type to cite"),
    description: msg(
      "With Type to cite on under Chat above, select text in a response and start typing: it cites the selection, the same as Cite, and what you type becomes the citation's comment.",
    ),
  },
  {
    title: msg("Editable drafts"),
    description: msg(
      "When an agent ends with a draft of a Slack reply, review comment or other message, it shows as a card you can edit in place. Press Send or ⌘↵ (Ctrl+Enter elsewhere) to have the agent post it exactly as written, Esc to undo your edits, or Discard to hide the card.",
    ),
  },
  {
    title: msg("Fork releases"),
    description: msg(
      "Use the sidebar or the Release row here to download and install fork releases on Mac and Windows. When you update a linked computer running this build or later, it uses the same fork installer and restarts after confirmation.",
    ),
  },
] as const;

function describeAction(
  action: ForkUpdateAction | null,
  checkFailed: boolean,
  installFailure: string | null,
  resolve: MessageResolver,
) {
  if (action === null)
    return resolve(
      msg("Development build. Update checks run only in builds from the fork's release workflow."),
    );
  switch (action.kind) {
    case "install":
      if (action.busy)
        return resolve(msg`Installing ${{ tag: action.tag }}. T3 Code will restart.`);
      if (installFailure)
        return resolve(
          msg`The last install of ${{ tag: action.tag }} failed. ${{ installFailure }}`,
        );
      return resolve(
        msg`${{ tag: action.tag }} is downloaded. Install it to restart into it. The download is removed after 24 hours.`,
      );
    case "download":
      return action.busy
        ? resolve(msg`Downloading ${{ tag: action.release.tag }}…`)
        : resolve(msg`${{ tag: action.release.tag }} is available.`);
    case "open":
      return resolve(msg`${{ tag: action.release.tag }} is available.`);
    case "check":
      if (action.busy) return resolve(msg("Checking for a newer release…"));
      return checkFailed
        ? resolve(msg("Could not reach GitHub to check for a newer release."))
        : resolve(msg("You have the latest release."));
  }
}

function SlackLinkTrustSetting() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const disabled = !isElectron;
  const trustSlackLinks = useClientSettings((settings) => settings.browserTrustSlackLinks);
  const updateSettings = useUpdatePrimarySettings();

  return (
    <SettingsRow
      {...setting("browser-trust-slack-links")}
      description={gt`Allow pages in the built-in browser to open the Slack app without asking each time.`}
      resetAction={
        !disabled && trustSlackLinks ? (
          <SettingResetButton
            ariaLabel={gt`Reset Slack link trust to default`}
            onClick={() => updateSettings({ browserTrustSlackLinks: false })}
          />
        ) : null
      }
      control={
        <Switch
          disabled={disabled}
          checked={trustSlackLinks}
          onCheckedChange={(checked) =>
            updateSettings({ browserTrustSlackLinks: Boolean(checked) })
          }
          aria-label={gt`Always trust Slack links`}
        />
      }
    />
  );
}

function TypeToCiteSetting() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [typeToCite, setTypeToCite] = useTypeToCite();

  return (
    <SettingsRow
      {...setting("fork-type-to-cite")}
      description={gt`Typing while text in a response is selected cites it and starts its comment, as if you pressed Cite. Off by default, as upstream.`}
      resetAction={
        typeToCite ? (
          <SettingResetButton
            ariaLabel={gt`Reset type to cite to default`}
            onClick={() => setTypeToCite(false)}
          />
        ) : null
      }
      control={
        <Switch
          checked={typeToCite}
          onCheckedChange={(checked) => setTypeToCite(Boolean(checked))}
          aria-label={gt`Type to cite`}
        />
      }
    />
  );
}

export function ForkSettingsPanel() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const messages = useMessages();
  const snapshot = useForkReleaseStatus();
  const action = resolveForkUpdateAction(snapshot);

  return (
    <SettingsPageContainer>
      <SettingsSection id="fork-release" title={gt`Release`}>
        <SettingsRow
          {...setting("fork-version")}
          title={
            <span className="inline-flex items-baseline gap-2">
              <span>
                <T>Version</T>
              </span>
              <code className="text-2xs font-medium text-muted-foreground">
                {FORK_RELEASE_TAG || "dev"}
              </code>
            </span>
          }
          description={describeAction(
            action,
            snapshot.status.kind === "failed",
            snapshot.local?.message ?? null,
            messages,
          )}
          control={
            action === null ? null : (
              <Button
                size="sm"
                variant={action.kind === "check" ? "outline" : "default"}
                disabled={"busy" in action && action.busy}
                onClick={() => runForkUpdateAction(action)}
              >
                {forkUpdateActionLabel(action, messages)}
              </Button>
            )
          }
        />
        <SettingsRow
          {...setting("fork-repository")}
          title={gt`Repository`}
          description={gt`Dylan-Grinboju/t3code on GitHub: source, issues and releases.`}
          control={
            <Button
              size="sm"
              variant="outline"
              onClick={() => void ensureLocalApi().shell.openExternal(FORK_REPOSITORY_URL)}
            >
              <T>Open on GitHub</T>
            </Button>
          }
        />
      </SettingsSection>
      <SettingsSection id="fork-sidebar" title={gt`Sidebar`}>
        <SidebarDisplaySettings />
      </SettingsSection>
      <SettingsSection id="fork-panel-tabs" title={gt`Panel tabs`}>
        <PanelTabSettings />
      </SettingsSection>
      <SettingsSection id="fork-chat" title={gt`Chat`}>
        <ThreadMotionSettings />
        <TypeToCiteSetting />
        <PeekFilesByDefaultSetting />
      </SettingsSection>
      <SettingsSection id="fork-browser" title={gt`Browser`}>
        <SettingsUnavailableGroup
          message={!isElectron ? gt`Only available in the desktop app.` : undefined}
        >
          <SlackLinkTrustSetting />
        </SettingsUnavailableGroup>
      </SettingsSection>
      <SettingsSection id="fork-new-thread-machines" title={gt`New thread picker`}>
        <NewThreadMachineSettings />
      </SettingsSection>
      <YosiGroupImportSetting />
      <SettingsSection id="fork-features" title={gt`About the fork`} hideTitle>
        <AdvancedSettings label={gt`About the fork`} targetIds={[]}>
          {FORK_FEATURES.map((feature) => (
            <SettingsRow
              key={feature.title}
              title={messages(feature.title)}
              description={
                "details" in feature
                  ? `${messages(feature.description)} ${messages(feature.details)}`
                  : messages(feature.description)
              }
            />
          ))}
        </AdvancedSettings>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
