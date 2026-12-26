import { Fragment, useState, type ReactNode } from "react";
import * as Equal from "effect/Equal";
import { useGT } from "gt-react";
import type { SwarmTeam } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ForumPreset } from "@t3tools/contracts/settings";
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Crown,
  Loader2,
  Pencil,
  Plus,
  Save,
  Trash2,
  X,
} from "lucide-react";
import { randomUUID } from "../../lib/utils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { getDisplayModelName } from "./providerIconUtils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  forumDraftFromTeam,
  isForumTeam,
  type ForumDraftState,
  type ForumMember,
  type ForumTeam,
} from "./ForumSetup";
import styles from "./TeamComposer.module.css";

// These are explicit pins like saved selections. Missing models go through the same
// recovery UI as a saved default, without substituting a different provider.
function starterTeams(gt: ReturnType<typeof useGT>): readonly ForumPreset[] {
  const antigravity = ProviderInstanceId.make("antigravity");
  const high = [{ id: "thought_level", value: "high" }];
  const neon = { instanceId: antigravity, model: "gemini-4-neon", options: high };
  const helium = { instanceId: antigravity, model: "gemini-helium", options: high };
  const astra = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6.3-astra",
    options: [{ id: "reasoningEffort", value: "xhigh" }],
  };
  function member(target: ForumMember["target"], role: string, instructions: string): ForumMember {
    return { id: randomUUID(), target, role, instructions };
  }
  function preset(
    name: string,
    kind: ForumTeam["kind"],
    chair: ForumTeam["forum"]["chair"],
    maxPosts: number,
    helpers: ForumTeam["helpers"],
  ): ForumPreset {
    return {
      name,
      team: {
        mode: "forum",
        kind,
        autoSize: false,
        helpers,
        pool: [],
        sources: [],
        skills: [],
        evaluation: "none",
        synthesis: false,
        forum: { chair, evaluator: "decision", autonomous: false, maxPosts },
      },
    };
  }
  return [
    preset(gt`Quick call`, "research", neon, 8, [
      member(
        helium,
        gt`Reality check`,
        gt`Verify the one fact most likely to change the decision. Cite the evidence or flag the gap.`,
      ),
      member(
        neon,
        gt`Alternative`,
        gt`Make the strongest case for a different choice. Say when it wins.`,
      ),
      member(helium, gt`Downside`, gt`Name the costliest likely mistake and how to prevent it.`),
      member(
        helium,
        gt`Next step`,
        gt`Propose the smallest reversible action and a clear sign that it worked.`,
      ),
    ]),
    preset(gt`Design review`, "create", neon, 16, [
      member(
        astra,
        gt`User flow`,
        gt`Walk through the main task, cancellation and error recovery. Identify where a user might lose work or make the wrong choice.`,
      ),
      member(
        helium,
        gt`Design system`,
        gt`Compare spacing, type and controls to the product. Point to the existing component that best fits.`,
      ),
      member(
        neon,
        gt`Visual hierarchy`,
        gt`What draws the eye first? Compare that with the most important action and propose a better arrangement.`,
      ),
      member(
        helium,
        gt`Accessibility`,
        gt`Check keyboard order, focus, accessible names and contrast. Describe any task a user cannot complete.`,
      ),
      member(
        helium,
        gt`Responsive layout`,
        gt`Test the smallest layout with long labels and large lists. Identify which controls become hard to reach.`,
      ),
      member(
        astra,
        gt`Interaction states`,
        gt`Check empty, loading, failed and completed states. Specify what to show and which input must survive a retry.`,
      ),
    ]),
    preset(gt`Deep dive`, "code", astra, 24, [
      member(
        neon,
        gt`Architecture`,
        gt`Trace the relevant interfaces and constraints. Compare viable approaches using evidence and state the trade-offs.`,
      ),
      member(
        helium,
        gt`Independent verification`,
        gt`Try to disprove the proposed explanation. Report concrete counterexamples, missing evidence and the smallest decisive test.`,
      ),
      member(
        astra,
        gt`Data integrity`,
        gt`Trace writes and retries. Identify where data could be lost, duplicated or made inconsistent.`,
      ),
      member(
        neon,
        gt`Reliability`,
        gt`Trace a partial failure or interrupted operation. Show how the system recovers without repeating completed work.`,
      ),
      member(
        helium,
        gt`Performance`,
        gt`Identify the most expensive path at realistic scale and how to measure it. Separate measurements from estimates.`,
      ),
      member(
        astra,
        gt`Compatibility`,
        gt`Check older clients, stored data and alternate entry points. Name any behavior the change must preserve.`,
      ),
      member(
        neon,
        gt`Implementation`,
        gt`Locate the smallest change that fixes the cause. Name existing code to reuse and unnecessary changes to avoid.`,
      ),
      member(
        helium,
        gt`Regression tests`,
        gt`Design a regression check through the affected caller. Give the failing input and the expected result.`,
      ),
    ]),
  ];
}

