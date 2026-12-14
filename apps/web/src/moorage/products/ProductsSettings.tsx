/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { BoxesIcon, ChevronRightIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { ITEM_ROW_CLASSNAME } from "~/components/settings/itemRows";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { ScopeMenu } from "~/components/settings/SettingsScopeSentence";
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
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { AddProjectDialog } from "./AddProjectDialog";
import { CrumbIcon } from "./Crumbs";
import type { ProductEntry, ProjectEntry } from "./data";
import { repositoryKey, repositoryLabel } from "./repository";
import {
  addProduct,
  monogramOf,
  productNameTaken,
  removeProduct,
  removeProject,
  updateProduct,
  updateProject,
  useProducts,
} from "./store";

const ALL_VALUE = "all";

function warn(title: string) {
  toastManager.add({ type: "warning", title });
}

/** A text field that saves when you leave it, as T3 Code's settings fields do. */
function Field({
  label,
  value,
  placeholder,
  onSave,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Input
      size="sm"
      className="w-full sm:w-64"
      dir="auto"
      aria-label={label}
      placeholder={placeholder}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== null && draft.trim() !== value) onSave(draft.trim());
        setDraft(null);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

/** One line of a list you choose from, the same as T3 Code's "Your projects". */
function ChoiceRow({
  icon,
  label,
  detail,
  onClick,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        ITEM_ROW_CLASSNAME,
        "flex w-full min-w-0 cursor-pointer items-center gap-3 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )}
      onClick={onClick}
    >
      {icon}
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="min-w-0 truncate text-sm font-medium">{label}</span>
        <span className="min-w-16 flex-1 truncate text-xs text-muted-foreground">{detail}</span>
      </span>
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

function ProjectFields({ project }: { readonly project: ProjectEntry }) {
  return (
    <SettingsSection title="Project" hideTitle>
      <SettingsRow
        title="Name"
        control={
          <Field
            label="Project name"
            value={project.name}
            onSave={(name) =>
              name
                ? updateProject(project.slug, { name })
                : warn("The project's name cannot be empty")
            }
          />
        }
      />
      <SettingsRow
        title="Repository"
        description="Checked out for you the first time you start work on it."
        control={
          <Field
            label="Repository"
            value={project.repository}
            placeholder="github.com/owner/repository"
            onSave={(repository) =>
              repositoryKey(repository) === null
                ? warn("The repository should look like github.com/owner/repository")
                : updateProject(project.slug, { repository: repositoryLabel(repository) })
            }
          />
        }
      />
      <SettingsRow
        title="Delivery branch"
        description="Pull requests from this project's work go here."
        control={
          <Field
            label="Delivery branch"
            value={project.branch}
            placeholder="main"
            onSave={(branch) => updateProject(project.slug, { branch })}
          />
        }
      />
      <SettingsRow
        title="Setup command"
        description="Runs in every new checkout and worktree before work starts."
        control={
          <Field
            label="Setup command"
            value={project.setup}
            placeholder="pnpm install"
            onSave={(setup) => updateProject(project.slug, { setup })}
          />
        }
      />
      <SettingsRow
        title="Checks"
        description="Run before a pull request opens, and their result is shown with it."
        control={
          <Field
            label="Checks"
            value={project.checks}
            placeholder="pnpm test"
            onSave={(checks) => updateProject(project.slug, { checks })}
          />
        }
      />
    </SettingsSection>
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
  readonly onRemove: () => void;
}) {
  const confirmRemoval = async () => {
    const api = readLocalApi();
    if (!api) return;
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm([`Remove ${kind} "${name}"?`, ...message].join("\n"), {
        variant: "destructive",
      }),
    );
    if (confirmed._tag === "Success" && confirmed.value) onRemove();
  };
  return (
    <SettingsSection title="Danger">
      <SettingsRow
        title={`Remove ${kind}`}
        description={description}
        control={
          <Button size="sm" variant="destructive-outline" onClick={() => void confirmRemoval()}>
            <Trash2Icon />
            Remove {kind}
          </Button>
        }
      />
    </SettingsSection>
  );
}

const PROJECT_STAYS = "Its repository, checkouts and threads are not touched.";

/** "its 2 projects", with what stays of them. */
function productRemoval(count: number) {
  if (count === 0) return "Takes the product off the list. It has no projects.";
  return count === 1
    ? "Takes the product and its 1 project off the list. The repository, checkouts and threads are not touched."
    : `Takes the product and its ${count} projects off the list. Their repositories, checkouts and threads are not touched.`;
}

function ProductFields({
  product,
  onPickProject,
}: {
  readonly product: ProductEntry;
  readonly onPickProject: (slug: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <>
      <SettingsSection title="Product" hideTitle>
        <SettingsRow
          title="Name"
          control={
            <Field
              label="Product name"
              value={product.name}
              onSave={(name) => {
                if (!name) warn("The product's name cannot be empty");
                else if (
                  name.toLowerCase() !== product.name.toLowerCase() &&
                  productNameTaken(name)
                )
                  warn(`There is already a product called ${name}`);
                else updateProduct(product.slug, { name });
              }}
            />
          }
        />
        <SettingsRow
          title="Areas"
          description="The parts of the product its work is sorted into, separated by commas."
          control={
            <Field
              label="Areas"
              value={product.areas.join(", ")}
              placeholder="threads, work, delivery"
              onSave={(areas) =>
                updateProduct(product.slug, {
                  areas: areas
                    .split(",")
                    .map((area) => area.trim())
                    .filter(Boolean),
                })
              }
            />
          }
        />
      </SettingsSection>
      <SettingsSection
        title="Projects"
        headerAction={
          <Button size="xs" variant="outline" onClick={() => setAdding(true)}>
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
              icon={<CrumbIcon text={project.monogram} />}
              label={project.name}
              detail={project.repository}
              onClick={() => onPickProject(project.slug)}
            />
          ))
        )}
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
  const [name, setName] = useState("");
  const trimmed = name.trim();
  const taken = productNameTaken(trimmed);
  const close = () => {
    setName("");
    onOpenChange(false);
  };
  const add = () => {
    if (!trimmed || taken) return;
    const added = addProduct(trimmed);
    close();
    onAdded(added.slug);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Add product</DialogTitle>
          <DialogDescription>
            A product groups projects that share areas, goals and releases.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted-foreground">Name</span>
            <Input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") add();
              }}
            />
            {taken ? (
              <span className="text-xs text-destructive-foreground">
                There is already a product called {trimmed}.
              </span>
            ) : null}
          </label>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button size="sm" disabled={!trimmed || taken} onClick={add}>
            Add product
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ProductsSettings() {
  const products = useProducts();
  const search = useSearch({ from: "/_chat/settings/products" });
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const product = products.find((entry) => entry.slug === search.product);
  const project = product?.projects.find((entry) => entry.slug === search.productProject);

  const pick = (productSlug?: string, projectSlug?: string) =>
    void navigate({
      to: "/settings/products",
      search: { product: productSlug, productProject: projectSlug },
    });

  const sentence = (
    <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-3 text-sm text-muted-foreground sm:px-4">
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="shrink-0">Applying settings for</span>
        <ScopeMenu
          ariaLabel="Product"
          icon={product ? <CrumbIcon text={monogramOf(product.name)} tone="product" /> : null}
          label={product?.name ?? "All products"}
          value={product?.slug ?? ALL_VALUE}
          onChange={(next) => pick(next === ALL_VALUE ? undefined : next)}
          searchLabel="Search products"
          allOption={{ value: ALL_VALUE, label: "All products" }}
          optionValues={products.map((entry) => entry.slug)}
          getOptions={() =>
            products.map((entry) => ({
              value: entry.slug,
              label: entry.name,
              icon: <CrumbIcon text={monogramOf(entry.name)} tone="product" />,
            }))
          }
        />
      </span>
      {product && product.projects.length > 0 ? (
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="shrink-0">in</span>
          <ScopeMenu
            ariaLabel="Project"
            icon={project ? <CrumbIcon text={project.monogram} /> : null}
            label={project?.name ?? "All projects"}
            value={project?.slug ?? ALL_VALUE}
            onChange={(next) => pick(product.slug, next === ALL_VALUE ? undefined : next)}
            searchLabel="Search projects"
            allOption={{ value: ALL_VALUE, label: "All projects" }}
            optionValues={product.projects.map((entry) => entry.slug)}
            getOptions={() =>
              product.projects.map((entry) => ({
                value: entry.slug,
                label: entry.name,
                secondary: entry.repository,
                icon: <CrumbIcon text={entry.monogram} />,
              }))
            }
          />
        </span>
      ) : null}
    </p>
  );

  if (product)
    return (
      <SettingsPageContainer key={`${product.slug}/${project?.slug ?? ""}`} className="gap-6">
        {sentence}
        {project ? (
          <>
            <ProjectFields project={project} />
            <RemoveSection
              kind="project"
              name={project.name}
              description={`Takes the project off the list. ${PROJECT_STAYS}`}
              message={[PROJECT_STAYS]}
              onRemove={() => {
                removeProject(project.slug);
                pick(product.slug);
              }}
            />
          </>
        ) : (
          <>
            <ProductFields product={product} onPickProject={(slug) => pick(product.slug, slug)} />
            <RemoveSection
              kind="product"
              name={product.name}
              description={productRemoval(product.projects.length)}
              message={[productRemoval(product.projects.length)]}
              onRemove={() => {
                removeProduct(product.slug);
                pick();
              }}
            />
          </>
        )}
      </SettingsPageContainer>
    );

  return (
    <SettingsPageContainer className="min-h-full">
      {sentence}
      <div className="flex flex-1 flex-col justify-center gap-4">
        <PageEmptyState
          icon={<BoxesIcon />}
          title={products.length > 0 ? "Choose a product" : "No products yet"}
          description={
            products.length > 0
              ? "Choose a product to manage its name, areas and projects."
              : "Add a product, then the projects it is made of."
          }
        >
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <PlusIcon />
            Add product
          </Button>
        </PageEmptyState>
        {products.length > 0 ? (
          <SettingsSection title="Your products">
            {products.map((entry) => (
              <ChoiceRow
                key={entry.slug}
                icon={<CrumbIcon text={monogramOf(entry.name)} tone="product" />}
                label={entry.name}
                detail={entry.projects.map((member) => member.name).join(" · ")}
                onClick={() => pick(entry.slug)}
              />
            ))}
          </SettingsSection>
        ) : null}
      </div>
      <AddProductDialog open={adding} onOpenChange={setAdding} onAdded={(slug) => pick(slug)} />
    </SettingsPageContainer>
  );
}
