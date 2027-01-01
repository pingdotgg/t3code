import {
  changeAutoFixDefault,
  changeAutoFixFallback,
  type AutoFixLaunchOptions,
} from "@t3tools/client-runtime/issueAutoFix";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  getProviderOptionCurrentLabel,
  getProviderOptionCurrentValue,
  selectableProviderOptionChoices,
} from "@t3tools/shared/model";
import { msg } from "gt-i18n";
import {
  buildModelOptions,
  findModelOption,
  optionDescriptors,
  withOption,
} from "../modelPicker/modelOptions.ts";
import type { ScreenProps } from "./controls.ts";

type Props = Pick<ScreenProps, "ui" | "m"> & {
  options: AutoFixLaunchOptions;
  update: (patch: Partial<AutoFixLaunchOptions>) => void;
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  devices: readonly { environmentId: EnvironmentId; label: string }[];
  quick?: boolean;
};

export function LaunchOptions({
  ui,
  m,
  options,
  update,
  environmentId,
  projectId,
  devices,
  quick,
}: Props) {
  const { Section, Picker, Toggle, Config } = ui;
  const {
    defaultEnvironmentId: primary,
    fallbackEnvironmentIds: ids,
    modelPolicy,
    workflow,
  } = options;
  const policy = (patch: Partial<typeof modelPolicy>) =>
    update({ modelPolicy: { ...modelPolicy, ...patch } });
  const flow = (patch: Partial<typeof workflow>) => update({ workflow: { ...workflow, ...patch } });
  const label = (id: string) => devices.find((d) => d.environmentId === id)?.label ?? id;
  const remaining = devices.filter(
    (d) => d.environmentId !== (primary ?? environmentId) && !ids.includes(d.environmentId),
  );
  const edit = (id: string, action: "up" | "toggle") =>
    update({ fallbackEnvironmentIds: changeAutoFixFallback(ids, id, action) });
  const value = modelPolicy.fallbackModelSelection;
  const select = (fallbackModelSelection: typeof value) => policy({ fallbackModelSelection });
  return (
    <>
      <Section
        separated
        footer={
          quick
            ? undefined
            : m(
                msg(
                  "Save the same rule and device order on each linked host. Fallbacks run in order when earlier hosts are offline or busy.",
                ),
              )
        }
      >
        <Picker
          label={m(msg("Default device"))}
          value={primary ? label(primary) : m(msg("Current host"))}
          options={[
            { id: "", title: m(msg("Current host")), selected: !primary },
            ...devices.map((d) => ({
              id: d.environmentId,
              title: d.label,
              selected: primary === d.environmentId,
            })),
          ]}
          onSelect={(id) => update(changeAutoFixDefault(options, id || null, environmentId))}
        />
        <Picker
          label={m(msg("Fallback devices"))}
          value={
            remaining.length
              ? m(msg("Add device"))
              : ids.length
                ? m(msg`${{ count: ids.length }} selected`)
                : m(msg("None available"))
          }
          options={remaining.map((d) => ({ id: d.environmentId, title: d.label, selected: false }))}
          onSelect={(id) => edit(id, "toggle")}
        />
        {ids.map((id, index) => (
          <Picker
            key={id}
            label={String(index + 1)}
            value={label(id)}
            options={[
              ...(index > 0 ? [{ id: "up", title: m(msg("Move up")), selected: false }] : []),
              { id: "remove", title: m(msg("Remove")), selected: false },
            ]}
            onSelect={(action) => edit(id, action === "up" ? "up" : "toggle")}
          />
        ))}
      </Section>
      <Section
        separated
        footer={
          modelPolicy.useProviderFallbackTiers
            ? m(
                msg(
                  "Prefer this model when its tier has quota. Otherwise use the first eligible tier.",
                ),
              )
            : undefined
        }
      >
        <Toggle
          title={m(msg("Use provider fallback tiers"))}
          value={modelPolicy.useProviderFallbackTiers}
          onChange={(useProviderFallbackTiers) => policy({ useProviderFallbackTiers })}
        />
        <Config environmentId={environmentId}>
          {(config) => {
            const models = buildModelOptions(config, value, projectId);
            const current = findModelOption(config, models, value);
            const name = (model: (typeof models)[number]) =>
              model.providerLabel + " · " + model.label;
            return (
              <>
                <Picker
                  label={
                    modelPolicy.useProviderFallbackTiers
                      ? m(msg("Preferred model"))
                      : m(msg("Provider and model"))
                  }
                  value={current ? name(current) : (value?.model ?? m(msg("Project default")))}
                  options={[
                    { id: "", title: m(msg("Project default")), selected: !value },
                    ...models.map((item) => ({
                      id: item.key,
                      title: name(item),
                      selected: item.key === current?.key,
                    })),
                  ]}
                  onSelect={(key) =>
                    select(models.find((item) => item.key === key)?.selection ?? null)
                  }
                />
                {value &&
                  optionDescriptors(current, value)
                    .filter((d) => d.role !== "mode")
                    .map((d) =>
                      d.type === "boolean" ? (
                        <Toggle
                          key={d.id}
                          title={d.label}
                          value={getProviderOptionCurrentValue(d, value) === true}
                          onChange={(next) => select(withOption(current, value, d.id, next))}
                        />
                      ) : (
                        <Picker
                          key={d.id}
                          label={d.label}
                          value={getProviderOptionCurrentLabel(d, value) ?? m(msg("Default"))}
                          options={selectableProviderOptionChoices(d).map((choice) => ({
                            id: choice.id,
                            title: choice.label,
                            selected: choice.id === getProviderOptionCurrentValue(d, value),
                          }))}
                          onSelect={(next) => select(withOption(current, value, d.id, next))}
                        />
                      ),
                    )}
              </>
            );
          }}
        </Config>
      </Section>
      <Section
        separated
        footer={m(
          msg(
            "YOLO skips manual device tests, commits and pushes, merges eligible PRs, closes the issue and removes the clean worktree.",
          ),
        )}
      >
        <Toggle
          title={m(msg("Goal mode (persistent)"))}
          value={workflow.goalMode}
          onChange={(goalMode) => flow({ goalMode })}
        />
        <Toggle
          title={m(msg("YOLO mode"))}
          value={workflow.yoloMode}
          onChange={(yoloMode) => flow({ yoloMode })}
        />
        <Toggle
          title={m(msg("Settle thread when done"))}
          value={workflow.yoloMode || workflow.settleThreadOnDone}
          disabled={workflow.yoloMode}
          onChange={(settleThreadOnDone) => flow({ settleThreadOnDone })}
        />
      </Section>
    </>
  );
}