// Group only the preview. The roster keeps an independent id, effort and job per seat.
function presetModels(team: ForumTeam, providers: readonly ProviderInstanceEntry[]) {
  const groups = new Map<
    string,
    { name: string; provider: ProviderInstanceEntry | undefined; count: number; slug: string }
  >();
  function include({ instanceId, model }: ModelSelection) {
    const key = JSON.stringify([instanceId, model]);
    const group = groups.get(key);
    if (group) {
      group.count++;
      return;
    }
    const provider = providers.find((p) => p.instanceId === instanceId);
    const option = provider?.models.find((m) => m.slug === model || m.aliases?.includes(model));
    const name =
      model === "gemini-4-neon"
        ? "Neon"
        : model === "gemini-helium"
          ? "Helium"
          : model === "gpt-6.3-astra"
            ? "Astra"
            : option
              ? getDisplayModelName(option, { preferShortName: true })
              : model;
    groups.set(key, { name, provider, count: 1, slug: model });
  }
  include(team.forum.chair);
  for (const member of team.helpers) if (member.target) include(member.target);
  return Array.from(groups, ([key, group]) => ({ key, ...group }));
}

function PresetModels({
  groups,
  counts = false,
}: {
  groups: ReturnType<typeof presetModels>;
  counts?: boolean;
}) {
  return (
    <span className={styles["preset-models"]} data-counted={counts || undefined} aria-hidden="true">
      {groups.slice(0, 3).map(({ key, provider, name, slug, count }) => (
        <Fragment key={key}>
          <span className={styles["preset-avatar"]} data-model={slug}>
            {provider ? (
              <ProviderInstanceIcon
                driverKind={provider.driverKind}
                displayName={provider.displayName}
                accentColor={provider.accentColor}
                acpRegistryAgentId={provider.acpRegistryAgentId}
                acpRegistryIconUrl={provider.acpRegistryIconUrl}
                size="compact"
                iconClassName="size-4"
              />
            ) : (
              name.slice(0, 1).toUpperCase()
            )}
            {provider && (slug === "gemini-4-neon" || slug === "gemini-helium") && (
              <sup>{name[0]}</sup>
            )}
          </span>
          {counts && <span>×{count}</span>}
        </Fragment>
      ))}
      {groups.length > 3 && <span className={styles["preset-avatar"]}>+{groups.length - 3}</span>}
    </span>
  );
}

type Action =
  | { kind: "new" }
  | { kind: "edit"; item: ForumPreset; previous: ForumDraftState }
  | { kind: "delete"; item: ForumPreset };

// Starter seat IDs change when the dialog reopens. Permissions are never part of a preset.
function presetSettings(draft: ForumDraftState) {
  const { kind, chair, evaluator, maxPostsInput, helpers } = draft;
  return {
    kind,
    chair,
    evaluator,
    maxPostsInput,
    helpers: helpers.map(({ role, instructions, target }) => ({ role, instructions, target })),
  };
}

