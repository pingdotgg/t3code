import { useAtomValue } from "@effect/atom-react";
import type { DispatchPair, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useId, useRef, useState, type FormEvent } from "react";

import { useAtomCommand } from "~/state/use-atom-command";

import { Button, InlineButton } from "../../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { pairMenuTrigger } from "./PairMenu";
import { dispatchPairAtoms } from "./pairState";
import { formatUsd, useReportPairCommand } from "./usePairActions";

const SUGGESTION_STEP_USD = 50;

function suggestedCeiling(ceilingUsd: number): number {
  return Math.ceil((ceilingUsd * 1.5) / SUGGESTION_STEP_USD) * SUGGESTION_STEP_USD;
}

/** The Raise ceiling action and the dialog it opens, prefilled half again above the ceiling. */
export function RaiseCeilingDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly pair: DispatchPair;
}) {
  const { environmentId, pair } = props;
  const gt = useGT();
  const inputId = useId();
  const helpId = useId();
  const permitted =
    useAtomValue(dispatchPairAtoms.raiseCeiling.permissionAtom(environmentId)) === true;
  const raiseCeiling = useAtomCommand(dispatchPairAtoms.raiseCeiling, { reportFailure: false });
  const report = useReportPairCommand();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [pending, setPending] = useState(false);
  const { ceilingUsd, totalUsd } = pair.spend;
  const usd = value.trim() === "" ? Number.NaN : Number(value);
  const floorUsd = Math.max(ceilingUsd, totalUsd);
  const valid = Number.isFinite(usd) && usd > floorUsd;
  const opener = useRef<HTMLElement | null>(null);
  const raised = useRef(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || pending) return;
    setPending(true);
    const result = await raiseCeiling({
      environmentId,
      input: { slug: pair.initiative, usd },
    });
    setPending(false);
    if (report(result)) {
      raised.current = true;
      setOpen(false);
    }
  };

  // Raising the ceiling removes the line this dialog opened from, so focus would fall to the page.
  const returnFocus = () =>
    raised.current || opener.current?.isConnected !== true
      ? (pairMenuTrigger(pair.initiative) ?? true)
      : true;

  return (
    <>
      <InlineButton
        disabled={!permitted}
        onClick={(event) => {
          opener.current = event.currentTarget;
          raised.current = false;
          setValue(String(suggestedCeiling(ceilingUsd)));
          setOpen(true);
        }}
      >
        {gt("Raise ceiling", { $context: "dispatch pair action" })}
      </InlineButton>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!pending) setOpen(next);
        }}
      >
        <DialogPopup finalFocus={returnFocus}>
          <form onSubmit={(event) => void submit(event)}>
            <DialogHeader>
              <DialogTitle>{gt("Raise the {slug} ceiling", { slug: pair.initiative })}</DialogTitle>
              <DialogDescription>
                {gt("{total} of the {ceiling} ceiling is spent so far.", {
                  total: formatUsd(totalUsd),
                  ceiling: formatUsd(ceilingUsd),
                })}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={inputId}>{gt("New ceiling in dollars")}</Label>
                <Input
                  id={inputId}
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step="any"
                  value={value}
                  disabled={pending}
                  aria-invalid={!valid}
                  aria-describedby={valid ? undefined : helpId}
                  onChange={(event) => setValue(event.target.value)}
                />
                {valid ? null : (
                  <p id={helpId} className="text-destructive-foreground text-xs">
                    {gt("Must be more than {amount}", {
                      amount: `$${floorUsd.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
                    })}
                  </p>
                )}
              </div>
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" disabled={pending} />}>
                {gt("Cancel")}
              </DialogClose>
              <Button type="submit" disabled={!valid || pending}>
                {gt("Raise ceiling", { $context: "dispatch pair action" })}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </>
  );
}
