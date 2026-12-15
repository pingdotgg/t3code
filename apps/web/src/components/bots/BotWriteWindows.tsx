import { useAtomValue } from "@effect/atom-react";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { BotId, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { TimerIcon } from "lucide-react";
import { useState } from "react";

import { botsEnvironment } from "~/state/bots";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { useMinutesLeft, useWriteWindowLabels } from "./writeWindowLabels";

/** A team bot's open write windows, with time left and End now, in its settings. */
export function BotWriteGrants({
  environmentId,
  botId,
}: {
  readonly environmentId: EnvironmentId;
  readonly botId: BotId;
}) {
  const gt = useGT();
  const labels = useWriteWindowLabels();
  const query = useEnvironmentQuery(
    botsEnvironment.writeGrants({ environmentId, input: { botId } }),
  );
  const canEnd = useAtomValue(botsEnvironment.endWriteGrant.permissionAtom(environmentId));
  const endGrant = useAtomCommand(botsEnvironment.endWriteGrant, {
    label: "end bot write window",
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const grants = query.data?.grants ?? [];

  const end = async (grantId: string) => {
    setBusy(true);
    setFailure(null);
    const result = await endGrant({ environmentId, input: { botId, grantId } });
    setBusy(false);
    if (result._tag !== "Success") {
      setFailure(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    }
  };

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium text-foreground">
        <T>Open write windows</T>
      </h3>
      {grants.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No operator's writes are running without asking right now.</T>
        </p>
      ) : (
        <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
          {grants.map((grant) => (
            <li key={grant.id} className="flex items-center gap-3 px-3 py-2">
              <TimerIcon aria-hidden className="size-4 shrink-0 text-warning-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm">
                {grant.displayName}
                <span className="text-muted-foreground"> · {labels.choice(grant.choice)}</span>
              </span>
              <GrantTimeLeft expiresAt={grant.expiresAt} />
              <Button
                size="xs"
                variant="outline"
                disabled={busy || !canEnd}
                onClick={() => void end(grant.id)}
              >
                <T>End now</T>
              </Button>
            </li>
          ))}
        </ul>
      )}
      {failure === null ? null : (
        <p className="text-destructive text-xs" role="alert">
          {failure}
        </p>
      )}
    </div>
  );
}

function GrantTimeLeft({ expiresAt }: { readonly expiresAt: string }) {
  const labels = useWriteWindowLabels();
  const minutes = useMinutesLeft(Date.parse(expiresAt));
  return <span className="shrink-0 text-xs text-muted-foreground">{labels.timeLeft(minutes)}</span>;
}