export function ForumPresetMenu(props: {
  controls: ReactNode;
  presets: readonly ForumPreset[] | null | undefined;
  providers: readonly ProviderInstanceEntry[];
  onSave: ((items: readonly ForumPreset[]) => Promise<void>) | undefined;
  draft: ForumDraftState;
  team: SwarmTeam | null;
  disabled: boolean;
  onLoad: (draft: ForumDraftState) => void;
  onModeChange: (mode: "idle" | "editing" | "saving") => void;
}) {
  const gt = useGT();
  const [starters] = useState(() => starterTeams(gt));
  const items = props.presets ?? starters;
  const selected = presetSettings(props.draft);
  const current = items.find(
    ({ team }) =>
      isForumTeam(team) &&
      team.helpers.length === props.draft.helpers.length &&
      Equal.equals(presetSettings(forumDraftFromTeam(team)), selected),
  );
  const [open, setOpen] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  const [name, setName] = useState("");
  const [status, setStatus] = useState("");
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const trimmed = name.trim();
  const duplicate = items.some(
    (item) =>
      item.name !== (action?.kind === "edit" ? action.item.name : null) &&
      item.name.toLowerCase() === trimmed.toLowerCase(),
  );
  const busy = props.disabled || saving;
  const removing = action?.kind === "delete";

  function load(item: ForumPreset) {
    if (!isForumTeam(item.team)) return;
    props.onLoad({ ...forumDraftFromTeam(item.team), autonomous: false });
    setOpen(false);
    setStatus(gt`${{ name: item.name }} loaded. Default unchanged.`);
  }
  function begin(next: Action) {
    if (next.kind === "edit") load(next.item);
    setStatus("");
    setFailed(false);
    setName(next.kind === "new" ? "" : next.item.name);
    setAction(next);
    props.onModeChange("editing");
  }
  function finish(message: string) {
    setAction(null);
    setFailed(false);
    props.onModeChange("idle");
    setStatus(message);
  }
  async function commit() {
    if (!action || busy || !props.onSave) return;
    let next: readonly ForumPreset[];
    if (action.kind === "delete") {
      next = items.filter((item) => item.name !== action.item.name);
    } else {
      const { team } = props;
      if (!isForumTeam(team) || !trimmed || duplicate) return;
      const entry = {
        name: trimmed,
        team: { ...team, forum: { ...team.forum, autonomous: false } },
      };
      next =
        action.kind === "new"
          ? [...items, entry]
          : items.map((item) => (item.name === action.item.name ? entry : item));
    }
    setSaving(true);
    setFailed(false);
    props.onModeChange("saving");
    try {
      await props.onSave(next);
      setOpen(true);
      finish(removing ? gt`Preset deleted.` : gt`Preset saved.`);
    } catch {
      setFailed(true);
      props.onModeChange("editing");
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className={styles["team-stack"]} role="group" aria-label={gt`Presets`}>
      {!action && (
        <div className={styles["team-wrap"]}>
          <button
            type="button"
            aria-label={gt`Presets` + " · " + items.length}
            aria-expanded={open}
            disabled={busy}
            onClick={() => setOpen(!open)}
          >
            {isForumTeam(props.team) ? (
              <PresetModels groups={presetModels(props.team, props.providers)} counts />
            ) : (
              <Bookmark />
            )}
            <b>{current?.name ?? gt`Presets`}</b>
            {open ? <ChevronDown /> : <ChevronRight />}
          </button>
          {props.onSave && (
            <button
              type="button"
              className={styles["forum-ghost"]}
              disabled={busy || !props.team}
              onClick={() => begin({ kind: "new" })}
            >
              <Plus />
              {gt`Save preset`}
            </button>
          )}
          {props.controls}
        </div>
      )}
      {action ? (
        <div className={styles["team-card"] + " " + styles["team-stack"]}>
          {action.kind === "delete" ? (
            <b>{gt`Delete “${{ name: action.item.name }}”?`}</b>
          ) : (
            <>
              <label className={styles["team-stack"]}>
                <b>{action.kind === "edit" ? gt`Edit preset` : gt`New preset`}</b>
                <input
                  aria-label={gt`Preset name`}
                  placeholder={gt`Preset name`}
                  value={name}
                  maxLength={64}
                  disabled={busy}
                  onChange={(event) => setName(event.target.value)}
                  aria-invalid={duplicate}
                />
              </label>
              {duplicate && <small role="alert">{gt`Choose a different preset name.`}</small>}
              <small>{gt`Edit the team below. Agent permissions are not saved in presets.`}</small>
            </>
          )}
          <div className={styles["team-row"]}>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                if (action.kind === "edit") props.onLoad(action.previous);
                setOpen(true);
                finish("");
              }}
            >
              <X />
              {gt`Cancel`}
            </button>
            <button
              type="button"
              className={
                styles["team-end"] + " " + (removing ? styles["team-alert"] : styles["forum-ghost"])
              }
              disabled={busy || (!removing && (!trimmed || duplicate || !props.team))}
              aria-busy={saving}
              onClick={() => void commit()}
            >
              {saving ? (
                <Loader2 className={styles["forum-spinner"]} />
              ) : removing ? (
                <Trash2 />
              ) : (
                <Save />
              )}
              {saving
                ? gt`Saving…`
                : removing
                  ? gt`Delete preset`
                  : action.kind === "edit"
                    ? gt`Update preset`
                    : gt`Save preset`}
            </button>
          </div>
          {!removing && props.controls}
          {failed && (
            <div role="alert" className={styles["forum-recovery"]}>
              <CircleAlert />
              {gt`Could not save presets. Your changes are still here. Try again.`}
            </div>
          )}
        </div>
      ) : (
        open && (
          <div className={styles["team-card"] + " " + styles["forum-presets"]}>
            {!items.length && (
              <small>{gt`No presets yet. Save your current team to get started.`}</small>
            )}
            {items.map((item) => {
              const { team, name: label } = item;
              if (!isForumTeam(team)) return null;
              const groups = presetModels(team, props.providers);
              const chair = groups[0]?.name ?? team.forum.chair.model;
              const posts = team.forum.maxPosts;
              const evaluator =
                team.forum.evaluator === "decision"
                  ? "Gemini Decision 2"
                  : team.forum.evaluator.model;
              const description = [
                gt`Chair` + ": " + chair,
                groups.map(({ name, count }) => name + " ×" + count).join(" · "),
                gt`Evaluator` + ": " + evaluator,
                gt`${{ posts }} posts`,
              ].join(" · ");
              return (
                <div key={label} className={styles["team-row"]}>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label={gt`Load ${{ name: label }}`}
                          aria-description={description}
                          disabled={busy}
                          onClick={() => load(item)}
                        >
                          <span className={styles["preset-heading"]}>
                            <PresetModels groups={groups} />
                            <b>{label}</b>
                            <small>{gt`${{ posts }} posts`}</small>
                          </span>
                          <small className={styles["preset-summary"]}>
                            {groups.map(({ key, name, count }, index) => (
                              <span key={key}>
                                {index === 0 && <Crown aria-hidden="true" />}
                                {name}
                                {count > 1 && " ×" + count}
                              </span>
                            ))}
                          </small>
                        </button>
                      }
                    />
                    <TooltipPopup>{description}</TooltipPopup>
                  </Tooltip>
                  {props.onSave && (
                    <>
                      <button
                        type="button"
                        aria-label={gt`Edit ${{ name: label }}`}
                        disabled={busy}
                        onClick={() => begin({ kind: "edit", item, previous: props.draft })}
                      >
                        <Pencil />
                      </button>
                      <button
                        type="button"
                        aria-label={gt`Delete ${{ name: label }}`}
                        disabled={busy}
                        onClick={() => begin({ kind: "delete", item })}
                      >
                        <Trash2 />
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}
      {status && (
        <small className={styles["forum-status"]} role="status">
          <Check />
          {status}
        </small>
      )}
    </div>
  );
}
