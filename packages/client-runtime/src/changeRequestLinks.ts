import type {
  EnvironmentId,
  ProjectId,
  PullRequestRef,
  RepositoryIdentity,
} from "@t3tools/contracts";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import type { ChangeRequestLink } from "@t3tools/source-control-core/shared/definition";

import { sourceControlClients } from "./sourceControlClients.ts";

interface ChangeRequestProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

/** The project whose own repository holds the change request, not just one on its host. */
export function findProjectForChangeRequest<Project extends ChangeRequestProject>(
  projects: ReadonlyArray<Project>,
  link: ChangeRequestLink,
): Project | undefined {
  return projects.find((project) => {
    const identity = project.repositoryIdentity;
    return (
      identity?.provider !== undefined &&
      sourceControlClients.get(identity.provider).isChangeRequestInRepository(identity, link)
    );
  });
}

/** Prefers the project checked out from the link's repository, else lends any project on its host. */
export function findProjectOnChangeRequestHost<Project extends ChangeRequestProject>(
  projects: ReadonlyArray<Project>,
  link: ChangeRequestLink,
): Project | undefined {
  return (
    findProjectForChangeRequest(projects, link) ??
    projects.find((project) => {
      const identity = project.repositoryIdentity;
      return (
        identity?.provider !== undefined &&
        sourceControlClients.get(identity.provider).canReadChangeRequestOnHost(identity, link)
      );
    })
  );
}

/**
 * Where every client opens a change request link in the app, or null for the browser. A link
 * opened into a pull request view may borrow any project on its host, so a mirror's or a
 * sibling repository's link still opens in the app.
 */
export function resolveChangeRequestLinkTarget<Project extends ChangeRequestProject>({
  url,
  projects,
  configLoaded,
  environmentId,
  projectId,
  primaryEnvironmentId,
  lendHostProject,
}: {
  url: string;
  projects: ReadonlyArray<Project>;
  configLoaded: (environmentId: EnvironmentId) => boolean;
  /** The link's own environment; without one, any environment that reads change requests. */
  environmentId?: EnvironmentId | undefined;
  /** The project the link came from, tried first. */
  projectId?: ProjectId | undefined;
  primaryEnvironmentId?: EnvironmentId | null | undefined;
  lendHostProject: boolean;
}): {
  readonly project: Project;
  readonly repository: string;
  readonly number: number;
  readonly host?: string;
} | null {
  const parsed = sourceControlClients.parseChangeRequestUrl(url);
  // Atelier fork: a host plugin's change requests have no view in the app yet.
  if (parsed === null || parsed.definition.changeRequestsOpenInBrowser === true) return null;
  const { link } = parsed;
  // Matching remotes do not make project ids usable outside the link's environment.
  const candidates = (
    environmentId === undefined
      ? projects.filter((project) => configLoaded(project.environmentId))
      : projects.filter((project) => project.environmentId === environmentId)
  ).sort(
    (left, right) =>
      Number(right.id === projectId) - Number(left.id === projectId) ||
      Number(right.environmentId === primaryEnvironmentId) -
        Number(left.environmentId === primaryEnvironmentId),
  );
  const project =
    findProjectForChangeRequest(candidates, link) ??
    (lendHostProject
      ? (findProjectOnChangeRequestHost(candidates, link) ??
        // A folder of several repositories has no remote of its own; the server reads its
        // pull requests through its tracked folders.
        candidates.find((candidate) => candidate.id === projectId && !candidate.repositoryIdentity))
      : undefined);
  if (project === undefined || !configLoaded(project.environmentId)) return null;
  return {
    project,
    repository: link.repository,
    number: link.number,
    host: link.authority ?? link.host,
  };
}

export function resolvePullRequestPreviewTarget({
  environmentId,
  projects,
  pullRequestsEnabled,
  url,
  projectId,
}: {
  environmentId: EnvironmentId | null;
  projects: ReadonlyArray<ChangeRequestProject>;
  pullRequestsEnabled: boolean;
  url: string;
  projectId?: ProjectId | undefined;
}): { environmentId: EnvironmentId; input: PullRequestRef } | null {
  if (!pullRequestsEnabled || environmentId === null) return null;
  const found = sourceControlClients.parseChangeRequestUrl(url);
  // Atelier fork: the server cannot read a host plugin's change request for a preview.
  if (found === null || found.definition.changeRequestsOpenInBrowser === true) return null;
  const parsed = found.link;
  const candidates = projects.filter((candidate) => candidate.environmentId === environmentId);
  const project =
    findProjectForChangeRequest(candidates, parsed) ??
    candidates.find((candidate) => candidate.id === projectId && !candidate.repositoryIdentity);
  if (project === undefined) return null;
  return {
    environmentId,
    input: {
      projectId: project.id,
      host: parsed.authority ?? parsed.host,
      repository:
        sourceControlClients.repositorySelector(project.repositoryIdentity) ?? parsed.repository,
      number: parsed.number,
    },
  };
}

