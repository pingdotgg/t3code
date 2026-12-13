/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { AddProjectDialog, CrumbIcon } from "./Crumbs";
import type { ProductEntry, ProjectEntry } from "./data";
import { addProduct, monogramOf, updateProduct, updateProject, useProducts } from "./store";

/** A text field that saves when you leave it, as T3 Code's settings fields do. */
function Field({
  value,
  placeholder,
  onSave,
}: {
  readonly value: string;
  readonly placeholder?: string;
  readonly onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Input
      size="sm"
      className="w-72"
      placeholder={placeholder}
      value={draft ?? value}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== null && draft.trim() !== value) onSave(draft.trim());
        setDraft(null);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") setDraft(null);
      }}
    />
  );
}

function ProjectRows({ project }: { readonly project: ProjectEntry }) {
  return (
    <SettingsSection
      id={`project-${project.slug}`}
      title={project.name}
      icon={<CrumbIcon text={project.monogram} />}
      description={`${project.product} · checked out when you first start work on it`}
    >
      <SettingsRow
        title="Name"
        control={
          <Field value={project.name} onSave={(name) => updateProject(project.slug, { name })} />
        }
      />
      <SettingsRow
        title="Repository"
        control={
          <Field
            value={project.repository}
            placeholder="github.com/owner/repository"
            onSave={(repository) => updateProject(project.slug, { repository })}
          />
        }
      />
      <SettingsRow
        title="Delivery branch"
        description="Pull requests from this Project's work go here."
        control={
          <Field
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
            value={project.checks}
            placeholder="pnpm test"
            onSave={(checks) => updateProject(project.slug, { checks })}
          />
        }
      />
    </SettingsSection>
  );
}

function ProductSection({ product }: { readonly product: ProductEntry }) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="flex flex-col gap-4">
      <SettingsSection
        id={`product-${encodeURIComponent(product.name)}`}
        title={product.name}
        icon={<CrumbIcon text={monogramOf(product.name)} tone="product" />}
        description={`Product · ${product.projects.length} ${product.projects.length === 1 ? "Project" : "Projects"}`}
        headerAction={
          <Button size="xs" variant="outline" onClick={() => setAdding(true)}>
            <PlusIcon />
            Add Project
          </Button>
        }
      >
        <SettingsRow
          title="Name"
          control={
            <Field value={product.name} onSave={(name) => updateProduct(product.name, { name })} />
          }
        />
        <SettingsRow
          title="Areas"
          description="The parts of the Product its Work is sorted into, separated by commas."
          control={
            <Field
              value={product.areas.join(", ")}
              placeholder="threads, work, delivery"
              onSave={(text) =>
                updateProduct(product.name, {
                  areas: text
                    .split(",")
                    .map((area) => area.trim())
                    .filter(Boolean),
                })
              }
            />
          }
        />
      </SettingsSection>
      <div className="flex flex-col gap-4 border-l pl-4">
        {product.projects.map((project) => (
          <ProjectRows key={project.slug} project={project} />
        ))}
      </div>
      <AddProjectDialog
        open={adding}
        defaultProduct={product.name}
        onOpenChange={setAdding}
        onAdded={() => undefined}
      />
    </div>
  );
}

export function ProductsSettings() {
  const products = useProducts();
  const [name, setName] = useState("");
  return (
    <SettingsPageContainer>
      {products.map((product) => (
        <ProductSection key={product.name} product={product} />
      ))}
      <SettingsSection
        title="New Product"
        description="A Product groups Projects that share Areas, Goals and Releases."
      >
        <SettingsRow
          title="Name"
          control={
            <div className="flex gap-2">
              <Input
                size="sm"
                className="w-56"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <Button
                size="sm"
                disabled={name.trim() === ""}
                onClick={() => {
                  addProduct(name.trim());
                  setName("");
                }}
              >
                Add Product
              </Button>
            </div>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
