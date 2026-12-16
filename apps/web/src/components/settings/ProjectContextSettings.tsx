import { useAtomCommand } from "../../state/use-atom-command";
import { projectEnvironment } from "../../state/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import { FileTextIcon, UploadIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useGT } from "gt-react";

import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const PROJECT_CONTEXT_PATH = ".t3/project-context.md";
const MAX_CONTEXT_BYTES = 1_000_000;

export function ProjectContextSettings({
  environmentId,
  cwd,
  disabled = false,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  disabled?: boolean;
}) {
  const gt = useGT();
  const inputRef = useRef<HTMLInputElement>(null);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [fileName, setFileName] = useState<string | null>(null);
  const uploadLabel = status === "saving" ? gt("Uploading…") : gt("Upload .md");

  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".md")) {
      setStatus("error");
      return;
    }
    if (file.size > MAX_CONTEXT_BYTES) {
      setStatus("error");
      return;
    }
    setStatus("saving");
    const contents = await file.text().catch(() => null);
    if (contents === null) {
      setStatus("error");
      if (inputRef.current) inputRef.current.value = "";
      return;
    }
    const result = await writeFile({
      environmentId,
      input: { cwd, relativePath: PROJECT_CONTEXT_PATH, contents },
    }).catch(() => undefined);
    if (result === undefined || result._tag === "Failure") {
      setStatus("error");
      if (inputRef.current) inputRef.current.value = "";
      return;
    }
    setFileName(file.name);
    setStatus("saved");
    if (inputRef.current) inputRef.current.value = "";
  };

  return (
    <SettingsSection title={gt("Project context")}>
      <SettingsRow
        title={gt("Markdown context")}
        description={gt(
          "Upload a Markdown file that agents use as context in this project's chats. It is stored as .t3/project-context.md.",
        )}
        control={
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={inputRef}
              className="hidden"
              type="file"
              accept=".md,text/markdown"
              onChange={(event) => void upload(event.currentTarget.files?.[0])}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || status === "saving"}
              onClick={() => inputRef.current?.click()}
            >
              <UploadIcon />
              {uploadLabel}
            </Button>
            {fileName ? (
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <FileTextIcon className="size-3.5" /> {fileName}
              </span>
            ) : null}
            {status === "saved" ? (
              <span className="text-xs text-muted-foreground">{gt("Saved")}</span>
            ) : null}
            {status === "error" ? (
              <span className="text-xs text-destructive">
                {gt("Choose a .md file up to 1 MB.")}
              </span>
            ) : null}
          </div>
        }
      />
    </SettingsSection>
  );
}
