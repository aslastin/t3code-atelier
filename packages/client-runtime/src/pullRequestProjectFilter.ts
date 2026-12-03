import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

interface FilterProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly repositoryIdentity?:
    | { readonly canonicalKey?: string | undefined; readonly rootPath?: string | undefined }
    | null
    | undefined;
  readonly title: string;
  readonly workspaceRoot: string;
}

/** Atelier fork: a project's folder within its checkout, `/`-separated and `""` at the root. */
export function pullRequestProjectFolder(
  project: Pick<FilterProject, "repositoryIdentity" | "workspaceRoot">,
): string {
  const trim = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "");
  const root = project.repositoryIdentity?.rootPath;
  if (!root) return "";
  const base = trim(root);
  const inner = trim(project.workspaceRoot);
  return inner.startsWith(`${base}/`) ? inner.slice(base.length + 1) : "";
}

function distinguishTitles<Project extends FilterProject>(
  projects: ReadonlyArray<Project>,
  suffix: (project: Project) => string,
) {
  const counts = new Map<string, number>();
  for (const project of projects) {
    counts.set(project.title, (counts.get(project.title) ?? 0) + 1);
  }
  return projects.map((project) =>
    (counts.get(project.title) ?? 0) > 1
      ? { ...project, title: `${project.title} · ${suffix(project)}` }
      : project,
  );
}

export function pullRequestFilterProjects<Project extends FilterProject>(
  projects: ReadonlyArray<Project>,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
  selectedProject?: Pick<FilterProject, "id" | "environmentId">,
  /** Atelier fork: whether the host lists this project by its folder. */
  listsByFolder?: (project: Project) => boolean,
) {
  const repositoryOf = (project: Project) =>
    project.repositoryIdentity?.canonicalKey?.toLowerCase();
  // Atelier fork: such a host lists each folder of the repository apart, so each is a choice.
  const byFolder = new Set(
    projects
      .filter((project) => listsByFolder?.(project) === true)
      .map((project) => JSON.stringify([project.environmentId, repositoryOf(project)])),
  );
  const byRepository = new Map<string, Project>();
  for (const project of projects) {
    const repository = repositoryOf(project);
    const key = JSON.stringify([
      project.environmentId,
      repository
        ? byFolder.has(JSON.stringify([project.environmentId, repository]))
          ? ["repository", repository, pullRequestProjectFolder(project)]
          : ["repository", repository]
        : ["project", project.id],
    ]);
    const selected =
      project.id === selectedProject?.id && project.environmentId === selectedProject.environmentId;
    if (!byRepository.has(key) || selected) byRepository.set(key, project);
  }

  const byServer = distinguishTitles(
    [...byRepository.values()],
    (project) => environmentLabels.get(project.environmentId) ?? project.environmentId,
  );
  const byPath = distinguishTitles(byServer, (project) => project.workspaceRoot);
  const byEnvironment = distinguishTitles(byPath, (project) => project.environmentId);
  return distinguishTitles(byEnvironment, (project) => project.id).sort((left, right) =>
    left.title.localeCompare(right.title),
  );
}
