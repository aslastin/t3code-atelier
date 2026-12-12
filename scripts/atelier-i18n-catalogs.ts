// oxlint-disable effecttsgo/node-builtin-import -- One-shot tooling around the gt CLI; synchronous Node APIs keep it small.
// The fork's strings live in `translations/atelier/<locale>.json`, beside upstream's catalogs, so
// upstream's files stay as upstream wrote them and a merge never conflicts in them. gt knows one
// catalog per locale, so it runs on a scratch copy of both joined, and the fork's file gets every
// key of the result that upstream's catalog lacks. See "Translations" in ATELIER.md.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { vitePlusCommand } from "./check-changed-command.ts";

export type Catalog = Readonly<Record<string, unknown>>;

interface ProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}
interface SpawnOptions {
  readonly cwd: string;
  readonly encoding: "utf8";
  readonly maxBuffer?: number;
}
export type Spawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnOptions,
) => ProcessResult;

// The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
const GT = "node_modules/gt/bin/main.js";

/** The fork's part of a locale: each key the source uses that upstream's catalog lacks, sorted. */
function atelierCatalog(generated: Catalog, upstream: Catalog): Catalog {
  // Sorted, not in gt's scan order, so two branches that each add a string merge cleanly.
  return Object.fromEntries(
    Object.keys(generated)
      .filter((key) => !Object.hasOwn(upstream, key))
      .toSorted()
      .map((key) => [key, generated[key]]),
  );
}

const readCatalog = (file: string): Catalog =>
  NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : {};
const writeCatalog = (file: string, catalog: Catalog) =>
  NodeFS.writeFileSync(file, `${JSON.stringify(catalog, null, 2)}\n`);
// Key order counts: `generate` writes a file exactly when this is false.
const sameCatalog = (left: Catalog, right: Catalog) =>
  JSON.stringify(left) === JSON.stringify(right);

function readLayout(appDir: string) {
  const config = JSON.parse(NodeFS.readFileSync(NodePath.join(appDir, "gt.config.json"), "utf8"));
  const upstream: string = config.files.gt.output;
  const atelier = NodePath.join(NodePath.dirname(upstream), "atelier", NodePath.basename(upstream));
  const locales: ReadonlyArray<string> = [config.defaultLocale, ...config.locales];
  const file = (template: string) => (locale: string) =>
    NodePath.join(appDir, template.replace("[locale]", locale));
  return { config, locales, upstreamFile: file(upstream), atelierFile: file(atelier) };
}
type Layout = ReturnType<typeof readLayout>;

