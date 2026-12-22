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
  type LinkIconRule,
  type LinkIconSaveInput,
} from "@t3tools/contracts";
import {
  compileLinkIconRules,
  linkIconExtension,
  parseLinkIconPattern,
} from "@t3tools/shared/linkIcons";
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
import { PatternCoverage, PatternText } from "./LinkIconPatternText";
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
import { imageDecodes, linkIconImportBatches, probeLinkIcon } from "./LinkIconsSettings.logic";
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
  | { readonly kind: "remove"; readonly pattern: string };

function errorReason(error: unknown): string | null {
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "LinkIconError" &&
    "reason" in error &&
    typeof error.reason === "string"
    ? error.reason
    : null;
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
  rules: Awaited<ReturnType<typeof readLinkIconSet>>["rules"],
): Promise<ReadonlyArray<LinkIconImportItem>> {
  return Promise.all(
    rules.map(async (rule): Promise<LinkIconImportItem> => {
      if (rule.bytes === null) return { ...rule, url: null };
      const type = LINK_ICON_EXTENSION_MIME_TYPES[linkIconExtension(rule.bytes) ?? "png"];
      const url = URL.createObjectURL(new Blob([rule.bytes.slice()], { type }));
      if (await imageDecodes(url)) return { ...rule, url };
      URL.revokeObjectURL(url);
      return { ...rule, bytes: null, skip: "image-type", url: null };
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
  const rules = shown?.serverConfig?.settings?.linkIcons ?? [];
  const [probe, setProbe] = useState("");
  const probeResult = probeLinkIcon(probe, compileLinkIconRules(rules));
  const matchedPattern = probeResult.kind === "match" ? probeResult.rule.pattern : null;
  const [dialog, setDialog] = useState<{
    readonly editing: LinkIconRule | null;
    readonly key: number;
    /** Pinned when the dialog opens, so a disconnect cannot send its save elsewhere. */
    readonly environmentId: EnvironmentId | null;
    readonly targetIds: ReadonlyArray<EnvironmentId>;
  } | null>(null);
  const [dialogCount, setDialogCount] = useState(0);
  const openDialog = (editing: LinkIconRule | null) => {
    setDialog({
      editing,
      key: dialogCount,
      environmentId,
      targetIds,
    });
    setDialogCount(dialogCount + 1);
  };
  const dialogRules =
    connected.find((entry) => entry.environmentId === dialog?.environmentId)?.serverConfig?.settings
      ?.linkIcons ?? [];
  const [busyPattern, setBusyPattern] = useState<string | null>(null);

  const failureMessage = (
    result: Exclude<AtomCommandResult<unknown, unknown>, { readonly _tag: "Success" }>,
  ) => {
    const error = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
    const reason = errorReason(error);
    return error === null
      ? gt`The request was interrupted.`
      : reason === "image-required"
        ? gt`This environment has no icon for the rule. Choose one.`
        : reason === "image-type"
          ? gt`The icon must be a PNG, SVG, ICO, WebP or GIF image.`
          : reason === "image-too-large"
            ? gt`The icon must be 256 KB or smaller.`
            : reason === "invalid-pattern"
              ? gt`This is not a site or a page.`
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
                { environmentId: id, input: { pattern: command.pattern } },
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
      .then((set) => previewItems(set.rules))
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
    const rules = items.flatMap((item) =>
      item.skip === null && item.pattern !== null && item.bytes !== null
        ? [{ pattern: item.pattern, image: { data: Base64.encode(item.bytes) } }]
        : [],
    );
    const skippedHere = items.length - rules.length;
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
        const existing = new Set(
          (serverConfig?.settings?.linkIcons ?? []).flatMap((rule) => {
            const pattern = parseLinkIconPattern(rule.pattern)?.canonical;
            return pattern === undefined ? [] : [pattern];
          }),
        );
        // The server keeps these anyway; leaving them out saves sending their images.
        const sent = replaceExisting ? rules : rules.filter((rule) => !existing.has(rule.pattern));
        const counts = {
          added: 0,
          replaced: 0,
          kept: rules.length - sent.length,
          skipped: skippedHere,
        };
        for (const batch of linkIconImportBatches(sent)) {
          const result = await runAtomCommand(
            appAtomRegistry,
            linkIconEnvironment.importRules,
            { environmentId: id, input: { rules: batch, replaceExisting } },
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
      linkIconEnvironment.exportRules,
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
    const rules = result.value.rules.flatMap((rule) => {
      const bytes = Base64.decode(rule.image.data);
      return Result.isSuccess(bytes) ? [{ pattern: rule.pattern, bytes: bytes.success }] : [];
    });
    const archive = await writeLinkIconSet(rules);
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

  const remove = async (pattern: string) => {
    setBusyPattern(pattern);
    await run({ kind: "remove", pattern }, targetIds);
    setBusyPattern(null);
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
            ? gt`Show your own icon next to links to a site or a part of it. The most specific rule wins. Changes here apply to every connected environment; the list shows ${{ environment: shown === null ? "" : shown.label }}.`
            : gt`Show your own icon next to links to a site or a part of it. The most specific rule wins. Rules apply to links in this environment's threads, on every device.`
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
              disabled={rules.length === 0 || exporting}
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
        {rules.length === 0 ? (
          <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
            <T>No link icons yet. Add one for a site or a page.</T>
          </p>
        ) : (
          rules.map((rule) => {
            const matches = rule.pattern === matchedPattern;
            return (
              <div
                key={rule.pattern}
                className={cn(
                  "group flex items-center gap-3 px-3 py-2.5 first:rounded-t-xl last:rounded-b-xl sm:px-4",
                  matches && "bg-primary/8",
                )}
              >
                <div className="grid size-7 shrink-0 place-items-center rounded-md border bg-muted">
                  <LinkIconImage
                    environmentId={environmentId}
                    file={rule.file}
                    className="size-4"
                    fallback={<GlobeIcon className="size-4 text-muted-foreground" />}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <PatternText pattern={rule.pattern} />
                  <p className="text-xs text-muted-foreground">
                    <PatternCoverage pattern={rule.pattern} />
                  </p>
                </div>
                {matches ? (
                  <Badge variant="info">
                    <T>matches the link</T>
                  </Badge>
                ) : null}
                {writable ? (
                  <div className="flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100">
                    <Button size="xs" variant="ghost-muted" onClick={() => openDialog(rule)}>
                      <T>Edit</T>
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost-destructive"
                      disabled={busyPattern === rule.pattern}
                      onClick={() => void remove(rule.pattern)}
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
        description={gt`Paste a link to see which rule gives its icon.`}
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
                    <T>No rule matches. The site's own icon is used, or a globe.</T>
                  </span>
                </>
              ) : (
                <>
                  <LinkIconImage
                    environmentId={environmentId}
                    file={probeResult.rule.file}
                    className="size-3.5 shrink-0 rounded-sm"
                    fallback={<GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />}
                  />
                  <span className="min-w-0">
                    <T>
                      Rule <Var>{<PatternText pattern={probeResult.rule.pattern} />}</Var>
                    </T>
                  </span>
                </>
              )}
            </div>
          )}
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
          rules={dialogRules}
          onSave={(input) => run({ kind: "save", input }, dialog.targetIds)}
        />
      ) : null}
    </>
  );
}
