import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ensurePluginCheckpointTable,
  filterPatch,
  hasNativeCheckpointsIn,
  patchToNumstat,
  pluginCheckpointsWithPrefixes,
  readReviewPatch,
  reviewFileKey,
} from "./pluginCheckpoints.ts";

it.effect("reads checkpoint records for cleanup, and fails when they cannot be read", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const prefix = "refs/t3/checkpoints/thread/turn/";
    // A database no plugin ever wrote to has no table: nothing is recorded.
    assert.isFalse(yield* hasNativeCheckpointsIn(["/checkout"]));
    assert.deepStrictEqual(yield* pluginCheckpointsWithPrefixes(new Set([prefix])), []);

    // A table that cannot be read is not "nothing recorded": cleanup keeps the checkout.
    yield* sql`CREATE TABLE atelier_vcs_plugin_checkpoint_records (repository_root TEXT)`;
    yield* sql`INSERT INTO atelier_vcs_plugin_checkpoint_records VALUES ('/checkout')`;
    assert.strictEqual(
      (yield* hasNativeCheckpointsIn(["/checkout"]).pipe(Effect.flip))._tag,
      "SqlError",
    );
    yield* sql`DROP TABLE atelier_vcs_plugin_checkpoint_records`;

    yield* ensurePluginCheckpointTable();
    const record = (root: string, ref: string, strategy: string) => sql`
      INSERT INTO atelier_vcs_plugin_checkpoint_records
        (repository_root, checkpoint_ref, plugin_id, strategy, revision, created_at)
      VALUES (${root}, ${ref}, 'kite', ${strategy}, 'r1', '2026-01-01T00:00:00.000Z')
    `;
    yield* record("/checkout", `${prefix}0`, "native");
    yield* record("/checkout", `${prefix}12`, "full");
    yield* record("/checkout", `${prefix}pre-rewind`, "full");
    yield* record("/other", "refs/t3/checkpoints/another/turn/3", "full");
    assert.isTrue(yield* hasNativeCheckpointsIn(["/elsewhere", "/checkout"]));
    assert.isFalse(yield* hasNativeCheckpointsIn(["/other"]));
    assert.sameMembers(
      (yield* pluginCheckpointsWithPrefixes(new Set([prefix]))).map((row) => row.checkpointRef),
      [`${prefix}0`, `${prefix}12`],
    );
    // No deleted thread to look for: the table is not read at all.
    assert.deepStrictEqual(
      yield* pluginCheckpointsWithPrefixes(new Set()).pipe(
        Effect.provideService(SqlClient.SqlClient, (() =>
          Effect.die("read without a prefix")) as unknown as SqlClient.SqlClient),
      ),
      [],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it("filters a pure rename whose header splits two ways by its rename lines", () => {
  const rename = [
    "diff --git a/dir b/old.txt b/dst.txt",
    "similarity index 100%",
    "rename from dir b/old.txt",
    "rename to dst.txt",
    "",
  ].join("\n");
  const quoted = [
    'diff --git "a/caf\\303\\251.txt" b/x.txt',
    "similarity index 100%",
    'rename from "caf\\303\\251.txt"',
    "rename to x.txt",
    "",
  ].join("\n");
  // U+2028 is part of a name, not a line break, even as its first character.
  const leading = [
    "diff --git a/\u2028foo b/bar b/new",
    "similarity index 100%",
    "rename from \u2028foo b/bar",
    "rename to new",
    "",
  ].join("\n");
  const separated = [
    "diff --git a/one.txt b/part\u2028two",
    "similarity index 100%",
    "rename from one.txt",
    "rename to part\u2028two",
    "",
  ].join("\n");
  const patch = rename + quoted + separated + leading;
  assert.strictEqual(filterPatch(patch, new Set(["dir b/old.txt"])), rename);
  assert.strictEqual(filterPatch(patch, new Set(["dst.txt"])), rename);
  assert.strictEqual(filterPatch(patch, new Set(["dir"])), "");
  assert.strictEqual(filterPatch(patch, new Set(["café.txt"])), quoted);
  assert.strictEqual(filterPatch(patch, new Set(["part\u2028two"])), separated);
  assert.strictEqual(filterPatch(patch, new Set(["part"])), "");
  assert.strictEqual(filterPatch(patch, new Set(["\u2028foo b/bar"])), leading);
  assert.strictEqual(filterPatch(patch, new Set(["bar b/new"])), "");
  // A combined diff after a section is no part of it, so filtering for that file leaves it out.
  const combined = ["diff --cc z", "--- a/z", "+++ b/z", "@@@ -1,1 -1,1 +1,1 @@@", "++z", ""].join(
    "\n",
  );
  assert.strictEqual(filterPatch(rename + combined, new Set(["dst.txt"])), rename);
});

it("counts a text line that mentions a binary patch as text", () => {
  const patch = [
    "diff --git a/a.txt b/a.txt",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -0,0 +1 @@",
    "+prefix\u2028GIT binary patch\u2028suffix",
    "",
  ].join("\n");
  assert.strictEqual(patchToNumstat(patch), "1\t0\ta.txt\0");
});

it("reads the diff panel's file list from a patch, one file's sections at a time", () => {
  const modified = ["diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -1 +1 @@", "-x", "+y", ""].join(
    "\n",
  );
  const copied = [
    "diff --git a/a b/z",
    "similarity index 100%",
    "copy from a",
    "copy to z",
    "",
  ].join("\n");
  // A file replaced by a link is a deletion and an addition of one path, as one file.
  const retyped = [
    "diff --git a/l b/l",
    "deleted file mode 100644",
    "--- a/l",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-text",
    "diff --git a/l b/l",
    "new file mode 120000",
    "--- /dev/null",
    "+++ b/l",
    "@@ -0,0 +1 @@",
    "+target",
    "",
  ].join("\n");
  const read = readReviewPatch(modified + copied + retyped);
  // A copy leaves its source in place: it is no rename.
  assert.deepStrictEqual(
    [...read.files.values()].map((file) => [file.path, file.previousPath, file.changeType]),
    [
      ["a", null, "change"],
      ["z", "a", "change"],
      ["l", null, "change"],
    ],
  );
  assert.strictEqual(read.sections.get(reviewFileKey("z", "a")), copied);
  assert.strictEqual(read.sections.get(reviewFileKey("a", null)), modified);
  assert.strictEqual(read.sections.get(reviewFileKey("l", null)), retyped);
  assert.strictEqual(read.unreadable, 0);
  // Custom prefixes, or text that is no patch, leave parts no file names.
  assert.strictEqual(
    readReviewPatch("diff --git old/f new/f\n--- old/f\n+++ new/f\n").unreadable,
    1,
  );
  assert.strictEqual(readReviewPatch("1 file changed, 1 insertion(+)\n").unreadable, 1);
  // A combined diff after a file is a part of its own, not more lines of that file.
  const combined = readReviewPatch(
    modified +
      ["diff --cc z", "index 1,2..3", "@@@ -1,1 -1,1 +1,1 @@@", "- x", " -y", "++z", ""].join("\n"),
  );
  assert.strictEqual(combined.unreadable, 1);
  assert.deepStrictEqual(
    [...combined.files.values()].map((file) => [file.path, file.additions, file.deletions]),
    [["a", 1, 1]],
  );
  assert.strictEqual(readReviewPatch("\n").unreadable, 0);
  // With whitespace ignored, a plugin may name a file whose changes were all whitespace; Git
  // leaves such a file out, and so does the panel.
  const blank = ["diff --git a/w b/w", "--- a/w", "+++ b/w", ""].join("\n");
  const withBlank = readReviewPatch(blank + modified);
  assert.deepStrictEqual([...withBlank.files.keys()], [reviewFileKey("a", null)]);
  assert.strictEqual(withBlank.text, modified);
  assert.strictEqual(withBlank.unreadable, 0);
  // A plugin may end every line with CRLF; the file is still `a`.
  const crlf = readReviewPatch(modified.replaceAll("\n", "\r\n"));
  assert.deepStrictEqual([...crlf.files.keys()], [reviewFileKey("a", null)]);
  // The panel finds a file by its prefixed name, so a section without prefixes is unreadable.
  const unprefixed = readReviewPatch("diff --git f f\nold mode 100644\nnew mode 100755\n");
  assert.strictEqual(unprefixed.unreadable, 1);
  assert.strictEqual(unprefixed.files.size, 0);
  // " b/" inside a quoted name is no prefix of the second path.
  const quoted = readReviewPatch(
    'diff --git "a/dir b/x\\t" "a/dir b/x\\t"\nold mode 100644\nnew mode 100755\n',
  );
  assert.strictEqual(quoted.unreadable, 1);
  // Nor inside a quoted destination after an unquoted source.
  const quotedTo = readReviewPatch(
    [
      'diff --git a/old "dst/new b/x\\t"',
      "similarity index 100%",
      "rename from old",
      'rename to "dst/new b/x\\t"',
      "",
    ].join("\n"),
  );
  assert.strictEqual(quotedTo.unreadable, 1);
  // Two paths without a rename or copy are one path named twice without prefixes.
  const twice = readReviewPatch(
    "diff --git a/dir b/x a/dir b/x\nold mode 100644\nnew mode 100755\n",
  );
  assert.strictEqual(twice.unreadable, 1);
  // Without prefixes, folders named `a` and `b` look like them; the rename lines tell.
  const noPrefix = readReviewPatch(
    [
      "diff --git a/old b/new",
      "similarity index 90%",
      "rename from a/old",
      "rename to b/new",
      "--- a/old",
      "+++ b/new",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n"),
  );
  assert.strictEqual(noPrefix.unreadable, 1);
  // A rename or copy names both paths, once each; one line alone could name another file.
  for (const moves of [
    ["rename from a/x"],
    ["copy from a/x"],
    ["rename from x", "copy to x"],
    ["rename from x", "rename to x", "rename to y"],
  ])
    assert.strictEqual(
      readReviewPatch(
        [`diff --git a/x b/x`, ...moves, "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-o", "+n", ""].join(
          "\n",
        ),
      ).unreadable,
      1,
      moves.join(", "),
    );
  // Quoted, spaced and renamed names with prefixes still read.
  const named = readReviewPatch(
    [
      'diff --git "a/caf\\303\\251 1.txt" "b/caf\\303\\251 2.txt"',
      "similarity index 100%",
      'rename from "caf\\303\\251 1.txt"',
      'rename to "caf\\303\\251 2.txt"',
      "diff --git a/dir b/x b/dir b/x",
      "old mode 100644",
      "new mode 100755",
      // Git leaves U+2028 unquoted, and it ends no line.
      "diff --git a/one b/part\u2028two",
      "similarity index 100%",
      "rename from one",
      "rename to part\u2028two",
      "",
    ].join("\n"),
  );
  assert.strictEqual(named.unreadable, 0);
  assert.deepStrictEqual(
    [...named.files.values()].map((file) => [file.path, file.previousPath]),
    [
      ["café 2.txt", "café 1.txt"],
      ["dir b/x", null],
      ["part\u2028two", "one"],
    ],
  );
});
