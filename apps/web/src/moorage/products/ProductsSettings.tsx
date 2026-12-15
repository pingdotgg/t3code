/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { Navigate, useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { BoxesIcon, ChevronRightIcon, PlusIcon, Trash2Icon } from "lucide-react";
import {
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { ITEM_ROW_CLASSNAME } from "~/components/settings/itemRows";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { toastManager } from "~/components/ui/toast";
import { AddProjectDialog } from "./AddProjectDialog";
import { CrumbIcon } from "./Crumbs";
import type { ProductEntry, ProjectEntry } from "./data";
import { repositoryLabel, shortRepository } from "./repository";
import {
  addProduct,
  productNameProblem,
  removeProduct,
  removeProject,
  repositoryProblem,
  updateProduct,
  updateProject,
  useMayChangeProducts,
  useProductsState,
  type ProductsState,
} from "./store";

/** The fields Settings search finds, by its ids, and whose page each is on. */
const FOUND_FIELDS: ReadonlyMap<string, { owner: "product" | "project"; words: string }> = new Map([
  ["product-areas", { owner: "product", words: "areas" }],
  ["project-repository", { owner: "project", words: "repository" }],
  ["project-delivery-branch", { owner: "project", words: "delivery branch" }],
  ["project-setup-command", { owner: "project", words: "setup command" }],
  ["project-checks", { owner: "project", words: "checks" }],
]);

const PRODUCT_ICON = <CrumbIcon tone="product" />;
const PROJECT_ICON = <CrumbIcon tone="project" />;

/**
 * A text field that saves when you leave it, as T3 Code's settings fields do. Escape drops the
 * draft. What the server refuses shows under it, and the text stays to be corrected.
 */
function Field({
  id,
  label,
  value,
  revision,
  placeholder,
  grows = false,
  problemOf,
  onSave,
}: {
  /** Its id in Settings search, which opens the page with the field focused. */
  readonly id?: string;
  readonly label: string;
  readonly value: string;
  /** The revision of what `value` belongs to. */
  readonly revision: number;
  readonly placeholder?: string;
  /** Takes the row's whole width and as many lines as its text needs. */
  readonly grows?: boolean;
  /** Why a value can't be saved. It shows under the field, and the text stays to be corrected. */
  readonly problemOf?: (value: string) => string | null;
  /**
   * Resolves with why it was not kept, or null once the list shows it. `revision` is the one the
   * draft started from, so a change made meanwhile elsewhere is refused, not overwritten.
   */
  readonly onSave: (value: string, revision: number) => Promise<string | null>;
}) {
  const errorId = useId();
  const mayChange = useMayChangeProducts();
  const found = useLocation({ select: (location) => id !== undefined && location.hash === id });
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Set when the draft starts; cleared after a refusal, so Enter then saves over the newer one.
  const [base, setBase] = useState<number | null>(null);
  const saving = useRef(false);
  const commit = async () => {
    if (draft === null || saving.current) return;
    const next = draft.trim();
    const nextProblem = next === value ? null : (problemOf?.(next) ?? null);
    setProblem(nextProblem);
    if (nextProblem !== null) return;
    if (next !== value) {
      saving.current = true;
      const refused = await onSave(next, base ?? revision);
      saving.current = false;
      setProblem(refused);
      if (refused !== null) {
        setBase(null);
        return;
      }
    }
    setDraft(null);
    setBase(null);
  };
  const props = {
    id,
    autoFocus: found,
    readOnly: !mayChange,
    size: "sm",
    dir: "auto",
    "aria-label": label,
    "aria-invalid": problem !== null,
    "aria-describedby": problem === null ? undefined : errorId,
    placeholder,
    value: draft ?? value,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (draft === null && problem === null) setBase(revision);
      setDraft(event.target.value);
      setProblem(null);
    },
    onBlur: () => void commit(),
    onKeyDown: (event: KeyboardEvent) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        // Closing an input method's suggestions must not close Settings.
        if (event.key === "Escape") event.stopPropagation();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        void commit();
      }
      if (event.key === "Escape" && draft !== null) {
        // An unhandled Escape closes Settings, and the blur that follows would save.
        event.preventDefault();
        event.stopPropagation();
        setDraft(null);
        setProblem(null);
        setBase(null);
      }
    },
  } as const;
  return (
    <div
      className={cn(
        "flex w-full min-w-0 flex-col gap-1",
        !grows && "@min-[32rem]/settings-row:w-64",
      )}
    >
      {grows ? <Textarea rows={1} {...props} /> : <Input {...props} />}
      {problem === null ? null : (
        <p id={errorId} role="alert" className="text-xs wrap-anywhere text-destructive-foreground">
          {problem}
        </p>
      )}
    </div>
  );
}

