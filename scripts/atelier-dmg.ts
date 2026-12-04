#!/usr/bin/env node
// Builds the Atelier DMG as <upstream version>+atelier.<N>; see "Rebuild and update" in ATELIER.md.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };

class AtelierDmgError extends Schema.TaggedError<AtelierDmgError>()("AtelierDmgError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const buildAtelierDmg = Effect.fn("atelier-dmg.build")(function* () {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const repoRoot = path.dirname(import.meta.dirname);

  // The release workflow runs the same script, so both name the same version for a commit.
  const buildNumber = (yield* spawner.string(
    ChildProcess.make(
      "sh",
      [path.join(repoRoot, "scripts/atelier-build-number.sh"), "--from-main"],
      {
        cwd: repoRoot,
        stderr: "inherit",
      },
    ),
  )).trim();
  if (!/^[1-9]\d*$/.test(buildNumber)) {
    return yield* new AtelierDmgError({
      reason:
        buildNumber === ""
          ? "No build number, see the reason above."
          : `scripts/atelier-build-number.sh printed "${buildNumber}", not a build number.`,
    });
  }
  const version = `${desktopPackageJson.version}+atelier.${buildNumber}`;
  yield* Console.log(`[atelier-dmg] building T3 Code (Atelier) ${version}`);

  const extraArgs = (yield* HostProcess.Arguments).slice(2);
  // The web client compiles its version in, and pairs only with a matching fork server.
  // --wizard could choose to skip the build after this check.
  if (extraArgs.some((arg) => /^--(skip-build|(no-)?wizard)(=|$)/u.test(arg))) {
    return yield* new AtelierDmgError({
      reason: "--skip-build and --wizard could package a client built without the Atelier version.",
    });
  }
  const exitCode = yield* ChildProcess.make(
    yield* HostProcess.ExecutablePath,
    [
      path.join(repoRoot, "scripts/build-desktop-artifact.ts"),
      "--platform",
      "mac",
      "--target",
      "dmg",
      "--build-version",
      version,
      ...extraArgs,
    ],
    {
      cwd: repoRoot,
      // Overrides an inherited T3CODE_DESKTOP_SKIP_BUILD for the same reason.
      env: { T3CODE_DESKTOP_SKIP_BUILD: "false" },
      extendEnv: true,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  ).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.scoped,
  );
  if (exitCode !== 0) {
    return yield* new AtelierDmgError({ reason: `DMG build failed with exit code ${exitCode}.` });
  }
});

if (import.meta.main) {
  buildAtelierDmg().pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
