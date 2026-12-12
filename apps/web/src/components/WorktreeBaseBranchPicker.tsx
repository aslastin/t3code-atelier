import { vcsAllows } from "@t3tools/client-runtime/state/vcs-capabilities";
import { trimAsciiWhitespace, type EnvironmentId } from "@t3tools/contracts";
import type { AsyncResult } from "effect/reactivity";
import { useGT, useMessages, plural, part } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { usePaginatedBranches } from "../state/queries";
import { useEnvironmentQuery, useEnvironmentQuerySelector } from "../state/query";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { BranchPicker, BranchPickerRefItem } from "./BranchPicker";
import { FetchRefsPickerItem, useFetchRefsByPrefix } from "./FetchRefsPickerItem";
import {
  resolveBranchTriggerLabel,
  sanitizeNewRefName,
  shouldIncludeBranchPickerItem,
} from "./BranchToolbar.logic";
import { collapsesRefFolders } from "./RefName.logic";
import { MiddleTruncate } from "./ui/middle-truncate";
import { Button } from "./ui/button";
import { ComboboxTrigger } from "./ui/combobox";
import { CheckoutBranchIcon } from "./VcsKindIcon";

const hasStatusSnapshot = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag !== "Initial";

export function WorktreeBaseBranchPicker({
  environmentId,
  cwd,
  value,
  onValueChange,
  startFromOrigin,
  onStartFromOriginChange,
  disabled = false,
  triggerLabel,
  excludedRefs,
  id,
}: {
  environmentId: EnvironmentId;
  cwd: string | null;
  value: string;
  onValueChange: (branch: string) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange?: (checked: boolean) => void;
  triggerLabel?: string;
  excludedRefs?: readonly (string | null)[];
  disabled?: boolean;
  id?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  if (disabled && open) {
    setOpen(false);
    setQuery("");
  }
  const refreshLocalStatusForPicker = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  // Status events carry the refs revision, so a fetch while the menu is open reloads its refs.
  const statusReady = useEnvironmentQuerySelector(
    open && cwd !== null ? vcsEnvironment.status({ environmentId, input: { cwd } }) : null,
    hasStatusSnapshot,
  );
  const reconcileRefs = useEffectEvent(() => {
    if (cwd !== null) void refreshLocalStatusForPicker({ environmentId, input: { cwd } });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a fetch before the status stream's first snapshot becomes its baseline, so reconcile refs once that snapshot exists
  useEffect(() => {
    if (statusReady) reconcileRefs();
  }, [statusReady]);
  const branches = usePaginatedBranches(
    {
      environmentId,
      cwd: open ? cwd : null,
      query: sanitizeNewRefName(query),
    },
    messages,
  );
  const listedSelectedRef = value
    ? branches.refs.find((branch) => branch.name === value)
    : undefined;
  const selectedRefQuery = useEnvironmentQuery(
    cwd && value && startFromOrigin && listedSelectedRef === undefined
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd, query: value, limit: 10 },
        })
      : null,
  );
  // The open list needs it too: only a plugin that can fetch by prefix offers the fetch row.
  const statusQuery = useEnvironmentQuery(
    cwd && (onStartFromOriginChange || open)
      ? vcsEnvironment.status({ environmentId, input: { cwd } })
      : null,
  );
  const fetchRefsByPrefix = useFetchRefsByPrefix({
    environmentId,
    cwd,
    status: statusQuery.data,
    query,
  });
  const fetchRefsItemValue = fetchRefsByPrefix.itemValue;
  const canStartFromRemote = vcsAllows(statusQuery.data, "startFromRemote");
  const selectedRef =
    listedSelectedRef ?? selectedRefQuery.data?.refs.find((branch) => branch.name === value);
  const label = resolveBranchTriggerLabel(
    {
      activeWorktreePath: null,
      effectiveEnvMode: "worktree",
      resolvedActiveBranch: value || null,
      resolvedActiveBranchIsRemote: selectedRef ? selectedRef.isRemote === true : null,
      startFromOrigin: startFromOrigin && canStartFromRemote,
    },
    messages,
  );
  const branchByName = new Map(
    branches.refs
      .filter((branch) => !excludedRefs?.includes(branch.name))
      .map((branch) => [branch.name, branch]),
  );
  const collapseFolders = collapsesRefFolders([...branchByName.values()], query);
  const items = [...branchByName.keys(), ...(fetchRefsItemValue ? [fetchRefsItemValue] : [])];
  const normalizedQuery = trimAsciiWhitespace(query).toLowerCase();
  const filteredItems = items.filter((itemValue) =>
    shouldIncludeBranchPickerItem({
      itemValue,
      normalizedQuery,
      createBranchItemValue: null,
      checkoutPullRequestItemValue: null,
      fetchRefsItemValue,
    }),
  );
  const hasNextPage = branches.data?.nextCursor != null;
  const shown = branches.refs.length;
  const total = branches.data?.totalCount ?? 0;
  const statusText =
    branches.error ??
    (branches.isLoadingFirstPage
      ? gt`Loading refs...`
      : branches.isFetchingNextPage
        ? gt`Loading more refs...`
        : hasNextPage
          ? gt`${plural(
              { total },
              {
                one: part`Showing ${{ shown }} of ${{ total }} refs`,
                other: part`Showing ${{ shown }} of ${{ total }} refs`,
              },
            )}`
          : null);
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };
  return (
    <BranchPicker
      items={items}
      filteredItems={filteredItems}
      value={value || null}
      query={query}
      onQueryChange={setQuery}
      open={open}
      onOpenChange={handleOpenChange}
      onSelectItem={(name) => {
        if (name === fetchRefsItemValue) return fetchRefsByPrefix.fetch();
        fetchRefsByPrefix.reportPick(branchByName.get(name));
        onValueChange(name);
        handleOpenChange(false);
      }}
      hasNextPage={hasNextPage}
      isFetchingNextPage={branches.isFetchingNextPage}
      onLoadNext={branches.loadNext}
      statusText={statusText}
      isLoadingRefs={branches.isLoadingFirstPage}
      originControl={
        onStartFromOriginChange && canStartFromRemote
          ? { checked: startFromOrigin, onCheckedChange: onStartFromOriginChange }
          : undefined
      }
      popupProps={{ align: "start", side: "bottom", className: "flex w-80 flex-col" }}
      renderItem={(name, index) => {
        if (name === fetchRefsItemValue && fetchRefsByPrefix.prefix)
          return (
            <FetchRefsPickerItem
              value={name}
              index={index}
              prefix={fetchRefsByPrefix.prefix}
              pendingPrefix={fetchRefsByPrefix.pendingPrefix}
              failureMessage={fetchRefsByPrefix.failureMessage}
              onFetch={fetchRefsByPrefix.fetch}
            />
          );
        const branch = branchByName.get(name);
        return branch ? (
          <BranchPickerRefItem
            branch={branch}
            projectCwd={cwd}
            index={index}
            query={query}
            collapse={collapseFolders}
            onClick={() => {
              fetchRefsByPrefix.reportPick(branch);
              onValueChange(branch.name);
              handleOpenChange(false);
            }}
          />
        ) : null;
      }}
    >
      <ComboboxTrigger
        id={id}
        disabled={disabled || !cwd}
        render={<Button variant={triggerLabel ? "default" : "outline"} size="sm" />}
        className="w-full justify-between "
      >
        <CheckoutBranchIcon
          environmentId={environmentId}
          cwd={cwd}
          className="size-3.5 text-muted-foreground"
        />
        <MiddleTruncate value={triggerLabel ?? label} className="flex-1 text-left" />
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
      </ComboboxTrigger>
    </BranchPicker>
  );
}
