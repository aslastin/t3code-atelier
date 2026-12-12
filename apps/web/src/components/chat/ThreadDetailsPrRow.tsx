import { resolvePullRequestDetailChecks } from "@t3tools/client-runtime/pull-request-checks";
import { useAtomValue } from "@effect/atom-react";
import {
  sourceControlClientsAtom,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
  UNKNOWN_BASE_BRANCH,
} from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../pullRequest/changeRequestTerm";
import { usePluginWatchTooltip } from "../pullRequest/usePluginWatchTooltip";
import { T, useGT, useMessages, Var, select, plural, part as gtPart } from "gt-react";
import { ChangeBreakdownGrid } from "../pullRequest/ChangeBreakdownGrid";
import { PullRequestChangeBreakdownRows } from "../pullRequest/PullRequestChangeBreakdownStat";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { CheckoutBranchIcon } from "../VcsKindIcon";
import { preloadPullRequestDetailPanel } from "./rightPanelSurfacePreload";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { HostPluginChangeRequestMark, useChangeRequestMarkHost } from "../HostPluginIcon";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ProjectId,
  PullRequestRef,
  ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import {
  ArrowUpRightIcon,
  EyeIcon,
  EyeOffIcon,
  FileDiffIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import { useId, useState, type MouseEvent as ReactMouseEvent } from "react";

import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { usePullRequestChecksRefresh } from "~/hooks/usePullRequestChecksRefresh";
import { cn } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useUiStateStore } from "~/uiStateStore";
import {
  useEnvironmentQueryIsNewer,
  useEnvironmentQueryRefresh,
  useEnvironmentQuerySelector,
} from "~/state/query";

import {
  buildFixFindingsHandoff,
  buildResolveConflictsPrompt,
  classifyPullRequestChecks,
  describePullRequestChecks,
  isPullRequestConflicting,
  resolvePluginPullRequestAction,
  resolvePullRequestMergeMethod,
  allowedPullRequestMergeMethods,
  resolveThreadPanelPullRequestAction,
} from "../pullRequest/pullRequestDetail.logic";
import { PullRequestChecksPopover } from "../pullRequest/PullRequestChecksPopover";
import {
  pullRequestChecksState,
  PullRequestCheckStatusIcon,
  PullRequestDiffStat,
  resolvePullRequestState,
} from "../pullRequest/pullRequestPresentation";
import {
  usePullRequestActionRunner,
  usePullRequestDefaultMergeMethodResolver,
  usePullRequestHandoffs,
  writeHandoffToComposer,
  type PullRequestThreadTask,
} from "../pullRequest/usePullRequestActions";
import {
  ChangeRequestStatusIcon,
  type PrStatusIndicator,
  type ThreadPr,
} from "../ThreadStatusIndicators";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "~/textDirection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

// A null checks response is settled; polling cannot find checks.
const isSettledWithoutChecks = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag === "Success" && result.value === null;

