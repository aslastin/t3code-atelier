import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type LinkIconRule,
  type LinkIconSaveInput,
} from "@t3tools/contracts";
import { compileLinkIconRules, parseLinkIconPattern } from "@t3tools/shared/linkIcons";
import { GlobeIcon, PlusIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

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
import { probeLinkIcon } from "./LinkIconsSettings.logic";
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

function PatternText({ pattern }: { pattern: string }) {
  const parsed = parseLinkIconPattern(pattern);
  if (parsed === null) return <span className="font-mono text-sm">{pattern}</span>;
  return (
    <span className="font-mono text-sm break-all">
      {parsed.wildcard ? <span className="text-warning">*.</span> : null}
      <span className="text-foreground">{parsed.host}</span>
      {parsed.path ? <span className="text-primary">{parsed.path}</span> : null}
    </span>
  );
}

function PatternCoverage({ pattern }: { pattern: string }) {
  const parsed = parseLinkIconPattern(pattern);
  if (parsed === null) return null;
  const path = parsed.path;
  if (parsed.wildcard && path) {
    return (
      <T>
        Subdomains, <Var>{path}</Var> and pages under it
      </T>
    );
  }
  if (parsed.wildcard) return <T>All subdomains</T>;
  if (path) {
    return (
      <T>
        <Var>{path}</Var> and pages under it
      </T>
    );
  }
  return <T>Whole site</T>;
}

const ALL_ENVIRONMENTS = "all";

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
        const error = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
        const reason = errorReason(error);
        const message =
          error === null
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
          <div className="flex items-center gap-2">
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
            {lockReason !== null ? (
              <SettingsInertControl reason={lockReason}>{addButton}</SettingsInertControl>
            ) : (
              addButton
            )}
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
