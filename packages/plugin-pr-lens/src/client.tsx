import {
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import type { Lens } from "@coldtea/pr-lens-schema";
import type {
  PullRequestCodeViewProps,
  PullRequestCodeViewPlugin,
} from "@t3tools/pr-review-plugin-api";

import type { Anchor, AnchorTrust, ReviewGraph } from "./graph.ts";
import { prLensIdentity } from "./identity.ts";
import { cacheGraph, getCachedGraph, reviewGraphCacheKey } from "./graphCache.ts";
import styles from "./layout.module.css";

const ExplorePanel = lazy(() =>
  import("./explore.tsx").then((module) => ({ default: module.ExplorePanel })),
);

type ReviewLayoutProps = PullRequestCodeViewProps;
type RevealLocation = NonNullable<ReviewLayoutProps["revealLocation"]>;
type DiagramTools = Pick<
  typeof import("./graph.ts"),
  "reviewAnchorPosition" | "sourceAnchors" | "anchorPathSide"
> &
  Pick<typeof import("./diagram.ts"), "diagramBands" | "renderDiagramTargets" | "findView">;

const graphPath = ".github/pr-lens.graph.json";
const lensLabels = {
  architecture: "Architecture",
  "data-flow": "Data flow",
  "data-model": "Data model",
} satisfies Record<Lens, string>;

const maxLocalGraphBytes = 1024 * 1024;

const messages = {
  loading: "Loading PR Lens graph…",
  unavailable: "No PR Lens graph is available in this revision.",
  unsupported: "This graph uses a newer or unsupported PR Lens schema version.",
  invalid: "This file is not a valid PR Lens GraphDoc.",
  empty: "This graph has no renderable diagrams.",
  tooLarge: "This PR Lens graph exceeds the size limit.",
  inactive: "The review changed before the graph could be opened.",
  failed: "The PR Lens graph could not be read.",
  differentReview: "This graph describes a different repository or pull request.",
} as const;

type GraphState =
  | { readonly status: "idle" }
  | { readonly status: keyof typeof messages }
  | {
      readonly status: "ready";
      readonly graph: ReviewGraph;
      readonly trust: AnchorTrust;
      readonly tools: DiagramTools;
    };

function GraphPanel({
  environmentId,
  url,
  headOid,
  commitOid,
  baseOid,
  readRevisionFile,
  revealLocation,
  onGraphReady,
}: ReviewLayoutProps & {
  onGraphReady: (ready: boolean) => void;
}) {
  const titleId = useId();
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [state, setState] = useState<GraphState>({ status: "idle" });
  const canReadRevision = typeof readRevisionFile === "function";
  const canRevealLocation = typeof revealLocation === "function";
  const cacheKey = reviewGraphCacheKey({ environmentId, url, headOid, commitOid, baseOid });

  const loadInitialGraph = useEffectEvent(async (selectedCacheKey: string | null) => {
    const cached = getCachedGraph(selectedCacheKey);
    if (cached !== null) {
      await showGraph(cached, beginRead());
    } else if (canReadRevision) {
      await loadFromRevision();
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the selected revision's external map and cancels obsolete reads.
  useEffect(() => {
    void loadInitialGraph(cacheKey);
    return () => request.current?.abort();
  }, [cacheKey]);

  function beginRead() {
    request.current?.abort();
    const next = new AbortController();
    request.current = next;
    onGraphReady(false);
    setState({ status: "loading" });
    return next.signal;
  }

  async function showGraph(text: string, signal: AbortSignal, readRevision?: string) {
    const [graph, diagram] = await Promise.all([import("./graph.ts"), import("./diagram.ts")]);
    if (signal.aborted) return;
    const { anchorTrust, decodeReviewGraph, graphProvenance } = graph;
    const decoded = decodeReviewGraph(text);
    if (decoded.status !== "ready") {
      setState(decoded);
      return;
    }
    const revision = commitOid ?? headOid;
    if (readRevision && revision && readRevision.toLowerCase() !== revision.toLowerCase()) {
      setState({ status: "inactive" });
      return;
    }
    const provenance = graphProvenance(decoded.graph.doc, url, revision ?? readRevision ?? null);
    if (provenance === "matched") cacheGraph(cacheKey, text);
    onGraphReady(provenance !== "different-review");
    setState(
      provenance === "different-review"
        ? { status: "differentReview" }
        : {
            ...decoded,
            trust: anchorTrust(decoded.graph.doc, revision ?? readRevision ?? null, baseOid),
            tools: { ...graph, ...diagram },
          },
    );
  }

  async function loadFromRevision() {
    if (!canReadRevision) return;
    const signal = beginRead();
    try {
      const result = await readRevisionFile(graphPath);
      if (signal.aborted) return;
      if (result.status === "ok" && typeof result.text === "string") {
        await showGraph(result.text, signal, result.revision ?? undefined);
        return;
      }
      switch (result.status) {
        case "unavailable":
        case "inactive":
          setState({ status: result.status });
          break;
        case "too-large":
          setState({ status: "tooLarge" });
          break;
        default:
          setState({ status: "failed" });
      }
    } catch {
      if (!signal.aborted) setState({ status: "failed" });
    }
  }

  async function openLocalGraph(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const signal = beginRead();
    if (file.size > maxLocalGraphBytes) {
      setState({ status: "tooLarge" });
      return;
    }
    try {
      await showGraph(await file.text(), signal);
    } catch {
      if (!signal.aborted) setState({ status: "failed" });
    }
  }

  return (
    <section className={styles.panel} aria-label="PR Lens">
      <header className={styles.header}>
        <div>
          <small className={styles.eyebrow}>PR Lens</small>
          <h2 id={titleId}>{state.status === "ready" ? state.graph.doc.title : "Review map"}</h2>
        </div>
        <div className={styles.actions}>
          <details
            className={styles.sources}
            key={state.status === "ready" ? "map" : "setup"}
            open={state.status !== "ready"}
          >
            <summary>Graph options</summary>
            <div className={styles.actions}>
              {canReadRevision && (
                <button type="button" onClick={loadFromRevision}>
                  Load from revision
                </button>
              )}
              <button type="button" onClick={() => picker.current?.click()}>
                Open graph…
              </button>
              <input
                ref={picker}
                type="file"
                accept=".json,application/json"
                hidden
                onChange={openLocalGraph}
              />
            </div>
          </details>
        </div>
      </header>
      {state.status === "idle" && (
        <p className={styles.note}>
          {canReadRevision ? (
            <>
              Load <code>{graphPath}</code> from this revision or open a local GraphDoc.
            </>
          ) : (
            "This T3 Code host supports opening local GraphDocs here."
          )}
        </p>
      )}
      {state.status !== "idle" && state.status !== "ready" && (
        <p className={styles.note} role="status">
          {messages[state.status]}
        </p>
      )}
      {state.status === "ready" && (
        <ReviewDiagrams
          graph={state.graph}
          tools={state.tools}
          trust={state.trust}
          revealLocation={canRevealLocation ? revealLocation : undefined}
        />
      )}
    </section>
  );
}

function ReviewDiagrams({
  graph,
  tools,
  trust,
  revealLocation,
}: {
  readonly graph: ReviewGraph;
  readonly tools: DiagramTools;
  readonly trust: AnchorTrust;
  readonly revealLocation: RevealLocation | undefined;
}) {
  const [selected, setSelected] = useState<Lens | undefined>();
  const [actualSize, setActualSize] = useState(false);
  const [stepIndex, setStepIndex] = useState<number | null>(null);
  const steps = graph.doc.walkthrough?.steps ?? [];
  const step = stepIndex === null ? undefined : steps[stepIndex];
  const stage = step?.stage;
  const lens =
    stage?.kind === "flow"
      ? "data-flow"
      : stage?.kind === "view"
        ? tools.findView(graph.doc.views, stage.view)?.lens
        : (selected ?? graph.lenses[0]);
  const diagram = useMemo(() => {
    if (!lens) return null;
    try {
      return tools.renderDiagramTargets(graph.doc, lens, stage);
    } catch {
      return null;
    }
  }, [graph, lens, tools, stage]);
  const anchors = diagram?.anchors ?? [];
  const jumps = useRevealLocation(revealLocation, tools, trust);
  const linesMatch = trust.headMatches;

  return (
    <>
      {!linesMatch && (
        <p className={styles.note} role="status">
          This graph names another source revision. File jumps are available without line positions.
        </p>
      )}
      <div className={styles.tools}>
        {graph.lenses.length > 1 && (
          <div className={styles.actions} role="group" aria-label="Diagrams">
            {graph.lenses.map((entry) => (
              <button
                key={entry}
                type="button"
                aria-pressed={entry === lens}
                onClick={() => {
                  setStepIndex(null);
                  setSelected(entry);
                }}
              >
                {lensLabels[entry]}
              </button>
            ))}
          </div>
        )}
        {diagram && (
          <div className={styles.actions} role="group" aria-label="Diagram size">
            <button type="button" aria-pressed={!actualSize} onClick={() => setActualSize(false)}>
              Fit to width
            </button>
            <button type="button" aria-pressed={actualSize} onClick={() => setActualSize(true)}>
              Actual size
            </button>
          </div>
        )}
      </div>
      {diagram && lens ? (
        <div
          className={styles.diagram}
          role="region"
          aria-label={`${lensLabels[lens]} diagram`}
          tabIndex={0}
        >
          <div
            className={styles.stage}
            style={{ width: diagram.width, maxWidth: actualSize ? "none" : "100%" }}
          >
            <img
              src={diagram.src}
              width={diagram.width}
              height={diagram.height}
              alt={`${graph.doc.title} (${lensLabels[lens]})`}
              draggable={false}
            />
            {revealLocation &&
              diagram.targets
                .flatMap((target) => tools.diagramBands(target, diagram))
                .map((band) => (
                  <button
                    key={band.key}
                    type="button"
                    className={styles.target}
                    style={band.rect}
                    aria-label={band.label}
                    onClick={() => void jumps.reveal(band.anchor)}
                  />
                ))}
          </div>
        </div>
      ) : (
        <p className={styles.note} role="status">
          This diagram could not be drawn.
        </p>
      )}
      <footer className={styles.legend}>
        {steps.length > 0 && (
          <small className={styles.eyebrow}>
            Walkthrough · {stepIndex === null ? "Overview" : `${stepIndex + 1} / ${steps.length}`}
          </small>
        )}
        {steps.length > 0 && (
          <nav
            className={styles.tour}
            aria-label="Walkthrough"
            onScroll={(event) => {
              const nav = event.currentTarget;
              const first = nav.firstElementChild;
              const second = first?.nextElementSibling;
              if (!first || !second) return;
              const stride =
                second.getBoundingClientRect().left - first.getBoundingClientRect().left;
              if (stride)
                setStepIndex(
                  Math.min(steps.length - 1, Math.max(0, Math.round(nav.scrollLeft / stride))),
                );
            }}
          >
            {steps.map((entry, index) => (
              <button
                type="button"
                key={entry.id}
                aria-current={index === stepIndex ? "step" : undefined}
                onClick={(event) => {
                  setStepIndex(index);
                  event.currentTarget.scrollIntoView({ block: "nearest", inline: "start" });
                }}
              >
                {index + 1}. {entry.heading}
              </button>
            ))}
          </nav>
        )}

        <p className={styles.note}>{step?.body ?? graph.doc.summary}</p>
        {anchors.length > 0 &&
          (revealLocation ? (
            <SourceLocations
              key={lens}
              anchors={anchors}
              tools={tools}
              trust={trust}
              reveal={jumps.reveal}
            />
          ) : (
            <p className={styles.note}>Source jumps require a newer T3 Code host.</p>
          ))}
        <p className={styles.note} role="status">
          {jumps.notice}
        </p>
      </footer>
    </>
  );
}

/**
 * One reveal request at a time, with the host's answer shown as a status line.
 * Every jump goes through `reviewAnchorPosition`, so a line is only sent for a
 * revision the host has proven it is showing.
 */
function useRevealLocation(
  revealLocation: RevealLocation | undefined,
  tools: Pick<DiagramTools, "reviewAnchorPosition" | "anchorPathSide">,
  trust: AnchorTrust,
) {
  const [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Aborts the in-flight location reveal when this diagram unmounts.
  useEffect(() => () => request.current?.abort(), []);

  async function reveal(anchor: Anchor) {
    if (!revealLocation) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setNotice("");
    try {
      const result = await revealLocation(anchor.path, tools.reviewAnchorPosition(anchor, trust), {
        pathSide: tools.anchorPathSide(anchor),
      });
      if (controller.signal.aborted) return;
      switch (result.status) {
        case "accepted":
          break;
        case "stale":
          setNotice("The review changed before T3 Code could open this source location.");
          break;
        case "unavailable":
        case "invalid-line":
          setNotice("This source location is unavailable in the current diff.");
          break;
        default:
          setNotice("T3 Code could not open this source location.");
      }
    } catch {
      if (!controller.signal.aborted) setNotice("T3 Code could not open this source location.");
    }
  }

  return { notice, reveal };
}

function SourceLocations({
  anchors,
  tools,
  trust,
  reveal,
}: {
  readonly anchors: readonly Anchor[];
  readonly tools: Pick<DiagramTools, "reviewAnchorPosition" | "anchorPathSide">;
  readonly trust: AnchorTrust;
  readonly reveal: (anchor: Anchor) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const references = [
    ...new Map(
      anchors.map((anchor) => [
        JSON.stringify([
          anchor.path,
          tools.anchorPathSide(anchor),
          tools.reviewAnchorPosition(anchor, trust),
        ]),
        anchor,
      ]),
    ).values(),
  ];
  // The list shows the line it will actually open, so a base line the host cannot
  // prove reads as the file-only jump it is.
  const shownLine = (anchor: Anchor) => tools.reviewAnchorPosition(anchor, trust)?.line;

  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>Source locations</summary>
      {expanded && (
        <ul className={styles.references}>
          {references.map((anchor) => (
            <li
              key={JSON.stringify([anchor.path, tools.anchorPathSide(anchor), shownLine(anchor)])}
            >
              <button type="button" onClick={() => void reveal(anchor)}>
                <span>{anchor.label}</span>
                <code>
                  {anchor.path}
                  {shownLine(anchor) !== undefined && `:${shownLine(anchor)}`}
                </code>
                {tools.anchorPathSide(anchor) === "left" && <span>Base</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

function ReviewLayout(props: ReviewLayoutProps) {
  const scope = JSON.stringify([
    props.environmentId,
    props.url,
    props.headOid,
    props.commitOid,
    props.baseOid,
    props.featureContext?.scope,
    props.featureContext?.operations,
  ]);
  return <ReviewWorkspace key={scope} {...props} />;
}

function focusCloseButton(node: HTMLButtonElement | null) {
  node?.focus({ preventScroll: true });
}

function ReviewWorkspace(props: ReviewLayoutProps) {
  const [mode, setMode] = useState<"explore" | "narrative">(
    props.featureContext || props.files.length > 0 ? "explore" : "narrative",
  );
  const [ready, setReady] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const origin = useRef<HTMLElement | null>(null);

  function dismiss() {
    setOpened(null);
    origin.current?.focus({ preventScroll: true });
  }
  const canvas = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  function setCanvas(full: boolean) {
    const el = canvas.current;
    if (!el || full === el.matches(":modal")) return;
    // Promote the same mounted workspace: remounting the host diff would lose its selection and scroll.
    el.close();
    if (full) el.showModal();
    else el.show();
    setExpanded(full);
  }
  const hasMap = mode === "explore" || ready;
  const inspecting = hasMap && opened !== null;
  const revealLocation: ReviewLayoutProps["revealLocation"] = async (path, position, options) => {
    const trigger = canvas.current?.ownerDocument.activeElement;
    const result = await props.revealLocation(path, position, options);
    if (result.status === "accepted") {
      if (trigger && "focus" in trigger) origin.current = trigger as HTMLElement;
      setOpened(path);
    }
    return result;
  };
  return (
    <dialog
      ref={canvas}
      open
      aria-label="PR Lens workspace"
      className={styles.layout}
      data-map={hasMap || undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape" && expanded && !event.defaultPrevented) {
          event.stopPropagation();
          event.preventDefault();
          if (inspecting) dismiss();
          else setCanvas(false);
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (inspecting) dismiss();
        else setCanvas(false);
      }}
    >
      <header className={styles.workspaceNav}>
        <div className={styles.actions} role="tablist" aria-label="PR Lens modes">
          {(["explore", "narrative"] as const).map((entry) => (
            <button
              key={entry}
              type="button"
              role="tab"
              aria-selected={mode === entry}
              onClick={() => {
                setMode(entry);
                setOpened(null);
              }}
            >
              {entry === "explore" ? "Explore" : "Narrative"}
            </button>
          ))}
        </div>
        <div className={styles.actions}>
          <button type="button" onClick={() => setCanvas(!expanded)}>
            {expanded ? "Return to sidebar" : "Expand canvas"}
          </button>
        </div>
      </header>
      {mode === "explore" ? (
        <Suspense fallback={<p className={styles.note}>Loading code explorer…</p>}>
          <ExplorePanel
            {...props}
            revealLocation={revealLocation}
            onNarrative={() => setMode("narrative")}
          />
        </Suspense>
      ) : (
        <GraphPanel
          {...props}
          onGraphReady={(value) => {
            setReady(value);
            setOpened(null);
          }}
          revealLocation={
            typeof props.revealLocation === "function" ? revealLocation : props.revealLocation
          }
        />
      )}
      <div
        className={styles.diff}
        data-inspecting={inspecting || undefined}
        inert={hasMap && !inspecting}
        onKeyDown={(event) => {
          if (inspecting && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            dismiss();
          }
        }}
      >
        {inspecting && (
          <header className={styles.inspector}>
            <strong>{opened}</strong>
            <button type="button" ref={focusCloseButton} onClick={dismiss}>
              Back to map
            </button>
          </header>
        )}
        {props.children}
      </div>
    </dialog>
  );
}

export const uiPlugin = {
  ...prLensIdentity,
  target: "web",
  contributions: [{ localId: "diagrams", kind: "pull-request.code-view", Component: ReviewLayout }],
} satisfies PullRequestCodeViewPlugin;
