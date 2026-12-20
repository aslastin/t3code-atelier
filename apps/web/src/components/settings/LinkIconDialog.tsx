import type { EnvironmentId, LinkIconRule, LinkIconSaveInput } from "@t3tools/contracts";
import { parseLinkIconPattern } from "@t3tools/shared/linkIcons";
import { ImageIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { cn } from "../../lib/utils";
import { LinkIconImage } from "../linkIcons/LinkIconImage";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { LINK_ICON_FILE_ACCEPT, linkIconFileProblem } from "./LinkIconsSettings.logic";

// Atelier fork: add or edit one link icon rule.

interface ChosenImage {
  readonly file: File;
  readonly url: string;
}

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      resolve(result.slice(result.indexOf(",") + 1));
    });
    reader.addEventListener("error", () => reject(reader.error));
    reader.readAsDataURL(file);
  });
}

function imageFile(files: FileList | null | undefined): File | null {
  return Array.from(files ?? []).find((file) => file.type.startsWith("image/")) ?? null;
}

/** A link the preview shows: a page under the pattern, or a subdomain for `*.`. */
function previewLink(pattern: string): string {
  const parsed = parseLinkIconPattern(pattern);
  if (parsed === null) return "example.com/page";
  return `${parsed.wildcard ? `docs.${parsed.host}` : parsed.host}${parsed.path}`;
}

