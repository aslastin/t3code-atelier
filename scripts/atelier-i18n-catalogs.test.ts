// oxlint-disable effecttsgo/node-builtin-import -- Drives the real functions against a scratch app and repository.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  type Catalog,
  generateAtelierCatalogs,
  type Spawn,
  withAtelierCatalogCheck,
} from "./atelier-i18n-catalogs.ts";

const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));

/** A scratch app with a German catalog, and a `gt generate` that finds `messages` in its source. */
function scratchApp(messages: () => Catalog) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-atelier-i18n-"));
  const translations = NodePath.join(root, "src/i18n/translations");
  NodeFS.mkdirSync(translations, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "gt.config.json"),
    JSON.stringify({
      defaultLocale: "en",
      locales: ["de"],
      files: { gt: { output: "src/i18n/translations/[locale].json" } },
    }),
  );
  const write = (file: string, catalog: Catalog) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(translations, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(translations, file), JSON.stringify(catalog));
  };
  // Like gt: the source locale gets the messages, and another locale keeps what it had for them.
  const spawn: Spawn = (command, args, options) => {
    if (command === "git") return NodeChildProcess.spawnSync(command, args, options);
    const config = args.indexOf("-c");
    if (args[1] !== "generate" || config === -1 || args.includes("--check")) {
      return { status: 0, stdout: "", stderr: "" };
    }
    const output: string = readJson(args[config + 1]!).files.gt.output;
    const source = messages();
    for (const locale of ["en", "de"]) {
      const file = output.replace("[locale]", locale);
      const saved: Catalog = locale === "en" ? {} : readJson(file);
      NodeFS.writeFileSync(file, JSON.stringify({ ...source, ...pick(saved, source) }));
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const check = () =>
    withAtelierCatalogCheck(spawn)("node", ["gt", "generate", "--check"], {
      cwd: root,
      encoding: "utf8",
    }).status;
  return {
    root,
    write,
    read: (file: string) => NodeFS.readFileSync(NodePath.join(translations, file), "utf8"),
    generate: () => generateAtelierCatalogs(root, spawn, () => {}),
    check,
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

const pick = (catalog: Catalog, keys: Catalog): Catalog =>
  Object.fromEntries(Object.entries(catalog).filter(([key]) => Object.hasOwn(keys, key)));

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("atelier i18n catalogs", () => {
  it("keeps the fork's keys in its own catalog and never writes upstream's", () => {
    using app = scratchApp(() => ({ kept: "Kept", fork: "Fork", added: "Added" }));
    app.write("en.json", { kept: "Kept", dropped: "Dropped" });
    app.write("de.json", { kept: "Behalten", dropped: "Entfernt" });
    app.write("atelier/en.json", { stale: "Stale", fork: "Fork" });
    app.write("atelier/de.json", { stale: "Veraltet", fork: "Fork auf Deutsch" });
    const upstream = app.read("de.json");
    expect(app.check()).toBe(1);

    expect(app.generate()).toBe(0);

    // `added` is new and holds its English text; `stale` left the source; `dropped` and `kept`
    // are upstream's and stay where they are.
    expect(JSON.parse(app.read("atelier/de.json"))).toEqual({
      added: "Added",
      fork: "Fork auf Deutsch",
    });
    expect(JSON.parse(app.read("atelier/en.json"))).toEqual({ added: "Added", fork: "Fork" });
    expect(app.read("de.json")).toBe(upstream);
    expect(app.check()).toBe(0);
  });

  it("keeps the translation of a key upstream dropped while the fork still uses it", () => {
    using app = scratchApp(() => ({ kept: "Kept", moved: "Moved" }));
    const git = (...args: ReadonlyArray<string>) => {
      const result = NodeChildProcess.spawnSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
        { cwd: app.root, encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
    };
    app.write("en.json", { kept: "Kept", moved: "Moved" });
    app.write("de.json", { kept: "Behalten", moved: "Verschoben" });
    app.write("atelier/en.json", {});
    app.write("atelier/de.json", {});
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "fork");
    git("checkout", "-qb", "upstream");
    app.write("en.json", { kept: "Kept" });
    app.write("de.json", { kept: "Behalten" });
    git("commit", "-qam", "upstream drops a string");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "--no-commit", "upstream");

    // The merge is not committed yet: HEAD still has the translation.
    expect(app.generate()).toBe(0);
    expect(JSON.parse(app.read("atelier/de.json"))).toEqual({ moved: "Verschoben" });
    expect(JSON.parse(app.read("de.json"))).toEqual({ kept: "Behalten" });

    // Generating only after the merge commit finds it in the merge's first parent.
    app.write("atelier/en.json", {});
    app.write("atelier/de.json", {});
    git("commit", "-qam", "merge upstream");
    expect(app.generate()).toBe(0);
    expect(JSON.parse(app.read("atelier/de.json"))).toEqual({ moved: "Verschoben" });
  });
});
