/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useNavigate } from "@tanstack/react-router";
import {
  BoxesIcon,
  BoxIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  FolderGit2Icon,
  PlusIcon,
  SettingsIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { useCutTooltip } from "../sidebar/cutTooltip";
import { AddProjectDialog } from "./AddProjectDialog";
import { ALL_SCOPE, productScope } from "./data";
import type { ProductEntry, ProjectEntry, WorkScope } from "./data";
import { useCheckouts } from "./scope";
import { useProducts } from "./store";

/** The Product segment while every Product is shown. */
const ALL = "All";
/** The Project segment while the whole Product is shown. */
const ALL_PROJECTS = "All projects";
/** Fewer choices than this are read faster than they are searched. */
const SEARCH_THRESHOLD = 8;

const SCOPE_ICON = {
  all: BoxesIcon,
  product: BoxIcon,
  project: FolderGit2Icon,
} as const satisfies Record<string, LucideIcon>;

/** A Product is a box, everything together is several, and a Project is its repository. */
export function ScopeIcon({ kind }: { readonly kind: keyof typeof SCOPE_ICON }) {
  const Icon = SCOPE_ICON[kind];
  return <Icon aria-hidden className="size-4 shrink-0" />;
}

/** Products settings still asks for an icon by its letters, which no longer show. */
export function CrumbIcon({
  tone = "project",
}: {
  readonly text?: string;
  readonly tone?: "product" | "project";
}) {
  return (
    <span className="grid size-5 shrink-0 place-items-center text-muted-foreground">
      <ScopeIcon kind={tone} />
    </span>
  );
}

/**
 * A crumb that opens a menu, the same on every page. It gives way when the bar has no room, with
 * the whole name in a tooltip, and leaves its icon out where the bar is as narrow as a phone.
 */
export function CrumbButton({
  icon,
  name,
  label = name,
  current = false,
}: {
  readonly icon: ReactNode;
  readonly name: string;
  readonly label?: string;
  readonly current?: boolean;
}) {
  const tooltip = useCutTooltip(name, "bottom");
  return (
    <MenuTrigger
      render={
        <Button
          size="sm"
          variant={current ? "ghost" : "ghost-muted"}
          className="-mx-1.5 min-w-0 shrink"
        />
      }
      aria-label={label}
      {...tooltip}
    >
      <span className="flex shrink-0 @max-sm/top-bar:hidden">{icon}</span>
      <span data-cut-name className="max-w-44 min-w-0 truncate">
        {name}
      </span>
      <ChevronsUpDownIcon className="size-3 shrink-0" />
    </MenuTrigger>
  );
}

interface ScopeChoice {
  readonly slug: string;
  readonly name: string;
  readonly kind: keyof typeof SCOPE_ICON;
  /** A few words at the end of the row. */
  readonly detail?: string;
  /** Said of a Project whose code is on no connected computer. */
  readonly project?: ProjectEntry;
  /** Never found by a search, such as All. */
  readonly general?: boolean;
  readonly disabled?: boolean;
}

function NotHere({ project }: { readonly project: ProjectEntry }) {
  return useCheckouts(project).length > 0 ? null : (
    <MenuItemDetail className="max-md:hidden">not on this computer</MenuItemDetail>
  );
}

function ScopeMenu({
  trigger,
  groups,
  chosen,
  find,
  onPick,
  children,
}: {
  readonly trigger: ReactNode;
  readonly groups: ReadonlyArray<{
    readonly title?: string;
    readonly choices: ReadonlyArray<ScopeChoice>;
  }>;
  /** The slug of the scope shown now. */
  readonly chosen: string;
  /** What the search box asks for, when the list is long enough to have one. */
  readonly find: string;
  readonly onPick: (slug: string) => void;
  /** What the menu offers below its choices. */
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const searchable = groups.flatMap((group) => group.choices).length > SEARCH_THRESHOLD;
  const shown = groups
    .map((group) => ({
      ...group,
      choices: group.choices.filter((choice) =>
        needle === "" ? true : !choice.general && choice.name.toLowerCase().includes(needle),
      ),
    }))
    .filter((group) => group.choices.length > 0);
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  const pickFirst = () => {
    const first = shown.flatMap((group) => group.choices).find((choice) => !choice.disabled);
    if (needle === "" || !first) return;
    changeOpen(false);
    onPick(first.slug);
  };
  return (
    <Menu open={open} onOpenChange={changeOpen}>
      {trigger}
      <MenuPopup align="start" className="w-max max-w-[min(26rem,calc(100vw-2rem))] min-w-64">
        {searchable ? (
          <MenuSearchInput
            autoFocus
            aria-label={find}
            placeholder={find}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") pickFirst();
            }}
          />
        ) : null}
        {shown.length === 0 ? <MenuItem disabled>Nothing has that name.</MenuItem> : null}
        {shown.map((group) => (
          <MenuGroup key={group.title ?? ""}>
            {group.title ? (
              <MenuGroupLabel>
                <span className="block truncate">{group.title}</span>
              </MenuGroupLabel>
            ) : null}
            {group.choices.map((choice) => (
              <MenuItem
                key={choice.slug}
                disabled={choice.disabled ?? false}
                aria-current={choice.slug === chosen ? "true" : undefined}
                onClick={() => onPick(choice.slug)}
              >
                <ScopeIcon kind={choice.kind} />
                <MenuItemLabel>{choice.name}</MenuItemLabel>
                <span className="ms-auto flex shrink-0 items-center gap-2">
                  {choice.detail ? <MenuItemDetail>{choice.detail}</MenuItemDetail> : null}
                  {choice.project ? <NotHere project={choice.project} /> : null}
                  {choice.slug === chosen ? <CheckIcon aria-hidden className="size-4" /> : null}
                </span>
              </MenuItem>
            ))}
          </MenuGroup>
        ))}
        <MenuSeparator />
        {children}
      </MenuPopup>
    </Menu>
  );
}

