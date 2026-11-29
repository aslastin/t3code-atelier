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
import { CloudDownloadIcon } from "lucide-react";
import { useState, type SyntheticEvent } from "react";

import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { toBranchActionErrorMessage } from "./BranchToolbar.logic";
import { ComboboxItem } from "./ui/combobox";
import { Spinner } from "./ui/spinner";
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
  // One fetch per checkout: a picker that moves to another one can fetch there meanwhile.
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(() => new Map());
  const checkout = environmentId === null || cwd === null ? null : `${environmentId}\0${cwd}`;
  const prefix =
    checkout !== null && canFetch ? vcsFetchRefsPrefix(input.status, input.query) : null;
  const pendingPrefix = checkout === null ? null : (pending.get(checkout) ?? null);
  const fetch = () => {
    if (environmentId === null || cwd === null || checkout === null) return;
    if (prefix === null || pendingPrefix !== null) return;
    setPending((current) => new Map(current).set(checkout, prefix));
    void fetchRefs({ environmentId, input: { cwd, refPrefix: prefix } }).then((result) => {
      setPending((current) => {
        const next = new Map(current);
        next.delete(checkout);
        return next;
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      toastManager.add({
        type: "error",
        title: gt('Could not fetch branches starting with "{prefix}"', { prefix }),
        description: toBranchActionErrorMessage(squashAtomCommandFailure(result)),
      });
    });
  };
  return {
    /** The row's item value, or null when the picker offers no fetch. */
    itemValue: prefix === null ? null : `${FETCH_REFS_ITEM}${prefix}`,
    prefix,
    /** The fetch running in this checkout, whatever the search says now. */
    pendingPrefix,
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
  onFetch,
  className,
}: {
  value: string;
  index?: number;
  prefix: string;
  pendingPrefix: string | null;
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
        <Spinner size="sm" tone="muted" aria-hidden />
      ) : (
        <CloudDownloadIcon aria-hidden className="size-3.5 text-muted-foreground" />
      )}
      <span className="min-w-0 truncate">
        {pendingPrefix !== null ? (
          <T>
            Fetching branches starting with &quot;<Var>{pendingPrefix}</Var>&quot;…
          </T>
        ) : (
          <T>
            Fetch branches starting with &quot;<Var>{prefix}</Var>&quot;
          </T>
        )}
      </span>
    </ComboboxItem>
  );
}
