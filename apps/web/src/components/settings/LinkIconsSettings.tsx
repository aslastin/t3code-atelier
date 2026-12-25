import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  LINK_ICON_EXTENSION_MIME_TYPES,
  type LinkIcon,
  type LinkIconSaveInput,
} from "@t3tools/contracts";
import { compileLinkIcons, linkIconExtension } from "@t3tools/shared/linkIcons";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import {
  ArchiveIcon,
  DownloadIcon,
  FolderIcon,
  GlobeIcon,
  PlusIcon,
  UploadIcon,
} from "lucide-react";
import { T, part, plural, useGT, Var } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { m } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { linkIconEnvironment } from "../../state/linkIcons";
import { LinkIconImage } from "../linkIcons/LinkIconImage";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { LinkIconDialog } from "./LinkIconDialog";
import { PatternText } from "./LinkIconPatternText";
import {
  type LinkIconImportItem,
  LinkIconImportDialog,
  type LinkIconImportSource,
} from "./LinkIconImportDialog";
import {
  isLinkIconSetError,
  type LinkIconSetErrorCode,
  readLinkIconFolder,
  readLinkIconSet,
  readLinkIconZip,
  writeLinkIconSet,
  type LinkIconSetEntry,
} from "./linkIconSet";
import {
  imageDecodes,
  linkIconImportBatches,
  linkIconOwners,
  probeLinkIcon,
} from "./LinkIconsSettings.logic";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { usePrimaryEnvironmentId, useEnvironments } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { isConnectedWithConfig } from "./scopedSettings";
import { SettingsInertControl, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

// Atelier fork: Settings → Appearance → Link icons.

type LinkIconCommand =
  | { readonly kind: "save"; readonly input: LinkIconSaveInput }
  | { readonly kind: "remove"; readonly patterns: ReadonlyArray<string> };

function linkIconError(
  error: unknown,
): { readonly reason: string; readonly pattern: string; readonly takenBy: string } | null {
  if (
    typeof error !== "object" ||
    error === null ||
    !("_tag" in error) ||
    error._tag !== "LinkIconError" ||
    !("reason" in error) ||
    typeof error.reason !== "string"
  ) {
    return null;
  }
  const text = (key: string) =>
    key in error && typeof (error as Record<string, unknown>)[key] === "string"
      ? ((error as Record<string, unknown>)[key] as string)
      : "";
  return { reason: error.reason, pattern: text("pattern"), takenBy: text("takenBy") };
}

const ALL_ENVIRONMENTS = "all";

function downloadFile(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  // Delay revocation so browsers can open the download stream.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** Object URLs for the images a set's preview shows; a damaged image is skipped. */
async function previewItems(
  icons: Awaited<ReturnType<typeof readLinkIconSet>>["icons"],
): Promise<ReadonlyArray<LinkIconImportItem>> {
  return Promise.all(
    icons.map(async (icon): Promise<LinkIconImportItem> => {
      if (icon.bytes === null) return { ...icon, url: null };
      const type = LINK_ICON_EXTENSION_MIME_TYPES[linkIconExtension(icon.bytes) ?? "png"];
      const url = URL.createObjectURL(new Blob([icon.bytes.slice()], { type }));
      if (await imageDecodes(url)) return { ...icon, url };
      URL.revokeObjectURL(url);
      return { ...icon, bytes: null, skip: "image-type", url: null };
    }),
  );
}

export function LinkIconsSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // Appearance shows no settings scope, so this section picks its environment itself.
  const connected = environments.filter(isConnectedWithConfig);
  const [choice, setChoice] = useState<EnvironmentId | typeof ALL_ENVIRONMENTS | null>(null);
  const shown =
    connected.find((environment) => environment.environmentId === choice) ??
    connected.find((environment) => environment.environmentId === primaryEnvironmentId) ??
    connected[0] ??
    null;
  const allEnvironments = choice === ALL_ENVIRONMENTS && connected.length > 1;
  const targets = allEnvironments ? connected : shown === null ? [] : [shown];
  const targetIds = targets.map((entry) => entry.environmentId);
  const writableIds = useEnvironmentsWithScope(targets, AuthSettingsWriteScope);
  const writable =
    targets.length > 0 && targets.every((entry) => writableIds.has(entry.environmentId));
  const lockReason =
    targets.length === 0
      ? gt`Connect an environment to change link icons.`
      : writable
        ? null
        : gt`This connection lacks permission to change settings on ${{
            environments: targets
              .filter((entry) => !writableIds.has(entry.environmentId))
              .map((entry) => entry.label)
              .join(", "),
          }}.`;
  const environmentId = shown?.environmentId ?? null;
  const icons = shown?.serverConfig?.settings?.linkIcons ?? [];
  const [probe, setProbe] = useState("");
  const probeResult = probeLinkIcon(probe, compileLinkIcons(icons));
  const matched = probeResult.kind === "match" ? probeResult : null;
  const [dialog, setDialog] = useState<{
    readonly editing: LinkIcon | null;
    readonly key: number;
    /** Pinned when the dialog opens, so a disconnect cannot send its save elsewhere. */
    readonly environmentId: EnvironmentId | null;
    readonly targetIds: ReadonlyArray<EnvironmentId>;
  } | null>(null);
  const [dialogCount, setDialogCount] = useState(0);
  const openDialog = (editing: LinkIcon | null) => {
    setDialog({
      editing,
      key: dialogCount,
      environmentId,
      targetIds,
    });
    setDialogCount(dialogCount + 1);
  };
  const dialogIcons =
    connected.find((entry) => entry.environmentId === dialog?.environmentId)?.serverConfig?.settings
      ?.linkIcons ?? [];
  const [busyFile, setBusyFile] = useState<string | null>(null);

  const failureMessage = (
    result: Exclude<AtomCommandResult<unknown, unknown>, { readonly _tag: "Success" }>,
  ) => {
    const error = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
    const details = linkIconError(error);
    const reason = details?.reason ?? null;
    return error === null
      ? gt`The request was interrupted.`
      : reason === "image-required"
        ? gt`This environment has no such icon. Choose an image.`
        : reason === "image-type"
          ? gt`The icon must be a PNG, SVG, ICO, WebP or GIF image.`
          : reason === "image-too-large"
            ? gt`The icon must be 256 KB or smaller.`
            : reason === "invalid-pattern"
              ? gt`${{ site: details?.pattern ?? "" }} is not a site or a page.`
              : reason === "duplicate-pattern"
                ? gt`${{ site: details?.pattern ?? "" }} is listed twice.`
                : reason === "pattern-taken"
                  ? gt`${{ site: details?.pattern ?? "" }} already belongs to the icon for ${{ icon: details?.takenBy ?? "" }}.`
                  : (thrownErrorMessage(error, m) ?? gt`The request failed.`);
  };

  /** Runs on every environment the section targets; true only when all of them took it. */
  const run = async (
    command: LinkIconCommand,
    targetIds: ReadonlyArray<EnvironmentId>,
  ): Promise<boolean> => {
    const environmentTargets = connected.filter((entry) => targetIds.includes(entry.environmentId));
    const failures: string[] = [];
    let saved = 0;
    if (targetIds.length === 0) {
      failures.push(gt`No environment is connected.`);
    } else if (environmentTargets.length < targetIds.length) {
      failures.push(gt`An environment disconnected. Nothing was saved there.`);
    }
    await Promise.all(
      environmentTargets.map(async ({ environmentId: id, label }) => {
        const result =
          command.kind === "save"
            ? await runAtomCommand(
                appAtomRegistry,
                linkIconEnvironment.save,
                { environmentId: id, input: command.input },
                { reportFailure: false },
              )
            : await runAtomCommand(
                appAtomRegistry,
                linkIconEnvironment.remove,
                { environmentId: id, input: { patterns: command.patterns } },
                { reportFailure: false },
              );
        if (result._tag === "Success") {
          saved += 1;
          return;
        }
        const message = failureMessage(result);
        failures.push(environmentTargets.length > 1 ? `${label}: ${message}` : message);
      }),
    );
    if (failures.length > 0) {
      toastManager.add({
        type: "error",
        title:
          saved > 0
            ? gt`Link icon saved on some environments`
            : command.kind === "save"
              ? gt`Link icon not saved`
              : gt`Link icon not deleted`,
        description: failures.join("\n"),
      });
    }
    return failures.length === 0;
  };

  const zipInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState<{
    readonly source: LinkIconImportSource;
    readonly key: number;
    /** Pinned when the set opens, as for the rule dialog. */
    readonly environmentId: EnvironmentId | null;
    readonly targetIds: ReadonlyArray<EnvironmentId>;
  } | null>(null);
  const previewUrls = useRef<ReadonlyArray<string>>([]);
  const freePreviewUrls = () => {
    for (const url of previewUrls.current) URL.revokeObjectURL(url);
    previewUrls.current = [];
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Frees the import preview's object URLs when Settings unmounts with the dialog open.
  useEffect(
    () => () => {
      for (const url of previewUrls.current) URL.revokeObjectURL(url);
    },
    [previewUrls],
  );

  const setErrorText = (code: LinkIconSetErrorCode) => {
    switch (code) {
      case "too-many-entries":
        return gt`The set has more than 1,000 files.`;
      case "too-large":
        return gt`The set is larger than 64 MB, or its archive expands too much.`;
      case "encrypted":
        return gt`The archive is encrypted.`;
      case "manifest-outside":
        return gt`The archive has a manifest.json whose path leaves the archive.`;
      case "same-path":
        return gt`Two files in the set have the same path, so it is unclear which one to use.`;
      case "manifest-invalid":
        return gt`manifest.json is not a link icon manifest: it needs "version": 1 and a list of rules.`;
      case "unreadable":
        return gt`This is not a readable ZIP archive.`;
    }
  };

  const openSet = async (
    name: string,
    folder: boolean,
    read: () => Promise<Map<string, LinkIconSetEntry>>,
  ) => {
    setReading(true);
    const opened = await read()
      .then(readLinkIconSet)
      .then((set) => previewItems(set.icons))
      .then(
        (items) => ({ items, cause: null }),
        (cause: unknown) => ({ items: null, cause }),
      );
    setReading(false);
    if (opened.items === null) {
      toastManager.add({
        type: "error",
        title: gt`Can't import ${{ name }}`,
        description: isLinkIconSetError(opened.cause)
          ? setErrorText(opened.cause.code)
          : gt`The files could not be read.`,
      });
      return;
    }
    const items = opened.items;
    freePreviewUrls();
    previewUrls.current = items.flatMap((item) => (item.url === null ? [] : [item.url]));
    setImporting({ source: { name, folder, items }, key: dialogCount, environmentId, targetIds });
    setDialogCount(dialogCount + 1);
  };

  /** Imports into every environment pinned when the set opened; true only when all took it. */
  const importSet = async (
    items: ReadonlyArray<LinkIconImportItem>,
    replaceExisting: boolean,
    targetIds: ReadonlyArray<EnvironmentId>,
  ): Promise<boolean> => {
    const setIcons = items.flatMap((item) => {
      const patterns = item.patterns.flatMap((entry) =>
        entry.skip === null && entry.pattern !== null ? [entry.pattern] : [],
      );
      return item.skip === null && item.bytes !== null && patterns.length > 0
        ? [{ patterns, image: { data: Base64.encode(item.bytes) } }]
        : [];
    });
    const skippedHere = items.length - setIcons.length;
    const environmentTargets = connected.filter((entry) => targetIds.includes(entry.environmentId));
    const failures: string[] = [];
    const summaries: Array<{ label: string; text: string; changed: number }> = [];
    if (targetIds.length === 0) {
      failures.push(gt`No environment is connected.`);
    } else if (environmentTargets.length < targetIds.length) {
      failures.push(gt`An environment disconnected. Nothing was imported there.`);
    }
    await Promise.all(
      environmentTargets.map(async ({ environmentId: id, label, serverConfig }) => {
        const owners = linkIconOwners(serverConfig?.settings?.linkIcons ?? []);
        // The server keeps these anyway; leaving them out saves sending their images.
        const sent = replaceExisting
          ? setIcons
          : setIcons.filter((icon) => icon.patterns.some((pattern) => !owners.has(pattern)));
        const counts = {
          added: 0,
          replaced: 0,
          kept: setIcons.length - sent.length,
          skipped: skippedHere,
        };
        for (const batch of linkIconImportBatches(sent)) {
          const result = await runAtomCommand(
            appAtomRegistry,
            linkIconEnvironment.importIcons,
            { environmentId: id, input: { icons: batch, replaceExisting } },
            { reportFailure: false },
          );
          if (result._tag !== "Success") {
            const message = failureMessage(result);
            failures.push(environmentTargets.length > 1 ? `${label}: ${message}` : message);
            break;
          }
          for (const { outcome } of result.value.outcomes) {
            if (outcome === "added") counts.added += 1;
            else if (outcome === "replaced") counts.replaced += 1;
            else if (outcome === "kept") counts.kept += 1;
            else counts.skipped += 1;
          }
        }
        const parts = [
          counts.added > 0 ? gt`${{ count: counts.added }} new` : null,
          counts.replaced > 0 ? gt`${{ count: counts.replaced }} replaced` : null,
          counts.kept > 0 ? gt`${{ count: counts.kept }} kept` : null,
          counts.skipped > 0 ? gt`${{ count: counts.skipped }} skipped` : null,
        ].filter((part) => part !== null);
        summaries.push({ label, text: parts.join(", "), changed: counts.added + counts.replaced });
      }),
    );
    const changed = summaries.reduce((total, summary) => total + summary.changed, 0);
    if (failures.length > 0) {
      toastManager.add({
        type: "error",
        title: changed > 0 ? gt`Link icons imported only in part` : gt`Link icons not imported`,
        description: [
          ...failures,
          ...summaries
            .filter((summary) => summary.changed > 0)
            .map((summary) => `${summary.label}: ${summary.text}`),
        ].join("\n"),
      });
      return false;
    }
    toastManager.add({
      type: changed > 0 ? "success" : "info",
      title:
        summaries.length !== 1
          ? gt`Link icons imported`
          : changed === 0
            ? gt`No link icons added or replaced`
            : gt`${plural(
                { count: changed },
                {
                  one: part`Imported ${{ count: changed }} link icon`,
                  other: part`Imported ${{ count: changed }} link icons`,
                },
              )}`,
      description:
        summaries.length === 1
          ? summaries[0]!.text
          : summaries.map((summary) => `${summary.label}: ${summary.text}`).join("\n"),
    });
    return true;
  };

  const exportSet = async () => {
    if (environmentId === null || exporting) return;
    setExporting(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      linkIconEnvironment.exportIcons,
      { environmentId, input: {} },
      { reportFailure: false },
    );
    if (result._tag !== "Success") {
      setExporting(false);
      toastManager.add({
        type: "error",
        title: gt`Link icons not exported`,
        description: failureMessage(result),
      });
      return;
    }
    const exported = result.value.icons.flatMap((icon) => {
      const bytes = Base64.decode(icon.image.data);
      return Result.isSuccess(bytes) ? [{ patterns: icon.patterns, bytes: bytes.success }] : [];
    });
    const archive = await writeLinkIconSet(exported);
    downloadFile("link-icons.zip", new Blob([archive.slice()], { type: "application/zip" }));
    setExporting(false);
    if (result.value.missing.length > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Some link icons were left out`,
        description: gt`Their image files are missing: ${{ patterns: result.value.missing.join(", ") }}`,
      });
    }
  };

  const remove = async (icon: LinkIcon) => {
    setBusyFile(icon.file);
    await run({ kind: "remove", patterns: icon.patterns }, targetIds);
    setBusyFile(null);
  };

  const addButton = (
    <Button size="xs" onClick={() => openDialog(null)} disabled={!writable}>
      <PlusIcon />
      <T>Add icon</T>
    </Button>
  );
  const importMenu = (
    <Menu>
      <MenuTrigger render={<Button size="xs" variant="outline" disabled={!writable || reading} />}>
        <UploadIcon />
        <T>Import</T>
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => zipInputRef.current?.click()}>
          <ArchiveIcon />
          <span className="grid">
            <T>Archive (.zip)…</T>
            <span className="text-xs text-muted-foreground">
              <T>With manifest.json, or images only</T>
            </span>
          </span>
        </MenuItem>
        <MenuItem onClick={() => folderInputRef.current?.click()}>
          <FolderIcon />
          <span className="grid">
            <T>Folder…</T>
            <span className="text-xs text-muted-foreground">
              <T>
                <span className="font-mono">github.com.png</span> becomes{" "}
                <span className="font-mono">github.com</span>
              </T>
            </span>
          </span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
  const environmentLabel = (entry: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }) =>
    entry.environmentId === primaryEnvironmentId
      ? gt`${{ environment: entry.label }} (this device)`
      : entry.label;

  return (
    <>
      <SettingsSection
        id={searchableSetting("link-icons").id}
        title={gt`Link icons`}
        description={
          allEnvironments
            ? gt`Show your own icon next to links to sites or parts of them. One icon can cover several sites and pages, and the most specific one wins. Changes here apply to every connected environment; the list shows ${{ environment: shown === null ? "" : shown.label }}.`
            : gt`Show your own icon next to links to sites or parts of them. One icon can cover several sites and pages, and the most specific one wins. Icons apply to links in this environment's threads, on every device.`
        }
        headerAction={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {connected.length > 0 ? (
              <Select
                value={allEnvironments ? ALL_ENVIRONMENTS : (shown?.environmentId ?? "")}
                onValueChange={(value) => {
                  if (typeof value === "string" && value !== "") {
                    setChoice(value as EnvironmentId | typeof ALL_ENVIRONMENTS);
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Environment for link icons`}>
                  <SelectValue>
                    {allEnvironments
                      ? gt`All environments`
                      : shown === null
                        ? ""
                        : environmentLabel(shown)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {connected.map((entry) => (
                    <SelectItem key={entry.environmentId} value={entry.environmentId}>
                      {environmentLabel(entry)}
                    </SelectItem>
                  ))}
                  {connected.length > 1 ? (
                    <SelectItem value={ALL_ENVIRONMENTS}>{gt`All environments`}</SelectItem>
                  ) : null}
                </SelectPopup>
              </Select>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={icons.length === 0 || exporting}
              title={gt`Download link-icons.zip`}
              onClick={() => void exportSet()}
            >
              <DownloadIcon />
              <T>Export</T>
            </Button>
            {lockReason !== null ? (
              <SettingsInertControl reason={lockReason}>{importMenu}</SettingsInertControl>
            ) : (
              importMenu
            )}
            {lockReason !== null ? (
              <SettingsInertControl reason={lockReason}>{addButton}</SettingsInertControl>
            ) : (
              addButton
            )}
            <input
              ref={zipInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              aria-label={gt`Choose a link icon archive`}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file !== undefined) {
                  void openSet(file.name, false, async () =>
                    readLinkIconZip(await file.arrayBuffer()),
                  );
                }
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              // @ts-expect-error -- React's types lack the directory picker attribute.
              webkitdirectory=""
              className="hidden"
              aria-label={gt`Choose a folder of link icons`}
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = "";
                const name = files[0]?.webkitRelativePath.split("/")[0] || gt`folder`;
                if (files.length > 0)
                  void openSet(name, true, async () => readLinkIconFolder(files));
              }}
            />
          </div>
        }
      >
        {icons.length === 0 ? (
          <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
            <T>No link icons yet. Add one for a site or a page.</T>
          </p>
        ) : (
          icons.map((icon) => {
            const matches = matched?.icon.file === icon.file;
            return (
              <div
                key={icon.file}
                className={cn(
                  "group flex items-start gap-3 px-3 py-2.5 first:rounded-t-xl last:rounded-b-xl sm:px-4",
                  matches && "bg-primary/8",
                )}
              >
                <div className="grid size-7 shrink-0 place-items-center rounded-md border bg-muted">
                  <LinkIconImage
                    environmentId={environmentId}
                    file={icon.file}
                    className="size-4"
                    fallback={<GlobeIcon className="size-4 text-muted-foreground" />}
                  />
                </div>
                <ul className="flex min-w-0 flex-1 flex-wrap gap-x-1.5 gap-y-1 pt-0.5">
                  {icon.patterns.map((pattern) => (
                    <li
                      key={pattern}
                      className={cn(
                        "max-w-full rounded-md border bg-background px-1.5 leading-5",
                        matches &&
                          matched?.pattern === pattern &&
                          "border-primary ring-1 ring-primary",
                      )}
                    >
                      <PatternText pattern={pattern} className="text-xs" />
                    </li>
                  ))}
                </ul>
                {matches ? (
                  <Badge variant="info">
                    <T>matches the link</T>
                  </Badge>
                ) : null}
                {writable ? (
                  <div className="flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100">
                    <Button size="xs" variant="ghost-muted" onClick={() => openDialog(icon)}>
                      <T>Edit</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost-destructive"
                      disabled={busyFile === icon.file}
                      onClick={() => void remove(icon)}
                    >
                      <T>Delete</T>
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </SettingsSection>

      <SettingsSection
        id={searchableSetting("link-icons-check").id}
        title={gt`Check a link`}
        description={gt`Paste a link to see which icon it gets and which site or page matched.`}
      >
        <div className="grid gap-2 px-3 py-3 sm:px-4">
          <Input
            font="mono"
            size="sm"
            placeholder="https://example.com/x/42"
            spellCheck={false}
            autoComplete="off"
            aria-label={gt`Link to check`}
            value={probe}
            onChange={(event) => setProbe(event.target.value)}
          />
          {probeResult.kind === "empty" ? null : (
            <div className="flex min-w-0 items-center gap-2 text-sm">
              {probeResult.kind === "invalid" ? (
                <span className="text-xs text-muted-foreground">
                  <T>Not a link.</T>
                </span>
              ) : probeResult.kind === "none" ? (
                <>
                  <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="text-xs text-muted-foreground">
                    <T>No site or page matches. The site's own icon is used, or a globe.</T>
                  </span>
                </>
              ) : (
                <>
                  <LinkIconImage
                    environmentId={environmentId}
                    file={probeResult.icon.file}
                    className="size-3.5 shrink-0 rounded-sm"
                    fallback={<GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />}
                  />
                  <span className="min-w-0">
                    <T>
                      Matches <Var>{<PatternText pattern={probeResult.pattern} />}</Var>
                    </T>
                  </span>
                </>
              )}
            </div>
          )}
          {probeResult.kind === "match" && probeResult.others.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <T>Also matches, less specific:</T>
              {probeResult.others.map((other) => (
                <span key={other.pattern} className="inline-flex min-w-0 items-center gap-1">
                  <LinkIconImage
                    environmentId={environmentId}
                    file={other.icon.file}
                    className="size-3 shrink-0 rounded-sm"
                    fallback={<GlobeIcon className="size-3 shrink-0" />}
                  />
                  <PatternText pattern={other.pattern} className="text-xs opacity-80" />
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </SettingsSection>

      {importing !== null ? (
        <LinkIconImportDialog
          key={importing.key}
          source={importing.source}
          environmentId={importing.environmentId}
          existing={
            connected.find((entry) => entry.environmentId === importing.environmentId)?.serverConfig
              ?.settings?.linkIcons ?? []
          }
          destination={
            importing.targetIds.length > 1
              ? gt`all connected environments`
              : (() => {
                  const target = connected.find(
                    (entry) => entry.environmentId === importing.targetIds[0],
                  );
                  return target === undefined ? "" : environmentLabel(target);
                })()
          }
          comparedWith={
            importing.targetIds.length > 1
              ? (connected.find((entry) => entry.environmentId === importing.environmentId)
                  ?.label ?? null)
              : null
          }
          onOpenChange={(open) => {
            if (open) return;
            setImporting((current) => {
              if (current?.key !== importing.key) return current;
              freePreviewUrls();
              return null;
            });
          }}
          onImport={(replaceExisting) =>
            importSet(importing.source.items, replaceExisting, importing.targetIds)
          }
        />
      ) : null}

      {dialog !== null ? (
        <LinkIconDialog
          key={dialog.key}
          open
          onOpenChange={(open) => {
            // A save that ends after its dialog closed must not close a newer one.
            if (!open) setDialog((current) => (current?.key === dialog.key ? null : current));
          }}
          environmentId={dialog.environmentId}
          editing={dialog.editing}
          icons={dialogIcons}
          onSave={(input) => run({ kind: "save", input }, dialog.targetIds)}
        />
      ) : null}
    </>
  );
}
