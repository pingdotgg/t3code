import { useAtomValue } from "@effect/atom-react";
import {
  applyModelTierEdit,
  MODEL_ROUTER_NOTICE_MESSAGES,
  MODEL_TIER_PROBLEM_MESSAGES,
  MODEL_TIER_STATE_MESSAGES,
  modelRouterNotice,
  modelTierSetup,
  modelTierState,
  SUGGESTED_MODEL_TIERS,
  type ModelTierSource,
} from "@t3tools/client-runtime/model-router-settings";
import { MODEL_TIERS_MAX_COUNT, type ModelTier } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../state/environments";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ModelTierDialog, type ModelTierDialogMode } from "./ModelTierDialog";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  SettingsInertControl,
  SettingsLoadingNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useSettingsControlLock,
} from "./settingsLayout";

const MODEL_ROUTER_KEYS = ["modelRouter"] as const;

export function ModelRouterSettingsPanel() {
  const setting = useSearchableSetting();
  const { environment, configPending } = useSettingsScope();
  const connected = environment?.connection.phase === "connected";
  if (connected && environment.serverConfig?.environment.capabilities.modelRouter === true) {
    return (
      <SettingsPageContainer>
        <EnvironmentModelRouter key={environment.environmentId} environment={environment} />
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <SettingsSection {...setting("model-router")}>
        <div className="px-4 py-3 text-sm text-muted-foreground">
          {connected && environment.serverConfig !== null ? (
            <p>
              <T>
                Update T3 Code on <Var>{environment.label}</Var> to use the model router.
              </T>
            </p>
          ) : configPending || connected ? (
            <SettingsLoadingNotice />
          ) : (
            <p>
              <T>Connect an environment to set up its model router.</T>
            </p>
          )}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function EnvironmentModelRouter({
  environment,
}: {
  readonly environment: EnvironmentPresentation;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const environmentId = environment.environmentId;
  const settings = useEnvironmentSettings(environmentId);
  const router = settings.modelRouter;
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const { reason: lockReason } = useSettingsControlLock({
    serverScoped: true,
    settingKeys: MODEL_ROUTER_KEYS,
  });
  const [dialog, setDialog] = useState<ModelTierDialogMode | null>(null);
  const source: ModelTierSource = {
    settings,
    providers: useAtomValue(providersIgnoringCheckedAtAtom(environmentId)),
    managedPolicy: environment.serverConfig?.managedPolicy,
  };
  const notice = modelRouterNotice(router);
  const addReason =
    lockReason ??
    (router.tiers.length >= MODEL_TIERS_MAX_COUNT
      ? m(MODEL_TIER_PROBLEM_MESSAGES["too-many-tiers"])
      : undefined);
  const addButton = (
    <Button size="xs" variant="outline" onClick={() => setDialog({ kind: "add" })}>
      <PlusIcon className="size-3" aria-hidden />
      <T>Add tier</T>
    </Button>
  );
  return (
    <>
      <SettingsSection {...setting("model-router")} hideTitle>
        <SettingsRow
          serverScoped
          settingKeys={MODEL_ROUTER_KEYS}
          title={gt`Use model tiers for subagents`}
          description={gt`When an agent starts a subagent, it is asked to pick the tier that fits the work. The subagent then runs on that tier's provider and model.`}
          status={notice ? <Warning>{m(MODEL_ROUTER_NOTICE_MESSAGES[notice])}</Warning> : null}
          control={
            <Switch
              checked={router.enabled}
              onCheckedChange={(enabled) => updateSettings({ modelRouter: { enabled } })}
              aria-label={gt`Use model tiers for subagents`}
            />
          }
        />
      </SettingsSection>
      <SettingsSection
        {...setting("model-tiers")}
        description={gt`Agents choose a tier by its description.`}
        headerAction={
          addReason === undefined ? (
            addButton
          ) : (
            <SettingsInertControl reason={addReason}>{addButton}</SettingsInertControl>
          )
        }
      >
        {router.tiers.length === 0 ? (
          <SettingsRow
            serverScoped
            managed={lockReason}
            title={gt`No tiers yet`}
            description={gt`Add your own, or start from a suggested set and choose a model for each.`}
            control={
              <Button
                size="xs"
                variant="outline"
                onClick={() => updateSettings({ modelRouter: { tiers: SUGGESTED_MODEL_TIERS } })}
              >
                <T>Add suggested tiers</T>
              </Button>
            }
          />
        ) : (
          router.tiers.map((tier) => (
            <SettingsRow
              key={tier.name}
              serverScoped
              managed={lockReason}
              title={<span className="wrap-anywhere">{tier.name}</span>}
              description={<span className="wrap-anywhere">{tier.description}</span>}
              status={<TierSetup tier={tier} source={source} />}
              control={
                <div className="flex items-center gap-1">
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={gt`Edit ${{ tier: tier.name }}`}
                    onClick={() => setDialog({ kind: "edit", tier })}
                  >
                    <T>Edit</T>
                  </Button>
                  <DeleteTierButton
                    name={tier.name}
                    onConfirm={() => {
                      const result = applyModelTierEdit(
                        router.tiers,
                        {
                          kind: "remove",
                          name: tier.name,
                        },
                        source.providers,
                      );
                      if ("tiers" in result) {
                        updateSettings({ modelRouter: { tiers: result.tiers } });
                      }
                    }}
                  />
                </div>
              }
            />
          ))
        )}
      </SettingsSection>
      {dialog !== null && lockReason === undefined ? (
        <ModelTierDialog
          mode={dialog}
          environmentId={environmentId}
          source={source}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}

function DeleteTierButton({
  name,
  onConfirm,
}: {
  readonly name: string;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="xs"
        variant="ghost"
        aria-label={gt`Delete ${{ tier: name }}`}
        onClick={() => setOpen(true)}
      >
        <T>Delete</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete <Var>{name}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                Agents can no longer pick this tier. Subagents already running are not affected.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Delete tier</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function TierSetup({
  tier,
  source,
}: {
  readonly tier: ModelTier;
  readonly source: ModelTierSource;
}) {
  const m = useMessages();
  const state = modelTierState(tier, source);
  const setup =
    tier.modelSelection === null ? null : modelTierSetup(tier.modelSelection, source.providers);
  return (
    <div className="space-y-1">
      {setup ? (
        <p className="wrap-anywhere text-foreground/80">
          {[setup.provider, setup.model, ...setup.options].join(" · ")}
        </p>
      ) : null}
      {state === "ready" ? null : <Warning>{m(MODEL_TIER_STATE_MESSAGES[state])}</Warning>}
    </div>
  );
}

function Warning({ children }: { readonly children: string }) {
  return (
    <p className="flex items-start gap-1.5 text-warning-foreground">
      <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" aria-hidden />
      <span>{children}</span>
    </p>
  );
}