/** Hands `use` a gt config whose catalogs are scratch copies of upstream's and the fork's joined. */
function withJoinedCatalogs<A>(
  layout: Layout,
  use: (scratch: { configFile: string; generated: (locale: string) => Catalog }) => A,
): A {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "atelier-i18n-"));
  const scratchFile = (locale: string) => NodePath.join(scratch, `${locale}.json`);
  try {
    for (const locale of layout.locales) {
      writeCatalog(scratchFile(locale), {
        ...readCatalog(layout.upstreamFile(locale)),
        ...readCatalog(layout.atelierFile(locale)),
      });
    }
    const configFile = NodePath.join(scratch, "gt.config.json");
    NodeFS.writeFileSync(
      configFile,
      JSON.stringify({
        ...layout.config,
        files: { ...layout.config.files, gt: { output: scratchFile("[locale]") } },
      }),
    );
    return use({ configFile, generated: (locale) => readCatalog(scratchFile(locale)) });
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Earlier versions of a catalog of upstream's, newest first. A merge with upstream can drop a key
 * the fork still uses, and its translation is in the version before that merge: `HEAD` until the
 * merge is committed, the first parent of the commit that changed the file afterwards, or the
 * commit a rebase is applying.
 */
function* earlierVersions(appDir: string, file: string, spawn: Spawn): Generator<Catalog> {
  const git = (...args: ReadonlyArray<string>) =>
    spawn("git", args, { cwd: appDir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const changes = git("log", "--first-parent", "-n", "3", "--format=%H^", "--", file);
  const revisions = ["HEAD", "REBASE_HEAD", ...changes.stdout.split("\n").filter(Boolean)];
  for (const revision of revisions) {
    const path = NodePath.relative(appDir, file).split(NodePath.sep).join("/");
    const shown = git("show", `${revision}:./${path}`);
    if (shown.status === 0) yield JSON.parse(shown.stdout);
  }
}

/**
 * Regenerates the fork's catalogs of the app in `appDir` from its source and returns the exit
 * code. Upstream's catalogs are only read. A key new to the fork's catalog takes the translation
 * an earlier version of upstream's catalog had for it, and gt's English seed otherwise.
 */
export function generateAtelierCatalogs(
  appDir: string,
  spawn: Spawn = NodeChildProcess.spawnSync,
  log: (line: string) => void = console.log,
): number {
  const layout = readLayout(appDir);
  return withJoinedCatalogs(layout, ({ configFile, generated }) => {
    const gt = spawn(process.execPath, [GT, "generate", "-c", configFile], {
      cwd: appDir,
      encoding: "utf8",
    });
    // gt's warnings count. Its "Saved:" line names the scratch catalogs, so that one goes.
    log(
      `${gt.stdout}${gt.stderr}`
        .split("\n")
        .filter((line) => !line.includes(NodePath.basename(NodePath.dirname(configFile))))
        .join("\n")
        .trimEnd(),
    );
    if (gt.status !== 0) return gt.status ?? 1;

    const written: Array<string> = [];
    let seeded = 0;
    for (const locale of layout.locales) {
      const upstreamFile = layout.upstreamFile(locale);
      const atelierFile = layout.atelierFile(locale);
      const saved = readCatalog(atelierFile);
      const next: Record<string, unknown> = {
        ...atelierCatalog(generated(locale), readCatalog(upstreamFile)),
      };
      const fresh = new Set(Object.keys(next).filter((key) => !Object.hasOwn(saved, key)));
      if (locale !== layout.config.defaultLocale && fresh.size > 0) {
        for (const earlier of earlierVersions(appDir, upstreamFile, spawn)) {
          for (const key of fresh) {
            if (!Object.hasOwn(earlier, key)) continue;
            next[key] = earlier[key];
            fresh.delete(key);
          }
          if (fresh.size === 0) break;
        }
        seeded = Math.max(seeded, fresh.size);
      }
      if (sameCatalog(next, saved)) continue;
      NodeFS.mkdirSync(NodePath.dirname(atelierFile), { recursive: true });
      writeCatalog(atelierFile, next);
      written.push(NodePath.relative(appDir, atelierFile));
    }

    if (written.length === 0) {
      log("The fork's catalogs are up to date.");
      return 0;
    }
    const [vp, fmtArgs] = vitePlusCommand(["fmt", ...written]);
    const fmt = spawn(vp, fmtArgs, { cwd: appDir, encoding: "utf8" });
    if (fmt.status !== 0) log(`${fmt.stdout}${fmt.stderr}`);
    log(`Wrote ${written.join(", ")}`);
    if (seeded > 0) {
      log(`New keys that hold their English text: ${seeded}. Translate them in every locale.`);
    }
    return fmt.status ?? 1;
  });
}

/**
 * Wraps the spawn of `gt generate --check` in scripts/i18n-check.ts. For an app with fork catalogs
 * it checks upstream's and the fork's together: every key of the source is in one of them, and the
 * fork's hold nothing else. Keys of upstream's that the fork's source dropped may stay.
 */
export function withAtelierCatalogCheck(spawn: Spawn): Spawn {
  return (command, args, options) => {
    const layout = readLayout(options.cwd);
    if (!NodeFS.existsSync(NodePath.dirname(layout.atelierFile(layout.config.defaultLocale)))) {
      return spawn(command, args, options);
    }
    return withJoinedCatalogs(layout, ({ configFile, generated }) => {
      const gt = spawn(
        command,
        [...args.filter((arg) => arg !== "--check"), "-c", configFile],
        options,
      );
      if (gt.status !== 0) return gt;
      const outdated = layout.locales
        .filter(
          (locale) =>
            !sameCatalog(
              atelierCatalog(generated(locale), readCatalog(layout.upstreamFile(locale))),
              readCatalog(layout.atelierFile(locale)),
            ),
        )
        .map((locale) => NodePath.relative(options.cwd, layout.atelierFile(locale)));
      if (outdated.length > 0) {
        return { status: 1, stdout: "", stderr: `Out of date: ${outdated.join(", ")}\n` };
      }
      // gt wrote the scratch catalogs itself, so its own check fails only on what a write keeps
      // quiet about: a source file it could not parse.
      return spawn(command, [...args, "-c", configFile], options);
    });
  };
}
