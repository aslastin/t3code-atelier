import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { vcsFetchRefsPrefix } from "@t3tools/client-runtime/state/vcs-capabilities";
import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type VcsStatusLocalResult,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { CircleAlertIcon, CloudDownloadIcon } from "lucide-react";
import { useState, type SyntheticEvent } from "react";

import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { toBranchActionErrorMessage } from "./BranchToolbar.logic";
import { ComboboxItem } from "./ui/combobox";
import { Spinner } from "./ui/spinner";
import { toastManager } from "./ui/toast";

const FETCH_REFS_ITEM = "__fetch_refs__:";

interface FetchRefsFailure {
  readonly title: string;
  readonly message: string;
}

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
  // One fetch per checkout: a picker that moves to another one can fetch there meanwhile.
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(() => new Map());
  // The last failure per checkout, shown in the row while the search still names its prefix:
  // the picker stays open over the toast.
  const [failures, setFailures] = useState<
    ReadonlyMap<string, { readonly prefix: string; readonly failure: FetchRefsFailure }>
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
    setFailures(without);
    setPending((current) => new Map(current).set(checkout, prefix));
    void fetchRefs({ environmentId, input: { cwd, refPrefix: prefix } }).then((result) => {
      setPending(without);
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      const message = toBranchActionErrorMessage(error);
      const title = gt('Could not fetch branches starting with "{prefix}"', { prefix });
      setFailures((current) =>
        new Map(current).set(checkout, { prefix, failure: { title, message } }),
      );
      toastManager.add({
        type: "error",
        title,
        description: message,
        data: {
          copyErrorText: error instanceof Error && error.message !== "" ? error.message : message,
        },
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
    failure: failure !== undefined && failure.prefix === prefix ? failure.failure : null,
    fetch,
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
  failure,
  onFetch,
  className,
}: {
  value: string;
  index?: number;
  prefix: string;
  pendingPrefix: string | null;
  failure: FetchRefsFailure | null;
  onFetch: () => void;
  className?: string;
}) {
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
          <span className="min-w-0 truncate">
            <T>
              Fetching branches starting with &quot;<Var>{pendingPrefix}</Var>&quot;…
            </T>
          </span>
        </>
      ) : failure !== null ? (
        // Laid out as the error toast: the icon and the hint sit on the title's first line.
        <span className="flex min-w-0 flex-1 items-start gap-2 whitespace-normal">
          <span className="flex h-lh shrink-0 items-center">
            <CircleAlertIcon aria-hidden className="size-4 text-destructive" />
          </span>
          <span className="min-w-0 flex-1 wrap-break-word">
            <span className="block font-medium">{failure.title}</span>
            <span className="block text-muted-foreground">{failure.message}</span>
          </span>
          <span className="flex h-lh shrink-0 items-center text-muted-foreground text-xs">
            <T>Retry</T>
          </span>
        </span>
      ) : (
        <>
          <CloudDownloadIcon aria-hidden className="size-3.5 text-muted-foreground" />
          <span className="min-w-0 truncate">
            <T>
              Fetch branches starting with &quot;<Var>{prefix}</Var>&quot;
            </T>
          </span>
        </>
      )}
    </ComboboxItem>
  );
}
