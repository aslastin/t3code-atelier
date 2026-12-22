import type { EnvironmentId, LinkIconRule } from "@t3tools/contracts";
import { parseLinkIconPattern } from "@t3tools/shared/linkIcons";
import { GlobeIcon, TriangleAlertIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { LinkIconImage } from "../linkIcons/LinkIconImage";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import type { LinkIconSetRule, LinkIconSetSkip } from "./linkIconSet";
import { PatternCoverage, PatternText } from "./LinkIconPatternText";
import {
  linkIconImportCount,
  type LinkIconImportStatus,
  linkIconImportStatus,
} from "./LinkIconsSettings.logic";

// Atelier fork: what importing a set of link icons will do, before anything is saved.

export interface LinkIconImportItem extends LinkIconSetRule {
  /** An object URL of the image, for rules that pass every check. */
  readonly url: string | null;
}

export interface LinkIconImportSource {
  readonly name: string;
  readonly folder: boolean;
  readonly items: ReadonlyArray<LinkIconImportItem>;
}

function Tile({ url, faded = false }: { url: string; faded?: boolean }) {
  return (
    <div
      className={cn(
        "grid size-7 shrink-0 place-items-center rounded-md border bg-muted",
        faded && "opacity-55",
      )}
    >
      <img src={url} alt="" draggable={false} className="size-4 object-contain" />
    </div>
  );
}

function SkipReason({ skip, file }: { skip: LinkIconSetSkip; file: string }) {
  switch (skip) {
    case "image-too-large":
      return <T>Image is larger than 256 KB</T>;
    case "image-type":
      return <T>Not a valid image</T>;
    case "invalid-pattern":
      return <T>Not a site or a page</T>;
    case "file-missing":
      return file === "" ? (
        <T>The rule names no file</T>
      ) : (
        <T>
          File <Var>{file}</Var> is not in the set
        </T>
      );
    case "file-outside":
      return (
        <T>
          File <Var>{file}</Var> is outside the set
        </T>
      );
    case "duplicate":
      return <T>Same site as an earlier rule</T>;
  }
}

export function LinkIconImportDialog({
  source,
  environmentId,
  existing,
  destination,
  comparedWith,
  onOpenChange,
  onImport,
}: {
  source: LinkIconImportSource;
  /** Where the icons of existing rules are read from. */
  environmentId: EnvironmentId | null;
  existing: ReadonlyArray<LinkIconRule>;
  /** The environment the import saves to, or every connected one. */
  destination: string;
  /** With several destinations, the environment the statuses compare with. */
  comparedWith: string | null;
  onOpenChange: (open: boolean) => void;
  onImport: (replaceExisting: boolean) => Promise<boolean>;
}) {
  const gt = useGT();
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [importing, setImporting] = useState(false);
  const existingByPattern = new Map(
    existing.flatMap((rule) => {
      const pattern = parseLinkIconPattern(rule.pattern)?.canonical;
      return pattern === undefined ? [] : [[pattern, rule] as const];
    }),
  );
  const existingPatterns = new Set(existingByPattern.keys());
  const rows = source.items.map((item) => ({
    item,
    status: linkIconImportStatus(item, existingPatterns, replaceExisting),
  }));
  const count = (status: LinkIconImportStatus) =>
    rows.filter((row) => row.status === status).length;
  const added = count("new");
  const replaced = count("replaces");
  const kept = count("keeps");
  const skipped = count("skipped");
  const toImport = linkIconImportCount(
    rows.map((row) => row.status),
    comparedWith !== null,
  );
  const conflicts = rows.some((row) => row.status === "keeps" || row.status === "replaces");

  const submit = async () => {
    if (toImport === 0 || importing) return;
    setImporting(true);
    const done = await onImport(replaceExisting);
    setImporting(false);
    if (done) onOpenChange(false);
  };

  return (
    <Dialog open onOpenChange={(open) => !importing && onOpenChange(open)}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Import link icons</T>
          </DialogTitle>
          <DialogDescription>
            {source.folder ? (
              <T>
                From the folder <Var>{source.name}</Var> to <Var>{destination}</Var>
              </T>
            ) : (
              <T>
                From <Var>{source.name}</Var> to <Var>{destination}</Var>
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            {source.items.length === 0 ? (
              <div className="rounded-xl border border-dashed px-4 py-6 text-center">
                <p className="text-sm font-medium">
                  {source.folder ? (
                    <T>No link icons in this folder</T>
                  ) : (
                    <T>No link icons in this archive</T>
                  )}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  <T>
                    Add a <span className="font-mono">manifest.json</span>, or images named after a
                    site, such as <span className="font-mono">github.com.png</span>.
                  </T>
                </p>
              </div>
            ) : (
              <>
                {comparedWith !== null ? (
                  <p className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
                    <T>
                      Statuses compare with <Var>{comparedWith}</Var>. Other environments keep or
                      replace their own rules the same way.
                    </T>
                  </p>
                ) : null}
                {conflicts || comparedWith !== null ? (
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="text-xs font-medium">
                      <T>Rules that already exist</T>
                    </span>
                    <ToggleGroup
                      aria-label={gt`Rules that already exist`}
                      variant="segmented"
                      value={[replaceExisting ? "replace" : "keep"]}
                      disabled={importing}
                      onValueChange={(next) => {
                        if (next[0] === "keep" || next[0] === "replace") {
                          setReplaceExisting(next[0] === "replace");
                        }
                      }}
                    >
                      <Toggle value="keep">
                        <T>Keep existing</T>
                      </Toggle>
                      <Toggle value="replace">
                        <T>Replace existing</T>
                      </Toggle>
                    </ToggleGroup>
                  </div>
                ) : null}
                <div className="divide-y rounded-xl border">
                  {rows.map(({ item, status }, index) => {
                    const current =
                      item.pattern === null ? undefined : existingByPattern.get(item.pattern);
                    return (
                      // oxlint-disable-next-line react/no-array-index-key -- A set may repeat a match; its order is fixed.
                      <div key={index} className="flex items-center gap-2.5 px-3 py-2">
                        {status === "skipped" || item.url === null ? (
                          <div className="grid size-7 shrink-0 place-items-center rounded-md border border-dashed text-muted-foreground">
                            <TriangleAlertIcon className="size-3.5" aria-hidden />
                          </div>
                        ) : current !== undefined ? (
                          <span className="flex shrink-0 items-center gap-1">
                            <div
                              className={cn(
                                "grid size-7 shrink-0 place-items-center rounded-md border bg-muted",
                                status === "replaces" && "opacity-55",
                              )}
                            >
                              <LinkIconImage
                                environmentId={environmentId}
                                file={current.file}
                                className="size-4"
                                fallback={<GlobeIcon className="size-4 text-muted-foreground" />}
                              />
                            </div>
                            <span className="text-2xs text-muted-foreground" aria-hidden>
                              {status === "replaces" ? "→" : "·"}
                            </span>
                            <Tile url={item.url} faded={status === "keeps"} />
                          </span>
                        ) : (
                          <Tile url={item.url} />
                        )}
                        <div className={cn("min-w-0 flex-1", status === "skipped" && "opacity-80")}>
                          {item.pattern === null ? (
                            <span className="font-mono text-sm break-all text-muted-foreground">
                              {item.match === "" ? item.file : item.match}
                            </span>
                          ) : (
                            <PatternText pattern={item.pattern} />
                          )}
                          <p
                            className={cn(
                              "text-xs",
                              status === "skipped"
                                ? "text-destructive-foreground"
                                : "text-muted-foreground",
                            )}
                          >
                            {item.skip !== null ? (
                              <SkipReason skip={item.skip} file={item.file} />
                            ) : status === "keeps" ? (
                              <T>Already exists, yours stays</T>
                            ) : item.pattern !== null ? (
                              <PatternCoverage pattern={item.pattern} />
                            ) : null}
                          </p>
                        </div>
                        {status === "new" ? (
                          <Badge variant="success">
                            <T>new</T>
                          </Badge>
                        ) : status === "replaces" ? (
                          <Badge variant="warning">
                            <T>replaces</T>
                          </Badge>
                        ) : status === "keeps" ? (
                          <Badge variant="secondary">
                            <T>keeps yours</T>
                          </Badge>
                        ) : (
                          <Badge variant="error">
                            <T>skipped</T>
                          </Badge>
                        )}
                      </div>
                    );
                  })}
                </div>
                <p className="text-xs text-muted-foreground">
                  <T>Import only adds rules. Rules that are not in the set stay as they are.</T>
                </p>
              </>
            )}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare" className="sm:items-center">
          <p className="text-xs text-muted-foreground sm:me-auto">
            {[
              added > 0 ? gt`${{ count: added }} new` : null,
              replaced > 0 ? gt`${{ count: replaced }} replace` : null,
              kept > 0 ? gt`${{ count: kept }} kept` : null,
              skipped > 0 ? gt`${{ count: skipped }} skipped` : null,
              toImport === 0 && kept + skipped > 0 ? gt`nothing to import` : null,
            ]
              .filter((part) => part !== null)
              .join(" · ") || gt`Nothing to import`}
          </p>
          <Button variant="outline" disabled={importing} onClick={() => onOpenChange(false)}>
            <T>Cancel</T>
          </Button>
          <Button disabled={toImport === 0 || importing} onClick={() => void submit()}>
            {toImport === 0 ? (
              <T>Import</T>
            ) : (
              <T>
                Import <Var>{toImport}</Var>
              </T>
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