const everything: ScopeChoice = { slug: ALL_SCOPE, name: ALL, kind: "all", general: true };

const projectChoices = (product: ProductEntry): ReadonlyArray<ScopeChoice> =>
  product.projects.map((project) => ({
    slug: project.slug,
    name: project.name,
    kind: "project",
    project,
  }));

const allProjectsOf = (product: ProductEntry): ScopeChoice => ({
  slug: productScope(product),
  name: ALL_PROJECTS,
  kind: "product",
  general: true,
});

function SettingsItem({
  product,
  project,
}: {
  readonly product?: ProductEntry | null;
  readonly project?: ProjectEntry | null;
}) {
  const navigate = useNavigate();
  return (
    <MenuItem
      onClick={() =>
        void navigate({
          to: "/settings/products",
          search: { product: product?.slug, productProject: project?.slug },
        })
      }
    >
      <SettingsIcon />
      <MenuItemLabel>
        {project ? "Project settings" : product ? "Product settings" : "Products settings"}
      </MenuItemLabel>
    </MenuItem>
  );
}

interface CrumbProps {
  readonly scope: WorkScope | undefined;
  /** The chosen scope's slug; the page decides where that goes (see useScopeNavigation). */
  readonly onPick: (slug: string) => void;
}

function ProductCrumb({ scope, onPick }: CrumbProps) {
  const products = useProducts();
  const product = scope?.product ?? null;
  return (
    <ScopeMenu
      trigger={
        <CrumbButton
          icon={<ScopeIcon kind={product ? "product" : "all"} />}
          name={product?.name ?? ALL}
          label={`Product: ${product?.name ?? ALL}`}
        />
      }
      find="Find a Product"
      chosen={product ? productScope(product) : ALL_SCOPE}
      groups={[
        {
          choices: [
            { ...everything, detail: "Every Product" },
            ...products.map((entry) => ({
              slug: productScope(entry),
              name: entry.name,
              kind: "product" as const,
              detail: `${entry.projects.length} ${entry.projects.length === 1 ? "Project" : "Projects"}`,
              disabled: entry.projects.length === 0,
            })),
          ],
        },
      ]}
      onPick={onPick}
    >
      <SettingsItem product={product} />
    </ScopeMenu>
  );
}

