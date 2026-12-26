import { useState, type ComponentProps, type ReactNode } from "react";
import { useGT } from "gt-react";
import * as Schema from "effect/Schema";
import { SwarmTeam } from "@t3tools/contracts/composerContext";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ForumPreset } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Code2,
  Copy,
  Files,
  FileText,
  GitCompare,
  Globe,
  Layers,
  Link2,
  Loader2,
  MessageSquare,
  MessagesSquare,
  Network,
  Palette,
  Pencil,
  Plus,
  Save,
  Search,
  Settings2,
  ShieldCheck,
  Workflow,
  Trash2,
  User,
  Users,
  Wand2,
  X,
  Zap,
} from "lucide-react";
import { Dialog, DialogPopup, DialogTitle, DialogTrigger } from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ComposerControl } from "./ComposerControl";
import { ComposerEffortColumn } from "./ComposerModelEffort";
import { ProviderModelPicker } from "./ProviderModelPicker";
import type { TeamDraft } from "./teamDraft";
import { ForumPresetMenu } from "./ForumPresetMenu";
import {
  ForumSetup,
  createDefaultForumDraft,
  forumDraftFromTeam,
  isForumTeam,
  validateForumDraft,
  type ForumDraftState,
  type ForumSaveState,
} from "./ForumSetup";
import styles from "./TeamComposer.module.css";
import { randomUUID } from "../../lib/utils";

type Props = {
  value: TeamDraft | null;
  onChange: (draft: TeamDraft | null, task?: string, lead?: ModelSelection) => void;
  prompt: string;
  disabled: boolean;
  lead: ModelSelection;
  picker: Pick<
    ComponentProps<typeof ProviderModelPicker>,
    | "environmentId"
    | "workspaceCwd"
    | "instanceEntries"
    | "modelOptionsByInstance"
    | "lockedProvider"
    | "lockedContinuationGroupKey"
  >;
  skills: readonly string[];
  sources: readonly string[];
  maxHelpers: number;
  scopeKey: string;
  forumDefaults?: SwarmTeam | null;
  forumPresets?: readonly ForumPreset[] | null;
  onSaveForumPresets?: (items: readonly ForumPreset[]) => Promise<void>;
  onSaveForum?: (team: SwarmTeam) => Promise<void>;
};
type Helper = TeamDraft["helpers"][number];
type Picker = Props["picker"];

function automatic(): TeamDraft {
  return {
    mode: "swarm",
    kind: "code",
    context: "current",
    autoSize: true,
    helpers: [],
    pool: [],
    sources: [],
    skills: [],
    evaluation: "lead",
    synthesis: true,
  };
}

function toggle(items: readonly string[], item: string) {
  return items.includes(item) ? items.filter((v) => v !== item) : [...items, item];
}

function same(a: ModelSelection, b: ModelSelection) {
  return a.instanceId === b.instanceId && a.model === b.model;
}

function provider(picker: Picker, model: ModelSelection) {
  return picker.instanceEntries.find((entry) => entry.instanceId === model.instanceId);
}

function descriptors(picker: Picker, model: ModelSelection) {
  return (
    provider(picker, model)?.models.find((m) => m.slug === model.model)?.capabilities
      ?.optionDescriptors ?? []
  );
}

function available(picker: Picker, model: ModelSelection, checkOptions = true) {
  const entry = provider(picker, model);
  return (
    entry?.enabled &&
    entry.isAvailable &&
    (!checkOptions ||
      !model.options?.some(({ id, value }) => {
        const descriptor = descriptors(picker, model).find((d) => d.id === id);
        return descriptor?.type === "boolean"
          ? typeof value !== "boolean"
          : !descriptor?.options.some((opt) => opt.id === value);
      })) &&
    picker.modelOptionsByInstance
      .get(model.instanceId)
      ?.some((m) => m.slug === model.model && !m.isUnavailable)
  );
}

function describe(picker: Picker, model: ModelSelection) {
  return [
    provider(picker, model)?.displayName ?? model.instanceId,
    model.model,
    ...(model.options?.map((o) => o.id + ": " + o.value) ?? []),
  ].join(" · ");
}

// Never manufacture a provider ID, a model alias or an unsupported effort.
function pairFor(picker: Picker) {
  let astra: ModelSelection | undefined;
  let flash: ModelSelection | undefined;
  for (const entry of picker.instanceEntries) {
    if (!entry.enabled || !entry.isAvailable) continue;
    for (const model of entry.models) {
      const key = model.slug.toLowerCase();
      const lead = key === "gpt-6.3-astra" && entry.driverKind === "codex";
      const route = [
        entry.displayName,
        entry.instanceId,
        entry.acpRegistryAgentId,
        model.subProvider,
        key,
      ]
        .join(" ")
        .toLowerCase()
        .replace(/[ _-]/g, "");
      const helper =
        route.includes("9router") &&
        (route.includes("commandcode") || key.split("/").includes("cmc")) &&
        /^(?:[^/]+\/)*deepseek-v4\.1-flash(?:-fast)?$/.test(key);
      if (!lead && !helper) continue;
      const level = lead ? "medium" : "fast";
      const control = model.capabilities?.optionDescriptors?.find(
        (d) =>
          (isReasoningControl(d) || (helper && /^(speed|serviceTier)$/i.test(d.id))) &&
          d.type === "select" &&
          d.options.some((o) => o.id.toLowerCase() === level || o.label.toLowerCase() === level),
      );
      const choice =
        control?.type === "select"
          ? control.options.find(
              (o) => o.id.toLowerCase() === level || o.label.toLowerCase() === level,
            )
          : undefined;
      if (!choice && (lead || !key.endsWith("-fast"))) continue;
      const selection = createModelSelection(
        entry.instanceId,
        model.slug,
        choice && control ? [{ id: control.id, value: choice.id }] : [],
      );
      if (!available(picker, selection)) continue;
      if (lead) astra ??= selection;
      else flash ??= selection;
    }
  }
  return astra && flash ? { astra, flash } : null;
}

