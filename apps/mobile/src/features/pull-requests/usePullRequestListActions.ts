import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import * as Dialog from "../../components/ui/Dialog";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  executeAtomQuery,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type PullRequestAction,
} from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import { environmentProjects } from "../../state/projects";
import { vcsEnvironment } from "../../state/vcs";
import { vcsChangeRequestCheckoutModes } from "@t3tools/client-runtime/state/vcs-capabilities";
import {
  createNewTaskDraft,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { Atom, AsyncResult } from "effect/reactivity";
import { useGT, useMessages, select as gtSelect } from "gt-react-native";
import { use, useRef, useState } from "react";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import type { MenuProps } from "../../components/ui/Menu.types";
import { composerPullRequests } from "../../state/pull-requests";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  canPerformPullRequestAction,
  openOnProviderLabel,
  pullRequestActionLabel,
} from "./pullRequestActions";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  listedChangeRequestChecksOut,
  listedChangeRequestOpensInBrowser,
} from "@t3tools/client-runtime/change-request-links";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { scopedPullRequestListKey, type EnvironmentPullRequestListEntry } from "./pullRequestList";
import { copyPullRequestLink, sharePullRequestLink } from "./pullRequestLink";
import { pullRequestTarget } from "./usePullRequestDiff";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useOpenWorkspaceDetail } from "../layout/useOpenWorkspaceDetail";
import { m as resolveMessage } from "../../i18n/messages";

// Keyed by the ids' text: the caller rebuilds the id array on every environment update, and a new
// atom per array hands back a new Set, re-rendering the whole list.
const writableEnvironmentsAtom = Atom.family((key: string) => {
  const ids: readonly EnvironmentId[] = JSON.parse(key);
  return Atom.make(
    (get) => new Set(ids.filter((id) => get(composerPullRequests.runAction.permissionAtom(id)))),
  );
});

