/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useNavigate } from "@tanstack/react-router";
import { ChevronsUpDownIcon, PlusIcon, SettingsIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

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
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { cn } from "~/lib/utils";
import { ALL_SCOPE, productScope } from "./data";
import type { ProductEntry, ProjectEntry, WorkScope } from "./data";
import { repositoryKey } from "./repository";
import { useCheckouts } from "./scope";
import { addProject, monogramOf, useProducts } from "./store";

/** The Product segment while every Product is shown. */
const ALL = "All";
/** The Project segment while the whole Product is shown. */
const ALL_PROJECTS = "All projects";

/** A Product's or Project's square letter icon; it says which one even when the name is cut short. */
export function CrumbIcon({
  text,
  tone = "project",
}: {
  readonly text: string;
  readonly tone?: "product" | "project";
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-5 shrink-0 place-items-center rounded-sm text-3xs font-semibold",
        tone === "product" ? "bg-foreground/10 text-foreground/70" : "bg-primary/12 text-primary",
      )}
    >
      {text}
    </span>
  );
}

function Trigger({ icon, name }: { readonly icon: ReactNode; readonly name: string }) {
  return (
    <MenuTrigger
      render={<Button size="sm" variant="ghost-muted" />}
      className="-mx-1.5 min-w-0"
      aria-label={name}
    >
      {icon}
      <span className="max-w-44 truncate max-md:sr-only">{name}</span>
      <ChevronsUpDownIcon className="size-3 shrink-0 opacity-50 max-md:hidden" />
    </MenuTrigger>
  );
}

function ProductCrumb({
  productName,
  onPick,
}: {
  readonly productName: string;
  /** The chosen scope's slug; the page decides where that goes (see useScopeNavigation). */
  readonly onPick: (slug: string) => void;
}) {
  const products = useProducts();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const shown = products.filter((product) =>
    product.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <Menu onOpenChange={(open) => (open ? undefined : setQuery(""))}>
      <Trigger
        icon={
          <CrumbIcon text={productName === ALL ? "∗" : monogramOf(productName)} tone="product" />
        }
        name={productName}
      />
      <MenuPopup align="start" className="min-w-64">
        <MenuSearchInput
          placeholder="Find a Product"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {query.trim() === "" ? (
          <MenuItem onClick={() => onPick(ALL_SCOPE)}>
            <CrumbIcon text="∗" tone="product" />
            <MenuItemLabel>{ALL}</MenuItemLabel>
            <MenuItemDetail>Every Product</MenuItemDetail>
          </MenuItem>
        ) : null}
        {shown.map((product) => (
          <MenuItem
            key={product.name}
            disabled={product.projects.length === 0}
            onClick={() => onPick(productScope(product))}
          >
            <CrumbIcon text={monogramOf(product.name)} tone="product" />
            <MenuItemLabel>{product.name}</MenuItemLabel>
            <MenuItemDetail>
              {product.projects.length} {product.projects.length === 1 ? "Project" : "Projects"}
            </MenuItemDetail>
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem
          onClick={() =>
            void navigate({
              to: "/settings/products",
              search: { product: products.find((product) => product.name === productName)?.slug },
            })
          }
        >
          <SettingsIcon />
          <MenuItemLabel>
            {productName === ALL ? "Products settings" : `${productName} settings`}
          </MenuItemLabel>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

function ProjectMenuItem({
  project,
  onPick,
}: {
  readonly project: ProjectEntry;
  readonly onPick: () => void;
}) {
  const here = useCheckouts(project).length > 0;
  return (
    <MenuItem onClick={onPick}>
      <CrumbIcon text={project.monogram} />
      <MenuItemLabel>{project.name}</MenuItemLabel>
      <MenuItemDetail>{here ? "here" : "not here yet"}</MenuItemDetail>
    </MenuItem>
  );
}

function ProjectCrumb({
  product,
  project,
  onPick,
}: {
  readonly product: ProductEntry;
  /** Null while the whole Product is shown. */
  readonly project: ProjectEntry | null;
  readonly onPick: (slug: string) => void;
}) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const shown = product.projects.filter((entry) =>
    entry.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <Menu onOpenChange={(open) => (open ? undefined : setQuery(""))}>
        <Trigger
          icon={<CrumbIcon text={project?.monogram ?? "∗"} />}
          name={project?.name ?? ALL_PROJECTS}
        />
        <MenuPopup align="start" className="min-w-72">
          <MenuSearchInput
            placeholder={`Find a Project in ${product.name}`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query.trim() === "" ? (
            <MenuItem onClick={() => onPick(productScope(product))}>
              <CrumbIcon text="∗" />
              <MenuItemLabel>{ALL_PROJECTS}</MenuItemLabel>
              <MenuItemDetail>{product.name}</MenuItemDetail>
            </MenuItem>
          ) : null}
          {shown.map((entry) => (
            <ProjectMenuItem key={entry.slug} project={entry} onPick={() => onPick(entry.slug)} />
          ))}
          <MenuSeparator />
          <MenuItem onClick={() => setAdding(true)}>
            <PlusIcon />
            <MenuItemLabel>Add project…</MenuItemLabel>
          </MenuItem>
          <MenuItem
            onClick={() =>
              void navigate({
                to: "/settings/products",
                search: { product: product.slug, productProject: project?.slug },
              })
            }
          >
            <SettingsIcon />
            <MenuItemLabel>{project?.name ?? product.name} settings</MenuItemLabel>
          </MenuItem>
        </MenuPopup>
      </Menu>
      <AddProjectDialog
        open={adding}
        defaultProduct={product.name}
        onOpenChange={setAdding}
        onAdded={onPick}
      />
    </>
  );
}

/** `Product / Project /` at the start of every page's breadcrumb, or `All /`. */
export function ScopeItems({
  scope,
  onPick,
}: {
  readonly scope: WorkScope | undefined;
  readonly onPick: (slug: string) => void;
}) {
  const product = scope?.product ?? null;
  return (
    <>
      <WorkspaceBreadcrumbItem className="shrink">
        <ProductCrumb productName={product?.name ?? ALL} onPick={onPick} />
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
      {product ? (
        <>
          <WorkspaceBreadcrumbItem className="shrink">
            <ProjectCrumb product={product} project={scope?.project ?? null} onPick={onPick} />
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
        </>
      ) : null}
    </>
  );
}

export function AddProjectDialog({
  open,
  defaultProduct,
  onOpenChange,
  onAdded,
}: {
  readonly open: boolean;
  readonly defaultProduct: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAdded: (slug: string) => void;
}) {
  const products = useProducts();
  const [repository, setRepository] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const product = picked ?? defaultProduct;
  const close = () => {
    setRepository("");
    setPicked(null);
    onOpenChange(false);
  };
  const valid = repositoryKey(repository) !== null;
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Add project</DialogTitle>
          <DialogDescription>
            Name its repository. The checkout is made for you the first time you start work on it.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted-foreground">Repository</span>
              <Input
                autoFocus
                placeholder="github.com/owner/repository"
                value={repository}
                onChange={(event) => setRepository(event.target.value)}
              />
            </label>
            <div className="flex flex-col gap-1 text-sm">
              <span className="text-muted-foreground">Product</span>
              <Select value={product} onValueChange={setPicked}>
                <SelectTrigger aria-label="Product">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  {products.map((entry) => (
                    <SelectItem key={entry.slug} hideIndicator value={entry.name}>
                      {entry.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!valid}
            onClick={() => {
              const added = addProject({ product, repository: repository.trim() });
              close();
              onAdded(added.slug);
            }}
          >
            Add project
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
