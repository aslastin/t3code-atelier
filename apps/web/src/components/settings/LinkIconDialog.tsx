import type { EnvironmentId, LinkIcon, LinkIconSaveInput } from "@t3tools/contracts";
import { parseLinkIconPattern } from "@t3tools/shared/linkIcons";
import { GlobeIcon, ImageIcon, PlusIcon, XIcon } from "lucide-react";
import { part, plural, T, useGT, Var } from "gt-react";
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PatternCoverage, PatternText } from "./LinkIconPatternText";
import {
  checkLinkIconSites,
  imageDecodes,
  LINK_ICON_FILE_ACCEPT,
  type LinkIconSiteCheck,
  linkIconFileProblem,
  splitPastedSites,
} from "./LinkIconsSettings.logic";

// Atelier fork: add or edit one link icon and its sites and pages.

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

/** A link the preview shows: a page under the pattern, a subdomain for `*.`, `a` for `*`. */
function previewLink(pattern: string | undefined): string {
  const parsed = pattern === undefined ? null : parseLinkIconPattern(pattern);
  if (parsed === null) return "example.com/page";
  const path = parsed.segments.map((segment) => `/${segment === "*" ? "a" : segment}`).join("");
  return `${parsed.wildcard ? `docs.${parsed.host}` : parsed.host}${path}`;
}

/** A pasted whole link keeps only its host and path; anything else stays as typed. */
function pastedSite(text: string): string {
  return SCHEME_PATTERN.test(text) ? (parseLinkIconPattern(text)?.canonical ?? text) : text;
}

interface SiteRow {
  readonly id: number;
  readonly value: string;
}

