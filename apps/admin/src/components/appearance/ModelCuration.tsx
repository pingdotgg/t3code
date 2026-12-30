import {
  CABRICODE_POLICY_PROVIDERS,
  type CabriCodeWorkspaceDefaultsUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId, CabriCodeWorkspaceDefaults } from "@t3tools/contracts/cabricodeCloud";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { changedDefaults, modelsOf, updateDefaults } from "../../lib/workspaceDefaults";
import { ErrorNotice } from "../QueryState";
import { Button } from "../ui/button";
import { Field, Input, Textarea } from "../ui/field";
import { Select } from "../ui/select";
import { toast } from "../ui/toast";

export function ModelCuration({
  orgId,
  defaults,
  readOnly,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly defaults: CabriCodeWorkspaceDefaults;
  readonly readOnly: boolean;
}) {
  const [recommended, setRecommended] = useState(defaults.recommendedModels.join("\n"));
  const [hidden, setHidden] = useState(defaults.hiddenModels.join("\n"));
  const [provider, setProvider] = useState(defaults.defaultProvider);
  const [model, setModel] = useState(defaults.defaultModel ?? "");
  const save = useMutation({
    mutationFn: (payload: CabriCodeWorkspaceDefaultsUpdateInput) => updateDefaults(orgId, payload),
    onSuccess: () => toast.success("Model choices saved"),
  });
  const { defaultProvider, ...others } = changedDefaults(defaults, {
    recommendedModels: modelsOf(recommended),
    hiddenModels: modelsOf(hidden),
    defaultProvider: provider,
    defaultModel: provider === null || model.trim() === "" ? null : model.trim(),
  });
  const changes: CabriCodeWorkspaceDefaultsUpdateInput = {
    ...others,
    ...(defaultProvider !== undefined && {
      defaultProvider: defaultProvider === null ? null : ProviderDriverKind.make(defaultProvider),
    }),
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(changes);
      }}
    >
      <fieldset
        disabled={readOnly || save.isPending}
        className="flex min-w-0 flex-col gap-5 rounded-xl border bg-card p-4 shadow-xs/5"
      >
        <legend className="sr-only">Model choices</legend>
        <p className="max-w-prose text-muted-foreground">
          Write one model on each line:{" "}
          <code className="font-mono text-xs whitespace-nowrap">gpt-5.5</code> for every provider
          that has it, or <code className="font-mono text-xs whitespace-nowrap">codex/gpt-5.5</code>{" "}
          for one.
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Recommended models">
            <Textarea
              value={recommended}
              spellCheck={false}
              className="min-h-36 font-mono text-xs sm:text-xs"
              onChange={(event) => setRecommended(event.target.value)}
            />
            <span className="text-xs text-muted-foreground">
              First in the model picker, after the order someone set themselves.
            </span>
          </Field>
          <Field label="Hidden models">
            <Textarea
              value={hidden}
              spellCheck={false}
              className="min-h-36 font-mono text-xs sm:text-xs"
              onChange={(event) => setHidden(event.target.value)}
            />
            <span className="text-xs text-muted-foreground">
              Left out of the model picker. Threads that use one keep it. To forbid a provider, use
              a policy.
            </span>
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Select
            label="Default provider"
            options={[
              { value: null, label: "No default" },
              ...CABRICODE_POLICY_PROVIDERS.map(({ driver, label }) => ({ value: driver, label })),
            ]}
            value={provider as (typeof CABRICODE_POLICY_PROVIDERS)[number]["driver"] | null}
            onChange={setProvider}
            disabled={readOnly || save.isPending}
          />
          <Field label="Default model">
            <Input
              value={provider === null ? "" : model}
              disabled={provider === null}
              placeholder={provider === null ? "Choose a provider first" : "The provider's default"}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              onChange={(event) => setModel(event.target.value)}
            />
          </Field>
        </div>
        <p className="max-w-prose text-xs text-muted-foreground">
          New threads start with the default model until someone uses or saves another one.
        </p>
        {save.isError && <ErrorNotice error={save.error} />}
        {!readOnly && (
          <div className="flex justify-end border-t pt-4">
            <Button
              type="submit"
              variant="primary"
              disabled={Object.keys(changes).length === 0 || save.isPending}
            >
              Save models
            </Button>
          </div>
        )}
      </fieldset>
    </form>
  );
}
