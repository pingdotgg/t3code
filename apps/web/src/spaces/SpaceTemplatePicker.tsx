import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceBlock, SpaceCursor, SpacePageSummary } from "@t2code/contracts/spaces";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { useEnvironment } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { spacesEnvironment } from "../state/spaces";
import { SpacePageGlyph } from "./SpacePageGlyph";
import { SpaceListSkeleton } from "./SpaceSkeletons";
import { buildStarterBlocks, STARTER_TEMPLATES } from "./starterTemplates";

export default function SpaceTemplatePicker({
  environmentId,
  onOpenChange,
  onStarter,
  onTemplate,
}: {
  environmentId: EnvironmentId;
  onOpenChange: (open: boolean) => void;
  onStarter: (title: string, blocks: SpaceBlock[]) => void;
  onTemplate: (template: SpacePageSummary) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [cursor, setCursor] = useState<SpaceCursor>();
  const limit = Math.min(
    50,
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.spaces?.limits
      .maxListRows ?? 50,
  );
  const canDuplicate = useAtomValue(spacesEnvironment.duplicatePage.permissionAtom(environmentId));
  const templates = useEnvironmentQuery(
    spacesEnvironment.templates({
      environmentId,
      input: { environmentId, limit, ...(cursor ? { cursor } : {}) },
    }),
  );
  const items = templates.data?.items ?? [];
  const next = templates.data?.nextCursor;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>From template</T>
          </DialogTitle>
          <DialogDescription>
            <T>Start a new page from a starter or from a page you marked as a template.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <section aria-label={gt`Starters`}>
              <h3 className="pb-1 text-xs font-medium text-muted-foreground">
                <T>Starters</T>
              </h3>
              <ul className="space-y-1">
                {STARTER_TEMPLATES.map((starter) => (
                  <li key={starter.id}>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="w-full justify-start"
                      onClick={() =>
                        onStarter(resolve(starter.title), buildStarterBlocks(starter, resolve))
                      }
                    >
                      {resolve(starter.title)}
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
            <section aria-label={gt`Your templates`}>
              <h3 className="pb-1 text-xs font-medium text-muted-foreground">
                <T>Your templates</T>
              </h3>
              {templates.error ? (
                <div className="space-y-1">
                  <p role="alert" className="text-sm">
                    {templates.error}
                  </p>
                  <Button variant="ghost" size="sm" onClick={templates.refresh}>
                    <T>Retry</T>
                  </Button>
                </div>
              ) : !templates.data ? (
                <SpaceListSkeleton label={gt`Loading templates`} />
              ) : items.length === 0 && !cursor ? (
                <p className="text-sm text-muted-foreground">
                  <T>Mark a page as a template from its menu and it shows up here.</T>
                </p>
              ) : (
                <ul className="max-h-60 space-y-1 overflow-y-auto">
                  {items.map(({ page: template }) => (
                    <li key={template.id}>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="w-full justify-start"
                        disabled={!canDuplicate}
                        onClick={() => onTemplate(template)}
                      >
                        <SpacePageGlyph icon={template.icon} />
                        {template.title || gt`Untitled page`}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {cursor || next ? (
                <div className="flex gap-1 pt-1">
                  {cursor ? (
                    <Button variant="ghost" size="xs" onClick={() => setCursor(undefined)}>
                      <T>First templates</T>
                    </Button>
                  ) : null}
                  {next ? (
                    <Button variant="ghost" size="xs" onClick={() => setCursor(next)}>
                      <T>Next templates</T>
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </section>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
