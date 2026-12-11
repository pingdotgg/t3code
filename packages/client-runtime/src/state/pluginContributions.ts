import {
  PLUGIN_EVENTS_CAPABILITY,
  PLUGIN_VIEWS_CAPABILITY,
  type PluginActionDeclaration,
  type PluginActionsSnapshot,
  type PluginInstallation,
  type PluginInstallationManifest,
  type PluginSettingField,
  type PluginToolDeclaration,
  type PluginView,
  type PluginViewProblem,
  pluginInstallationStatus,
} from "@t3tools/contracts";
import { mFallback, msg, part, plural, type M } from "gt-i18n";

/** One declared contribution as a details screen lists it. */
interface PluginContributionItem {
  readonly key: string;
  readonly title: string;
  /** What it does or where it shows; null when there is nothing to add. */
  readonly detail: string | null;
}

type PluginContributionKind = "actions" | "tools" | "views" | "settings" | "events";

/** Everything a plugin adds of one kind, with why some of it is not offered right now. */
interface PluginContributionGroup {
  readonly kind: PluginContributionKind;
  readonly label: string;
  readonly items: ReadonlyArray<PluginContributionItem>;
  readonly notice: string | null;
}

/** The views one installation's current registration offers, as the environment's views snapshot lists them. */
export interface PluginOfferedViews {
  readonly views: ReadonlyArray<PluginView>;
  readonly problems: ReadonlyArray<PluginViewProblem>;
}

const ACTION_PLACEMENTS: Record<string, string> = {
  "command-palette": "Command palette",
  "thread-menu": "Thread menu",
};

const ACTION_TARGETS: Record<PluginActionDeclaration["target"], string> = {
  environment: "the environment",
  project: "a project",
  thread: "a thread",
};

function actionItem(action: PluginActionDeclaration): PluginContributionItem {
  const placements = action.placements.map((placement) =>
    placement === "composer-slash"
      ? `/${action.name}`
      : (ACTION_PLACEMENTS[placement] ?? placement),
  );
  return {
    key: action.name,
    title: action.title,
    detail: [`Runs on ${ACTION_TARGETS[action.target]}`, placements.join(", "), action.description]
      .filter((part) => part !== undefined && part.length > 0)
      .join(" · "),
  };
}

const TOOL_SIDE_EFFECTS: Record<PluginToolDeclaration["sideEffect"], string> = {
  read: "Reads only",
  write: "Makes changes",
  destructive: "Can delete or overwrite",
};

function toolItem(tool: PluginToolDeclaration): PluginContributionItem {
  const effect = TOOL_SIDE_EFFECTS[tool.sideEffect] ?? tool.sideEffect;
  return {
    key: tool.name,
    title: tool.title && tool.title.length > 0 ? tool.title : tool.name,
    detail: [effect, tool.openWorld ? "Reaches outside this machine" : null, tool.description]
      .filter((part) => part !== null)
      .join(" · "),
  };
}

const SETTING_TYPES: Record<PluginSettingField["type"], string> = {
  text: msg("Text"),
  secret: msg("Secret, kept on the server"),
  boolean: msg("On or off"),
  number: msg("Number"),
  select: msg("Choice"),
};

function settingItem(field: PluginSettingField, resolve: M): PluginContributionItem {
  return {
    key: field.key,
    title: field.label,
    detail: [resolve(SETTING_TYPES[field.type]), field.description]
      .filter((part) => part !== undefined)
      .join(" · "),
  };
}

// Only enabled, consented actions outside quarantine/incompatibility count toward the environment limit.
function pluginActionsEligible(installation: PluginInstallation): boolean {
  const state = installation.hostState?._tag;
  return (
    installation.manifest !== null &&
    pluginInstallationStatus(installation) === "enabled" &&
    installation.manifest.capabilities.includes("actions") &&
    state !== "quarantined" &&
    state !== "incompatible"
  );
}

function actionLimitNotice(
  omitted: NonNullable<PluginActionsSnapshot["omitted"]>,
  resolve: M,
): string {
  const plugins = resolve(
    msg`${plural(
      { count: omitted.plugins },
      {
        one: part`${{ count: omitted.plugins }} plugin`,
        other: part`${{ count: omitted.plugins }} plugins`,
      },
    )}`,
  );
  const actions = resolve(
    msg`${plural(
      { count: omitted.actions },
      {
        one: part`${{ count: omitted.actions }} action`,
        other: part`${{ count: omitted.actions }} actions`,
      },
    )}`,
  );
  return resolve(
    msg`Not offered: this environment's action limit left out ${{ plugins }} with ${{ actions }}, including this one. Disable another plugin with actions to make room.`,
  );
}