export function LinkIconDialog({
  open,
  onOpenChange,
  environmentId,
  editing,
  icons,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the images of the icon being edited and of other icons are read from. */
  environmentId: EnvironmentId | null;
  /** The icon being edited, or null to add one. */
  editing: LinkIcon | null;
  icons: ReadonlyArray<LinkIcon>;
  onSave: (input: LinkIconSaveInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const formId = useId();
  const sitesId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const initialSites = editing?.patterns ?? [""];
  const nextRowId = useRef(initialSites.length);
  const makeRow = (value: string): SiteRow => ({ id: nextRowId.current++, value });
  const [rows, setRows] = useState<ReadonlyArray<SiteRow>>(() =>
    initialSites.map((value, id) => ({ id, value })),
  );
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const [image, setImage] = useState<ChosenImage | null>(null);
  const [keepsSavedIcon, setKeepsSavedIcon] = useState(editing !== null);
  const [problem, setProblem] = useState<"type" | "size" | "unreadable" | null>(null);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);

  const checks = checkLinkIconSites(
    rows.map((row) => row.value),
    icons,
    editing,
  );
  const patterns = checks.flatMap((check) => (check.kind === "ok" ? [check.pattern] : []));
  const problems = checks.filter((check) => check.kind !== "ok" && check.kind !== "empty").length;
  const hasIcon = image !== null || keepsSavedIcon;
  const canSave = patterns.length > 0 && problems === 0 && hasIcon && !saving;

  const setRow = (id: number, value: string) =>
    setRows((current) => current.map((row) => (row.id === id ? { ...row, value } : row)));
  const addRow = () => {
    const row = makeRow("");
    setRows((current) => [...current, row]);
    setFocusRow(row.id);
  };
  const removeRow = (id: number) =>
    setRows((current) => (current.length > 1 ? current.filter((row) => row.id !== id) : current));
  const pasteRows = (id: number, parts: ReadonlyArray<string>) => {
    const added = parts.slice(1).map((part) => makeRow(pastedSite(part)));
    setRows((current) =>
      current.flatMap((row) =>
        row.id === id ? [{ ...row, value: pastedSite(parts[0]!) }, ...added] : [row],
      ),
    );
    if (added.length > 0) setFocusRow(added.at(-1)!.id);
  };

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
    [shownImageUrl],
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
    const readable = await imageDecodes(url);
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
      patterns,
      ...(editing === null ? {} : { editing: editing.patterns }),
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

  const sampleLink = previewLink(patterns[0]);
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
              <Label id={sitesId}>
                <T>Sites and pages</T>
              </Label>
              <div className="grid gap-1.5" role="group" aria-labelledby={sitesId}>
                {rows.map((row, index) => {
                  const check = checks[index]!;
                  const bad = check.kind !== "ok" && check.kind !== "empty";
                  const only = rows.length === 1;
                  const removeButton = (
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost-muted"
                      disabled={only || saving}
                      aria-label={gt`Remove ${{ site: row.value.trim() || gt`this line` }}`}
                      onClick={() => removeRow(row.id)}
                    >
                      <XIcon />
                    </Button>
                  );
                  return (
                    <div key={row.id} className="grid grid-cols-[1fr_auto] items-start gap-x-1">
                      <Input
                        font="mono"
                        size="sm"
                        placeholder="example.com/docs"
                        spellCheck={false}
                        autoComplete="off"
                        aria-label={gt`Site or page ${{ number: index + 1 }}`}
                        aria-invalid={bad || undefined}
                        value={row.value}
                        autoFocus={focusRow === null ? index === 0 : focusRow === row.id}
                        onChange={(event) => setRow(row.id, event.target.value)}
                        onPaste={(event) => {
                          const text = event.clipboardData.getData("text/plain").trim();
                          const parts = splitPastedSites(text);
                          // Several sites fill several lines; a whole link keeps its host and path.
                          if (parts.length < 2 && !SCHEME_PATTERN.test(text)) return;
                          if (parts.length === 0) return;
                          event.preventDefault();
                          pasteRows(row.id, parts);
                        }}
                      />
                      {only ? (
                        <SharedTooltipTrigger
                          render={<span className="inline-flex" tabIndex={0} />}
                          label={
                            editing === null ? (
                              <T>An icon needs at least one site or page.</T>
                            ) : (
                              <T>
                                An icon needs at least one site or page. To remove the icon, use{" "}
                                <b>Delete</b> in the list.
                              </T>
                            )
                          }
                        >
                          {removeButton}
                        </SharedTooltipTrigger>
                      ) : (
                        removeButton
                      )}
                      <SiteCheckText
                        check={check}
                        value={row.value}
                        environmentId={environmentId}
                      />
                    </div>
                  );
                })}
              </div>
              <div>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  disabled={saving}
                  onClick={addRow}
                >
                  <PlusIcon />
                  <T>Add site or page</T>
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  A host, <span className="font-mono text-warning">*.</span>host for its subdomains,
                  and an optional path. In a path, <span className="font-mono text-warning">*</span>{" "}
                  stands for one part:{" "}
                  <Var>{<PatternText pattern="github.com/*/issues" className="text-xs" />}</Var>.
                  You can paste whole links.
                </T>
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
                    ) : editing !== null && patterns.length > 1 ? (
                      gt`${plural(
                        { count: patterns.length },
                        {
                          one: part`A new image changes the icon for its ${{ count: patterns.length }} site or page.`,
                          other: part`A new image changes the icon for all ${{ count: patterns.length }} sites and pages.`,
                        },
                      )}`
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
        <DialogFooter variant="bare" className="sm:items-center">
          {problems > 0 ? (
            <p className="text-xs text-destructive-foreground sm:me-auto">
              {editing === null
                ? gt`${plural(
                    { count: problems },
                    {
                      one: part`Fix ${{ count: problems }} site or page to add the icon.`,
                      other: part`Fix ${{ count: problems }} sites or pages to add the icon.`,
                    },
                  )}`
                : gt`${plural(
                    { count: problems },
                    {
                      one: part`Fix ${{ count: problems }} site or page to save the icon.`,
                      other: part`Fix ${{ count: problems }} sites or pages to save the icon.`,
                    },
                  )}`}
            </p>
          ) : null}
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

function SiteCheckText({
  check,
  value,
  environmentId,
}: {
  check: LinkIconSiteCheck;
  value: string;
  environmentId: EnvironmentId | null;
}) {
  if (check.kind === "empty") return null;
  if (check.kind === "ok") {
    return (
      <p className="col-start-1 ps-0.5 text-xs text-muted-foreground">
        <PatternCoverage pattern={check.pattern} />
      </p>
    );
  }
  return (
    <p className="col-start-1 ps-0.5 text-xs text-destructive-foreground">
      {check.kind === "repeated" ? (
        <T>This site or page is already in the list.</T>
      ) : check.kind === "taken" ? (
        <T>
          Already in another icon:{" "}
          <Var>
            <span className="inline-flex items-center gap-1 align-middle">
              <span className="grid size-4 place-items-center rounded-sm border bg-muted">
                <LinkIconImage
                  environmentId={environmentId}
                  file={check.icon.file}
                  className="size-3"
                  fallback={<GlobeIcon className="size-3 text-muted-foreground" />}
                />
              </span>
              <PatternText pattern={check.icon.patterns[0] ?? value} className="text-xs" />
            </span>
          </Var>
          . Remove it there first.
        </T>
      ) : check.problem === "star-in-path" ? (
        <T>* must be a whole part of the path, as in example.com/*/b.</T>
      ) : check.problem === "star-in-host" ? (
        <T>In a host, * works only at the start: *.example.com.</T>
      ) : (
        <T>Enter a host such as example.com, with an optional path.</T>
      )}
    </p>
  );
}
