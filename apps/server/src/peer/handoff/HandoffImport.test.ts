import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId, parseAttachmentFileExtension } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:other",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(Layer.mock(HandoffGit.HandoffGit)({})),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect.each([
  { name: "the project's folder inside the checkout", hasFolder: true },
  { name: "the checkout root when the bundle has no such folder", hasFolder: false },
])("binds a thread whose project is a repository subfolder to $name", ({ hasFolder }) => {
  const checkouts: string[] = [];
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const repo = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-repo-" }),
    );
    const project = path.join(repo, "apps", "web");
    yield* fileSystem.makeDirectory(path.join(repo, ".git"));
    yield* fileSystem.makeDirectory(project, { recursive: true });
    const attachmentId = createPendingAttachmentId("bundle");
    yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(
        config.attachmentsDir,
        `${attachmentId}.${parseAttachmentFileExtension(attachmentId)}`,
      ),
      "",
    );
    yield* owners.record(attachmentId, "client:sender");

    const imported = yield* handoffs.applyBundle({
      projectId: ProjectId.make("project-1"),
      repoRoot: project,
      handoffId: hasFolder ? "handoff-with-folder" : "handoff-without-folder",
      uploadOwner: "client:sender",
      fenced: false,
      bundle: { attachmentId, branch: "feature", tip: "", snapshot: "" },
    });

    const [checkout] = checkouts;
    expect(imported.worktreePath).toBe(hasFolder ? path.join(checkout!, "apps", "web") : checkout);
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(
          Layer.effect(
            HandoffGit.HandoffGit,
            Effect.map(FileSystem.FileSystem, (fileSystem) =>
              HandoffGit.HandoffGit.of({
                canPack: () => Effect.die("unused"),
                pack: () => Effect.die("unused"),
                apply: (input) =>
                  fileSystem
                    .makeDirectory(
                      hasFolder ? `${input.worktreePath}/apps/web` : input.worktreePath,
                      { recursive: true },
                    )
                    .pipe(
                      Effect.orDie,
                      Effect.map(() => {
                        checkouts.push(input.worktreePath);
                        return { branch: input.branch, undo: Effect.void };
                      }),
                    ),
              }),
            ),
          ),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
});
