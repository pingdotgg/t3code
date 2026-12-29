import { Dialog } from "@base-ui/react/dialog";
import type {
  CabriCodeWebhook,
  CabriCodeWebhookDelivery,
  CabriCodeWebhookDeliveryStatus,
} from "@t3tools/contracts/cabricodeAdmin";
import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import { XIcon } from "lucide-react";

import { callAdmin, errorMessage } from "../../lib/adminApi";
import { webhookDeliveriesQuery } from "../../lib/queries";
import { cn } from "../../lib/utils";
import { LoadMore } from "../LoadMore";
import { QueryState } from "../QueryState";
import { Timestamp } from "../Timestamp";
import { Badge, type Tone } from "../ui/badge";
import { Button } from "../ui/button";
import {
  DIALOG_BACKDROP,
  DIALOG_DESCRIPTION,
  DIALOG_HEADER,
  DIALOG_PANEL,
  DIALOG_POPUP,
  DIALOG_TITLE,
  DIALOG_VIEWPORT,
} from "../ui/dialog-styles";
import { Cell, EmptyRow, Table } from "../ui/table";
import { toast } from "../ui/toast";

const COLUMNS = ["Event", "Status", "Answer", "Attempts", "Created", ""];
const STATUS: Record<
  CabriCodeWebhookDeliveryStatus,
  { readonly label: string; readonly tone: Tone }
> = {
  pending: { label: "Pending", tone: "warning" },
  delivered: { label: "Delivered", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
};

export const replayDelivery = (webhookId: string, deliveryId: string) =>
  callAdmin((client) => client.webhooks.replayDelivery({ params: { webhookId, deliveryId } }));

function Row({ delivery }: { readonly delivery: CabriCodeWebhookDelivery }) {
  const { id, webhookId, eventAction, status, responseStatus, lastError } = delivery;
  const replay = useMutation({
    mutationFn: () => replayDelivery(webhookId, id),
    onSuccess: () => toast.success(`${eventAction} is on its way again`),
    onError: (error) => toast.error(errorMessage(error)),
  });
  return (
    <tr>
      <Cell>
        <Badge mono>{eventAction}</Badge>
      </Cell>
      <Cell>
        <Badge tone={STATUS[status].tone} dot>
          {STATUS[status].label}
        </Badge>
      </Cell>
      <Cell className="min-w-44 text-xs">
        <div className="max-h-24 overflow-y-auto wrap-anywhere text-muted-foreground">
          {/* An error already starts with the status. */}
          {lastError ?? (responseStatus === null ? "None yet" : `HTTP ${responseStatus}`)}
        </div>
      </Cell>
      <Cell className="tabular-nums">{delivery.attemptCount}</Cell>
      <Cell className="text-muted-foreground">
        <Timestamp value={delivery.createdAt} />
      </Cell>
      <Cell className="text-right">
        <Button
          size="sm"
          aria-label={`Replay ${eventAction}`}
          disabled={replay.isPending}
          onClick={() => replay.mutate()}
        >
          Replay
        </Button>
      </Cell>
    </tr>
  );
}

/** The panel without its dialog. */
export function Deliveries({ webhookId }: { readonly webhookId: string }) {
  const query = useInfiniteQuery(webhookDeliveriesQuery(webhookId));
  return (
    <>
      <QueryState query={query}>
        {({ pages }) => {
          const deliveries = pages.flatMap(({ items }) => items);
          return (
            <Table label="Deliveries" columns={COLUMNS}>
              {deliveries.length === 0 && (
                <EmptyRow columns={COLUMNS.length}>
                  Nothing sent yet. Send a test, or wait for an event it subscribes to.
                </EmptyRow>
              )}
              {deliveries.map((delivery) => (
                <Row key={delivery.id} delivery={delivery} />
              ))}
            </Table>
          );
        }}
      </QueryState>
      <LoadMore query={query} />
    </>
  );
}

export function DeliveriesDialog({ webhook }: { readonly webhook: CabriCodeWebhook }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger render={<Button size="sm" aria-label={`Deliveries of ${webhook.name}`} />}>
        Deliveries
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className={DIALOG_BACKDROP} />
        <Dialog.Viewport className={DIALOG_VIEWPORT}>
          <Dialog.Popup className={cn(DIALOG_POPUP, "max-w-4xl")}>
            <div className={cn(DIALOG_HEADER, "pr-12")}>
              <Dialog.Title className={DIALOG_TITLE}>Deliveries of {webhook.name}</Dialog.Title>
              <Dialog.Description className={DIALOG_DESCRIPTION}>
                Newest first. A failed one is tried up to five times over about 13 minutes; replay
                starts it over with the same content.
              </Dialog.Description>
            </div>
            <div className={DIALOG_PANEL}>
              <Deliveries webhookId={webhook.id} />
            </div>
            <Dialog.Close
              render={<Button variant="ghost" size="icon" aria-label="Close" />}
              className="absolute end-2 top-2"
            >
              <XIcon aria-hidden />
            </Dialog.Close>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
