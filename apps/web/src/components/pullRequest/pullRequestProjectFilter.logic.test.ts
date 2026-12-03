import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { pullRequestFilterProjects } from "@t3tools/client-runtime/pull-request-project-filter";

const cups = EnvironmentId.make("env-cups");
const nucbox = EnvironmentId.make("env-nucbox");
const labels = new Map([
  [cups, "cups"],
  [nucbox, "nucbox-1"],
]);

function project(
  id: string,
  environmentId = nucbox,
  canonicalKey: string | null = "github.com/pingdotgg/t3code",
) {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "t3code",
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: canonicalKey === null ? null : { canonicalKey },
    faviconPath: `${id}/favicon.png`,
  };
}

describe("pull request project filter choices", () => {
  it("collapses three checkouts on one server without dropping another server's copy", () => {
    const projects = [
      project("main"),
      project("worktree-1"),
      project("worktree-2"),
      project("main", cups),
    ];

    const choices = pullRequestFilterProjects(projects, labels);

    expect(choices.map(({ id, environmentId, title }) => ({ id, environmentId, title }))).toEqual([
      { id: "main", environmentId: cups, title: "t3code · cups" },
      { id: "main", environmentId: nucbox, title: "t3code · nucbox-1" },
    ]);
    expect(choices[1]?.workspaceRoot).toBe("/work/main");
    expect(choices[1]?.faviconPath).toBe("main/favicon.png");
  });

  it("offers each folder of a repository its host lists by folder, a checkout of one once", () => {
    const folder = (id: string, root: string, workspaceRoot: string, environmentId = nucbox) => ({
      ...project(id, environmentId),
      title: id,
      workspaceRoot,
      repositoryIdentity: { canonicalKey: "kite://mono", rootPath: root },
    });
    const projects = [
      folder("mono", "/mono", "/mono"),
      folder("a", "/mono", "/mono/a"),
      folder("b", "/mono", "/mono/b"),
      folder("a-copy", "/mono-2", "/mono-2/a"),
      folder("b-cups", "/mono", "/mono/b", cups),
      folder("c-cups", "/mono", "/mono/c", cups),
    ];
    const ids = (listsByFolder?: (project: (typeof projects)[number]) => boolean) =>
      pullRequestFilterProjects(projects, labels, undefined, listsByFolder).map(({ id }) => id);

    expect(ids()).toEqual(["b-cups", "mono"]);
    // The host reported one folder; the others of its repository follow, on every server.
    expect(ids((project) => project.id === "a")).toEqual(["a", "b", "b-cups", "c-cups", "mono"]);
  });
});
