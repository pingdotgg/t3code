import {
  AlertTriangleIcon,
  BotIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GlobeIcon,
  PlugIcon,
  RocketIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useEffect, useId, useState } from "react";

import { APP_BASE_NAME } from "../../branding";
import { openUseInAnotherApp } from "../mcp/useInAnotherAppDialogStore";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  dismissCueIntroSplash,
  maybeAutoOpenCueIntroSplash,
  useCueIntroSplashStore,
} from "./cueIntroSplashStore";

const CUE_OPEN_SOURCE_URL = "https://heyparley.app/open-source/cue";
const TOTAL_STEPS = 3;
// Shared with packages/tasks-web/src/ui/cueThreadStatus.ts without crossing package boundaries.
const CUE_USER_DISPLAY_NAME_STORAGE_KEY = "cue:user-display-name";
const CUE_USER_DISPLAY_NAME_EVENT = "cue:user-display-name-change";
const MAX_USER_DISPLAY_NAME_LENGTH = 32;

function sanitizeUserDisplayName(raw: string): string | null {
  const collapsed = raw.trim().replaceAll(/\s+/g, " ");
  if (!collapsed) return null;
  const capped = collapsed.slice(0, MAX_USER_DISPLAY_NAME_LENGTH).trim();
  return capped.length > 0 ? capped : null;
}

function readSavedUserDisplayName(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(CUE_USER_DISPLAY_NAME_STORAGE_KEY);
    return raw === null ? null : sanitizeUserDisplayName(raw);
  } catch {
    return null;
  }
}

function writeSavedUserDisplayName(name: string | null): void {
  if (typeof window === "undefined") return;
  const sanitized = name === null ? null : sanitizeUserDisplayName(name);
  try {
    if (sanitized === null) {
      window.localStorage.removeItem(CUE_USER_DISPLAY_NAME_STORAGE_KEY);
    } else {
      window.localStorage.setItem(CUE_USER_DISPLAY_NAME_STORAGE_KEY, sanitized);
    }
  } catch {
    // Ignore storage quota or private-browsing failures.
  }
  try {
    window.dispatchEvent(new Event(CUE_USER_DISPLAY_NAME_EVENT));
  } catch {
    // Ignore environments without Event dispatch support.
  }
}

export type CueIntroSplashStep = 0 | 1 | 2;

export function CueIntroSplashHost({ autoOpen = true }: { readonly autoOpen?: boolean }) {
  const open = useCueIntroSplashStore((state) => state.open);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads first-launch persistence once when the authenticated shell mounts
  useEffect(() => {
    if (!autoOpen) return;
    maybeAutoOpenCueIntroSplash();
  }, [autoOpen]);

  if (!open) return null;
  return <CueIntroSplashDialog open onDismiss={dismissCueIntroSplash} />;
}