// Absent capabilities or snapshots withhold live contributions; manifest inspection never starts a plugin.
export function describePluginContributions(
  input: {
    readonly manifest: PluginInstallationManifest;
    readonly installation: PluginInstallation | null;
    readonly actions: PluginActionsSnapshot | null;
    readonly views: PluginOfferedViews | null;
  },
  resolve: M = mFallback,
): ReadonlyArray<PluginContributionGroup> {
  const { manifest, installation } = input;
  const groups: Array<PluginContributionGroup> = [];

  const actions = manifest.actions ?? [];
  if (actions.length > 0) {
    // The server takes eligible plugins whole until its limit, so an eligible
    // plugin with none of its actions offered is one the limit left out.
    const snapshot = input.actions;
    const omitted = snapshot?.omitted;
    const left =
      installation !== null &&
      pluginActionsEligible(installation) &&
      snapshot !== null &&
      omitted !== undefined &&
      !snapshot.actions.some((action) => action.pluginId === manifest.id);
    groups.push({
      kind: "actions",
      label: resolve(msg("Actions")),
      items: actions.map(actionItem),
      notice: left ? actionLimitNotice(omitted, resolve) : null,
    });
  }

  const tools = manifest.tools ?? [];
  if (tools.length > 0)
    groups.push({
      kind: "tools",
      label: resolve(msg("Tools for agents")),
      items: tools.map(toolItem),
      notice: null,
    });

  if (manifest.capabilities.includes(PLUGIN_VIEWS_CAPABILITY)) {
    const views = installation?.enabled === true ? input.views : null;
    groups.push({
      kind: "views",
      label: resolve(msg("Views")),
      items: (views?.views ?? []).map((view) => ({
        key: view.viewId,
        title: view.title,
        detail:
          view.placement === "side-panel"
            ? resolve(msg("Side panel on web and desktop"))
            : view.placement,
      })),
      notice:
        views === null
          ? resolve(msg("Declares views. Their titles show here while the plugin is enabled."))
          : views.problems.length > 0
            ? views.problems.map((problem) => problem.message).join(" ")
            : views.views.length === 0
              ? resolve(msg("Declares no views it can show."))
              : null,
    });
  }

  const settings = manifest.settings ?? [];
  if (settings.length > 0)
    groups.push({
      kind: "settings",
      label: resolve(msg("Settings")),
      items: settings.map((field) => settingItem(field, resolve)),
      notice: null,
    });

  if (manifest.capabilities.includes(PLUGIN_EVENTS_CAPABILITY))
    groups.push({
      kind: "events",
      label: resolve(msg("Events")),
      items: [
        {
          key: "runs",
          title: resolve(msg("Finished runs")),
          detail: resolve(
            msg(
              "Each run's outcome with its thread's title and IDs; never message contents. Delivered in order, at least once.",
            ),
          ),
        },
      ],
      notice: null,
    });

  return groups;
}

/** One declared capability with what it lets the plugin do; `meaning` is null for a name this client does not know. */
interface PluginCapabilityItem {
  readonly name: string;
  readonly meaning: string | null;
}

// Only capabilities the server implements; it refuses a plugin declaring any other.
const CAPABILITY_MEANINGS = new Map([
  ["actions", "Adds commands to menus and the composer that run when you choose them."],
  ["tools", "Gives agents tools they can call during a run."],
  ["views", "Shows its own panels in the app."],
  ["settings", "Has settings you fill in; secrets stay on the server."],
  ["events", "Hears when runs finish: the outcome and the thread's title, never message contents."],
  ["transforms", "Reads your messages and can add context to them before they reach the agent."],
  [
    "approvals",
    "Sees what agents ask your permission to do, and can approve or decline each request before you answer.",
  ],
  ["status", "Shows status on your threads."],
  ["notifications", "Can show you notifications."],
]);

/** Every capability a manifest declares, in its order, with a plain meaning; unknown names show as they are. */
export function describePluginCapabilities(
  capabilities: ReadonlyArray<string>,
): ReadonlyArray<PluginCapabilityItem> {
  return capabilities.map((name) => ({
    name,
    meaning: CAPABILITY_MEANINGS.get(name) ?? null,
  }));
}