export function ThreadDetailsPrRow({
  environmentId,
  pr,
  number,
  url: linkUrl,
  reference: linkedReference,
  snapshot = null,
  status,
  project,
  label,
  onOpen,
  onActed,
  onStopWatching,
  composerTarget,
}: {
  environmentId: EnvironmentId;
  pr: ThreadPr;
  number: number;
  /** A linked pull request's address: all that names its host before the link has a snapshot. */
  url?: string | undefined;
  reference?: Pick<PullRequestRef, "host" | "repository" | "number"> | null;
  /** The thread link's last synced state: all a host plugin's pull request can be shown from. */
  snapshot?: ThreadPullRequestSnapshot | null;
  status: PrStatusIndicator | null;
  project: EnvironmentProject | null;
  label: string;
  onOpen: (event: ReactMouseEvent<HTMLElement>) => void;
  onActed?: () => void;
  onStopWatching?: (() => void) | undefined;
  /** Fix and Resolve write here instead of checking the pull request out in a new thread. */
  composerTarget?: ComposerThreadTarget | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const serverConfigs = useServerConfigs();
  const supportsPullRequests = serverConfigs.get(environmentId) !== undefined;
  const clients = useAtomValue(sourceControlClientsAtom);
  const repository = clients.repositorySelector(project?.repositoryIdentity);
  // Atelier fork: a host plugin's pull request cannot be read by the server, only found by its
  // branch, so the row shows what status found and asks for no detail.
  const url = linkUrl ?? pr?.url;
  const urlHost = url === undefined ? undefined : clients.findByChangeRequestUrl(url);
  const pluginHost = urlHost ?? clients.find(project?.repositoryIdentity?.provider ?? "");
  const markHost = useChangeRequestMarkHost(url);
  const markId = useId();
  const opensInBrowser = pluginHost?.changeRequestsOpenInBrowser === true;
  const pluginWatchTooltip = usePluginWatchTooltip(
    pluginHost ?? UNKNOWN_SOURCE_CONTROL_CLIENT,
    true,
  );
  const reference: PullRequestRef | null =
    supportsPullRequests && project !== null && !opensInBrowser
      ? linkedReference
        ? { ...linkedReference, projectId: project.id as ProjectId }
        : repository !== null
          ? { projectId: project.id as ProjectId, repository, number }
          : null
      : null;
  const detailAtom =
    reference === null
      ? null
      : pullRequestEnvironment.detail({
          environmentId,
          input: { ...reference, allowStale: false },
        });
  // Select query parts because polling rebuilds unchanged results.
  const detailData = useEnvironmentQuerySelector(detailAtom, selectEnvironmentQueryData);
  const detailQuery = useEnvironmentQueryRefresh(detailAtom);
  const supportsChecks =
    serverConfigs.get(environmentId)?.environment.capabilities.pullRequestChecks === true;
  const checksAtom =
    supportsChecks && reference !== null && detailData !== null
      ? pullRequestEnvironment.checks({ environmentId, input: reference })
      : null;
  const checksData = useEnvironmentQuerySelector(checksAtom, selectEnvironmentQueryData);
  const checksSettledEmpty = useEnvironmentQuerySelector(checksAtom, isSettledWithoutChecks);
  const checksQuery = useEnvironmentQueryRefresh(checksAtom);
  const checksAreNewer = useEnvironmentQueryIsNewer(checksAtom, detailAtom);
  const detail = resolvePullRequestDetailChecks(detailData, checksData, checksAreNewer);
  // The row's own host names its kind when the server has read nothing: the project may be on another.
  const terminology = (
    (detail === null ? urlHost : undefined) ??
    clients.get(detail?.provider ?? project?.repositoryIdentity?.provider)
  ).changeRequest;
  const term = changeRequestTermKind(terminology);
  const open = reference !== null && (detail?.state ?? pr?.state) === "open";
  const refreshKey = `${environmentId}:${project?.id}:${reference?.host}:${reference?.repository}:${number}`;
  useLiveRefresh(
    () => {
      if (!detailQuery.isPending()) detailQuery.refresh();
    },
    { enabled: open, key: `workspace-pr:${refreshKey}`, intervalMs: 10 * 60_000 },
  );
  usePullRequestChecksRefresh({
    refresh: () => {
      if (!checksQuery.isPending() && !detailQuery.isPending()) checksQuery.refresh();
    },
    enabled: open && supportsChecks && !checksSettledEmpty,
    key: `workspace-pr-checks:${refreshKey}`,
    checks: detail?.checks ?? [],
  });

  const [armedMergeHead, setArmedMergeHead] = useState<string>();
  // Atelier fork: a host plugin's commands may still mark its pull request ready or merge it.
  const pluginActionReference: PullRequestRef | null =
    supportsPullRequests && project !== null && opensInBrowser && linkedReference
      ? { ...linkedReference, projectId: project.id as ProjectId }
      : null;
  const { actionPending, pendingAction, perform } = usePullRequestActionRunner({
    environmentId,
    reference: reference ?? pluginActionReference,
    // The row shows no diff, so a merge lands the head it had when the confirmation opened.
    headSha: armedMergeHead ?? detail?.headSha,
    terminology,
    onSuccess: () => {
      checksQuery.refresh();
      onActed?.();
    },
    // A refused merge usually means the row is stale, so show what the host has now.
    onFailure: () => detailQuery.refresh(),
  });
  const { handoff, startHandoff } = usePullRequestHandoffs({ environmentId, detail });
  const lastSelectedMergeMethod = useUiStateStore((state) => state.pullRequestMergeMethod);
  const resolveProjectDefaultMergeMethod = usePullRequestDefaultMergeMethodResolver(
    environmentId,
    (project?.id as ProjectId | undefined) ?? null,
  );
  const [confirmingMerge, setConfirmingMerge] = useState(false);

  const pluginMergeMethods = pluginHost?.pluginMerge?.methods ?? [];
  const rowAction =
    pendingAction === "ready" || pendingAction === "merge"
      ? pendingAction
      : opensInBrowser
        ? resolvePluginPullRequestAction(
            pluginActionReference === null ? null : snapshot,
            pluginHost?.changeRequestActions ?? new Set(),
            pluginMergeMethods,
          )
        : resolveThreadPanelPullRequestAction(detail);
  if (confirmingMerge && rowAction !== "merge") {
    setConfirmingMerge(false);
  }
  const conflicting = isPullRequestConflicting(detail);
  const checksState = detail === null ? "none" : classifyPullRequestChecks(detail.checks);
  const checksRollup = detail === null ? null : pullRequestChecksState(detail.checks);
  const selectedMergeMethod = resolvePullRequestMergeMethod(
    opensInBrowser ? pluginMergeMethods : allowedPullRequestMergeMethods(detail),
    null,
    resolveProjectDefaultMergeMethod(),
    lastSelectedMergeMethod,
  );
  const mergeMethodKey =
    selectedMergeMethod === "fast-forward" ? "fastForward" : selectedMergeMethod;

  const handOff = (kind: "conflicts" | "findings", task: PullRequestThreadTask) => {
    if (composerTarget === undefined) {
      void startHandoff(kind, task);
      return;
    }
    writeHandoffToComposer(composerTarget, task);
    toastManager.add({
      type: "success",
      title: gt`Added to the composer`,
      description: gt`The task is in the composer. Read it over, then send.`,
    });
  };

  const startResolveConflicts = () => {
    if (detail === null) return;
    handOff("conflicts", {
      prompt: buildResolveConflictsPrompt({
        number: detail.number,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        inThisThread: composerTarget !== undefined,
      }),
    });
  };

  const startFixChecks = () => {
    if (detail === null) return;
    handOff(
      "findings",
      buildFixFindingsHandoff({
        number: detail.number,
        title: detail.title,
        url: detail.url,
        headBranch: detail.headBranch,
        baseBranch: detail.baseBranch,
        state: detail.state,
        isDraft: detail.isDraft,
        reviewThreads: [],
        comments: [],
        checks: detail.checks,
        commentsTruncated: false,
        inThisThread: composerTarget !== undefined,
      }),
    );
  };

  const statePresentation =
    detail === null
      ? null
      : resolvePullRequestState(
          {
            state: detail.state,
            isDraft: detail.isDraft,
          },
          m,
        );
  const icon = statePresentation ? (
    <statePresentation.Icon
      aria-hidden
      className={cn("size-4 shrink-0", statePresentation.toneClassName)}
    />
  ) : pr && status ? (
    <ChangeRequestStatusIcon
      state={pr.state}
      className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, status.colorClass)}
    />
  ) : (
    <PullRequestGlyph.pullRequest className={THREAD_DETAILS_PANEL_ICON_CLASS} />
  );

  const stateLabel = (
    statePresentation ??
    (pr ? resolvePullRequestState({ state: pr.state, isDraft: pr.isDraft === true }, m) : null)
  )?.label.toLowerCase();
  const title = (detail?.title ?? pr?.title ?? snapshot?.title)?.trim();
  // Atelier fork: a host plugin's pull request is shown as a read one is, from what its branch
  // lookup found: the server can ask its host for no more.
  const pluginState = pr ?? snapshot;
  const pluginCard =
    opensInBrowser && pluginState !== null && title
      ? {
          title,
          state: resolvePullRequestState(
            { state: pluginState.state, isDraft: pluginState.isDraft === true },
            m,
          ),
          base: pr?.baseRef ?? snapshot?.baseBranch ?? UNKNOWN_BASE_BRANCH,
          head: pr?.headRef ?? snapshot?.headBranch ?? "",
        }
      : null;
  const openAriaLabel =
    stateLabel && title
      ? gt`${select(
          { term },
          {
            mr: "Merge request",
            cr: "Change request",
            other: "Pull request",
          },
        )} #${{ number }}, ${{ state: stateLabel }}: ${{ title }}`
      : stateLabel
        ? gt`${select(
            { term },
            {
              mr: "Merge request",
              cr: "Change request",
              other: "Pull request",
            },
          )} #${{ number }}, ${{ state: stateLabel }}`
        : title
          ? gt`${select(
              { term },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} #${{ number }}: ${{ title }}`
          : gt`${select(
              { term },
              {
                mr: "Merge request",
                cr: "Change request",
                other: "Pull request",
              },
            )} #${{ number }}`;

  const rowTooltip =
    pluginCard !== null
      ? ({
          align: "start",
          sideOffset: 4,
          variant: "glass",
          className: "max-w-80 text-left whitespace-normal",
          label: (
            <div className="flex min-w-0 max-w-80 flex-col gap-2 px-1 py-2">
              <div className="flex min-w-0 items-baseline gap-1.5 text-xs leading-none">
                {/* The row shows two lines of the title; here it is whole. */}
                <span
                  className="min-w-0 font-medium leading-4 text-foreground wrap-break-word"
                  dir={textDirection(pluginCard.title)}
                >
                  {pluginCard.title}
                </span>
                <span className="shrink-0 text-muted-foreground">#{number}</span>
              </div>
              <div className="grid gap-1.5 pl-0.5 text-xs text-muted-foreground">
                <div className="flex min-w-0 items-center gap-2">
                  <pluginCard.state.Icon
                    aria-hidden
                    className={cn("size-3 shrink-0", pluginCard.state.toneClassName)}
                  />
                  <div className="min-w-0 truncate text-foreground/75">
                    {pluginCard.state.label}
                  </div>
                </div>
                {pluginCard.head ? (
                  <div className="flex min-w-0 items-center gap-2">
                    <CheckoutBranchIcon
                      environmentId={environmentId}
                      cwd={project?.workspaceRoot}
                      className="stroke-muted-foreground"
                    />
                    <div className="min-w-0 truncate text-foreground/75">
                      {pluginCard.base === UNKNOWN_BASE_BRANCH
                        ? pluginCard.head
                        : `${pluginCard.base} ← ${pluginCard.head}`}
                    </div>
                  </div>
                ) : null}
                {snapshot?.changedFiles === undefined ? null : (
                  <div className="flex min-w-0 items-center gap-2">
                    <FileDiffIcon className="size-3 shrink-0 stroke-muted-foreground" />
                    <div className="min-w-0 flex items-baseline gap-1 truncate text-foreground/75">
                      {gt`${plural(
                        { count: snapshot.changedFiles },
                        {
                          one: gtPart`${{ formatted: snapshot.changedFiles.toLocaleString() }} file`,
                          other: gtPart`${{ formatted: snapshot.changedFiles.toLocaleString() }} files`,
                        },
                      )}`}
                      <PullRequestDiffStat
                        additions={snapshot.additions ?? 0}
                        deletions={snapshot.deletions ?? 0}
                      />
                    </div>
                  </div>
                )}
                {snapshot?.changeBreakdown ? (
                  <div className="pl-5 text-foreground/75">
                    <ChangeBreakdownGrid breakdown={snapshot.changeBreakdown} />
                  </div>
                ) : null}
              </div>
            </div>
          ),
        } as const)
      : detail === null || statePresentation === null
        ? {
            label:
              status?.tooltip ??
              gt`${select(
                { term },
                {
                  mr: "Merge request",
                  cr: "Change request",
                  other: "Pull request",
                },
              )} #${{ number }}`,
          }
        : ({
            align: "start",
            sideOffset: 4,
            variant: "glass",
            className: "max-w-80 text-left whitespace-normal",
            label: (
              <div className="flex min-w-0 max-w-80 flex-col gap-2 px-1 py-2">
                <div className="flex min-w-0 items-baseline gap-1.5 text-xs leading-none">
                  <span
                    className="min-w-0 truncate font-medium text-foreground"
                    dir={textDirection(detail.title)}
                  >
                    {detail.title}
                  </span>
                  <span className="shrink-0 text-muted-foreground">#{detail.number}</span>
                </div>
                <div className="grid gap-1.5 pl-0.5 text-xs text-muted-foreground">
                  <div className="flex min-w-0 items-center gap-2">
                    <statePresentation.Icon
                      aria-hidden
                      className={cn("size-3 shrink-0", statePresentation.toneClassName)}
                    />
                    <div className="min-w-0 truncate text-foreground/75">
                      {statePresentation.label}
                    </div>
                  </div>
                  <div className="flex min-w-0 items-center gap-2">
                    <CheckoutBranchIcon
                      environmentId={environmentId}
                      cwd={project?.workspaceRoot}
                      className="stroke-muted-foreground"
                    />
                    <div className="min-w-0 truncate text-foreground/75">
                      {detail.baseBranch} ← {detail.headBranch}
                    </div>
                  </div>
                  {detail.state === "open" && checksState !== "none" ? (
                    <div className="flex min-w-0 items-center gap-2">
                      <PullRequestCheckStatusIcon
                        status={
                          checksState === "failing"
                            ? "failure"
                            : checksState === "pending"
                              ? "pending"
                              : "success"
                        }
                      />
                      <div className="min-w-0 truncate text-foreground/75">
                        {describePullRequestChecks(detail.checks, m)}
                      </div>
                    </div>
                  ) : null}
                  {detail.isDraft && conflicting ? (
                    <div className="flex min-w-0 items-start gap-2 text-destructive">
                      <TriangleAlertIcon
                        aria-hidden
                        className="mt-0.5 size-3 shrink-0 stroke-current"
                      />
                      <div className="min-w-0 flex-1 wrap-break-word">
                        <T>
                          Merge conflicts with <Var>{detail.baseBranch}</Var>
                        </T>
                      </div>
                    </div>
                  ) : null}
                  <div className="flex min-w-0 items-center gap-2">
                    <FileDiffIcon className="size-3 shrink-0 stroke-muted-foreground" />
                    <div className="min-w-0 flex items-baseline gap-1 truncate text-foreground/75">
                      {gt`${plural(
                        { count: detail.changedFiles },
                        {
                          one: gtPart`${{ formatted: detail.changedFiles.toLocaleString() }} file`,
                          other: gtPart`${{ formatted: detail.changedFiles.toLocaleString() }} files`,
                        },
                      )}`}
                      <PullRequestDiffStat
                        additions={detail.additions}
                        deletions={detail.deletions}
                      />
                    </div>
                  </div>
                  {reference !== null && (detail.additions > 0 || detail.deletions > 0) ? (
                    <PullRequestChangeBreakdownRows
                      environmentId={environmentId}
                      reference={reference}
                      className="pl-5 text-foreground/75"
                    />
                  ) : null}
                </div>
              </div>
            ),
          } as const);

  const newThreadSuffix =
    composerTarget === undefined ? (
      <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
    ) : null;
  const trailingAction =
    rowAction === "resolve"
      ? {
          label: gt({ context: "verb, resolves merge conflicts" })`Resolve`,
          pendingLabel: gt`Preparing...`,
          pending: handoff === "conflicts",
          destructive: true,
          suffix: newThreadSuffix,
          tooltip:
            composerTarget === undefined
              ? gt`Check the branch out and resolve the conflicts in a new thread`
              : gt`Resolve the conflicts in this thread`,
          onClick: startResolveConflicts,
        }
      : rowAction === "ready"
        ? {
            label: gt({ context: "verb, marks a draft pull request ready for review" })`Ready`,
            pendingLabel: gt`Marking...`,
            pending: actionPending,
            destructive: false,
            suffix: null,
            tooltip: gt`Mark this ${select(
              { term },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )} as ready for review`,
            onClick: () => void perform("ready"),
          }
        : rowAction === "fix"
          ? {
              label: gt({ context: "verb, fixes failing checks" })`Fix`,
              pendingLabel: gt({ context: "verb, fixes failing checks" })`Fix`,
              pending: handoff === "findings",
              destructive: true,
              suffix:
                handoff === "findings" ? (
                  <Spinner size="xs" aria-label={gt`Preparing fix`} />
                ) : (
                  newThreadSuffix
                ),
              tooltip:
                composerTarget === undefined
                  ? gt`Fix the failing checks in a new thread`
                  : gt`Fix the failing checks in this thread`,
              onClick: startFixChecks,
            }
          : rowAction === "merge"
            ? {
                label: gt({ context: "verb, merges a pull request" })`Merge`,
                pendingLabel: gt`Merging...`,
                pending: actionPending,
                destructive: false,
                suffix: null,
                tooltip: gt`Merge this ${select(
                  { term },
                  {
                    mr: "merge request",
                    cr: "change request",
                    other: "pull request",
                  },
                )} (${select(
                  { method: mergeMethodKey },
                  {
                    merge: "merge",
                    squash: "squash",
                    rebase: "rebase",
                    fastForward: "fast-forward",
                    other: "merge",
                  },
                )})`,
                onClick: () => {
                  setArmedMergeHead(detail?.headSha);
                  setConfirmingMerge(true);
                },
              }
            : null;

  const watching =
    onStopWatching !== undefined && (detail?.state ?? pr?.state ?? "open") === "open";
  const watchControl = (part: "secondary" | "icon") =>
    watching ? (
      <SharedTooltipTrigger
        render={
          <ThreadDetailsControl
            type="button"
            variant="ghost"
            size="sm"
            part={part}
            className="group/watch"
            aria-label={gt`Stop watching #${{ number }}`}
            onClick={onStopWatching}
          />
        }
        label={
          pluginWatchTooltip ?? (
            <>
              <T>
                Watching: the agent wakes when checks finish, someone comments, or the branch
                conflicts. Click to stop.
              </T>
            </>
          )
        }
      >
        <EyeIcon
          aria-hidden
          className={cn(part === "icon" ? "size-3.5" : "size-4", "group-hover/watch:hidden")}
        />
        <EyeOffIcon
          aria-hidden
          className={cn(part === "icon" ? "size-3.5" : "size-4", "hidden group-hover/watch:block")}
        />
      </SharedTooltipTrigger>
    ) : null;

  // The title row wraps to two lines; a conventional-commit prefix eats most of one line.
  const openRow = (text: string, part: "row" | "primary", wrap = false) => (
    <SharedTooltipTrigger
      {...rowTooltip}
      render={
        <ThreadDetailsControl
          type="button"
          variant="ghost"
          size="sm"
          part={wrap ? "title" : part}
          aria-label={openAriaLabel}
          aria-describedby={markHost ? markId : undefined}
          onPointerEnter={opensInBrowser ? undefined : preloadPullRequestDetailPanel}
          onFocus={opensInBrowser ? undefined : preloadPullRequestDetailPanel}
          onClick={onOpen}
          onAuxClick={onOpen}
        />
      }
    >
      {icon}
      <span
        className={cn(
          "min-w-0 flex-1 text-left",
          wrap
            ? "line-clamp-2 whitespace-normal leading-4.5"
            : cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS),
        )}
      >
        {text}
        {/* A row of one line has no line below for the mark. */}
        {markHost && !wrap ? (
          <HostPluginChangeRequestMark
            host={markHost}
            id={markId}
            className="ms-1.5 align-middle"
          />
        ) : null}
      </span>
    </SharedTooltipTrigger>
  );

  const trailingButton = trailingAction ? (
    <SharedTooltipTrigger
      render={
        <ThreadDetailsControl
          type="button"
          variant="ghost"
          size="sm"
          part="meta"
          tone={trailingAction.destructive ? "destructive" : "primary"}
          disabled={actionPending || handoff !== null}
          onClick={trailingAction.onClick}
        />
      }
      label={trailingAction.tooltip}
    >
      {trailingAction.pending ? trailingAction.pendingLabel : trailingAction.label}
      {trailingAction.suffix}
    </SharedTooltipTrigger>
  ) : null;
  // The host's own words for why it would not merge now, in place of the button.
  const mergeBlockedReason =
    opensInBrowser && trailingAction === null && snapshot?.state === "open"
      ? snapshot.mergeBlockedReason
      : undefined;

  const showChecks = detail !== null && checksRollup !== null && !conflicting && !detail.isDraft;

  return (
    <>
      {detail !== null && (showChecks || trailingAction !== null || watching) ? (
        <div className="pb-1.5">
          {openRow(detail.title, "row", true)}
          <div className="flex h-5 min-w-0 items-center gap-0.5 ps-9 pe-2.5 text-xs text-muted-foreground">
            <span aria-hidden className="me-1 shrink-0 tabular-nums">
              #{number}
            </span>
            {showChecks && checksRollup !== null ? (
              <PullRequestChecksPopover
                checksState={checksRollup}
                checks={detail.checks}
                variant="count"
                render={<ThreadDetailsControl part="meta" className="min-w-0 shrink" />}
              />
            ) : null}
            {watchControl("icon")}
            <span className="flex-1" />
            {trailingButton}
          </div>
        </div>
      ) : pluginCard !== null ? (
        <div className="pb-1.5">
          {openRow(pluginCard.title, "row", true)}
          <div className="flex h-5 min-w-0 items-center gap-0.5 ps-9 pe-2.5 text-xs text-muted-foreground">
            <span aria-hidden className="me-1 shrink-0 tabular-nums">
              #{number}
            </span>
            {markHost ? (
              <HostPluginChangeRequestMark host={markHost} id={markId} className="me-1" />
            ) : null}
            {watchControl("icon")}
            <span className="flex-1" />
            {mergeBlockedReason ? (
              <SharedTooltipTrigger
                render={<span className="min-w-0 truncate" />}
                label={gt`Cannot be merged yet: ${{ reason: mergeBlockedReason }}`}
              >
                {mergeBlockedReason}
              </SharedTooltipTrigger>
            ) : null}
            {trailingButton}
          </div>
        </div>
      ) : watching ? (
        <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
          {openRow(label, "primary")}
          <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
          {watchControl("secondary")}
        </div>
      ) : (
        openRow(label, "row")
      )}
      {rowAction === "merge" ? (
        <AlertDialog open={confirmingMerge} onOpenChange={(open) => setConfirmingMerge(open)}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {gt`Merge ${select(
                  { term },
                  {
                    mr: "merge request",
                    cr: "change request",
                    other: "pull request",
                  },
                )}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {gt`This merges #${{ number }} using ${select(
                  { method: mergeMethodKey },
                  {
                    merge: "merge",
                    squash: "squash",
                    rebase: "rebase",
                    fastForward: "fast-forward",
                    other: "merge",
                  },
                )}.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" size="sm" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                size="sm"
                disabled={actionPending}
                onClick={() => {
                  setConfirmingMerge(false);
                  void perform("merge", selectedMergeMethod);
                }}
              >
                <T context="verb, merges a pull request">Merge</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </>
  );
}