export function LinkIconDialog({
  open,
  onOpenChange,
  environmentId,
  editing,
  rules,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the icon of the rule being edited is read from. */
  environmentId: EnvironmentId | null;
  /** The rule being edited, or null to add one. */
  editing: LinkIconRule | null;
  rules: ReadonlyArray<LinkIconRule>;
  onSave: (input: LinkIconSaveInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const formId = useId();
  const patternId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pattern, setPattern] = useState(editing?.pattern ?? "");
  const [image, setImage] = useState<ChosenImage | null>(null);
  const [keepsSavedIcon, setKeepsSavedIcon] = useState(editing !== null);
  const [problem, setProblem] = useState<"type" | "size" | "unreadable" | null>(null);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);

  const parsed = parseLinkIconPattern(pattern);
  const editedPattern = editing === null ? null : parseLinkIconPattern(editing.pattern)?.canonical;
  const duplicate =
    parsed !== null &&
    parsed.canonical !== editedPattern &&
    rules.some((rule) => parseLinkIconPattern(rule.pattern)?.canonical === parsed.canonical);
  const hasIcon = image !== null || keepsSavedIcon;
  const canSave = parsed !== null && hasIcon && !saving;

  const shownImageUrl = useRef<string | null>(null);
  const replaceImage = (next: ChosenImage | null) => {
    if (shownImageUrl.current !== null) URL.revokeObjectURL(shownImageUrl.current);
    shownImageUrl.current = next?.url ?? null;
    setImage(next);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Frees the preview's object URL when the dialog unmounts without closing, as on leaving Settings.
  useEffect(
    () => () => {
      if (shownImageUrl.current !== null) URL.revokeObjectURL(shownImageUrl.current);
    },
    [],
  );

  const close = () => {
    replaceImage(null);
    onOpenChange(false);
  };

  const latestChoice = useRef(0);
  const choose = async (file: File | null) => {
    if (file === null || saving) return;
    const choice = ++latestChoice.current;
    const fileProblem = linkIconFileProblem(file);
    setProblem(fileProblem);
    if (fileProblem !== null) return;
    const url = URL.createObjectURL(file);
    // A damaged file would replace a working icon with a broken one, so it must render first.
    const probe = new Image();
    probe.src = url;
    const readable = await probe.decode().then(
      () => true,
      () => false,
    );
    if (choice !== latestChoice.current || !readable) {
      URL.revokeObjectURL(url);
      if (choice === latestChoice.current) setProblem("unreadable");
      return;
    }
    replaceImage({ file, url });
    setKeepsSavedIcon(false);
  };

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    const data = image === null ? undefined : await readBase64(image.file).catch(() => null);
    if (data === null) {
      setSaving(false);
      setProblem("type");
      return;
    }
    const saved = await onSave({
      pattern: parsed.canonical,
      ...(editing === null || editedPattern === parsed.canonical
        ? {}
        : { replacePattern: editing.pattern }),
      ...(data === undefined ? {} : { image: { data } }),
    });
    setSaving(false);
    if (saved) close();
  };

  const onPaste = (event: ClipboardEvent) => {
    const file = imageFile(event.clipboardData.files);
    if (file === null) return;
    event.preventDefault();
    void choose(file);
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    void choose(imageFile(event.dataTransfer.files));
  };

  const iconPreview = (className: string, fallback: ReactNode) =>
    image !== null ? (
      <img src={image.url} alt="" draggable={false} className={cn("object-contain", className)} />
    ) : keepsSavedIcon && editing !== null ? (
      <LinkIconImage
        environmentId={environmentId}
        file={editing.file}
        className={className}
        fallback={fallback}
      />
    ) : (
      fallback
    );

  const sampleLink = previewLink(pattern);
  const sample = (tone: "light" | "dark") => (
    <div
      className={cn(
        "min-w-0 truncate rounded-lg border px-2.5 py-2 text-sm",
        tone === "light"
          ? "border-black/10 bg-white text-black"
          : "border-white/10 bg-black text-white",
      )}
    >
      <T>See</T>
      <span className="ms-[0.25em] me-[0.2em]">
        {iconPreview(
          "inline-block size-[14px] rounded-sm [vertical-align:-0.125em]",
          <span className="inline-block size-[14px]" />,
        )}
      </span>
      <span className="text-info underline underline-offset-2">{sampleLink}</span>
    </div>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
        else onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-lg" onPaste={onPaste}>
        <DialogHeader>
          <DialogTitle>
            {editing === null ? <T>Add link icon</T> : <T>Edit link icon</T>}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor={patternId}>
                <T>Site or page</T>
              </Label>
              <Input
                id={patternId}
                font="mono"
                placeholder="example.com/docs"
                spellCheck={false}
                autoComplete="off"
                value={pattern}
                autoFocus
                onChange={(event) => setPattern(event.target.value)}
                onPaste={(event) => {
                  const text = event.clipboardData.getData("text/plain").trim();
                  const pasted = SCHEME_PATTERN.test(text) ? parseLinkIconPattern(text) : null;
                  if (pasted === null) return;
                  // A whole link keeps only its host and path.
                  event.preventDefault();
                  setPattern(pasted.canonical);
                }}
              />
              <p className="text-xs text-muted-foreground">
                {pattern.trim() !== "" && parsed === null ? (
                  <span className="text-destructive-foreground">
                    <T>Enter a host such as example.com, with an optional path.</T>
                  </span>
                ) : duplicate ? (
                  <span className="text-warning-foreground">
                    <T>A rule for this already exists. Saving replaces its icon.</T>
                  </span>
                ) : (
                  <T>
                    A host, <span className="font-mono text-warning">*.</span>host for its
                    subdomains, and an optional path. You can paste a whole link.
                  </T>
                )}
              </p>
            </div>
            <div className="grid gap-1.5">
              <Label>
                <T>Icon</T>
              </Label>
              <div
                className={cn(
                  "flex items-center gap-3.5 rounded-xl border-2 border-dashed p-3.5 transition-colors",
                  dragging ? "border-primary bg-primary/4" : "border-input",
                )}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
              >
                <div className="grid size-14 shrink-0 place-items-center rounded-xl border bg-muted">
                  {iconPreview(
                    "size-8",
                    <ImageIcon className="size-6 text-muted-foreground" aria-hidden />,
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm">
                    <T>
                      Drop an image, paste it with <Kbd>⌘V</Kbd>, or
                    </T>
                  </p>
                  <div className="mt-1.5 flex gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={saving}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <T>Choose file…</T>
                    </Button>
                    {hasIcon ? (
                      <Button
                        type="button"
                        variant="ghost-muted"
                        size="xs"
                        disabled={saving}
                        onClick={() => {
                          replaceImage(null);
                          setKeepsSavedIcon(false);
                        }}
                      >
                        <T>Remove</T>
                      </Button>
                    ) : null}
                  </div>
                  <p
                    className={cn(
                      "mt-1.5 text-xs",
                      problem === null ? "text-muted-foreground" : "text-destructive-foreground",
                    )}
                  >
                    {problem === "size" ? (
                      <T>This image is larger than 256 KB.</T>
                    ) : problem === "type" ? (
                      <T>This file is not a PNG, SVG, ICO, WebP or GIF image.</T>
                    ) : problem === "unreadable" ? (
                      <T>This image is damaged and can't be shown.</T>
                    ) : (
                      <T>
                        PNG, SVG, ICO, WebP or GIF, up to 256 KB. In a browser, right-click a site's
                        icon and choose “Copy image”.
                      </T>
                    )}
                  </p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={LINK_ICON_FILE_ACCEPT}
                    className="hidden"
                    aria-label={gt`Choose an icon file`}
                    onChange={(event) => {
                      void choose(event.target.files?.[0] ?? null);
                      event.target.value = "";
                    }}
                  />
                </div>
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label>
                <T>Preview</T>
              </Label>
              <div className="grid grid-cols-2 gap-2">
                {sample("light")}
                {sample("dark")}
              </div>
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {editing === null ? <T>Add</T> : <T>Save</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
