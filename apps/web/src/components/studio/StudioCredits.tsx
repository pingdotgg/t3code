import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages, Var } from "gt-react";
import { InfoIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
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
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { type StudioCreditRow, studioCreditRows } from "./studioCredits.logic";

type CreditsState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string | null }
  | { readonly status: "ready"; readonly packs: ReadonlyArray<StudioCreditRow> };

const APP_ROWS = studioCreditRows([]).apps;

function ExternalLink(props: { readonly href: string; readonly children: React.ReactNode }) {
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      className="text-foreground underline underline-offset-2"
    >
      {props.children}
    </a>
  );
}

function CreditRow(props: { readonly row: StudioCreditRow }) {
  const { row } = props;
  return (
    <li className="flex flex-col gap-1 border-b py-2.5 last:border-b-0">
      <span className="font-medium text-sm">
        <Var>{row.name}</Var> <span className="text-muted-foreground text-xs">{row.version}</span>
      </span>
      {row.attribution !== null ? (
        // Verbatim: a licence may require this exact notice.
        <p className="text-xs">{row.attribution}</p>
      ) : null}
      {row.note === "sample-provenance" ? (
        <p className="text-muted-foreground text-xs">
          <T>
            Its author notes that some samples came from other freely available SoundFont banks, so
            where every sample originated can't be fully confirmed. None came from commercial
            packages or sample CDs.
          </T>
        </p>
      ) : null}
      <p className="flex flex-wrap gap-x-3 text-muted-foreground text-xs">
        <span>
          <T>
            Licence:{" "}
            <Var>
              {row.licenceUrl !== null ? (
                <ExternalLink href={row.licenceUrl}>{row.licence}</ExternalLink>
              ) : (
                row.licence
              )}
            </Var>
          </T>
        </span>
        <ExternalLink href={row.sourceUrl}>
          <T>Source</T>
        </ExternalLink>
      </p>
    </li>
  );
}

/** Who made the Studio apps and the instrument packs installed on this environment's server. */
export function StudioCreditsButton(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const getCredits = useAtomCommand(serverEnvironment.getStudioPackCredits, {
    reportFailure: false,
  });
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<CreditsState>({ status: "loading" });

  const show = () => {
    setOpen(true);
    setState({ status: "loading" });
    void getCredits({ environmentId: props.environmentId, input: {} }).then((result) =>
      setState(
        result._tag === "Success"
          ? { status: "ready", packs: studioCreditRows(result.value.packs).packs }
          : {
              status: "failed",
              message: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? null,
            },
      ),
    );
  };

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button variant="ghost" size="icon-sm" aria-label={gt`Credits`} onClick={show}>
              <InfoIcon />
            </Button>
          }
        />
        <TooltipPopup>
          <T>Credits</T>
        </TooltipPopup>
      </Tooltip>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-xl">
          <DialogHeader>
            <DialogTitle>
              <T>Studio credits</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                The open-source apps in Studio, and the instrument packs this server has downloaded.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <h3 className="font-medium text-muted-foreground text-xs">
              <T>Apps by storytold</T>
            </h3>
            <ul>
              {APP_ROWS.map((row) => (
                <CreditRow key={row.id} row={row} />
              ))}
            </ul>
            <h3 className="mt-4 font-medium text-muted-foreground text-xs">
              <T>Instrument packs</T>
            </h3>
            {state.status === "loading" ? (
              <Spinner className="my-3" />
            ) : state.status === "failed" ? (
              <p className="py-2 text-xs">
                {state.message ?? gt`Couldn't read this server's instrument packs.`}
              </p>
            ) : state.packs.length === 0 ? (
              <p className="py-2 text-muted-foreground text-xs">
                <T>No instrument packs are installed on this server yet.</T>
              </p>
            ) : (
              <ul>
                {state.packs.map((row) => (
                  <CreditRow key={row.id} row={row} />
                ))}
              </ul>
            )}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
