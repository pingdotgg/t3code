/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useId, useState } from "react";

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
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { addProject, projectWithRepository, repositoryProblem, useProducts } from "./store";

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
  const errorId = useId();
  const [repository, setRepository] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const product = picked ?? defaultProduct;
  const written = repository.trim();
  const taken = projectWithRepository(written) !== undefined;
  // A half-typed address is no mistake yet; one that another product has is.
  const problem = refused ?? (taken || tried ? repositoryProblem(written) : null);
  const close = () => {
    setRepository("");
    setPicked(null);
    setTried(false);
    setRefused(null);
    onOpenChange(false);
  };
  const add = async () => {
    if (!written || adding) return;
    if (repositoryProblem(written) !== null) {
      setTried(true);
      return;
    }
    setAdding(true);
    const added = await addProject({ product, repository: written });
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
          <DialogTitle>Add project</DialogTitle>
          <DialogDescription>
            A project is one repository. Moorage Next gets its code the first time you start work on
            it.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted-foreground">Repository</span>
              <Input
                autoFocus
                dir="auto"
                placeholder="github.com/owner/repository"
                value={repository}
                aria-invalid={problem !== null}
                aria-describedby={problem === null ? undefined : errorId}
                onChange={(event) => {
                  setRepository(event.target.value);
                  setTried(false);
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
            <div className="flex min-w-0 flex-col gap-1 text-sm">
              <span className="text-muted-foreground">Product</span>
              <Select
                value={product}
                onValueChange={(value) => {
                  setPicked(value);
                  setRefused(null);
                }}
              >
                <SelectTrigger aria-label="Product">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  {products.map((entry) => (
                    <SelectItem key={entry.slug} hideIndicator value={entry.name}>
                      <span className="truncate">{entry.name}</span>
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
            disabled={!written || problem !== null || adding}
            onClick={() => void add()}
          >
            Add project
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
