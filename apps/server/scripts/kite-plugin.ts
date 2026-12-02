// @effect-diagnostics nodeBuiltinImport:off - A dev helper that writes folders and prints paths.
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
writeFakeHostPlugin(hostPlugin, { findByNumber: true, actions: true });
makeFakeRepository(repo, {
  "README.md": "# Kite demo\n",
  "src/index.ts": 'export const greeting = "hello";\n',
});
// Perch serves a Kite repository whose remote it matches.
NodeFS.writeFileSync(NodePath.join(repo, ".kite", "remote"), "kite://demo\n");
process.stdout.write(
  [
    `VCS plugin:  ${plugin}`,
    `Host plugin: ${hostPlugin}`,
    `Repository:  ${repo}`,
    "Import both plugins in Settings → Source control, then add the repository as a project.",
    "",
  ].join("\n"),
);
