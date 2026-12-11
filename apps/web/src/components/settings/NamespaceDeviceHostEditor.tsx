import type { NamespaceDeviceHostConfig } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import {
  namespaceDeviceHostDraft,
  parseNamespaceDeviceHostDraft,
  type NamespaceDeviceHostDraft,
} from "./namespaceDeviceHostsSettings.logic";

export function NamespaceDeviceHostEditor(props: {
  host: NamespaceDeviceHostConfig;
  isNew: boolean;
  /** Another client or an agent removed the host being edited, and saving would add it back. */
  removed: boolean;
  busy: boolean;
  onSave: (host: NamespaceDeviceHostConfig) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState(() => namespaceDeviceHostDraft(props.host));
  const parsed = parseNamespaceDeviceHostDraft(props.host.id, draft, m);
  const field = (
    name: keyof NamespaceDeviceHostDraft,
    label: string,
    options: { placeholder?: string; autoFocus?: boolean; hint?: string } = {},
  ) => (
    <label className="block space-y-1.5 text-sm">
      <span>{label}</span>
      <Input
        autoFocus={options.autoFocus}
        required={name === "label"}
        value={draft[name]}
        placeholder={options.placeholder}
        disabled={props.busy}
        spellCheck={false}
        onChange={(event) => {
          const value = event.target.value;
          setDraft((current) => ({ ...current, [name]: value }));
        }}
      />
      {options.hint ? (
        <span className="block text-xs text-muted-foreground">{options.hint}</span>
      ) : null}
    </label>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onClose();
      }}
    >
      <DialogPopup showCloseButton={!props.busy}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if ("host" in parsed && !props.busy && !props.removed) props.onSave(parsed.host);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {props.isNew ? gt`Add Namespace Macs` : gt`Edit Namespace Macs`}
            </DialogTitle>
            <DialogDescription>
              <T>
                The environment's server lists the Namespace Macs its nsc login can reach, such as
                the ones ios-verify starts, and opens their iOS Simulators. It never creates or
                destroys a Mac.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {field("label", gt`Name`, { autoFocus: true })}
            {field("instanceId", gt`Instance ID`, {
              placeholder: gt`Optional`,
              hint: gt`Opens only this instance. Leave empty for every running Mac.`,
            })}
            {field("labelFilter", gt`Label filter`, {
              placeholder: "verify-ios",
              hint: gt`Opens only Macs with this label, as key or key=value.`,
            })}
            {field("nscBinary", gt`nsc path`, {
              placeholder: "nsc",
              hint: gt`Leave empty to use nsc on the server's PATH.`,
            })}
            {"problem" in parsed ? (
              <p className="text-xs text-destructive" role="alert">
                {parsed.problem}
              </p>
            ) : null}
            {props.removed ? (
              <p className="text-xs text-destructive" role="alert">
                <T>This device host no longer exists.</T>
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={props.busy} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={props.busy || "problem" in parsed || props.removed}>
              {props.busy ? <Spinner size="xs" /> : null} <T>Save host</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