function ProjectCrumb({ product, scope, onPick }: CrumbProps & { readonly product: ProductEntry }) {
  const [adding, setAdding] = useState(false);
  const project = scope?.project ?? null;
  const name = project?.name ?? ALL_PROJECTS;
  return (
    <>
      <ScopeMenu
        trigger={
          <CrumbButton icon={<ScopeIcon kind="project" />} name={name} label={`Project: ${name}`} />
        }
        find="Find a Project"
        chosen={project?.slug ?? productScope(product)}
        groups={[{ choices: [allProjectsOf(product), ...projectChoices(product)] }]}
        onPick={onPick}
      >
        <MenuItem onClick={() => setAdding(true)}>
          <PlusIcon />
          <MenuItemLabel>Add project…</MenuItemLabel>
        </MenuItem>
        <SettingsItem product={product} project={project} />
      </ScopeMenu>
      <AddProjectDialog
        open={adding}
        defaultProduct={product.name}
        onOpenChange={setAdding}
        onAdded={onPick}
      />
    </>
  );
}

/** Product and Project in one button, where a bar has no room for both. */
function ScopeCrumb({ scope, onPick }: CrumbProps) {
  const products = useProducts();
  const product = scope?.product ?? null;
  const project = scope?.project ?? null;
  const name = project?.name ?? product?.name ?? ALL;
  return (
    <ScopeMenu
      trigger={
        <CrumbButton
          icon={<ScopeIcon kind={project ? "project" : product ? "product" : "all"} />}
          name={name}
          label={`Project: ${name}`}
        />
      }
      find="Find a Project"
      chosen={scope?.slug ?? ALL_SCOPE}
      groups={[
        { choices: [{ ...everything, detail: "Every Product" }] },
        ...products
          .filter((entry) => entry.projects.length > 0)
          .map((entry) => ({
            title: entry.name,
            choices: [allProjectsOf(entry), ...projectChoices(entry)],
          })),
      ]}
      onPick={onPick}
    >
      <SettingsItem product={product} project={project} />
    </ScopeMenu>
  );
}

/**
 * `Product / Project /` at the start of every page's breadcrumb, or `All /`. A narrow bar, such as
 * a phone's or a list's beside an open panel, has one button for both, and one with room for a
 * single crumb keeps the page's.
 */
export function ScopeItems({
  scope,
  onPick,
  yields = false,
}: CrumbProps & {
  /** Leaves a narrow bar to what comes after. */
  readonly yields?: boolean;
}) {
  const product = scope?.product ?? null;
  return (
    <>
      {/* The Product gives way before the Project, and the page after it never does. */}
      <WorkspaceBreadcrumbItem className="shrink-[4] @max-xl/top-bar:hidden">
        <ProductCrumb scope={scope} onPick={onPick} />
      </WorkspaceBreadcrumbItem>
      {product ? (
        <>
          <WorkspaceBreadcrumbSeparator className="@max-xl/top-bar:hidden" />
          <WorkspaceBreadcrumbItem className="shrink @max-xl/top-bar:hidden">
            <ProjectCrumb product={product} scope={scope} onPick={onPick} />
          </WorkspaceBreadcrumbItem>
        </>
      ) : null}
      {yields ? null : (
        <WorkspaceBreadcrumbItem className="hidden shrink @max-xl/top-bar:flex @max-3xs/top-bar:hidden">
          <ScopeCrumb scope={scope} onPick={onPick} />
        </WorkspaceBreadcrumbItem>
      )}
      <WorkspaceBreadcrumbSeparator
        className={yields ? "@max-xl/top-bar:hidden" : "@max-3xs/top-bar:hidden"}
      />
    </>
  );
}
