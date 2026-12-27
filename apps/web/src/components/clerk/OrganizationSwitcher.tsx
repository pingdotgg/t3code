import { useAtomValue } from "@effect/atom-react";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import {
  activeOrganization,
  cabricodeAccount,
  runAccountCommand,
} from "../../cloud/cabricodeAccount";
import { changeOrganization } from "../../cloud/managedAuth";
import { AuthError, useAuthSubmit } from "../auth/CloudAuthForm";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function OrganizationSwitcher() {
  const gt = useGT();
  const state = useAtomValue(cabricodeAccount.activeOrgAtom);
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const submit = useAuthSubmit();
  const organizations = Option.getOrNull(AsyncResult.value(state))?.organizations;
  const active = activeOrganization(state);

  if (!organizations?.length) return null;

  const switchTo = (id: CabriCodeOrgId) =>
    submit.run(() =>
      changeOrganization(() => runAccountCommand(cabricodeAccount.setActiveOrg, id)),
    );
  const leave = (id: CabriCodeOrgId) =>
    submit.run(async () => {
      await changeOrganization(() => runAccountCommand(cabricodeAccount.leaveOrg, id));
      setConfirmingLeave(false);
    });

  return (
    <div className="space-y-3 border-t py-4">
      <Collapsible open={confirmingLeave && active !== null} onOpenChange={setConfirmingLeave}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm leading-4.5 font-medium">
              <T>Organization</T>
            </h3>
            <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
              <T>Environments and members belong to the active organization.</T>
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Select
              value={active?.id ?? null}
              onValueChange={(id) => {
                if (id !== null && id !== active?.id) {
                  setConfirmingLeave(false);
                  void switchTo(id);
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-48 shrink-0"
                aria-label={gt`Active organization`}
                disabled={submit.pending}
              >
                <SelectValue placeholder={gt`Choose an organization`}>{active?.name}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {organizations.map(({ id, name, suspendedAt }) => (
                  <SelectItem key={id} value={id} disabled={suspendedAt !== null}>
                    {suspendedAt === null ? name : gt`${{ name }} (suspended)`}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {active ? (
              <CollapsibleTrigger
                render={
                  <Button size="sm" variant="destructive-outline" disabled={submit.pending}>
                    <T context="button that leaves an organization">Leave</T>
                  </Button>
                }
              />
            ) : null}
          </div>
        </div>
        {active ? (
          <CollapsiblePanel>
            <div
              className="mt-3 rounded-lg border border-input bg-muted/32 px-5 py-4 shadow-xs/5"
              role="group"
              aria-label={gt`Confirm leaving ${{ organization: active.name }}`}
            >
              <h4 className="text-sm leading-4.5 font-semibold">
                <T>
                  Leave <Var>{active.name}</Var>?
                </T>
              </h4>
              <p className="mt-1 max-w-xl text-xs leading-4.5 text-muted-foreground">
                <T>
                  Machines you linked in this organization go offline in CabriCode Cloud until you
                  link them again. You need a new invitation to come back.
                </T>
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={submit.pending}
                  onClick={() => setConfirmingLeave(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={submit.pending}
                  onClick={() => void leave(active.id)}
                >
                  {submit.pending ? gt`Leaving…` : gt`Leave organization`}
                </Button>
              </div>
            </div>
          </CollapsiblePanel>
        ) : null}
      </Collapsible>
      <AuthError>{submit.error}</AuthError>
    </div>
  );
}
