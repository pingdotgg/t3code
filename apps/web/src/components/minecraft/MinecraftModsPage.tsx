import { useAtomValue } from "@effect/atom-react";
import {
  describeMinecraftModInstall,
  minecraftModFolderChoice,
  minecraftModsBlocker,
} from "@t3tools/client-runtime/minecraftMods";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type InstalledMinecraftMod,
  type MinecraftModFolder,
  minecraftModFolderLabel,
  type MinecraftModInstallInput,
} from "@t3tools/contracts";
import { XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { uploadFileOnce } from "../../lib/attachmentUploadQueue";
import { ensureLocalApi } from "../../localApi";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { AppRouteModal, AppRouteModalClose } from "../AppRouteModal";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const EVERY_FOLDER = "every";

export function MinecraftModsPage() {
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const [chosenId, setChosenId] = useState<EnvironmentId | null>(null);
  const find = (id: EnvironmentId | null) =>
    environments.find((environment) => environment.environmentId === id);
  const environment =
    find(chosenId) ??
    find(primaryId) ??
    environments.find((candidate) => candidate.connection.phase === "connected") ??
    environments[0];

  return (
    <AppRouteModal label="Minecraft mods">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b ps-5 pe-2">
        <h1 className="text-sm font-medium">Minecraft mods</h1>
        <div className="ms-auto flex min-w-0 items-center gap-3">
          {environment && environments.length > 1 ? (
            <Select
              value={environment.environmentId}
              onValueChange={(id) => setChosenId(id as EnvironmentId)}
            >
              <SelectTrigger size="sm" aria-label="Machine">
                <SelectValue>{environment.label}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {environments.map(({ environmentId, label }) => (
                  <SelectItem key={environmentId} value={environmentId}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <AppRouteModalClose />
        </div>
      </header>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl space-y-6 px-5 py-6">
          {environment ? (
            <MachineMods key={environment.environmentId} environment={environment} />
          ) : (
            <p className="text-sm text-muted-foreground">Connect a machine to install mods.</p>
          )}
        </div>
      </div>
    </AppRouteModal>
  );
}

type Outcome = { readonly kind: "done" | "failed"; readonly text: string };

const failureText = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "The mod could not be installed.";

export function MachineMods({ environment }: { environment: EnvironmentPresentation }) {
  const { environmentId, label } = environment;
  const capabilities = environment.serverConfig?.environment.capabilities;
  const connected = environment.connection.phase === "connected";
  const supported = capabilities ? capabilities.minecraftMods === true : null;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canInstall = useAtomValue(
    serverEnvironment.installMinecraftMod.permissionAtom(environmentId),
  );
  const canRemove = useAtomValue(
    serverEnvironment.removeMinecraftMod.permissionAtom(environmentId),
  );
  const mods = useEnvironmentQuery(
    connected && supported && canRead
      ? serverEnvironment.minecraftMods({ environmentId, input: {} })
      : null,
  );
  const install = useAtomCommand(serverEnvironment.installMinecraftMod, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.removeMinecraftMod, { reportFailure: false });

  const fileInput = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [folderId, setFolderId] = useState(EVERY_FOLDER);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const folders = mods.data?.folders ?? [];
  const target = folders.find((folder) => folder.id === folderId);
  const blocker = minecraftModsBlocker({
    machine: label,
    connected,
    supported,
    mods: mods.data,
  });

  const run = async (action: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setOutcome(null);
    try {
      setOutcome({ kind: "done", text: await action() });
    } catch (error) {
      setOutcome({ kind: "failed", text: failureText(error) });
    }
    mods.refresh();
    setBusy(false);
  };

  const installMod = (chosenFile: File | null) =>
    run(async () => {
      const mod: MinecraftModInstallInput["mod"] = chosenFile
        ? { attachmentId: await uploadFileOnce(environmentId, chosenFile) }
        : { source: source.trim() };
      const result = await install({
        environmentId,
        input: { mod, ...(target ? { folderId: target.id } : {}) },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      setSource("");
      setFile(null);
      return describeMinecraftModInstall(result.value);
    });

  const removeMod = async (folder: MinecraftModFolder, mod: InstalledMinecraftMod) => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      `Remove ${mod.name} from ${minecraftModFolderLabel(folder)}?\nThis deletes its file from Lunar.`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await run(async () => {
      const result = await remove({
        environmentId,
        input: { folderId: folder.id, fileName: mod.fileName },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return `Removed ${mod.name} from ${minecraftModFolderLabel(folder)}.`;
    });
  };

  if (blocker !== null || mods.error !== null) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{blocker ?? mods.error}</p>
        {connected && supported ? (
          <Button size="sm" variant="outline" disabled={mods.isPending} onClick={mods.refresh}>
            Check again
          </Button>
        ) : null}
      </div>
    );
  }
  if (!canRead) {
    return (
      <p className="text-sm text-muted-foreground">
        This connection cannot see the mods on {label}.
      </p>
    );
  }
  if (mods.data === null) return <p className="text-sm text-muted-foreground">Loading mods…</p>;

  return (
    <>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void installMod(file);
        }}
      >
        <div className="space-y-1">
          <h2 className="text-sm font-medium">Install a mod in Lunar Client</h2>
          <p className="text-sm text-muted-foreground">
            Paste a Modrinth or GitHub link, type a mod’s Modrinth name, or choose a .jar file.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-60 flex-1 items-center gap-1">
            <Input
              aria-label="Mod link or name"
              placeholder="https://modrinth.com/mod/…"
              value={file?.name ?? source}
              readOnly={file !== null}
              disabled={busy || !canInstall}
              maxLength={4096}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setSource(event.target.value)}
            />
            {file ? (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="Clear file"
                disabled={busy}
                onClick={() => setFile(null)}
              >
                <XIcon />
              </Button>
            ) : null}
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={busy || !canInstall}
            onClick={() => fileInput.current?.click()}
          >
            Choose file
          </Button>
          <Button
            type="submit"
            disabled={busy || !canInstall || (file === null && source.trim() === "")}
          >
            {busy ? "Working…" : "Install"}
          </Button>
          <input
            ref={fileInput}
            type="file"
            accept=".jar"
            aria-label="Mod file"
            hidden
            onChange={(event) => {
              const chosen = event.target.files?.[0];
              event.target.value = "";
              if (chosen === undefined) return;
              setFile(chosen);
              void installMod(chosen);
            }}
          />
        </div>
        {folders.length > 1 ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <span>Install to</span>
            <Select
              value={target?.id ?? EVERY_FOLDER}
              onValueChange={(id) => setFolderId(id ?? EVERY_FOLDER)}
              disabled={busy}
            >
              <SelectTrigger size="sm" variant="ghost" aria-label="Install to">
                <SelectValue>
                  {target ? minecraftModFolderChoice(target) : "Every version the mod supports"}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={EVERY_FOLDER}>Every version the mod supports</SelectItem>
                {folders.map((folder) => (
                  <SelectItem key={folder.id} value={folder.id}>
                    {minecraftModFolderChoice(folder)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}
        {canInstall ? null : (
          <p className="text-sm text-muted-foreground">
            This connection can see mods on {label} but cannot change them.
          </p>
        )}
        {outcome?.kind === "failed" ? (
          <p role="alert" className="text-sm text-destructive">
            {outcome.text}
          </p>
        ) : outcome ? (
          <p role="status" className="text-sm">
            {outcome.text}
          </p>
        ) : null}
      </form>
      {folders.map((folder) => (
        <section key={folder.id} aria-label={minecraftModFolderChoice(folder)}>
          <h2 className="mb-2 flex items-baseline gap-2 text-sm font-medium">
            {minecraftModFolderLabel(folder)}
            <span className="truncate text-xs font-normal text-muted-foreground">
              {folder.profile}
            </span>
          </h2>
          <SettingsGroup>
            {folder.mods.length === 0 ? (
              <p className="px-4 py-3 text-sm text-muted-foreground">No mods added yet.</p>
            ) : (
              folder.mods.map((mod) => (
                <div key={mod.fileName} className="flex items-center gap-3 px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">{mod.name}</p>
                    {mod.version ? (
                      <p className="truncate text-xs text-muted-foreground">{mod.version}</p>
                    ) : null}
                  </div>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={`Remove ${mod.name} from ${minecraftModFolderChoice(folder)}`}
                    disabled={busy || !canRemove}
                    onClick={() => void removeMod(folder, mod)}
                  >
                    Remove
                  </Button>
                </div>
              ))
            )}
          </SettingsGroup>
        </section>
      ))}
    </>
  );
}