function stripForum(draft: TeamDraft): TeamDraft {
  if (!("forum" in draft)) return draft;
  const { forum: _forum, ...rest } = draft;
  return rest;
}

function ModelField({
  picker,
  value,
  change,
  label,
  disabled,
  locked = false,
  automatic = false,
  unavailableLabel,
}: {
  picker: Picker;
  value: ModelSelection;
  change: (v: ModelSelection) => void;
  label: string;
  disabled: boolean;
  locked?: boolean;
  automatic?: boolean;
  unavailableLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const current = value;
  const entry = provider(picker, current);
  const effort = descriptors(picker, current).find(isReasoningControl);
  const selected = current.options?.find((o) => o.id === effort?.id)?.value;
  function pick(next: ModelSelection, option?: ProviderOptionSelection) {
    const old = !automatic && same(next, current) ? (current.options ?? []) : [];
    const options = option ? [...old.filter((o) => o.id !== option.id), option] : old;
    const result = createModelSelection(next.instanceId, next.model, options);
    change(result);
  }
  return (
    <ProviderModelPicker
      {...picker}
      lockedProvider={locked ? picker.lockedProvider : null}
      lockedContinuationGroupKey={locked ? (picker.lockedContinuationGroupKey ?? null) : null}
      activeInstanceId={current.instanceId}
      model={current.model}
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      triggerAriaLabel={label}
      triggerClassName={styles["team-model"] ?? ""}
      {...(automatic
        ? { triggerLabel: label }
        : unavailableLabel
          ? { triggerLabel: unavailableLabel }
          : {})}
      triggerSuffix={
        !automatic && selected !== undefined ? (
          <span className={styles["team-effort"]}>
            {effort?.type === "select"
              ? (effort.options.find((o) => o.id === selected)?.label ?? String(selected))
              : String(selected)}
          </span>
        ) : null
      }
      onInstanceModelChange={(instanceId, model, option) => {
        const next = createModelSelection(instanceId, model);
        pick(next, option);
      }}
      effortColumn={
        <ComposerEffortColumn
          traits={
            entry && effort
              ? {
                  provider: entry.driverKind,
                  instanceId: current.instanceId,
                  model: current.model,
                  models: entry.models
                    .filter((m) => m.slug === current.model)
                    .map((m) => ({
                      ...m,
                      capabilities: { ...m.capabilities, optionDescriptors: [effort] },
                    })),
                  modelOptions: automatic ? undefined : current.options,
                  allowPromptInjectedEffort: false,
                  onModelOptionsChange: (options) => {
                    const level = options?.find((o) => o.id === effort.id);
                    if (level) pick(current, level);
                  },
                }
              : null
          }
        />
      }
    />
  );
}

function Section({
  icon,
  title,
  detail,
  children,
}: {
  icon: ReactNode;
  title: string;
  detail: string;
  children: ReactNode;
}) {
  return (
    <details className={styles["team-section"]}>
      <summary>
        {icon}
        <b>{title}</b>
        <span>{detail}</span>
        <ChevronRight />
      </summary>
      <div className={styles["team-stack"]}>{children}</div>
    </details>
  );
}

const Presets = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    lead: ModelSelection,
    draft: SwarmTeam,
    context: Schema.Literals(["current", "new"]),
  }),
);
type Saved = typeof Presets.Type;
const isPresets = Schema.is(Presets);
const isTeam = Schema.is(SwarmTeam);

function readPresets(key: string): Saved | null {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return isPresets(data) ? data : null;
  } catch {
    return null;
  }
}

export function TeamComposer(props: Props) {
  const [open, setOpen] = useState(false);
  const gt = useGT();
  const active = props.value;
  const hint =
    active?.mode === "swarm"
      ? gt`Swarm stays on until removed. See activity below each sent message.`
      : undefined;
  return (
    <div className={styles["team-launch"]}>
      <Tooltip disabled={!hint}>
        <TooltipTrigger
          render={<ComposerControl />}
          disabled={props.disabled || (!active && props.maxHelpers < 1)}
          aria-pressed={!!active}
          aria-description={hint}
          aria-label={
            active
              ? active.mode === "forum"
                ? gt`Remove All Hands from draft`
                : gt`Remove team from draft`
              : gt`Use automatic swarm`
          }
          onClick={() => props.onChange(active ? null : automatic())}
        >
          {active?.mode === "forum" ? <MessagesSquare /> : <Network />}
          {active?.mode === "one"
            ? gt`One`
            : active?.mode === "compare"
              ? gt`Compare`
              : active?.mode === "forum"
                ? gt`All Hands`
                : gt`Swarm`}
          {active && <span>{active.autoSize ? gt`Auto` : active.helpers.length + 1}</span>}
          {active?.mode === "swarm" && <X aria-hidden="true" className="size-3" />}
        </TooltipTrigger>
        {hint && <TooltipPopup>{hint}</TooltipPopup>}
      </Tooltip>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger
          render={<ComposerControl disabled={props.disabled} aria-label={gt`Configure swarm`} />}
        >
          <ChevronDown />
        </DialogTrigger>
        {open && (
          <Editor
            key={JSON.stringify([props.picker.environmentId, props.scopeKey])}
            {...props}
            close={() => setOpen(false)}
          />
        )}
      </Dialog>
    </div>
  );
}

