import { T, useGT } from "gt-react";
import { Suspense, use, useState } from "react";

import { loadCabriCodeAuthClient } from "../../cloud/cabricodeAuth";
import {
  switchActiveOrganization,
  useActiveOrganization,
  useOrganizations,
} from "../../cloud/managedAuth";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";

/** The desktop app has no Better Auth client in the renderer, so its active organization stays put. */
export function OrganizationSwitcher() {
  if (window.desktopBridge?.cloudAuth) return null;
  return (
    <Suspense>
      <BrowserOrganizationSwitcher />
    </Suspense>
  );
}

function BrowserOrganizationSwitcher() {
  const gt = useGT();
  const client = use(loadCabriCodeAuthClient());
  const organizations = useOrganizations(client);
  const active = useActiveOrganization(client);
  const [switching, setSwitching] = useState(false);

  if (!organizations?.length) return null;

  const handleSwitch = async (organizationId: string) => {
    setSwitching(true);
    try {
      await switchActiveOrganization(organizationId);
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Could not switch organization`,
        description: gt`Check your connection, then try again.`,
      });
    }
    setSwitching(false);
  };

  return (
    <div className="flex items-center justify-between gap-4 border-t py-4">
      <div className="min-w-0">
        <h3 className="text-sm leading-4.5 font-medium">
          <T>Organization</T>
        </h3>
        <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
          <T>Environments and members belong to the active organization.</T>
        </p>
      </div>
      <Select
        value={active?.id ?? null}
        onValueChange={(id) => {
          if (id !== null && id !== active?.id) void handleSwitch(id);
        }}
      >
        <SelectTrigger
          size="sm"
          className="w-48 shrink-0"
          aria-label={gt`Active organization`}
          disabled={switching}
        >
          <SelectValue placeholder={gt`Choose an organization`}>{active?.name}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {organizations.map(({ id, name }) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
