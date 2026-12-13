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
import { cn } from "~/lib/utils";
import type { ProjectEntry } from "./data";
import { useLocalProject } from "./model";
import { addProject, ALL_SCOPE, monogramOf, useProducts } from "./store";

/** The Product segment of a project that belongs to no Product. */
export const ALL = "All";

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
      className={cn(
        "grid size-5 shrink-0 place-items-center rounded-sm text-3xs font-semibold",
        tone === "product" ? "bg-foreground/10 text-foreground/70" : "bg-primary/12 text-primary",
      )}
    >
      {text}
    </span>
  );
}

function Trigger({
  icon,
  name,
  current,
}: {
  readonly icon: ReactNode;
  readonly name: string;
  readonly current?: boolean;
}) {
  return (
    <MenuTrigger
      render={<Button size="sm" variant={current ? "ghost" : "ghost-muted"} />}
      className="-mx-1.5 min-w-0"
      aria-label={name}
    >
      {icon}
      <span className="max-w-44 truncate max-md:sr-only">{name}</span>
      <ChevronsUpDownIcon className="size-3 shrink-0 opacity-50 max-md:hidden" />
    </MenuTrigger>
  );
}

export function ProductCrumb({
  productName,
  onPick,
}: {
  readonly productName: string;
  /** Chosen Project; the page decides where that goes (see useScopeNavigation). */
  readonly onPick: (slug: string) => void;
}) {
  const products = useProducts();
  const navigate = useNavigate();
  const goTo = onPick;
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
          <MenuItem onClick={() => goTo(ALL_SCOPE)}>
            <CrumbIcon text="∗" tone="product" />
            <MenuItemLabel>{ALL}</MenuItemLabel>
            <MenuItemDetail>Every Product</MenuItemDetail>
          </MenuItem>
        ) : null}
        {shown.map((product) => (
          <MenuItem
            key={product.name}
            disabled={product.projects.length === 0}
            onClick={() => {
              const first = product.projects[0];
              if (first) goTo(first.slug);
            }}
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
              hash: productName === ALL ? "" : `product-${encodeURIComponent(productName)}`,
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
  const local = useLocalProject(project);
  return (
    <MenuItem onClick={onPick}>
      <CrumbIcon text={project.monogram} />
      <MenuItemLabel>{project.name}</MenuItemLabel>
      <MenuItemDetail>{local ? "here" : "not here yet"}</MenuItemDetail>
    </MenuItem>
  );
}

export function ProjectCrumb({
  project,
  current = true,
  onPick,
}: {
  readonly project: ProjectEntry;
  readonly current?: boolean;
  readonly onPick: (slug: string) => void;
}) {
  const products = useProducts();
  const navigate = useNavigate();
  const goTo = onPick;
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const siblings = products.find((product) => product.name === project.product)?.projects ?? [];
  const shown = siblings.filter((entry) =>
    entry.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <Menu onOpenChange={(open) => (open ? undefined : setQuery(""))}>
        <Trigger
          icon={<CrumbIcon text={project.monogram} />}
          name={project.name}
          current={current}
        />
        <MenuPopup align="start" className="min-w-72">
          <MenuSearchInput
            placeholder={`Find a Project in ${project.product}`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {shown.map((entry) => (
            <ProjectMenuItem key={entry.slug} project={entry} onPick={() => goTo(entry.slug)} />
          ))}
          <MenuSeparator />
          <MenuItem onClick={() => setAdding(true)}>
            <PlusIcon />
            <MenuItemLabel>Add Project…</MenuItemLabel>
          </MenuItem>
          <MenuItem
            onClick={() =>
              void navigate({ to: "/settings/products", hash: `project-${project.slug}` })
            }
          >
            <SettingsIcon />
            <MenuItemLabel>{project.name} settings</MenuItemLabel>
          </MenuItem>
        </MenuPopup>
      </Menu>
      <AddProjectDialog
        open={adding}
        defaultProduct={project.product}
        onOpenChange={setAdding}
        onAdded={(slug) => goTo(slug)}
      />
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
  const [product, setProduct] = useState(defaultProduct);
  const valid = /^(https?:\/\/)?[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(repository.trim());
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Add Project</DialogTitle>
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
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted-foreground">Product</span>
              <select
                className="h-8 rounded-md border bg-background px-2 text-sm"
                value={product}
                onChange={(event) => setProduct(event.target.value)}
              >
                {products.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!valid}
            onClick={() => {
              const added = addProject({ product, repository: repository.trim() });
              setRepository("");
              onOpenChange(false);
              onAdded(added.slug);
            }}
          >
            Add Project
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
