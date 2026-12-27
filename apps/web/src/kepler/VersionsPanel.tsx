import { useEffect, useState } from "react";
import { T, useGT } from "gt-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import type { Draft } from "./manuscriptWorkflow";
import { StudyStatus, useTime } from "./StudyStatus";
import { versionsFile } from "./studyData";
import { useStudyFile } from "./studyFiles";
import {
  keepDraft,
  mainPath,
  mainState,
  readVersion,
  saveVersion,
  takeWordEdits,
  updateMain,
  type MainState,
} from "./versions";

export function VersionsPanel({
  project,
  draft,
  replace,
}: {
  project: EnvironmentProject;
  draft: Draft;
  replace: (draft: Draft) => void;
}) {
  const gt = useGT();
  const time = useTime();
  const { file, value, status, problem } = useStudyFile(project, versionsFile);
  const [name, setName] = useState("");
  const [state, setState] = useState<MainState>("none");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Main.docx is edited in Word, so its state is read from disk whenever the researcher comes back to this window.
  useEffect(() => {
    if (status !== "ready") return;
    let active = true;
    const check = () =>
      void mainState(project).then((next) => {
        if (active) setState(next);
      });
    check();
    window.addEventListener("focus", check);
    return () => {
      active = false;
      window.removeEventListener("focus", check);
    };
  }, [project, status]);

  async function run(task: () => Promise<string>) {
    setBusy(true);
    setNotice("");
    setNotice(await task().catch(() => failed));
    setState(await mainState(project));
    setBusy(false);
  }
  const failed = gt`That did not work. Nothing was replaced. If the file is open in Word, close it and try again.`;
  const empty = !draft.body.trim();
  return (
    <fieldset disabled={busy || status !== "ready"} className="min-w-0 space-y-3">
      <strong>
        <T>Versions</T>
      </strong>
      <StudyStatus file={file} problem={problem} />
      {state === "edited" && (
        <div className="space-y-2 rounded-lg bg-muted p-3">
          <p>
            <T>
              Main.docx was changed outside Kepler. Bring its text in here? Your current draft and
              the Word file are both kept as versions.
            </T>
          </p>
          <Button
            onClick={() =>
              void run(async () => {
                const next = await takeWordEdits(project, draft, {
                  before: gt`Before Word edits`,
                  edits: gt`Word edits`,
                });
                if (!next) return failed;
                replace(next);
                return gt`Your Word edits are in the draft.`;
              })
            }
          >
            <T>Bring in Word edits</T>
          </Button>
        </div>
      )}
      {state === "large" && (
        <p className="rounded-lg bg-muted p-3">
          <T>
            Main.docx is over 1 MB, usually because of pictures. Use Import to bring in its text. To
            start a new Main.docx, rename this one in the folder first.
          </T>
        </p>
      )}
      <Input
        aria-label={gt`Version name`}
        placeholder={gt`Name this version (optional)`}
        maxLength={60}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={empty}
          onClick={() =>
            void run(async () => {
              const version = await saveVersion(project, draft, name);
              if (!version) return failed;
              setName("");
              return gt`Saved as ${{ file: version.file }}`;
            })
          }
        >
          <T>Save version</T>
        </Button>
        <Button
          variant="outline"
          disabled={empty || state === "edited" || state === "large" || state === "unreadable"}
          onClick={() =>
            void run(async () => {
              const outcome = await updateMain(project, draft, name || gt`Main`);
              if (outcome === "failed") return failed;
              if (outcome === "edited") return "";
              setName("");
              return gt`Main.docx now has this draft.`;
            })
          }
        >
          {state === "none" ? gt`Create Main.docx` : gt`Update Main.docx`}
        </Button>
      </div>
      {notice && (
        <p role="status" className="text-xs break-words">
          {notice}
        </p>
      )}
      {value.items.length > 0 && (
        <ul className="max-h-64 divide-y overflow-auto text-xs">
          {value.items.map((version) => (
            <li key={version.number} className="flex items-center justify-between gap-2 py-2">
              <span className="min-w-0">
                <span className="block truncate font-medium">
                  v{version.number} {version.name}
                  {value.main?.number === version.number && (
                    <span className="ml-2 rounded-md bg-primary/10 px-1.5 py-0.5 text-primary">
                      <T>Main</T>
                    </span>
                  )}
                </span>
                <span className="text-muted-foreground">
                  {time(version.at)} · {version.words} <T>words</T>
                </span>
              </span>
              <Button
                variant="ghost"
                aria-label={gt`Open version ${{ number: version.number }}`}
                onClick={() =>
                  void run(async () => {
                    const old = await readVersion(project, version.number);
                    if (!old) return failed;
                    if (
                      !empty &&
                      !(await keepDraft(project, draft, gt`Before opening an older one`))
                    )
                      return failed;
                    replace(old);
                    return gt`Opened. The draft you had is kept as a version.`;
                  })
                }
              >
                <T>Open</T>
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs break-all text-muted-foreground">
        {project.workspaceRoot}/{mainPath}
      </p>
    </fieldset>
  );
}