export function usePullRequestListActions(
  environmentIds: readonly EnvironmentId[],
  onChanged: (
    entry: EnvironmentPullRequestListEntry,
    patch: Partial<EnvironmentPullRequestListEntry>,
  ) => void,
) {
  const registry = use(RegistryContext);
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const openDetail = useOpenWorkspaceDetail();
  const writableEnvironments = useAtomValue(
    writableEnvironmentsAtom(JSON.stringify(environmentIds)),
  );
  const run = useAtomCommand(composerPullRequests.runAction, { reportFailure: false });
  const refreshStatus = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  const pending = useRef(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const params = (entry: EnvironmentPullRequestListEntry) => ({
    environmentId: String(entry.environmentId),
    projectId: String(entry.projectId),
    host: entry.host,
    repository: entry.repository,
    number: entry.number,
    initialSummary: entry,
  });
  const perform = async (
    entry: EnvironmentPullRequestListEntry,
    action: PullRequestAction | "request-review",
  ) => {
    const { environmentId } = entry;
    const terminology = sourceControlClients.get(entry.provider).changeRequest;
    if (pending.current) return;
    pending.current = true;
    setBusyKey(scopedPullRequestListKey(entry));
    const result = await settlePromise(async () => {
      const target = pullRequestTarget(params(entry));
      // List rows do not subscribe to expensive detail reads.
      const response = await executeAtomQuery(registry, composerPullRequests.detail(target), {
        refresh: true,
        reportFailure: false,
      });
      if (response._tag === "Failure") throw squashAtomCommandFailure(response);
      const pr = response.value;
      if (action === "request-review") {
        if (
          !registry.get(composerPullRequests.requestReviewers.permissionAtom(environmentId)) ||
          pr.state !== "open" ||
          !pr.capabilities.reviewers.request ||
          !pr.viewerPermissions.requestReviewers
        )
          throw new Error(
            gt`Review requests aren't available for this ${gtSelect(
              { term: changeRequestTermKind(terminology) },
              {
                mr: "merge request",
                cr: "change request",
                other: "pull request",
              },
            )}.`,
          );
        openDetail(
          { name: "PullRequest", params: params(entry) },
          { name: "PullRequestReviewers", params: params(entry) },
        );
        return;
      }
      if (
        !registry.get(composerPullRequests.runAction.permissionAtom(environmentId)) ||
        !canPerformPullRequestAction(pr, action)
      )
        throw new Error(
          gt`This action isn't available for this ${gtSelect(
            { term: changeRequestTermKind(terminology) },
            {
              mr: "merge request",
              cr: "change request",
              other: "pull request",
            },
          )}.`,
        );
      const result = await run({ ...target, input: { ...target.input, action } });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      if (result.value !== undefined) return;
      onChanged(
        entry,
        action === "close"
          ? { state: "closed" }
          : action === "reopen"
            ? { state: "open" }
            : { isDraft: action === "draft" },
      );
    });
    pending.current = false;
    setBusyKey(null);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Couldn't update this ${gtSelect(
          { term: changeRequestTermKind(terminology) },
          {
            mr: "merge request",
            cr: "change request",
            other: "pull request",
          },
        )}`,
        cause instanceof Error
          ? (errorDisplayMessage(cause, resolveMessage) ?? cause.message)
          : gt`Try again.`,
      );
    }
  };
  const select = (entry: EnvironmentPullRequestListEntry, action: string) => {
    if (action === "open") {
      selectDetail({ name: "PullRequest", params: params(entry) });
      return;
    }
    if (action === "request-review") {
      void perform(entry, action);
      return;
    }
    if (action === "copy") {
      copyPullRequestLink(entry);
      return;
    }
    if (action === "provider") {
      void tryOpenExternalUrl(entry.url, "pull-request");
      return;
    }
    if (action === "share") {
      sharePullRequestLink(entry);
      return;
    }
    if (action === "checkout") {
      void checkout(entry);
      return;
    }
    const supported = (["close", "reopen", "ready", "draft"] as const).find(
      (value) => value === action,
    );
    if (!supported) return;
    const label = pullRequestActionLabel(
      supported,
      sourceControlClients.get(entry.provider).changeRequest,
      m,
    );
    Dialog.alert(gt`${{ action: label }}?`, `#${entry.number} · ${entry.title}`, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: label,
        style: supported === "close" ? "destructive" : "default",
        onPress: () => void perform(entry, supported),
      },
    ]);
  };
  // Atelier fork: a host plugin's pull request has no screen here, so its row starts the thread
  // on it, which checks it out in its own worktree when the first message is sent.
  const checkout = async (entry: EnvironmentPullRequestListEntry) => {
    // A second tap while the status refreshes would open a second draft.
    if (pending.current) return;
    pending.current = true;
    await openCheckoutDraft(entry).finally(() => {
      pending.current = false;
    });
  };
  const openCheckoutDraft = async (entry: EnvironmentPullRequestListEntry) => {
    if (!readEnvironmentScope(entry.environmentId, AuthSourceControlWriteScope)) {
      Dialog.alert(
        gt`Couldn't open a thread`,
        gt`Checking out requires source control write access.`,
      );
      return;
    }
    // The composer has no other place to check it out: without a worktree it would start the
    // thread on the project folder as it is.
    const cwd = registry.get(
      environmentProjects.projectAtom({
        environmentId: entry.environmentId,
        projectId: entry.projectId,
      }),
    )?.workspaceRoot;
    const status =
      cwd === undefined
        ? undefined
        : await refreshStatus({
            environmentId: entry.environmentId,
            input: { cwd, omitResult: false },
          });
    if (
      status?._tag === "Success" &&
      !("omitted" in status.value) &&
      !vcsChangeRequestCheckoutModes(status.value).includes("worktree")
    ) {
      Dialog.alert(
        gt`Couldn't open a thread`,
        gt`${gtSelect(
          { term: changeRequestTermKind(sourceControlClients.get(entry.provider).changeRequest) },
          {
            mr: "This repository can't check out merge requests in a separate worktree.",
            cr: "This repository can't check out change requests in a separate worktree.",
            other: "This repository can't check out pull requests in a separate worktree.",
          },
        )}`,
      );
      return;
    }
    await waitForComposerDraftsLoaded();
    const draftKey = createNewTaskDraft({
      environmentId: entry.environmentId,
      projectId: entry.projectId,
    });
    updateComposerDraftSettings(draftKey, {
      workspaceSelection: {
        mode: "worktree",
        branch: entry.headBranch,
        worktreePath: null,
        startFromOrigin: false,
        pullRequestReference: entry.url,
      },
    });
    navigation.dispatch(
      StackActions.push("Thread", {
        draft: { draftId: draftKey, title: `#${entry.number} · ${entry.title}` },
      }),
    );
  };
  const actions = (entry: EnvironmentPullRequestListEntry): MenuProps["actions"] => {
    const terminology = sourceControlClients.get(entry.provider).changeRequest;
    // Atelier fork: a host plugin's pull request opens on its host and has no actions here yet.
    const link: MenuProps["actions"] = [
      {
        id: "share",
        title: gt`Share…`,
        image: "square.and.arrow.up",
      },
      { id: "copy", title: gt`Copy link`, image: "link" },
      {
        id: "provider",
        title: openOnProviderLabel(entry.provider, m),
        image: "safari",
      },
    ];
    if (listedChangeRequestOpensInBrowser(entry))
      return listedChangeRequestChecksOut(entry)
        ? [
            {
              id: "checkout",
              title: gt`Check out in a separate worktree`,
              image: "arrow.triangle.branch",
            },
            ...link,
          ]
        : link;
    return [
      {
        id: "open",
        title: gt`Open ${gtSelect(
          { term: changeRequestTermKind(terminology) },
          {
            mr: "merge request",
            cr: "change request",
            other: "pull request",
          },
        )}`,
        image: "arrow.up.right",
      },
      ...(writableEnvironments.has(entry.environmentId) && entry.state === "open"
        ? [
            {
              id: "request-review",
              title: gt`Request review`,
              image: "person.badge.plus",
            },
            {
              id: entry.isDraft ? "ready" : "draft",
              title: entry.isDraft ? gt`Mark ready for review` : gt`Convert to draft`,
              image: "pencil",
            },
            {
              id: "close",
              title: pullRequestActionLabel("close", terminology, m),
              image: "xmark",
              attributes: { destructive: true },
            },
          ]
        : writableEnvironments.has(entry.environmentId) && entry.state === "closed"
          ? [
              {
                id: "reopen",
                title: pullRequestActionLabel("reopen", terminology, m),
                image: "arrow.clockwise",
              },
            ]
          : []),
      ...link,
    ];
  };
  return { actions, select, busyKey };
}