function Editor(props: Props & { close: () => void }) {
  const gt = useGT();
  const { picker, maxHelpers: max, disabled, close } = props;
  const initialForum = isForumTeam(props.value) ? forumDraftFromTeam(props.value) : null;
  const [team, setTeam] = useState<TeamDraft>(() =>
    props.value && props.value.mode !== "forum" ? stripForum(props.value) : automatic(),
  );
  const [activeTab, setActiveTab] = useState<TeamDraft["mode"]>(props.value?.mode ?? "swarm");
  const [forumDraft, setForumDraft] = useState<ForumDraftState | null>(initialForum);
  const [lastCustomEvaluator, setLastCustomEvaluator] = useState<ModelSelection | null>(
    initialForum && initialForum.evaluator !== "decision" ? initialForum.evaluator : null,
  );
  const [saveState, setSaveState] = useState<ForumSaveState>("idle");
  const [presetMode, setPresetMode] = useState<"idle" | "editing" | "saving">("idle");
  const presetBusy = presetMode === "saving";
  const [saveError, setSaveError] = useState("");
  // A slider drag can cross zero. Keep temporarily hidden assignments until apply.
  const [reserve, setReserve] = useState<readonly Helper[]>([]);
  const [lead, setLead] = useState(props.lead);
  const [task, setTask] = useState(props.prompt);
  const [review, setReview] = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [name, setName] = useState("");
  const [query, setQuery] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [status, setStatus] = useState("");
  const key = "t3.swarm.presets.v1:" + JSON.stringify(picker.environmentId ?? props.scopeKey);
  const [saved, setSaved] = useState(() => readPresets(key));
  const { helpers, mode, pool, skills, sources, autoSize, evaluation, synthesis } = team;
  const isForum = activeTab === "forum";
  const quickSetup = activeTab === "swarm";
  const count = helpers.length;
  const min = mode === "compare" ? 2 : 0;
  const pair = pairFor(picker);
  const kinds = [
    ["research", gt`Research`, Search],
    ["write", gt`Write`, FileText],
    ["create", gt`Create`, Palette],
    ["code", gt`Code`, Code2],
  ] as const;
  const modes = [
    ["one", gt`One`, User],
    ["compare", gt`Compare`, GitCompare],
    ["swarm", gt`Swarm`, Network],
    ["forum", gt`All Hands`, MessagesSquare],
  ] as const;
  const evaluations = [
    ["none", gt`None`, X],
    ["lead", gt`Lead`, User],
    ["independent", gt`Independent`, ShieldCheck],
  ] as const;
  const channels = [
    ["Web", gt`Web`, Globe],
    ["X", "X", X],
    ["Instagram", "Instagram", Link2],
    ["Facebook", "Facebook", Link2],
    ["Files", gt`Files`, Files],
  ] as const;
  const context = team.context === "current" ? gt`Current chat` : gt`New chat`;
  const auto = gt`Auto · Decision 2`;
  const size = autoSize ? gt`Auto` : count === 0 ? gt`Solo` : count <= 2 ? gt`Parallel` : gt`Swarm`;
  const assignments = autoSize
    ? gt`Dynamic helpers`
    : count === 1
      ? gt`1 lead + 1 helper`
      : gt`1 lead + ${{ count }} helpers`;
  const catalog = picker.instanceEntries.flatMap((entry) =>
    entry.enabled && entry.isAvailable
      ? (picker.modelOptionsByInstance.get(entry.instanceId) ?? [])
          .filter((m) => !m.isUnavailable)
          .map((m) => createModelSelection(entry.instanceId, m.slug))
      : [],
  );
  const routable = catalog.filter((m) =>
    descriptors(picker, m).some(
      (d) =>
        d.type === "select" &&
        d.options.length > 0 &&
        (d.role === "reasoning" ||
          (d.role === undefined &&
            ["reasoningEffort", "thinking", "effort", "variant"].includes(d.id))),
    ),
  );
  const poolChoices = routable
    .filter(
      (m) =>
        !pool.some((p) => same(m, p)) &&
        describe(picker, m).toLowerCase().includes(modelQuery.trim().toLowerCase()),
    )
    .slice(0, 60);
  const normalized = stripForum({
    ...team,
    helpers: helpers.map((h) => ({ ...h, role: h.role.trim() })),
  });
  const targets = [lead, ...pool, ...helpers.flatMap((h) => (h.target ? [h.target] : []))];
  const ready = targets.filter((m) => available(picker, m, m !== props.lead)).length;
  const unavailableAssignments = helpers.filter((h) => h.target && !available(picker, h.target));
  const total = targets.length;
  const unavailable = [
    ...sources.filter((v) => !props.sources.includes(v)),
    ...skills.filter((v) => !props.skills.includes(v)),
  ];
  const leadEntry = provider(picker, lead);
  const locked =
    team.context === "current" &&
    picker.lockedProvider !== null &&
    (leadEntry?.driverKind !== picker.lockedProvider ||
      (picker.lockedContinuationGroupKey &&
        leadEntry?.continuationGroupKey !== picker.lockedContinuationGroupKey));
  const swarmError = !isTeam(normalized)
    ? gt`Check helper roles and shorten long assignments before saving.`
    : pool.some((m) => m.options?.length || !routable.some((p) => same(m, p)))
      ? gt`Remove ineligible pool models. Pin specific models in Assignments.`
      : locked
        ? gt`Choose a compatible lead or start a new chat.`
        : !catalog.length
          ? gt`No models available. Check your providers.`
          : ready !== total
            ? gt`Replace unavailable models before applying.`
            : count > max || count < min || (autoSize && max === 0)
              ? gt`Adjust the team size for this environment.`
              : helpers.some((h) => !h.role.trim())
                ? gt`Give every helper a role.`
                : pool.some((v, i) => pool.slice(0, i).some((p) => same(p, v)))
                  ? gt`Remove duplicate pool models.`
                  : unavailable.length
                    ? gt`Remove unavailable sources or skills.`
                    : "";
  const activeForumDraft = isForum ? forumDraft : null;
  const forumValidation = activeForumDraft
    ? validateForumDraft(
        activeForumDraft,
        (model) => Boolean(available(picker, model)),
        catalog.length > 0,
      )
    : null;
  const forumError = !forumValidation
    ? ""
    : forumValidation.code === "no-models"
      ? gt`No models available. Check your providers.`
      : forumValidation.code === "member-count"
        ? gt`Add between 1 and 8 members.`
        : forumValidation.code === "empty-role"
          ? gt`Give every member a role.`
          : forumValidation.code === "multiline-role"
            ? gt`Keep member roles on a single line.`
            : forumValidation.code === "long-role"
              ? gt`Shorten member roles to 512 characters or fewer.`
              : forumValidation.code === "budget-invalid"
                ? gt`Enter a whole number for the discussion limit.`
                : forumValidation.code === "budget-low"
                  ? gt`Raise the discussion limit to at least ${{ min: forumValidation.minPosts }} posts.`
                  : forumValidation.code === "budget-high"
                    ? gt`Keep the discussion limit at 64 posts or fewer.`
                    : forumValidation.code === "unavailable"
                      ? gt`Replace unavailable models before applying.`
                      : forumValidation.code === "schema"
                        ? gt`Check member roles and model selections.`
                        : "";
  const error = isForum ? forumError : swarmError;
  const matches = props.skills.filter((v) => v.toLowerCase().includes(query.trim().toLowerCase()));

  function patch(next: Partial<TeamDraft>) {
    setTeam(stripForum({ ...team, ...next }));
  }
  function updateForum(next: ForumDraftState) {
    setForumDraft(next);
    if (saveState === "saved" || saveState === "error") {
      setSaveState("idle");
      setSaveError("");
    }
  }
  function enterForum() {
    if (isForum) return;
    setReview(false);
    setSaveState("idle");
    setSaveError("");
    if (!forumDraft) {
      const seeded = isForumTeam(props.forumDefaults)
        ? forumDraftFromTeam(props.forumDefaults)
        : createDefaultForumDraft(props.lead, team.kind, gt`Member 1`);
      setForumDraft(seeded);
      if (seeded.evaluator !== "decision") setLastCustomEvaluator(seeded.evaluator);
    }
    setActiveTab("forum");
  }
  async function saveForumDefault() {
    if (!props.onSaveForum || !forumValidation?.team || saveState === "saving") return;
    setSaveState("saving");
    setSaveError("");
    let failed: string | null = null;
    try {
      await props.onSaveForum(forumValidation.team);
    } catch (err) {
      failed =
        err instanceof Error && err.message.trim() ? err.message : gt`Could not save default.`;
    }
    if (failed !== null) {
      setSaveState("error");
      setSaveError(failed);
      return;
    }
    setSaveState("saved");
  }
  function helper(role: string, instructions = ""): Helper {
    return { id: randomUUID(), role, instructions };
  }
  function resize(n: number, compareOverride?: boolean) {
    const compare = compareOverride ?? mode === "compare";
    const previous = [...helpers, ...reserve];
    setReserve(previous.slice(n));
    const next = Array.from(
      { length: n },
      (_, i) => previous[i] ?? helper(gt`Helper ${{ number: i + 1 }}`),
    );
    patch({ mode: compare ? "compare" : n ? "swarm" : "one", helpers: next, autoSize: false });
  }
  function reorder(from: number, to: number) {
    const next = [...helpers];
    const [item] = next.splice(from, 1);
    if (item) next.splice(to, 0, item);
    patch({ helpers: next });
  }
  function preset(partial: Partial<TeamDraft>, model?: ModelSelection) {
    setReserve([]);
    setLead(model ?? props.lead);
    setTeam(stripForum({ ...automatic(), context: team.context, ...partial }));
    setActiveTab(partial.mode ?? "swarm");
    setStatus("");
    setName("");
    setShowPresets(false);
  }
  function persist(next: Saved) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setSaved(next);
      setStatus(gt`Presets updated on this device.`);
    } catch {
      setStatus(gt`Could not save presets on this device.`);
    }
  }
  function save(asCopy: boolean) {
    if (!saved) return;
    let title = name.trim();
    if (asCopy) {
      let index = 2;
      while (saved.some((p) => p.name === title)) title = name.trim() + " " + index++;
    }
    persist([
      ...saved.filter((p) => p.name !== title),
      { name: title, draft: normalized, lead, context: team.context },
    ]);
    setName(title);
  }
  const exists = saved?.some((p) => p.name === name.trim());
  const builtins = [
    [gt`Auto`, Wand2, max < 1, () => preset({})],
    [
      gt`Economy`,
      Zap,
      max < 1,
      () =>
        preset({
          autoSize: false,
          helpers: [
            {
              ...helper(gt`Assistant`, gt`Prefer a low-cost route for routine work.`),
              ...(pair ? { target: pair.flash } : {}),
            },
          ],
          evaluation: "lead",
        }),
    ],
    [
      gt`Build & Review`,
      Code2,
      max < 2,
      () =>
        preset({
          autoSize: false,
          helpers: [
            helper(gt`Builder`, gt`Implement the requested change and test it.`),
            helper(gt`Reviewer`, gt`Check edge cases, regressions and test coverage.`),
          ],
        }),
    ],
    [
      gt`Research`,
      Search,
      max < 1,
      () =>
        preset({
          kind: "research",
          sources: props.sources.filter((v) => v === "Web" || v === "Files"),
          evaluation: "independent",
        }),
    ],
    [
      gt`Compare`,
      GitCompare,
      max < 2,
      () =>
        preset({
          mode: "compare",
          autoSize: false,
          helpers: [helper(gt`Approach A`), helper(gt`Approach B`)],
        }),
    ],
    [
      gt`Custom`,
      Settings2,
      false,
      () => {
        setName("");
        setShowPresets(false);
      },
    ],
    [
      gt`Astra 6.3 Medium + 9Router CommandCode DeepSeek V4.1 Flash Fast`,
      Workflow,
      !pair || max < 1,
      () =>
        pair &&
        preset(
          {
            autoSize: false,
            helpers: [gt`Implementation`, gt`Review`]
              .slice(0, max)
              .map((role) => ({ ...helper(role), target: pair.flash })),
          },
          pair.astra,
        ),
    ],
  ] as const;

  const kindTabs = (
    <div className={styles["team-tabs"]}>
      {kinds.map(([value, label, Icon]) => (
        <button
          type="button"
          key={value}
          aria-pressed={team.kind === value}
          onClick={() => patch({ kind: value })}
        >
          <Icon />
          {label}
        </button>
      ))}
    </div>
  );
  const teamSize = (
    <div>
      <div className={styles["team-row"]}>
        <b>{gt`Team size`}</b>
        <button
          type="button"
          className={styles["team-end"]}
          aria-pressed={autoSize}
          disabled={!max}
          onClick={() => {
            if (autoSize) resize(Math.min(max, reserve.length || 2), false);
            else {
              setReserve([...helpers, ...reserve]);
              patch({ mode: "swarm", autoSize: true, helpers: [] });
            }
          }}
        >
          <Wand2 />
          {gt`Auto`}
        </button>
      </div>
      <input
        type="range"
        min={min}
        max={Math.max(min, max)}
        disabled={!max}
        aria-label={gt`Number of helpers`}
        value={count}
        onChange={(e) => resize(e.target.valueAsNumber)}
      />
      <div className={styles["team-row"] + " " + styles["team-scale"]}>
        <button type="button" onClick={() => resize(0, false)}>
          <User />
          {gt`Solo`}
        </button>
        <button type="button" disabled={!max} onClick={() => resize(Math.min(2, max))}>
          <Users />
          {gt`Parallel`}
        </button>
        <button type="button" disabled={max < 3} onClick={() => resize(Math.min(4, max), false)}>
          <Network />
          {gt`Swarm`}
        </button>
        <small>{max}</small>
      </div>
      <div className={styles["team-row"]}>
        <b>
          {size} · {assignments}
        </b>
      </div>
    </div>
  );
  const sourceOptions = (
    <>
      {" "}
      <div className={styles["team-sources"]}>
        {channels.map(([id, label, Icon]) => {
          const off = !props.sources.includes(id);
          return (
            <button
              type="button"
              key={id}
              disabled={off}
              aria-pressed={sources.includes(id)}
              aria-label={off ? label + ": " + gt`Not connected in this environment` : label}
              onClick={() => patch({ sources: toggle(sources, id) })}
            >
              <Icon />
              {label}
              {sources.includes(id) && <Check />}
            </button>
          );
        })}
      </div>
      {channels.some(([id]) => !props.sources.includes(id)) && (
        <small>{gt`Dimmed sources aren’t connected in this environment.`}</small>
      )}
    </>
  );
  const roleOptions = (
    <>
      <div className={styles["team-row"]}>
        <b>{gt`Lead`}</b>
        <ModelField
          picker={picker}
          label={gt`Lead model`}
          disabled={disabled}
          value={lead}
          change={setLead}
          locked={team.context === "current"}
        />
      </div>
      {autoSize && (
        <small>{gt`The lead requests helpers as needed. Pin a model to require it for that assignment.`}</small>
      )}
      {helpers.map((h, i) => {
        function update(next: Helper) {
          patch({ helpers: helpers.map((item) => (item.id === h.id ? next : item)) });
        }
        return (
          <div className={styles["team-helper"] + " " + styles["team-stack"]} key={h.id}>
            <div className={styles["team-row"]}>
              <b>{i + 1}</b>
              <input
                aria-label={gt`Role`}
                maxLength={512}
                value={h.role}
                placeholder={gt`Role`}
                onChange={(e) => update({ ...h, role: e.target.value })}
              />
              <button
                type="button"
                disabled={!i}
                aria-label={gt`Move up`}
                onClick={() => reorder(i, i - 1)}
              >
                <ArrowUp />
              </button>
              <button
                type="button"
                disabled={i === count - 1}
                aria-label={gt`Move down`}
                onClick={() => reorder(i, i + 1)}
              >
                <ArrowDown />
              </button>
              <button
                type="button"
                disabled={count >= max}
                aria-label={gt`Duplicate helper`}
                onClick={() => patch({ helpers: [...helpers, { ...h, id: randomUUID() }] })}
              >
                <Copy />
              </button>
              <button
                type="button"
                disabled={count <= min}
                aria-label={gt`Remove helper`}
                onClick={() =>
                  count === 1
                    ? patch({ mode: "one", helpers: [], autoSize: false })
                    : patch({ helpers: helpers.filter((item) => item.id !== h.id) })
                }
              >
                <Trash2 />
              </button>
            </div>
            <textarea
              rows={2}
              aria-label={gt`Instructions`}
              placeholder={gt`Instructions for this helper`}
              value={h.instructions}
              onChange={(e) => update({ ...h, instructions: e.target.value })}
            />
            <div className={styles["team-row"]}>
              <button
                type="button"
                aria-pressed={!h.target}
                onClick={() => update({ id: h.id, role: h.role, instructions: h.instructions })}
              >
                <Wand2 />
                {auto}
              </button>
              <ModelField
                picker={picker}
                label={gt`Choose helper model`}
                disabled={disabled}
                automatic={!h.target}
                value={h.target ?? pool[0] ?? lead}
                change={(target) => update({ ...h, target })}
              />
            </div>
          </div>
        );
      })}
      <button type="button" disabled={count >= max} onClick={() => resize(count + 1)}>
        <Plus />
        {gt`Add helper`}
      </button>
    </>
  );
  const modeTabs = (
    <div className={styles["team-tabs"]}>
      {modes.map(([value, label, Icon]) => (
        <button
          type="button"
          key={value}
          aria-pressed={activeTab === value}
          disabled={
            saveState === "saving" ||
            presetMode !== "idle" ||
            (value === "compare" && max < 2) ||
            (value === "swarm" && max < 1)
          }
          onClick={() => {
            if (activeTab === value) return;
            if (value === "forum") {
              enterForum();
              return;
            }
            setActiveTab(value);
            setSaveState("idle");
            setSaveError("");
            if (value === "one") resize(0, false);
            else if (value === "compare") resize(Math.max(2, count), true);
            else patch({ mode: value, autoSize: !count });
          }}
        >
          <Icon />
          {label}
        </button>
      ))}
    </div>
  );
  return (
    <DialogPopup
      data-swarm-panel=""
      data-forum-panel={isForum || undefined}
      data-quick-setup={quickSetup || undefined}
      bottomStickOnMobile={false}
      showCloseButton={false}
      onKeyDown={(e) => {
        if (e.key !== "Escape") e.stopPropagation();
      }}
    >
      <header className={styles["team-row"]}>
        <span className={styles["team-orbit"]}>{isForum ? <MessagesSquare /> : <Network />}</span>
        <DialogTitle>
          {isForum ? gt`All Hands` : review ? gt`Review request` : gt`Swarm composer`}
        </DialogTitle>
        {(isForum || quickSetup) && (
          <small className={styles["forum-header-note"]}>{gt`Draft · not sent`}</small>
        )}
        {isForum && modeTabs}
        <button
          type="button"
          className={styles["team-end"]}
          aria-label={gt`Cancel`}
          onClick={close}
        >
          <X />
        </button>
      </header>
      {review && !isForum ? (
        <div className={styles["team-scroll"] + " " + styles["team-stack"]} key="review">
          <p className={styles["team-task"]}>{task || gt`No task yet`}</p>
          <b>
            {context} · {kinds.find(([v]) => v === team.kind)?.[1]} ·{" "}
            {modes.find(([v]) => v === mode)?.[1]}
          </b>
          <span>
            {size} · {assignments}
          </span>
          <div className={styles["team-card"] + " " + styles["team-stack"]}>
            <b>{gt`Lead`}</b>
            {describe(picker, lead)}
            {helpers.map((h) => (
              <div className={styles["team-stack"]} key={h.id}>
                <b>{h.role}</b>
                {h.target ? describe(picker, h.target) : auto}
                {h.instructions && <p>{h.instructions}</p>}
              </div>
            ))}
          </div>
          <b>{gt`Eligible pool`}</b>
          {pool.length
            ? pool.map((p) => <span key={JSON.stringify(p)}>{describe(picker, p)}</span>)
            : auto}
          <b>{gt`Sources`}</b>
          {sources.join(", ") || gt`None`}
          <b>{gt`Skills`}</b>
          {skills.join(", ") || gt`None`}
          <b>{gt`Evaluation`}</b>
          {evaluations.find(([v]) => v === evaluation)?.[1]}
          {mode === "compare" &&
            (synthesis ? gt` · Synthesize answers` : gt` · Keep answers separate`)}
        </div>
      ) : (
        <div className={styles["team-scroll"] + " " + styles["team-stack"]} key="edit">
          {!isForum && !quickSetup && kindTabs}
          {!isForum && modeTabs}
          {isForum && activeForumDraft && forumValidation ? (
            <>
              <ForumSetup
                renderPresets={(controls) => (
                  <ForumPresetMenu
                    controls={controls}
                    presets={props.forumPresets}
                    providers={picker.instanceEntries}
                    onSave={props.onSaveForumPresets}
                    onModeChange={setPresetMode}
                    draft={activeForumDraft}
                    team={forumValidation.team}
                    disabled={disabled || saveState === "saving" || presetBusy}
                    onLoad={(draft) => {
                      updateForum(draft);
                      setLastCustomEvaluator(
                        draft.evaluator === "decision" ? null : draft.evaluator,
                      );
                    }}
                  />
                )}
                draft={activeForumDraft}
                onChange={updateForum}
                disabled={disabled || presetBusy}
                canSave={props.onSaveForum !== undefined}
                saveState={saveState}
                saveError={saveError}
                lastCustomEvaluator={lastCustomEvaluator}
                onRememberEvaluator={setLastCustomEvaluator}
                validation={forumValidation}
                describeModel={(model) => describe(picker, model)}
                renderModelField={({ value, label, unavailable: missing, onChange }) => (
                  <ModelField
                    picker={picker}
                    label={label}
                    disabled={disabled || saveState === "saving" || presetBusy}
                    value={value}
                    change={onChange}
                    {...(missing
                      ? { unavailableLabel: gt`${{ model: value.model }} (Unavailable)` }
                      : {})}
                  />
                )}
              />
            </>
          ) : (
            <>
              <div className={styles["team-task"]}>
                <textarea
                  aria-label={gt`Task`}
                  placeholder={gt`What would you like to do?`}
                  rows={2}
                  value={task}
                  onChange={(e) => setTask(e.target.value)}
                />
                <div className={styles["team-row"]}>
                  <button
                    type="button"
                    onClick={() =>
                      patch({ context: team.context === "current" ? "new" : "current" })
                    }
                  >
                    <MessageSquare />
                    {context}
                    <ChevronDown />
                  </button>
                  <button
                    className={styles["team-end"]}
                    type="button"
                    aria-expanded={showPresets}
                    onClick={() => setShowPresets(!showPresets)}
                  >
                    <Layers />
                    {gt`Presets`}
                    <ChevronRight />
                  </button>
                </div>
              </div>
              {showPresets && (
                <div className={styles["team-card"] + " " + styles["team-stack"]}>
                  <div className={styles["team-wrap"]}>
                    {builtins.map(([label, Icon, off, apply]) => (
                      <button type="button" key={label} disabled={off} onClick={apply}>
                        <Icon />
                        {label}
                      </button>
                    ))}
                  </div>
                  {!pair && (
                    <small>{gt`The Astra + DeepSeek preset needs both models and their exact effort levels.`}</small>
                  )}
                  {saved ? (
                    <>
                      <div className={styles["team-wrap"]}>
                        {saved.map((p) => (
                          <button
                            type="button"
                            key={p.name}
                            onClick={() => {
                              setReserve([]);
                              setTeam(stripForum({ ...p.draft, context: p.context }));
                              setActiveTab(p.draft.mode);
                              setLead(p.lead);
                              setName(p.name);
                              setStatus("");
                            }}
                          >
                            <Pencil />
                            {p.name}
                          </button>
                        ))}
                      </div>
                      <input
                        aria-label={gt`Preset name`}
                        placeholder={gt`Preset name`}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                      <div className={styles["team-wrap"]}>
                        <button
                          type="button"
                          disabled={!name.trim() || !!error}
                          onClick={() => save(false)}
                        >
                          <Save />
                          {exists ? gt`Update preset` : gt`Save preset`}
                        </button>
                        {exists && (
                          <button type="button" disabled={!!error} onClick={() => save(true)}>
                            <Copy />
                            {gt`Duplicate`}
                          </button>
                        )}
                      </div>
                      {status && <small role="status">{status}</small>}
                    </>
                  ) : (
                    <small>{gt`Local presets could not be read. Existing data was left intact.`}</small>
                  )}
                </div>
              )}
              {!quickSetup && (
                <>
                  {teamSize}
                  {sourceOptions}
                </>
              )}
              {quickSetup && (
                <div className={styles["team-row"]}>
                  <Wand2 className={styles["forum-icon"]} />
                  <b>{size}</b>
                  <small>{assignments}</small>
                </div>
              )}
              <div className={styles["team-card"]}>
                {quickSetup && (
                  <Section
                    icon={<Users />}
                    title={gt`Team & roles`}
                    detail={kinds.find(([v]) => v === team.kind)?.[1] ?? ""}
                  >
                    {kindTabs}
                    {teamSize}
                    {roleOptions}
                  </Section>
                )}
                <Section
                  icon={<Bot />}
                  title={gt`Models`}
                  detail={gt`${{ ready }} of ${{ total }} ready`}
                >
                  <b>{gt`Eligible pool`}</b>
                  {!pool.length && (
                    <small>{gt`Decision 2 can choose from all available models.`}</small>
                  )}
                  <small>{gt`Decision 2 chooses effort for automatic routes. Set exact effort in Assignments.`}</small>
                  {pool.map((model, i) => (
                    <div className={styles["team-row"]} key={JSON.stringify(model)}>
                      <span>{describe(picker, model)}</span>
                      <button
                        type="button"
                        aria-label={gt`Remove model`}
                        onClick={() => patch({ pool: pool.filter((_, j) => j !== i) })}
                      >
                        <Trash2 />
                      </button>
                    </div>
                  ))}
                  <input
                    type="search"
                    aria-label={gt`Search eligible models`}
                    placeholder={gt`Search eligible models`}
                    value={modelQuery}
                    onChange={(e) => setModelQuery(e.target.value)}
                  />
                  <div className={styles["team-results"]}>
                    {poolChoices.map((model) => (
                      <button
                        type="button"
                        key={JSON.stringify(model)}
                        onClick={() => patch({ pool: [...pool, model] })}
                      >
                        <Plus />
                        {describe(picker, model)}
                      </button>
                    ))}
                    {!poolChoices.length && <small>{gt`No more matching models.`}</small>}
                  </div>
                </Section>
                <Section
                  icon={<ShieldCheck />}
                  title={quickSetup ? gt`Sources, skills & evaluation` : gt`Skills & evaluation`}
                  detail={evaluations.find(([v]) => v === evaluation)?.[1] + " · " + skills.length}
                >
                  {quickSetup && sourceOptions}
                  <div className={styles["team-tabs"]}>
                    {evaluations.map(([v, label, Icon]) => (
                      <button
                        type="button"
                        key={v}
                        aria-pressed={evaluation === v}
                        onClick={() => patch({ evaluation: v })}
                      >
                        <Icon />
                        {label}
                      </button>
                    ))}
                  </div>
                  {mode === "compare" && (
                    <button
                      type="button"
                      aria-pressed={synthesis}
                      onClick={() => patch({ synthesis: !synthesis })}
                    >
                      {synthesis ? <Check /> : <Layers />}
                      {gt`Synthesize answers`}
                    </button>
                  )}
                  <div className={styles["team-wrap"]}>
                    {skills.map((v) => (
                      <button
                        type="button"
                        key={v}
                        onClick={() => patch({ skills: toggle(skills, v) })}
                      >
                        <X />
                        {v}
                      </button>
                    ))}
                  </div>
                  {props.skills.length ? (
                    <>
                      <input
                        type="search"
                        aria-label={gt`Search skills`}
                        placeholder={gt`Search skills`}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                      />
                      <small>
                        {matches.length
                          ? gt`Matching skills: ${{ count: matches.length }}`
                          : gt`No matching skills`}
                      </small>
                      <div className={styles["team-wrap"] + " " + styles["team-results"]}>
                        {matches.map((v) => (
                          <button
                            type="button"
                            key={v}
                            aria-pressed={skills.includes(v)}
                            onClick={() => patch({ skills: toggle(skills, v) })}
                          >
                            <Workflow />
                            {v}
                          </button>
                        ))}
                      </div>
                    </>
                  ) : (
                    <small>{gt`No skills available in this environment.`}</small>
                  )}
                </Section>
                {!quickSetup && (
                  <Section icon={<Users />} title={gt`Assignments`} detail={assignments}>
                    {roleOptions}
                  </Section>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {error && (
        <div role="alert" className={styles["team-row"] + " " + styles["team-alert"]}>
          <CircleAlert />
          {error}
          {!isForum && unavailableAssignments.length > 0 && (
            <span>{unavailableAssignments.map((h) => h.role).join(", ")}</span>
          )}
          {!isForum && unavailable.length > 0 && (
            <button
              type="button"
              onClick={() =>
                patch({
                  skills: skills.filter((v) => props.skills.includes(v)),
                  sources: sources.filter((v) => props.sources.includes(v)),
                })
              }
            >
              <X />
              {unavailable.join(", ")}
            </button>
          )}
        </div>
      )}
      <footer className={styles["team-row"]}>
        {isForum ? (
          <>
            <button
              type="button"
              className={styles["forum-ghost"]}
              disabled={
                disabled ||
                !props.onSaveForum ||
                !!forumError ||
                saveState === "saving" ||
                presetMode !== "idle"
              }
              aria-busy={saveState === "saving"}
              onClick={() => void saveForumDefault()}
            >
              {saveState === "saving" ? (
                <Loader2 aria-hidden="true" className={styles["forum-spinner"]} />
              ) : (
                <Save aria-hidden="true" />
              )}
              {saveState === "saving" ? gt`Saving…` : gt`Save as default`}
            </button>
            <button
              type="button"
              className={styles["team-end"] + " " + styles["team-primary"]}
              disabled={
                disabled ||
                !!forumError ||
                saveState === "saving" ||
                presetMode !== "idle" ||
                !forumValidation?.team
              }
              onClick={() => {
                if (!forumValidation?.team) return;
                props.onChange({ ...forumValidation.team, context: "current" });
                close();
              }}
            >
              {gt`Apply once`}
              <ArrowRight aria-hidden="true" />
            </button>
          </>
        ) : (
          <>
            {review ? (
              <button type="button" onClick={() => setReview(false)}>
                <ArrowLeft />
                {gt`Edit`}
              </button>
            ) : quickSetup ? (
              <button type="button" disabled={disabled || !!error} onClick={() => setReview(true)}>
                <FileText />
                {gt`Review request`}
              </button>
            ) : (
              <small>{gt`Adds to draft`}</small>
            )}
            <button
              type="button"
              className={styles["team-end"] + " " + styles["team-primary"]}
              disabled={disabled || !!error}
              onClick={() => {
                if (!review && !quickSetup) {
                  setReview(true);
                  return;
                }
                props.onChange(normalized, task, lead);
                close();
              }}
            >
              {review || quickSetup ? gt`Apply to draft` : gt`Review request`}
              {review || quickSetup ? <Check /> : <ArrowRight />}
            </button>
          </>
        )}
      </footer>
    </DialogPopup>
  );
}
