import type { EnvironmentId, LinkIcon } from "@t3tools/contracts";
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
import type { LinkIconSetIcon, LinkIconSetSkip } from "./linkIconSet";
import { PatternText } from "./LinkIconPatternText";
import {
  linkIconImportCount,
  linkIconImportPlans,
  type LinkIconImportStatus,
} from "./LinkIconsSettings.logic";

// Atelier fork: what importing a set of link icons will do, before anything is saved.

export interface LinkIconImportItem extends LinkIconSetIcon {
  /** An object URL of the image, for icons that pass every check. */
  readonly url: string | null;
}

export interface LinkIconImportSource {
  readonly name: string;
  readonly folder: boolean;
  readonly items: ReadonlyArray<LinkIconImportItem>;
}

function MiniIcon({
  environmentId,
  icon,
  faded = false,
}: {
  environmentId: EnvironmentId | null;
  icon: LinkIcon;
  faded?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-grid size-4 shrink-0 place-items-center rounded-sm border bg-muted align-middle",
        faded && "opacity-55",
      )}
    >
      <LinkIconImage
        environmentId={environmentId}
        file={icon.file}
        className="size-3"
        fallback={<GlobeIcon className="size-3 text-muted-foreground" />}
      />
    </span>
  );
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
      return <T>No site or page in it is valid</T>;
    case "too-many-patterns":
      return <T>More than 100 sites and pages</T>;
    case "file-missing":
      return file === "" ? (
        <T>The icon names no file</T>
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
      return <T>Every site or page is in an earlier icon</T>;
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
  /** Where the images of existing icons are read from. */
  environmentId: EnvironmentId | null;
  existing: ReadonlyArray<LinkIcon>;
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
  const { plans, emptied } = linkIconImportPlans(source.items, existing, replaceExisting);
  const rows = source.items.map((item, index) => ({ item, plan: plans[index]! }));
  const count = (status: LinkIconImportStatus) =>
    rows.filter((row) => row.plan.status === status).length;
  const added = count("new");
  const replaced = count("replaces");
  const kept = count("keeps");
  const skipped = count("skipped");
  const toImport = linkIconImportCount(
    rows.map((row) => row.plan.status),
    comparedWith !== null,
  );
  const conflicts = rows.some((row) =>
    row.plan.sites.some((site) => site.status === "stays" || site.status === "moves"),
  );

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
                      replace their own icons the same way.
                    </T>
                  </p>
                ) : null}
                {conflicts || comparedWith !== null ? (
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="text-xs font-medium">
                      <T>Sites and pages that already have an icon</T>
                    </span>
                    <ToggleGroup
                      aria-label={gt`Sites and pages that already have an icon`}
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
                  {rows.map(({ item, plan }, index) => {
                    const { status } = plan;
                    return (
                      // oxlint-disable-next-line react/no-array-index-key -- A set may repeat an icon; its order is fixed.
                      <div key={index} className="flex items-start gap-2.5 px-3 py-2">
                        {status === "skipped" || item.url === null ? (
                          <div className="grid size-7 shrink-0 place-items-center rounded-md border border-dashed text-muted-foreground">
                            <TriangleAlertIcon className="size-3.5" aria-hidden />
                          </div>
                        ) : (
                          <Tile url={item.url} faded={status === "keeps"} />
                        )}
                        <div className="grid min-w-0 flex-1 gap-0.5 pt-1">
                          {item.patterns.length === 0 ? (
                            <span className="font-mono text-sm text-muted-foreground">
                              {item.file}
                            </span>
                          ) : null}
                          {item.patterns.map((entry, at) => {
                            const site = plan.sites[at]!;
                            const dim =
                              status !== "skipped" &&
                              (site.status === "stays" || site.status === "skipped");
                            return (
                              <div
                                // oxlint-disable-next-line react/no-array-index-key -- A set may repeat a site; its order is fixed.
                                key={at}
                                className="flex min-w-0 flex-wrap items-baseline gap-x-2"
                              >
                                <span className={cn(dim && "line-through opacity-50")}>
                                  {entry.pattern === null ? (
                                    <span className="font-mono text-sm break-all text-muted-foreground">
                                      {entry.match === "" ? '""' : entry.match}
                                    </span>
                                  ) : (
                                    <PatternText pattern={entry.pattern} />
                                  )}
                                </span>
                                {status === "skipped" ? null : entry.skip === "invalid-pattern" ? (
                                  <span className="text-xs text-destructive-foreground">
                                    <T>Not a site or a page</T>
                                  </span>
                                ) : entry.skip === "duplicate" ? (
                                  <span className="text-xs text-destructive-foreground">
                                    <T>Same as in an earlier icon</T>
                                  </span>
                                ) : site.status === "stays" && site.owner !== null ? (
                                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                                    <T>
                                      stays with yours{" "}
                                      <Var>
                                        <MiniIcon environmentId={environmentId} icon={site.owner} />
                                      </Var>
                                    </T>
                                  </span>
                                ) : site.status === "moves" && site.owner !== null ? (
                                  <span className="inline-flex items-center gap-1 text-xs text-warning-foreground">
                                    {emptied.has(site.owner) ? (
                                      <T>
                                        moves from{" "}
                                        <Var>
                                          <MiniIcon
                                            environmentId={environmentId}
                                            icon={site.owner}
                                            faded
                                          />
                                        </Var>{" "}
                                        · that icon has no other site and is deleted
                                      </T>
                                    ) : (
                                      <T>
                                        moves from{" "}
                                        <Var>
                                          <MiniIcon
                                            environmentId={environmentId}
                                            icon={site.owner}
                                            faded
                                          />
                                        </Var>
                                      </T>
                                    )}
                                  </span>
                                ) : null}
                              </div>
                            );
                          })}
                          {item.skip !== null ? (
                            <p className="text-xs text-destructive-foreground">
                              <SkipReason skip={item.skip} file={item.file} />
                            </p>
                          ) : null}
                        </div>
                        {status === "new" ? (
                          <Badge variant="success" className="mt-1">
                            <T>new</T>
                          </Badge>
                        ) : status === "replaces" ? (
                          <Badge variant="warning" className="mt-1">
                            <T>replaces</T>
                          </Badge>
                        ) : status === "keeps" ? (
                          <Badge variant="secondary" className="mt-1">
                            <T>keeps yours</T>
                          </Badge>
                        ) : (
                          <Badge variant="error" className="mt-1">
                            <T>skipped</T>
                          </Badge>
                        )}
                      </div>
                    );
                  })}
                </div>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Import only adds icons. With Replace existing, a site or page moves to the
                    imported icon; an icon left without sites is deleted.
                  </T>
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
