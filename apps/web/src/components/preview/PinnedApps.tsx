import type { BrowserPinnedApp } from "@t3tools/contracts/settings";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { LayoutGrid, PinOff, Plus } from "lucide-react";
import { useState } from "react";
import { changePin, pinAddress } from "~/browser/pinnedApps";
import { persistClientSettingsUpdate } from "~/hooks/useSettings";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { PreviewFaviconIcon } from "./PreviewFaviconIcon";

type Props = {
  threadRef: ScopedThreadRef;
  apps: readonly BrowserPinnedApp[];
  onOpen: (url: string) => void;
};

function useChangePin() {
  const gt = useGT();
  return async (app: BrowserPinnedApp, pin: boolean) => {
    try {
      await persistClientSettingsUpdate((current) => changePin(current, app, pin));
      return true;
    } catch {
      toastManager.add({ type: "error", title: gt`Could not save pinned apps` });
      return false;
    }
  };
}

export function AppLinks({ threadRef, apps, onOpen }: Props) {
  const gt = useGT();
  const save = useChangePin();
  return (
    <div className="divide-y divide-border/50">
      {apps.map((app) => (
        <div className="flex items-center gap-2 pr-1" key={app.url}>
          <button
            className="flex min-w-0 flex-1 items-center gap-3 rounded-md p-2 text-left hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            type="button"
            onClick={() => onOpen(app.url)}
          >
            <PreviewFaviconIcon threadRef={threadRef} url={app.url} />
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-sm font-medium">{app.name}</span>
              <span className="truncate text-xs text-muted-foreground">{app.url.slice(8)}</span>
            </span>
          </button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Unpin ${{ name: app.name }}`}
            onClick={() => void save(app, false)}
          >
            <PinOff />
          </Button>
        </div>
      ))}
    </div>
  );
}

function PinEditor({
  threadRef,
  profileId,
  currentUrl,
  onDone,
}: {
  threadRef: ScopedThreadRef;
  profileId: string;
  currentUrl: string;
  onDone: () => void;
}) {
  const gt = useGT();
  const [address, setAddress] = useState(() => pinAddress(currentUrl)?.href ?? "");
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const save = useChangePin();
  const parsed = pinAddress(address);
  const label = name.trim() || parsed?.hostname.replace(/^www\./, "").slice(0, 64);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!parsed || !label || saving) return;
        setSaving(true);
        if (
          await save(
            { environmentId: threadRef.environmentId, profileId, url: parsed.href, name: label },
            true,
          )
        )
          onDone();
        setSaving(false);
      }}
    >
      <label className="flex flex-col gap-1 text-xs">
        <T>URL</T>
        <Input
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="https://example.com"
          maxLength={2048}
          autoComplete="off"
        />
      </label>
      <label className="flex flex-col gap-1 text-xs">
        <T>App name</T>
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={label ?? ""}
          maxLength={64}
        />
      </label>
      <p className="text-xs break-all text-muted-foreground">
        {parsed ? parsed.href : gt`Enter an HTTPS address without credentials.`}
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="sm" disabled={!parsed || saving}>
          <T>Pin app</T>
        </Button>
      </div>
    </form>
  );
}

export function PinnedApps({
  profileId,
  profileName,
  currentUrl,
  apps,
  threadRef,
  onOpen,
}: Props & { profileId: string; profileName: string; currentUrl: string }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setEditing(apps.length === 0);
      }}
    >
      <PopoverTrigger
        render={
          <Button type="button" size="icon-xs" variant="ghost" aria-label={gt`Pinned apps`} />
        }
      >
        <LayoutGrid />
      </PopoverTrigger>
      <PopoverPopup width="md" align="end" sideOffset={6}>
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium">
              <T>Pinned apps</T>
            </h2>
            <span className="truncate text-xs text-muted-foreground">{profileName}</span>
          </div>
          {editing ? (
            <PinEditor
              threadRef={threadRef}
              profileId={profileId}
              currentUrl={currentUrl}
              onDone={() => setEditing(false)}
            />
          ) : (
            <>
              <div className="max-h-72 overflow-y-auto">
                <AppLinks
                  threadRef={threadRef}
                  apps={apps}
                  onOpen={(url) => {
                    setOpen(false);
                    onOpen(url);
                  }}
                />
              </div>
              <Button size="sm" type="button" variant="outline" onClick={() => setEditing(true)}>
                <Plus />
                <T>Add app</T>
              </Button>
            </>
          )}
          <p className="text-xs text-muted-foreground">
            <T>Shortcuts stay on this device. Pinning does not grant agents access.</T>
          </p>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
