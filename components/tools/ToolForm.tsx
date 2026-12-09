"use client";

import { useState, type FormEvent } from "react";
import { useMutation } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import {
  CATEGORIES,
  CATEGORY_LABELS,
  CONDITIONS,
  CONDITION_LABELS,
  LIMITS,
  type Category,
  type Condition,
} from "@/convex/lib/constants";
import type { ToolSummary } from "@/convex/tools";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { messageFrom } from "@/lib/error-message";
import { cn } from "@/lib/utils";

// The listing form: creates a listing, or, given `tool`, changes that one. It starts from
// `tool` when it appears, so show it fresh each time (the dialog below does).
export function ToolForm({
  tool,
  onDone,
  onCancel,
}: {
  tool?: ToolSummary;
  onDone: () => void;
  onCancel: () => void;
}) {
  const create = useMutation(api.tools.create);
  const update = useMutation(api.tools.update);
  const [name, setName] = useState(tool?.name ?? "");
  const [category, setCategory] = useState<Category | undefined>(
    tool?.category,
  );
  const [condition, setCondition] = useState<Condition | undefined>(
    tool?.condition,
  );
  const [description, setDescription] = useState(tool?.description ?? "");
  const [saving, setSaving] = useState(false);
  // A refusal from the server, shown in the dialog: a toast would sit behind it.
  const [error, setError] = useState<string | null>(null);

  // What would be sent, or null while something is still missing. The server checks it all
  // again; this only keeps the button off until the form could be accepted.
  const trimmedName = name.trim();
  const listing =
    category !== undefined &&
    condition !== undefined &&
    trimmedName.length >= LIMITS.toolNameMin
      ? {
          name: trimmedName,
          category,
          condition,
          description: description.trim(),
        }
      : null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (listing === null || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (tool === undefined) {
        await create(listing);
      } else {
        await update({ toolId: tool._id, ...listing });
      }
      toast.success(tool === undefined ? "Listing created." : "Listing updated.");
      onDone();
    } catch (err) {
      setError(messageFrom(err));
      setSaving(false);
    }
  }

  const atLimit = description.length >= LIMITS.descriptionMax;

  return (
    <form onSubmit={submit} className="grid gap-4">
      <div className="grid gap-1.5">
        <Label htmlFor="tool-name">Name</Label>
        <Input
          id="tool-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={LIMITS.toolNameMax}
          autoComplete="off"
          required
          aria-describedby="tool-name-hint"
        />
        <p id="tool-name-hint" className="text-xs text-muted-foreground">
          {LIMITS.toolNameMin} to {LIMITS.toolNameMax} characters.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor="tool-category">Category</Label>
          <Select
            value={category ?? ""}
            onValueChange={(value) =>
              setCategory(CATEGORIES.find((c) => c === value))
            }
          >
            <SelectTrigger id="tool-category" className="w-full">
              <SelectValue placeholder="Choose" />
            </SelectTrigger>
            <SelectContent>
              {CATEGORIES.map((c) => (
                <SelectItem key={c} value={c}>
                  {CATEGORY_LABELS[c]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="tool-condition">Condition</Label>
          <Select
            value={condition ?? ""}
            onValueChange={(value) =>
              setCondition(CONDITIONS.find((c) => c === value))
            }
          >
            <SelectTrigger id="tool-condition" className="w-full">
              <SelectValue placeholder="Choose" />
            </SelectTrigger>
            <SelectContent>
              {CONDITIONS.map((c) => (
                <SelectItem key={c} value={c}>
                  {CONDITION_LABELS[c]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="grid gap-1.5">
        <Label htmlFor="tool-description">Description</Label>
        <Textarea
          id="tool-description"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          maxLength={LIMITS.descriptionMax}
          rows={4}
          aria-describedby="tool-description-count"
        />
        <p
          id="tool-description-count"
          className={cn(
            "text-right text-xs tabular-nums",
            atLimit ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {description.length}/{LIMITS.descriptionMax}
        </p>
      </div>

      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={listing === null || saving}>
          {saving
            ? "Saving..."
            : tool === undefined
              ? "List tool"
              : "Save changes"}
        </Button>
      </DialogFooter>
    </form>
  );
}

// The form in a dialog. `tool` is the listing being changed, or nothing for a new one. The form
// is only mounted while the dialog is open, so it starts clean every time.
export function ToolFormDialog({
  open,
  onOpenChange,
  tool,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tool?: ToolSummary;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {tool === undefined ? "New listing" : "Edit listing"}
          </DialogTitle>
          <DialogDescription>
            {tool === undefined
              ? "Tell your neighbours what you can lend."
              : "Change what your neighbours see."}
          </DialogDescription>
        </DialogHeader>
        <ToolForm
          tool={tool}
          onDone={() => onOpenChange(false)}
          onCancel={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
