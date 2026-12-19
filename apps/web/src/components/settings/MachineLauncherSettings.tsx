import type { DesktopBridge, MachineLauncher } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useMachineLaunchers } from "../../state/machineLaunchers";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const empty: MachineLauncher = { name: "", executable: "", args: [] };

export function MachineLauncherSettings({
  bridge,
}: {
  bridge: NonNullable<DesktopBridge["machineLaunchers"]>;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { data, refresh, error } = useMachineLaunchers();
  const [editing, setEditing] = useState<MachineLauncher | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const open = (launcher: MachineLauncher) => {
    setFailure(null);
    setEditing(launcher);
  };
  const submit = (form: FormData | null) => {
    if (!editing || busy) return;
    const name = form ? String(form.get("name")).trim() : editing.name;
    const executable = form ? String(form.get("executable")).trim() : editing.executable;
    const invalid = gt`Enter a unique name and an absolute executable path.`;
    if (
      form &&
      (!name || !executable || (!editing.name && data?.some((item) => item.name === name)))
    ) {
      setFailure(invalid);
      return;
    }
    setFailure(null);
    setBusy(true);
    const args = String(form?.get("args") ?? "");
    const save = form
      ? bridge.save({
          name,
          executable,
          args: args ? args.replace(/\n$/, "").split("\n") : [],
        })
      : bridge.remove(name);
    void save
      .then((saved) => {
        if (saved === null) return setFailure(invalid);
        if (saved === false) return;
        refresh();
        setEditing(null);
      })
      .catch(() => setFailure(gt`Could not save machine launchers.`))
      .finally(() => setBusy(false));
  };

  return (
    <SettingsSection
      {...setting("machine-launchers")}
      description={
        error ??
        gt`Run a trusted command on this computer to create and pair a machine from a new thread.`
      }
      headerAction={
        <Button size="sm" variant="outline" onClick={() => open(empty)}>
          <T>Add launcher</T>
        </Button>
      }
    >
      {data?.map((launcher) => (
        <SettingsRow
          key={launcher.name}
          title={launcher.name}
          description={launcher.executable}
          control={
            <Button size="sm" variant="outline" onClick={() => open(launcher)}>
              <T>Edit</T>
            </Button>
          }
        />
      ))}
      <Dialog
        open={editing !== null}
        onOpenChange={(next) => {
          if (!next && !busy) setEditing(null);
        }}
      >
        <DialogPopup>
          {editing && (
            <form
              className="flex min-h-0 flex-col"
              onSubmit={(event) => {
                event.preventDefault();
                void submit(new FormData(event.currentTarget));
              }}
            >
              <DialogHeader>
                <DialogTitle>{editing.name ? gt`Edit launcher` : gt`Add launcher`}</DialogTitle>
              </DialogHeader>
              <DialogPanel>
                <div className="grid gap-4">
                  <div className="grid gap-1.5">
                    <Label htmlFor="launcher-name">
                      <T>Name</T>
                    </Label>
                    <Input
                      id="launcher-name"
                      name="name"
                      required
                      readOnly={Boolean(editing.name)}
                      defaultValue={editing.name}
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="launcher-executable">
                      <T>Executable</T>
                    </Label>
                    <Input
                      id="launcher-executable"
                      name="executable"
                      required
                      defaultValue={editing.executable}
                      placeholder="~/bin/create-machine"
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="launcher-args">
                      <T>Arguments (one per line)</T>
                    </Label>
                    <Textarea
                      id="launcher-args"
                      name="args"
                      rows={2}
                      defaultValue={editing.args.map((arg) => arg + "\n").join("")}
                    />
                  </div>
                  <p className="text-sm text-muted-foreground">
                    <T>
                      The command reads repository and branch as JSON on stdin and returns
                      pairingUrl and workspaceRoot as JSON on stdout.
                    </T>
                  </p>
                  {failure && (
                    <p role="alert" className="text-sm text-destructive">
                      {failure}
                    </p>
                  )}
                </div>
              </DialogPanel>
              <DialogFooter>
                {editing.name && (
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={busy}
                    onClick={() => void submit(null)}
                  >
                    <T>Remove</T>
                  </Button>
                )}
                <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>
                  <T>Cancel</T>
                </DialogClose>
                <Button type="submit" disabled={busy}>
                  <T>Save</T>
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}