function trimmedRepositoryPath(path: string): string {
  return canonicalRepositoryPath(path.replace(/^\/+|\/+$/g, ""));
}

function webUrlRepositoryPath(webUrl: string | undefined): string | null {
  if (webUrl === undefined) return null;
  try {
    const path = trimmedRepositoryPath(new URL(webUrl).pathname);
    return path === "" ? null : path;
  } catch {
    return null;
  }
}

/** The project host's browser URL for one of its change requests, before its detail loads. */
export function projectChangeRequestUrl(
  identity: RepositoryIdentity | null | undefined,
  repository: string,
  number: number,
): string | null {
  if (identity?.provider === undefined) return null;
  const [host, ...path] = identity.canonicalKey.split("/");
  if (!host) return null;
  // The RPC selector can be shorter than the browser path (Azure's `web` for
  // `org/project/_git/web`), so the project's own repository uses its full key. A host
  // mounted under a path prefix names it with that prefix, which only its webUrl carries.
  const ownRepository =
    sourceControlClients.repositorySelector(identity) === repository ||
    webUrlRepositoryPath(identity.webUrl) === trimmedRepositoryPath(repository);
  return sourceControlClients.get(identity.provider).changeRequestUrl({
    host,
    repository: ownRepository ? path.join("/") : repository,
    number,
    remoteUrl: identity.locator.remoteUrl.trim(),
    ...(ownRepository && identity.webUrl !== undefined ? { webUrl: identity.webUrl } : {}),
  });
}

export function projectCommitUrl(
  identity: RepositoryIdentity | null | undefined,
  sha: string,
): string | null {
  if (identity?.provider === undefined) return null;
  const [host, ...path] = identity.canonicalKey.split("/");
  if (!host) return null;
  return (
    sourceControlClients.get(identity.provider).commitUrl?.({
      host,
      repository: path.join("/"),
      sha,
      remoteUrl: identity.locator.remoteUrl.trim(),
      ...(identity.webUrl !== undefined ? { webUrl: identity.webUrl } : {}),
    }) ?? null
  );
}

/** Atelier fork: whether a listed change request of that provider kind opens in the browser. */
export function listedChangeRequestOpensInBrowser(entry: {
  readonly url: string;
  readonly provider?: string | undefined;
}): boolean {
  // The row names its provider; a plugin's link pattern can also match a built-in host's links.
  const host = entry.provider === undefined ? undefined : sourceControlClients.find(entry.provider);
  return host === undefined
    ? changeRequestOpensInBrowser(entry.url)
    : host.changeRequestsOpenInBrowser === true;
}

/**
 * Atelier fork: whether a change request named by a link, or one on the host of that kind, has
 * no view in the app: a host plugin's. Such a one opens in the browser.
 */
export function changeRequestOpensInBrowser(
  reference: string,
  hostKind?: string | null | undefined,
): boolean {
  const host =
    sourceControlClients.findByChangeRequestUrl(reference) ??
    (hostKind == null ? undefined : sourceControlClients.find(hostKind));
  return host?.changeRequestsOpenInBrowser === true;
}

/** Atelier fork: whether a listed host plugin's change request can be checked out for a thread. */
export function listedChangeRequestChecksOut(entry: {
  readonly url: string;
  readonly provider?: string | undefined;
  readonly state: string;
}): boolean {
  const host =
    entry.provider === undefined
      ? sourceControlClients.findByChangeRequestUrl(entry.url)
      : sourceControlClients.find(entry.provider);
  // Only an open one's branch holds its code.
  return entry.state === "open" && host?.readsChangeRequestByNumber === true;
}

/**
 * Atelier fork: whether a reference to check out names a host plugin's change request on another
 * host than the project's, which the project's host cannot read.
 */
export function changeRequestOnOtherPluginHost(
  reference: string,
  hostKind: string | null | undefined,
): boolean {
  const host = sourceControlClients.findByChangeRequestUrl(reference);
  return host?.changeRequestsOpenInBrowser === true && host.kind !== hostKind;
}
