/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useState } from "react";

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
import { repositoryKey } from "./repository";
import { addProject, useProducts } from "./store";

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
