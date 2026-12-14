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
  const product = picked ?? defaultProduct;
  const written = repository.trim();
  const taken = projectWithRepository(written) !== undefined;
  // A half-typed address is no mistake yet; one that another product has is.
  const problem = taken || tried ? repositoryProblem(written) : null;
  const close = () => {
    setRepository("");
    setPicked(null);
    setTried(false);
    onOpenChange(false);
  };
  const add = () => {
    if (!written) return;
    if (repositoryProblem(written) !== null) {
      setTried(true);
      return;
    }
    const added = addProject({ product, repository: written });
    close();
    onAdded(added.slug);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Add project</DialogTitle>
          <DialogDescription>
            A project is one repository. Moorage Next makes its folder the first time you start work
            on it.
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
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") add();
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
              <Select value={product} onValueChange={setPicked}>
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
          <Button size="sm" disabled={!written || problem !== null} onClick={add}>
            Add project
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
