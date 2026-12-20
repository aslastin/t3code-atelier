import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  LinkIconRule,
  LinkIconSaveInput,
  ServerSettings,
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
import { SettingsInertControl, SettingsSection, useSettingsControlLock } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

// Atelier fork: Settings → Appearance → Link icons.

const LINK_ICON_SETTING_KEYS: readonly (keyof ServerSettings)[] = ["linkIcons"];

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

export function LinkIconsSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { targets, target } = useSettingsScope();
  const lock = useSettingsControlLock({ serverScoped: true, settingKeys: LINK_ICON_SETTING_KEYS });
  const environmentId = target?.environmentId ?? null;
  const rules = target?.settings.linkIcons ?? [];
  const [probe, setProbe] = useState("");
  const probeResult = probeLinkIcon(probe, compileLinkIconRules(rules));
  const matchedPattern = probeResult.kind === "match" ? probeResult.rule.pattern : null;
  const [dialog, setDialog] = useState<{
    readonly editing: LinkIconRule | null;
    readonly key: number;
  } | null>(null);
  const [dialogCount, setDialogCount] = useState(0);
  const openDialog = (editing: LinkIconRule | null) => {
    setDialog({ editing, key: dialogCount });
    setDialogCount(dialogCount + 1);
  };
  const [busyPattern, setBusyPattern] = useState<string | null>(null);

  /** Runs on every environment of the scope; true when all of them took it. */
  const run = async (command: LinkIconCommand): Promise<boolean> => {
    const environmentIds = [...new Set(targets.map((entry) => entry.environmentId))];
    const failures: string[] = [];
    let saved = 0;
    await Promise.all(
      environmentIds.map(async (id: EnvironmentId) => {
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
        if (isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        const reason = errorReason(error);
        const message =
          reason === "image-required"
            ? gt`This environment has no icon for the rule. Choose one.`
            : reason === "image-type"
              ? gt`The icon must be a PNG, SVG, ICO, WebP or GIF image.`
              : reason === "image-too-large"
                ? gt`The icon must be 256 KB or smaller.`
                : reason === "invalid-pattern"
                  ? gt`This is not a site or a page.`
                  : (thrownErrorMessage(error, m) ?? gt`The request failed.`);
        const label = targets.find((entry) => entry.environmentId === id)?.label ?? id;
        failures.push(environmentIds.length > 1 ? `${label}: ${message}` : message);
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
    await run({ kind: "remove", pattern });
    setBusyPattern(null);
  };

  const addButton = (
    <Button size="xs" onClick={() => openDialog(null)} disabled={!lock.writable}>
      <PlusIcon />
      <T>Add icon</T>
    </Button>
  );

  return (
    <>
      <SettingsSection
        id={searchableSetting("link-icons").id}
        title={gt`Link icons`}
        description={gt`Show your own icon next to links to a site or a part of it. The most specific rule wins. Rules apply to links in this environment's threads, on every device.`}
        headerAction={
          lock.reason !== undefined && !lock.writable ? (
            <SettingsInertControl reason={lock.reason}>{addButton}</SettingsInertControl>
          ) : (
            addButton
          )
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
                {lock.writable ? (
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
            if (!open) setDialog(null);
          }}
          environmentId={environmentId}
          editing={dialog.editing}
          rules={rules}
          onSave={(input) => run({ kind: "save", input })}
        />
      ) : null}
    </>
  );
}
