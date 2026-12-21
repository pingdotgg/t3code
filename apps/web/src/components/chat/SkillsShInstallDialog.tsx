import type { SkillsShInstallScope, SkillsShSkill } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";

/**
 * Picking a skills.sh skill never installs it on its own: a skill is
 * third-party instructions the agent will follow, so source, installs, and
 * the skills.sh audits show here first.
 */
export function SkillsShInstallDialog(props: {
  readonly skill: SkillsShSkill | null;
  readonly installingScope: SkillsShInstallScope | null;
  readonly error: string | null;
  readonly onInstall: (scope: SkillsShInstallScope) => void;
  readonly onClose: () => void;
}) {
  const { skill } = props;
  const installing = props.installingScope !== null;
  return (
    <AlertDialog
      open={skill !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !installing) props.onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Install{" "}
              <code className="font-medium">
                <Var>{skill?.name}</Var>
              </code>
              ?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              From <Var>{skill?.source}</Var> on skills.sh, with{" "}
              <Var>{skill?.installs.toLocaleString()}</Var> installs. Skills are instructions your
              agent follows, so only install ones you trust.
            </T>{" "}
            {skill ? (
              <a
                className="inline-flex items-center gap-1 underline underline-offset-2"
                href={`https://skills.sh/${skill.id}`}
                target="_blank"
                rel="noreferrer"
              >
                <T>View on skills.sh</T>
                <ExternalLinkIcon aria-hidden="true" className="size-3" />
              </a>
            ) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {props.error ? (
          <p className="px-6 text-destructive text-sm" role="alert">
            {props.error}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={installing} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="outline" disabled={installing} onClick={() => props.onInstall("global")}>
            {props.installingScope === "global" ? <T>Installing...</T> : <T>Install globally</T>}
          </Button>
          <Button
            variant="default"
            disabled={installing}
            onClick={() => props.onInstall("project")}
          >
            {props.installingScope === "project" ? <T>Installing...</T> : <T>Install to project</T>}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
