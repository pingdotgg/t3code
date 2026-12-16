import { AuthDiagnosticsReadScope } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { closeBugReport, useBugReportStore } from "../bugReportStore";
import { readEnvironment } from "../lib/bootError";
import { buildBugReportUrl } from "../lib/bugReportUrl";
import { readLocalApi } from "../localApi";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";

/** Opens a prefilled GitHub issue; the preview is exactly what the link carries. */
export function BugReportDialog() {
  const { open, environmentId } = useBugReportStore();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeBugReport()}>
      <DialogPopup className="max-w-xl">
        <BugReportForm key={String(open)} environmentId={environmentId} />
      </DialogPopup>
    </Dialog>
  );
}

function BugReportForm({
  environmentId,
}: {
  readonly environmentId: ReturnType<typeof useBugReportStore.getState>["environmentId"];
}) {
  const gt = useGT();
  const m = useMessages();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [includeLog, setIncludeLog] = useState(true);
  const canReadLog = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const log = useEnvironmentQuery(
    environmentId === null || !canReadLog
      ? null
      : serverEnvironment.bugReportLog({ environmentId, input: {} }),
    m,
  );
  const env = readEnvironment(window.desktopBridge);
  const report = buildBugReportUrl({
    // oxlint-disable-next-line t3code/no-untranslated-copy -- GitHub issue title, not UI copy
    title: title.trim() || "Bug report",
    version: `${env.version} (${env.channel})`,
    environment: `${env.surface}, ${env.platform}`,
    description: description.trim(),
    logs: includeLog ? (log.data?.lines ?? []) : [],
  });
  const preview = [
    `Version: ${env.version}`,
    `Channel: ${env.channel}`,
    `Platform: ${env.surface}, ${env.platform}`,
    ...(report.logs.length > 0 ? ["", "Server log (scrubbed):", ...report.logs] : []),
  ].join("\n");

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Report a bug</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            This opens a prefilled GitHub issue. Nothing is sent until you submit it there, and you
            can edit everything first.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="bug-report-title">
              <T>Title</T>
            </Label>
            <Input
              id="bug-report-title"
              value={title}
              autoFocus
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="bug-report-description">
              <T>What went wrong?</T>
            </Label>
            <Textarea
              id="bug-report-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label>
              <T>Diagnostics that will be included</T>
            </Label>
            <pre
              aria-label={gt`Diagnostics preview`}
              className="max-h-48 overflow-auto rounded-lg border border-input bg-muted/25 p-2 text-xs whitespace-pre-wrap break-all"
            >
              {preview}
            </pre>
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={includeLog}
                disabled={!canReadLog}
                onCheckedChange={(checked) => setIncludeLog(checked === true)}
              />
              <T>Include recent server log lines</T>
            </label>
          </div>
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={closeBugReport}>
          <T>Cancel</T>
        </Button>
        <Button
          onClick={() => {
            void readLocalApi()?.shell.openExternal(report.url);
            closeBugReport();
          }}
        >
          <T>Open on GitHub</T>
        </Button>
      </DialogFooter>
    </>
  );
}
