import { useAtomValue } from "@effect/atom-react";
import {
  type AccessEnvironment,
  permissionRows,
  permissionsSummary,
} from "@t3tools/client-runtime/access-matrix";
import {
  ACCESS_SETTINGS,
  type AccessSettingId,
  accessSettingTarget,
  type AccessSettingsEnvironment,
  createAccessSettingsAtom,
  createAccessSettingWriter,
  isAccessSettingSaving,
  isAccessSettingShown,
} from "@t3tools/client-runtime/access-settings";
import {
  environmentWriteFailure,
  matrixState,
  matrixStateLabel,
} from "@t3tools/client-runtime/environment-matrix";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { accessEnvironmentsAtom } from "./accessEnvironments";
import { useDelayedStatus } from "../../hooks/useDelayedStatus";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export const ACCESS_SETTINGS_SECTION_ID = "access-settings";

const settingsAtom = createAccessSettingsAtom({
  accessEnvironmentsAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
});

const { save: saveSwitch } = createAccessSettingWriter({
  registry: appAtomRegistry,
  settingsAtom,
  updateSettings: serverEnvironment.updateSettings,
});

const SEARCH_IDS = {
  preview: "preview-tunnel",
} as const satisfies Record<AccessSettingId, string>;

/** Switches that write to every environment at once, and what this client may do on each. */
export function AccessSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useAtomValue(settingsAtom);
  const [showsPermissions, setShowsPermissions] = useState(false);
  const environments = settings.map(({ environment }) => environment);
  const summary = permissionsSummary(environments);
  const descriptions: Record<AccessSettingId, string> = {
    preview: gt`Lets other devices open an environment's local servers. Off: browser tabs stream from it instead.`,
  };
  return (
    <>
      {environments.length === 0 ? null : (
        <SettingsSection
          id={ACCESS_SETTINGS_SECTION_ID}
          title={gt`Settings`}
          description={gt`A change applies to every environment that is connected and allows it.`}
        >
          {ACCESS_SETTINGS.map(({ id }) => {
            const { title } = setting(SEARCH_IDS[id]);
            if (!isAccessSettingShown(id, settings)) return null;
            return (
              <AccessSwitch
                key={id}
                id={id}
                title={title}
                description={descriptions[id]}
                settings={settings}
              />
            );
          })}
          <SettingsRow
            title={gt`Your permissions`}
            description={summary === null ? gt`Checking…` : m(summary)}
            control={
              <Button size="sm" variant="outline" onClick={() => setShowsPermissions(true)}>
                <T>Show</T>
              </Button>
            }
          />
        </SettingsSection>
      )}
      <Dialog open={showsPermissions} onOpenChange={setShowsPermissions}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{gt`Your permissions`}</DialogTitle>
            <DialogDescription>{gt`What this client may do on each environment.`}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Permissions environments={environments} />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function Permissions({
  environments,
}: {
  readonly environments: ReadonlyArray<AccessEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Table aria-label={gt`Your permissions`}>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{gt`Permission`}</TableHead>
          {environments.map(({ environmentId, label }) => (
            <TableHead key={environmentId} scope="col">
              <span dir={textDirection(label)}>{label}</span>
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {permissionRows(environments, m).map((row) => (
          <TableRow key={row.key}>
            <TableCell>{row.name}</TableCell>
            {environments.map((environment) => (
              <TableCell key={environment.environmentId}>
                {m(matrixStateLabel(matrixState(row, environment)))}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function AccessSwitch(props: {
  readonly id: AccessSettingId;
  readonly title: string;
  readonly description: string;
  readonly settings: ReadonlyArray<AccessSettingsEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { id, title, settings } = props;
  const state = scopedSwitch(
    settings.flatMap((entry) => accessSettingTarget(id, entry) ?? []),
    m,
  );
  const saving = isAccessSettingSaving(id, settings);

  const save = async (environments: ReadonlyArray<AccessEnvironment>, on: boolean) => {
    const outcome = await saveSwitch(id, environments, on);
    const failure = environmentWriteFailure(outcome, m);
    if (failure === null) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failure.title,
        description: failure.message,
        actionProps: {
          children: gt`Try again`,
          onClick: () =>
            void save(
              outcome.failed.map(({ environment }) => environment),
              on,
            ),
        },
      }),
    );
  };
  const slow = useDelayedStatus(id, saving ? true : null, 500) !== null;
  return (
    <SettingsRow
      title={title}
      description={props.description}
      status={
        state.note === null ? null : (
          <span className="block whitespace-pre-line text-muted-foreground">
            {state.mixed ? state.note : (state.details ?? state.note)}
          </span>
        )
      }
      control={
        <div className="flex items-center gap-2">
          <span className="flex size-4 items-center justify-center">
            {slow ? <Spinner /> : null}
          </span>
          <Switch
            aria-label={title}
            aria-busy={saving}
            mixed={state.mixed}
            checked={state.value}
            disabled={state.disabled}
            onCheckedChange={(on) => {
              if (!saving) void save(state.writes(on), on);
            }}
          />
        </div>
      }
    />
  );
}