/** One line of a list you choose from, as in T3 Code's own lists; two where there is little room. */
function ChoiceRow({
  icon,
  label,
  detail,
  fullDetail = detail,
  onClick,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail: string;
  readonly fullDetail?: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        ITEM_ROW_CLASSNAME,
        "@container/choice flex w-full min-w-0 cursor-pointer items-center gap-3 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )}
      onClick={onClick}
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col @min-[32rem]/choice:flex-row @min-[32rem]/choice:items-baseline @min-[32rem]/choice:gap-2">
        <SharedTooltipTrigger
          render={<span className="min-w-0 truncate text-sm font-medium" dir="auto" />}
          label={label}
        >
          {label}
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          render={
            <span className="min-w-0 truncate text-xs text-muted-foreground @min-[32rem]/choice:min-w-40 @min-[32rem]/choice:flex-1" />
          }
          label={fullDetail}
          disabled={!fullDetail}
        >
          {detail}
        </SharedTooltipTrigger>
      </span>
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

/** Where you are, with the way back: `All products / Product / Project`. */
function Path({
  product,
  project,
  onPick,
}: {
  readonly product: ProductEntry;
  readonly project: ProjectEntry | undefined;
  readonly onPick: (productSlug?: string) => void;
}) {
  const named = (icon: ReactNode, name: string) => (
    <SharedTooltipTrigger
      render={<span className="flex min-w-0 items-center gap-1.5" />}
      label={name}
    >
      {icon}
      <span className="truncate" dir="auto">
        {name}
      </span>
    </SharedTooltipTrigger>
  );
  const back = (text: ReactNode, onClick: () => void) => (
    <Button size="sm" variant="ghost-muted" className="-mx-2 min-w-0 shrink" onClick={onClick}>
      {text}
    </Button>
  );
  // Where there is little room a project's path starts at its product, which leads on to the rest.
  const first = project ? "hidden @min-[32rem]/path:flex" : "flex";
  return (
    <div className="@container/path">
      <WorkspaceBreadcrumb ariaLabel="Product and project" className="px-3 sm:px-4">
        <WorkspaceBreadcrumbItem className={first}>
          {back("All products", () => onPick())}
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator className={first} />
        {project ? (
          <>
            <WorkspaceBreadcrumbItem className="shrink">
              {back(named(PRODUCT_ICON, product.name), () => onPick(product.slug))}
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current>
              {named(PROJECT_ICON, project.name)}
            </WorkspaceBreadcrumbItem>
          </>
        ) : (
          <WorkspaceBreadcrumbItem current>
            {named(PRODUCT_ICON, product.name)}
          </WorkspaceBreadcrumbItem>
        )}
      </WorkspaceBreadcrumb>
    </div>
  );
}

function ProjectFields({ project }: { readonly project: ProjectEntry }) {
  return (
    <>
      <SettingsSection title="Name and repository" hideTitle>
        <SettingsRow
          title="Name"
          control={
            <Field
              label="Project name"
              value={project.name}
              problemOf={(name) => (name ? null : "Give the project a name.")}
              revision={project.revision}
              onSave={(name, revision) => updateProject(project.slug, { name }, revision)}
            />
          }
        />
        <SettingsRow
          title="Repository"
          description="Moorage Next gets its code the first time you start work on it."
          control={
            <Field
              id="project-repository"
              label="Repository"
              value={project.repository}
              placeholder="github.com/owner/repository"
              problemOf={(repository) => repositoryProblem(repository, project.slug)}
              revision={project.revision}
              onSave={(repository, revision) =>
                updateProject(project.slug, { repository: repositoryLabel(repository) }, revision)
              }
            />
          }
        />
      </SettingsSection>
      <SettingsSection title="How work is done">
        <SettingsRow
          title="Delivery branch"
          description="Pull requests from this project's work go here."
          control={
            <Field
              id="project-delivery-branch"
              label="Delivery branch"
              value={project.branch}
              placeholder="main"
              problemOf={(branch) => (branch ? null : "Name a branch, such as main.")}
              revision={project.revision}
              onSave={(branch, revision) => updateProject(project.slug, { branch }, revision)}
            />
          }
        />
        <SettingsRow
          title="Setup command"
          description="Runs in every new folder and worktree before work starts."
          control={
            <Field
              id="project-setup-command"
              label="Setup command"
              value={project.setup}
              placeholder="pnpm install"
              revision={project.revision}
              onSave={(setup, revision) => updateProject(project.slug, { setup }, revision)}
            />
          }
        />
        <SettingsRow
          title="Checks"
          description="Run before a pull request opens, and their result is shown with it."
          control={
            <Field
              id="project-checks"
              label="Checks"
              value={project.checks}
              placeholder="pnpm test"
              revision={project.revision}
              onSave={(checks, revision) => updateProject(project.slug, { checks }, revision)}
            />
          }
        />
      </SettingsSection>
    </>
  );
}

function RemoveSection({
  kind,
  name,
  description,
  message,
  onRemove,
}: {
  readonly kind: "product" | "project";
  readonly name: string;
  readonly description: string;
  /** What the confirmation says under its question. */
  readonly message: ReadonlyArray<string>;
  /** Resolves with why it was not removed, or null. */
  readonly onRemove: () => Promise<string | null>;
}) {
  const mayChange = useMayChangeProducts();
  const confirmRemoval = async () => {
    const api = readLocalApi();
    if (!api) return;
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm([`Remove ${kind} "${name}"?`, ...message].join("\n"), {
        variant: "destructive",
      }),
    );
    if (!(confirmed._tag === "Success" && confirmed.value)) return;
    const refused = await onRemove();
    if (refused !== null)
      toastManager.add({ type: "error", title: `“${name}” was not removed`, description: refused });
  };
  return (
    <SettingsSection title="Danger">
      <SettingsRow
        title={`Remove ${kind}`}
        description={description}
        control={
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={!mayChange}
            onClick={() => void confirmRemoval()}
          >
            <Trash2Icon />
            Remove {kind}
          </Button>
        }
      />
    </SettingsSection>
  );
}

const LIST = new Intl.ListFormat("en-GB");
const counted = (count: number, one: string) =>
  count === 0 ? [] : [count === 1 ? `1 ${one}` : `${count} ${one}s`];

/** Everything a removal takes along and everything it leaves, as the store does it today. */
function removalMessage(
  projects: ReadonlyArray<ProjectEntry>,
  product: ProductEntry | null,
): ReadonlyArray<string> {
  const total = (count: (project: ProjectEntry) => number) =>
    projects.reduce((sum, project) => sum + count(project), 0);
  const gone = [
    ...(product ? counted(projects.length, "project") : []),
    ...counted(
      total((project) => project.items.length),
      "Work Item",
    ),
    ...counted(
      total((project) => project.milestones.length),
      "Milestone",
    ),
    ...(product ? counted(product.goals.length, "Goal") : []),
  ];
  return [
    ...(gone.length > 0
      ? [
          `Also removed: ${LIST.format(gone)}. Adding the ${product ? "product" : "project"} again doesn't bring them back.`,
        ]
      : []),
    ...(projects.length === 0
      ? []
      : [
          projects.length === 1
            ? "Kept: its repository, its folders on your computers and its threads."
            : "Kept: their repositories, their folders on your computers and their threads.",
        ]),
  ];
}

function ProductFields({
  product,
  notice,
  onPickProject,
}: {
  readonly product: ProductEntry;
  readonly notice: ReactNode;
  readonly onPickProject: (slug: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const mayChange = useMayChangeProducts();
  return (
    <>
      <SettingsSection
        title="Projects"
        description={notice ?? "Each project is one repository."}
        headerAction={
          <Button size="xs" variant="outline" disabled={!mayChange} onClick={() => setAdding(true)}>
            <PlusIcon />
            Add project
          </Button>
        }
      >
        {product.projects.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">No projects yet.</p>
        ) : (
          product.projects.map((project) => (
            <ChoiceRow
              key={project.slug}
              icon={PROJECT_ICON}
              label={project.name}
              detail={shortRepository(project.repository)}
              fullDetail={project.repository}
              onClick={() => onPickProject(project.slug)}
            />
          ))
        )}
      </SettingsSection>
      <SettingsSection title="Name and areas">
        <SettingsRow
          title="Name"
          control={
            <Field
              label="Product name"
              value={product.name}
              problemOf={(name) => productNameProblem(name, product.slug)}
              revision={product.revision}
              onSave={(name, revision) => updateProduct(product.slug, { name }, revision)}
            />
          }
        />
        <SettingsRow
          title="Areas"
          description="The parts of the product its work is sorted into, separated by commas."
        >
          <div className="pt-2 pb-2">
            <Field
              id="product-areas"
              label="Areas"
              value={product.areas.join(", ")}
              placeholder="threads, work, delivery"
              grows
              revision={product.revision}
              onSave={(areas, revision) =>
                updateProduct(
                  product.slug,
                  {
                    areas: areas
                      .split(/[,\n]/)
                      .map((area) => area.trim())
                      .filter(Boolean),
                  },
                  revision,
                )
              }
            />
          </div>
        </SettingsRow>
      </SettingsSection>
      <AddProjectDialog
        open={adding}
        defaultProduct={product.name}
        onOpenChange={setAdding}
        onAdded={() => undefined}
      />
    </>
  );
}

function AddProductDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAdded: (slug: string) => void;
}) {
  const errorId = useId();
  const [name, setName] = useState("");
  const [refused, setRefused] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const trimmed = name.trim();
  const problem = refused ?? (trimmed ? productNameProblem(trimmed) : null);
  const close = () => {
    setName("");
    setRefused(null);
    onOpenChange(false);
  };
  const add = async () => {
    if (!trimmed || problem !== null || adding) return;
    setAdding(true);
    const added = await addProduct(trimmed);
    setAdding(false);
    if ("problem" in added) {
      setRefused(added.problem);
      return;
    }
    close();
    onAdded(added.slug);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Add product</DialogTitle>
          <DialogDescription>Give it a name. You add its projects next.</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">Name</span>
            <Input
              autoFocus
              dir="auto"
              value={name}
              aria-invalid={problem !== null}
              aria-describedby={problem === null ? undefined : errorId}
              onChange={(event) => {
                setName(event.target.value);
                setRefused(null);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") void add();
              }}
            />
            {problem === null ? null : (
              <span
                id={errorId}
                role="alert"
                className="text-xs wrap-anywhere text-destructive-foreground"
              >
                {problem}
              </span>
            )}
          </label>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!trimmed || problem !== null || adding}
            onClick={() => void add()}
          >
            Add product
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Which server keeps them, in one line, and why nothing can change while it is away. `quiet` says
 * it only while something is wrong.
 */
function KeptOn({
  home,
  quiet = false,
}: {
  readonly home: ProductsState["home"];
  readonly quiet?: boolean;
}) {
  const where = home.exampleWork ? `${home.server?.label} (dev version)` : home.server?.label;
  const text =
    quiet && home.connected
      ? null
      : home.server === null
        ? home.state === "none"
          ? "No server you are connected to keeps products."
          : null
        : home.connected
          ? `Kept on ${where}.`
          : `Kept on ${where}, which is away: this is the last list read, and changes wait until it is back.`;
  return text === null ? null : (
    <p className="px-1 text-xs text-muted-foreground" role="status">
      {text}
    </p>
  );
}

export function ProductsSettings() {
  const state = useProductsState();
  const mayChange = useMayChangeProducts();
  const { products, home } = state;
  const search = useSearch({ from: "/_chat/settings/products" });
  const hash = useLocation({ select: (location) => location.hash });
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const product = products.find((entry) => entry.slug === search.product);
  const project = product?.projects.find((entry) => entry.slug === search.productProject);

  // Settings search names a field, but not whose: the only one there is, or the one you choose.
  const found = FOUND_FIELDS.get(hash);
  const missing =
    found === undefined || project || (product && found.owner === "product")
      ? null
      : product
        ? "project"
        : "product";
  const choices = missing === "project" ? (product?.projects ?? []) : products;
  const notice =
    found && missing && choices.length > 0
      ? `Choose a ${missing} to change its ${found.words}.`
      : undefined;

  const pick = (productSlug?: string, projectSlug?: string) =>
    void navigate({
      to: "/settings/products",
      search: { product: productSlug, productProject: projectSlug },
      hash: missing ? hash : "",
      hashScrollIntoView: false,
    });

  // Until the list is read, an empty page: never "No products yet" for a moment.
  if (state.loading)
    return (
      <SettingsPageContainer className="min-h-full">
        {state.error === null ? null : (
          <p className="px-1 text-xs text-destructive-foreground" role="alert">
            The products could not be read: {state.error}
          </p>
        )}
      </SettingsPageContainer>
    );

  if (missing && choices.length === 1)
    return (
      <Navigate
        to="/settings/products"
        search={
          missing === "project"
            ? { product: product?.slug, productProject: choices[0]!.slug }
            : { product: choices[0]!.slug }
        }
        hash={hash}
        hashScrollIntoView={false}
        replace
      />
    );

  if (product)
    return (
      <SettingsPageContainer key={`${product.slug}/${project?.slug ?? ""}`} className="gap-6">
        <Path product={product} project={project} onPick={pick} />
        <KeptOn home={home} quiet />
        {project ? (
          <>
            <ProjectFields project={project} />
            <RemoveSection
              kind="project"
              name={project.name}
              description="Takes it off the list. Its repository, folders and threads stay."
              message={removalMessage([project], null)}
              onRemove={async () => {
                const refused = await removeProject(project.slug);
                if (refused === null) pick(product.slug);
                return refused;
              }}
            />
          </>
        ) : (
          <>
            <ProductFields
              product={product}
              notice={notice}
              onPickProject={(slug) => pick(product.slug, slug)}
            />
            <RemoveSection
              kind="product"
              name={product.name}
              description="Takes it and its projects off the list. Repositories, folders and threads stay."
              message={removalMessage(product.projects, product)}
              onRemove={async () => {
                const refused = await removeProduct(product.slug);
                if (refused === null) pick();
                return refused;
              }}
            />
          </>
        )}
      </SettingsPageContainer>
    );

  const addButton = (size: "xs" | "sm") => (
    <Button size={size} variant="outline" disabled={!mayChange} onClick={() => setAdding(true)}>
      <PlusIcon />
      Add product
    </Button>
  );
  const whatItIs = "A product is made of projects. Each project is one repository.";
  return (
    <SettingsPageContainer className="min-h-full">
      {products.length > 0 ? (
        <SettingsSection
          id="products"
          title="Your products"
          description={notice ?? whatItIs}
          headerAction={addButton("xs")}
        >
          {products.map((entry) => (
            <ChoiceRow
              key={entry.slug}
              icon={PRODUCT_ICON}
              label={entry.name}
              detail={counted(entry.projects.length, "project")[0] ?? "No projects yet"}
              fullDetail={entry.projects.map((member) => member.name).join(" · ")}
              onClick={() => pick(entry.slug)}
            />
          ))}
        </SettingsSection>
      ) : (
        <div className="flex flex-1 flex-col justify-center">
          <PageEmptyState icon={<BoxesIcon />} title="No products yet" description={whatItIs}>
            {addButton("sm")}
          </PageEmptyState>
        </div>
      )}
      <KeptOn home={home} />
      <AddProductDialog open={adding} onOpenChange={setAdding} onAdded={(slug) => pick(slug)} />
    </SettingsPageContainer>
  );
}
