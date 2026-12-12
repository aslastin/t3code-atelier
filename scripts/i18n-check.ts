#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { withAtelierCatalogCheck } from "./atelier-i18n-catalogs.ts";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");
let failed = false;

// gt's own version check globs every package.json below the repository, worktrees in `.t3`
// included, so the configs skip it; the pair it keeps in step is compared here instead.
const dependencies = (app: string): Record<string, string> =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(root, app, "package.json"), "utf8")).dependencies;
const gtReact = dependencies("apps/web")["gt-react"];
const gtReactNative = dependencies("apps/mobile")["gt-react-native"];
if (gtReact !== gtReactNative) {
  failed = true;
  console.error(
    `gt-react ${gtReact} and gt-react-native ${gtReactNative} must be the same version`,
  );
}

for (const app of APPS) {
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  const gt = withAtelierCatalogCheck(NodeChildProcess.spawnSync)(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", "--check"],
    { cwd: NodePath.join(root, app), encoding: "utf8" },
  );
  if (gt.status !== 0) {
    failed = true;
    console.error(`${app}: catalogs are out of date\n${gt.stdout}${gt.stderr}`);
  }
}

if (failed) {
  console.error(
    "\nRun `vp run i18n:generate` in the app, then translate any new keys in every locale catalog.",
  );
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