export function CueIntroSplashDialog({
  open,
  onDismiss,
  initialStep = 0,
}: {
  readonly open: boolean;
  readonly onDismiss: () => void;
  readonly initialStep?: CueIntroSplashStep;
}) {
  const gt = useGT();
  const nameInputId = useId();
  const [step, setStep] = useState<CueIntroSplashStep>(initialStep);
  const [displayName, setDisplayName] = useState(() => readSavedUserDisplayName() ?? "");

  const stepHeading =
    step === 0
      ? gt`Welcome to ${{ app: APP_BASE_NAME }}`
      : step === 1
        ? gt`Bots, Grok Bot, and Deploy`
        : gt`Before you start`;

  const stepSubtitle =
    step === 0
      ? gt`Mission control for coding agents, background bots, tasks, and local deploys.`
      : step === 1
        ? gt`How Cue's automation, optional MCP integrations, and deploy workflow work.`
        : gt`A quick heads-up on permissions, beta software, and third-party connections.`;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onDismiss();
      }}
    >
      <DialogPopup className="max-h-[calc(100dvh-2rem)] max-w-2xl overflow-hidden">
        <DialogHeader>
          <div className="flex items-center gap-3.5 pr-8">
            <img
              src="/apple-touch-icon.png"
              alt={APP_BASE_NAME}
              width={44}
              height={44}
              className="size-11 shrink-0 rounded-xl border border-border/60 shadow-xs"
            />
            <div className="min-w-0">
              <DialogTitle>{stepHeading}</DialogTitle>
              <DialogDescription>{stepSubtitle}</DialogDescription>
            </div>
          </div>
          <div className="mt-3 flex items-center gap-2.5">
            <div className="flex flex-1 items-center gap-1.5" aria-hidden="true">
              {([0, 1, 2] as const).map((index) => (
                <div
                  key={index}
                  className={
                    index <= step
                      ? "h-1 flex-1 rounded-full bg-foreground/80 transition-colors"
                      : "h-1 flex-1 rounded-full bg-border/80 transition-colors"
                  }
                />
              ))}
            </div>
            <span className="shrink-0 text-2xs font-medium text-muted-foreground">
              <T>
                Step <Var>{step + 1}</Var> of <Var>{TOTAL_STEPS}</Var>
              </T>
            </span>
          </div>
        </DialogHeader>

        <DialogPanel>
          {step === 0 ? (
            <div className="flex flex-col gap-3">
              <ol className="grid gap-2.5 sm:grid-cols-3">
                <li className="rounded-xl border border-border/70 bg-background/80 p-3.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <TerminalIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <T>Bring your own CLIs</T>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    <T>
                      Drives Claude Code, Codex, Cursor, OpenCode, Antigravity, Grok, and ACP agents
                      using the subscriptions you already pay for, with zero token markup.
                    </T>
                  </p>
                </li>
                <li className="rounded-xl border border-border/70 bg-background/80 p-3.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <GitBranchIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <T>Parallel worktrees</T>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    <T>
                      Run agents in separate Git worktrees. Follow active work on the right and find
                      finished threads on the left.
                    </T>
                  </p>
                </li>
                <li className="rounded-xl border border-border/70 bg-background/80 p-3.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <ShieldCheckIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <T>Isolated state</T>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    <T>
                      Keeps all data in <code className="font-mono">~/.cue</code> so Cue runs
                      alongside T3 Code and works with the official T3 Code mobile app.
                    </T>
                  </p>
                </li>
              </ol>

              <div className="rounded-xl border border-border/70 bg-background/80 px-3.5 py-2.5">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                  <div className="min-w-0">
                    <label
                      htmlFor={nameInputId}
                      className="block text-xs font-semibold text-foreground"
                    >
                      <T>What should Cue call you?</T>
                    </label>
                    {displayName.trim().length === 0 ? (
                      <p className="mt-0.5 text-2xs text-muted-foreground">
                        <T>Optional. Used for your local sidebar greeting.</T>
                      </p>
                    ) : null}
                  </div>
                  <div className="sm:w-52 sm:shrink-0">
                    <Input
                      id={nameInputId}
                      size="compact"
                      maxLength={32}
                      value={displayName}
                      placeholder={gt`First name (optional)`}
                      onChange={(event) => {
                        const next = event.target.value;
                        setDisplayName(next);
                        writeSavedUserDisplayName(next);
                      }}
                      onBlur={() => writeSavedUserDisplayName(displayName)}
                    />
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-border/70 bg-muted/35 p-3.5 text-xs leading-relaxed text-muted-foreground">
                <span className="font-semibold text-foreground">
                  <T>Unofficial open-source fork:</T>
                </span>{" "}
                <T>
                  Cue is an independent MIT-licensed fork based on T3 Code. It is not affiliated
                  with, endorsed by, or maintained by T3 Tools, Inc.
                </T>
              </div>
            </div>
          ) : step === 1 ? (
            <div className="flex flex-col gap-2.5">
              <div className="flex items-start gap-3 rounded-xl border border-border/70 bg-background/80 p-3.5">
                <BotIcon
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-foreground">
                    <T>Built-in Bots, Tasks, and Schedules</T>
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    <T>
                      Create persistent bots with durable memory and their own private folder
                      (including the Cue Companion preset) that can orchestrate threads, PRs, and
                      tasks across your projects without interrupting active work.
                    </T>
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3 rounded-xl border border-border/70 bg-background/80 p-3.5">
                <PlugIcon
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-foreground">
                      <T>Connect Grok Bot over MCP (optional)</T>
                    </p>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        onDismiss();
                        openUseInAnotherApp(null, { appId: "grok-bot" });
                      }}
                    >
                      <T>Connect via MCP</T>
                    </Button>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    <T>
                      Open Grok Bot from the right panel + menu and connect it to Cue over MCP so it
                      can read threads and kick off tasks.
                    </T>
                  </p>
                  <p className="mt-1.5 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-1.5 text-2xs leading-relaxed text-muted-foreground">
                    <span className="font-semibold text-foreground">
                      <T>Third-party disclaimer:</T>
                    </span>{" "}
                    <T>
                      Experimental integration not affiliated with or endorsed by xAI. Requires your
                      own Grok Bot install or account and only accesses what you approve in MCP
                      permissions.
                    </T>
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3 rounded-xl border border-border/70 bg-background/80 p-3.5">
                <RocketIcon
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-foreground">
                    <T>Safe, opt-in Local Deploy</T>
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    <T>
                      Only enabled for projects with an explicit Deploy or Install script (never
                      plain npm run build). Merges locally in one temp worktree and builds before
                      pushing; protected-branch repos use normal pull requests.
                    </T>
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              <div className="flex items-start gap-3 rounded-xl border border-border/70 bg-background/80 p-3.5">
                <ShieldCheckIcon
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-foreground">
                    <T>You control agent permissions</T>
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    <T>
                      Coding agents and background bots can run terminal commands, edit files, and
                      push git changes when granted full access. Start in supervised approval mode
                      on important repositories and review diffs before merging or deploying.
                    </T>
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3 rounded-xl border border-border/70 bg-background/80 p-3.5">
                <AlertTriangleIcon
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-foreground">
                    <T>Beta software, provided as-is</T>
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    <T>
                      Cue is open-source beta software provided without warranty under the MIT
                      License. Keep important work committed or backed up, and verify project deploy
                      scripts before enabling auto-deploy.
                    </T>
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3 rounded-xl border border-border/70 bg-background/80 p-3.5">
                <GlobeIcon
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-foreground">
                    <T>Local first, opt-in cloud and external services</T>
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    <T>
                      Cue runs locally on your machine by default. Turning on Cue Connect routes
                      remote sessions through Cloudflare tunnels; optional voice briefings and
                      external MCP apps (including Grok Bot) send data to whichever provider you
                      connect.
                    </T>
                  </p>
                </div>
              </div>
            </div>
          )}
        </DialogPanel>

        <DialogFooter className="sm:items-center sm:justify-between">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {step === 0 ? (
              <Button
                size="sm"
                variant="ghost"
                render={<a href={CUE_OPEN_SOURCE_URL} target="_blank" rel="noreferrer noopener" />}
              >
                <T>Read overview</T>
                <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  setStep((current) => (current > 0 ? ((current - 1) as CueIntroSplashStep) : 0))
                }
              >
                <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
                <T>Back</T>
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {step < 2 ? (
              <>
                <Button size="sm" variant="ghost" onClick={onDismiss}>
                  <T>Skip</T>
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    if (step === 0) {
                      writeSavedUserDisplayName(displayName);
                    }
                    setStep((current) => (current < 2 ? ((current + 1) as CueIntroSplashStep) : 2));
                  }}
                >
                  <T>Next</T>
                  <ChevronRightIcon className="size-3.5" aria-hidden="true" />
                </Button>
              </>
            ) : (
              <DialogAction onClick={onDismiss} aria-label={gt`Get started with Cue`}>
                <T>I understand, get started</T>
              </DialogAction>
            )}
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
