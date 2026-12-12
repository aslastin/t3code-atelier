// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- A dev helper that writes folders and prints paths.
/**
 * Writes the Kite and Perch test plugins and a Kite repository for trying VCS and host plugins
 * in a dev app: `vp run --filter t3 kite-plugin <folder>`, then import `<folder>/plugin` and
 * `<folder>/host-plugin` in Settings → Source control and add `<folder>/repo` as a project.
 * Both keep everything in plain files, so each feature can be tried without a real VCS or host.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  makeFakeRepository,
  setFakeListedChangeRequests,
  setFakeServerBranch,
  writeFakeHostPlugin,
  writeFakeVcsPlugin,
} from "../src/plugins/testing/fakeVcsPlugin.ts";

const target = process.argv[2];
if (target === undefined || target.trim() === "") {
  process.stderr.write("Usage: kite-plugin <folder>\n");
  process.exit(1);
}
const folder = NodePath.resolve(target);
const plugin = NodePath.join(folder, "plugin");
const hostPlugin = NodePath.join(folder, "host-plugin");
const repo = NodePath.join(folder, "repo");
for (const path of [plugin, hostPlugin, repo]) {
  if (NodeFS.existsSync(path) && NodeFS.readdirSync(path).length > 0) {
    process.stderr.write(`${path} already holds files; choose an empty folder.\n`);
    process.exit(1);
  }
}
writeFakeVcsPlugin(plugin, { remotes: true });
writeFakeHostPlugin(hostPlugin, { findByNumber: true, actions: true, list: true });
// What Perch's list prints for the Pull requests page; its check signs in as wren.
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const demoRow = (
  number: number,
  title: string,
  login: string,
  fields: Record<string, unknown> = {},
) => ({
  number,
  url: `https://perch.example/demo/review/${number}`,
  title,
  state: "open" as const,
  author: { login },
  head: `feature/${number}`,
  base: "main",
  updatedAt: daysAgo(number % 7),
  ...fields,
});
setFakeListedChangeRequests(hostPlugin, [
  demoRow(101, "Add a nest index", "wren", {
    draft: true,
    labels: [{ name: "feature", color: "0e8a16" }],
    checks: "pending",
  }),
  demoRow(102, "Tidy the perch config", "robin", {
    reviewRequested: true,
    review: "review-required",
    checks: "failing",
    coauthors: ["wren"],
  }),
  demoRow(103, "Faster feather sync", "jay", {
    author: { login: "jay", name: "Jay Bird" },
    review: "approved",
    checks: "passing",
    labels: [{ name: "performance", color: "1d76db" }],
  }),
  demoRow(104, "Fix branch search", "robin", { reviewRequested: true }),
  demoRow(105, "Old migration", "wren", { state: "merged" }),
  demoRow(106, "Abandoned idea", "jay", { state: "closed" }),
]);
makeFakeRepository(repo, {
  "README.md": "# Kite demo\n",
  "src/index.ts": 'export const greeting = "hello";\n',
});
// Perch serves a Kite repository whose remote it matches.
NodeFS.writeFileSync(NodePath.join(repo, ".kite", "remote"), "kite://demo\n");
// The open rows' branches are on the server, with their code, for starting a thread on one.
for (const number of [101, 102, 103, 104])
  setFakeServerBranch(repo, `feature/${number}`, {
    "README.md": "# Kite demo\n",
    "src/index.ts": `export const greeting = "hello from #${number}";\n`,
  });
process.stdout.write(
  [
    `VCS plugin:  ${plugin}`,
    `Host plugin: ${hostPlugin}`,
    `Repository:  ${repo}`,
    "Import both plugins in Settings → Source control, then add the repository as a project.",
    "",
  ].join("\n"),
);
