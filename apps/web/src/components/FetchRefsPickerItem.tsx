import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { vcsAllows, vcsFetchRefsPrefix } from "@t3tools/client-runtime/state/vcs-capabilities";
import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type VcsRef,
  type VcsStatusLocalResult,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { CircleAlertIcon, CloudDownloadIcon } from "lucide-react";
import { useState, type SyntheticEvent } from "react";

import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { isGitCommandError, toBranchActionErrorMessage } from "./BranchToolbar.logic";
import { ComboboxItem } from "./ui/combobox";
import { BranchNameTooltip } from "./BranchNameTooltip";
import { Spinner } from "./ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { toastManager } from "./ui/toast";

const FETCH_REFS_ITEM = "__fetch_refs__:";

/**
 * Atelier fork: a VCS plugin's "Fetch branches starting with…" row for a ref picker's search
 * text. The fetch refreshes every ref list, and the picker keeps its search.
 */
export function useFetchRefsByPrefix(input: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly status: Pick<VcsStatusLocalResult, "capabilities"> | null | undefined;
  readonly query: string;
}) {
  const gt = useGT();
  const { environmentId, cwd } = input;
  const canFetch = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const fetchRefs = useAtomCommand(vcsEnvironment.fetchRefs, { reportFailure: false });
  const refPicked = useAtomCommand(vcsEnvironment.refPicked, { reportFailure: false });
  // One fetch per checkout: a picker that moves to another one can fetch there meanwhile.
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(() => new Map());
  // The last failure per checkout, shown in the row while the search still names its prefix:
  // the picker stays open over the toast.
  const [failures, setFailures] = useState<
    ReadonlyMap<string, { readonly prefix: string; readonly message: string }>
  >(() => new Map());
  const checkout = environmentId === null || cwd === null ? null : `${environmentId}\0${cwd}`;
  const prefix =
    checkout !== null && canFetch ? vcsFetchRefsPrefix(input.status, input.query) : null;
  const pendingPrefix = checkout === null ? null : (pending.get(checkout) ?? null);
  const failure = checkout === null ? undefined : failures.get(checkout);
  const fetch = () => {
    if (environmentId === null || cwd === null || checkout === null) return;
    if (prefix === null || pendingPrefix !== null) return;
    const without = <V,>(current: ReadonlyMap<string, V>) => {
      const next = new Map(current);
      next.delete(checkout);
      return next;
    };
    // Another prefix's failure stays for when the search names it again.
    if (failure?.prefix === prefix) setFailures(without);
    setPending((current) => new Map(current).set(checkout, prefix));
    void fetchRefs({ environmentId, input: { cwd, refPrefix: prefix } }).then((result) => {
      setPending(without);
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      const message = toBranchActionErrorMessage(error);
      setFailures((current) => new Map(current).set(checkout, { prefix, message }));
      toastManager.add({
        type: "error",
        title: gt('Could not fetch branches starting with "{prefix}"', { prefix }),
        description: message,
        data: {
          copyErrorText: error instanceof Error && error.message !== "" ? error.message : message,
        },
      });
    });
  };
  // The server keeps a picked branch and forgets the others its fetch brought; a lost report only
  // leaves branches in the list.
  const reportPick = (ref: Pick<VcsRef, "name" | "isRemote"> | undefined) => {
    if (environmentId === null || cwd === null || !canFetch || ref?.isRemote !== true) return;
    // A pick made before the status arrives is reported too: the server ignores one it has no
    // use for, and a lost one would let the branch be forgotten.
    if (input.status != null && !vcsAllows(input.status, "forgetRefs")) return;
    void refPicked({ environmentId, input: { cwd, refName: ref.name } }).then((result) => {
      if (result._tag === "Success") return;
      // Only the plugin's own failure, not one finding the checkout or an older server's.
      const error = squashAtomCommandFailure(result);
      if (!isGitCommandError(error) || error.command !== "forgetRefs") return;
      toastManager.add({
        type: "error",
        title: gt("Could not forget fetched branches"),
        description: toBranchActionErrorMessage(error),
        data: { copyErrorText: error.message },
      });
    });
  };
  return {
    /** The row's item value, or null when the picker offers no fetch. */
    itemValue: prefix === null ? null : `${FETCH_REFS_ITEM}${prefix}`,
    prefix,
    /** The fetch running in this checkout, whatever the search says now. */
    pendingPrefix,
    /** Why the last fetch of this prefix failed; selecting the row again retries it. */
    failureMessage: failure !== undefined && failure.prefix === prefix ? failure.message : null,
    fetch,
    /** Tells the server the user picked this branch, so the fetch that brought it is settled. */
    reportPick,
  };
}

// The row runs a command instead of picking a value, so the picker stays open with its search.
const keepPickerOpen = (event: SyntheticEvent) =>
  (event as SyntheticEvent & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();

export function FetchRefsPickerItem({
  value,
  index,
  prefix,
  pendingPrefix,
  failureMessage,
  onFetch,
  className,
}: {
  value: string;
  index?: number;
  prefix: string;
  pendingPrefix: string | null;
  failureMessage: string | null;
  onFetch: () => void;
  className?: string;
}) {
  const fetchingLabel = (
    <T>
      Fetching branches starting with &quot;<Var>{pendingPrefix}</Var>&quot;…
    </T>
  );
  const fetchLabel = (
    <T>
      Fetch branches starting with &quot;<Var>{prefix}</Var>&quot;
    </T>
  );
  return (
    <ComboboxItem
      hideIndicator
      selectedFill={false}
      value={value}
      {...(index !== undefined ? { index } : {})}
      disabled={pendingPrefix !== null}
      className={className}
      onClick={(event) => {
        keepPickerOpen(event);
        onFetch();
      }}
      onMouseUp={keepPickerOpen}
    >
      {pendingPrefix !== null ? (
        <>
          <Spinner size="sm" tone="muted" aria-hidden />
          <BranchNameTooltip name={fetchingLabel}>
            <span className="min-w-0 truncate">{fetchingLabel}</span>
          </BranchNameTooltip>
        </>
      ) : failureMessage !== null ? (
        // One line, as the toast beside the picker carries the reason; hovering shows it too,
        // since the picker can cover the toast.
        <Tooltip>
          <TooltipTrigger render={<span className="flex min-w-0 flex-1 items-center gap-2" />}>
            <CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />
            <span className="min-w-0 flex-1 truncate">
              <T>
                Failed to fetch &quot;<Var>{prefix}</Var>&quot;
              </T>
            </span>
            <span className="shrink-0 text-muted-foreground text-xs">
              <T>Retry</T>
            </span>
          </TooltipTrigger>
          <TooltipPopup side="top" className="max-w-80 whitespace-normal">
            {failureMessage}
          </TooltipPopup>
        </Tooltip>
      ) : (
        <>
          <CloudDownloadIcon aria-hidden className="size-3.5 text-muted-foreground" />
          <BranchNameTooltip name={fetchLabel}>
            <span className="min-w-0 truncate">{fetchLabel}</span>
          </BranchNameTooltip>
        </>
      )}
    </ComboboxItem>
  );
}
