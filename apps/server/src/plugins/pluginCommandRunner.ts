import {
  PLUGIN_PROTOCOL,
  VcsDriverKind,
  VcsPluginOutputError,
  VcsProcessExitError,
  VcsUnsupportedOperationError,
  type PluginManifest,
  type VcsError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  classifyExecutable,
  renderArgv,
  resolvePluginFile,
  type ManifestCommandName,
} from "./pluginManifest.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const MAX_STDERR_REASON = 200;
// Each plugin runs in a pool of its own. A VCS plugin keeps the four slots it could take before;
// a host's API limits bursts, so it runs fewer.
const VCS_PLUGIN_PROCESSES = 4;
const HOST_PLUGIN_PROCESSES = 2;

/** The last line a failed command wrote to stderr, as the reason shown for the failure. */
function stderrReason(stderr: string): string | null {
  const line = stderr
    .split(/\r?\n/)
    .map((text) => text.replace(/[\u0000-\u001f\u007f]/g, "").trim())
    .findLast((text) => text.length > 0);
  if (line === undefined) return null;
  return line.length > MAX_STDERR_REASON ? `${line.slice(0, MAX_STDERR_REASON - 1)}…` : line;
}

// Commands see only what a CLI needs to find itself and its credentials.
const INHERITED_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SSH_AUTH_SOCK",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
];

const pluginEnvironment = (directory: string, inherited: NodeJS.ProcessEnv) => {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (
      value !== undefined &&
      INHERITED_ENV.some((key) => key.toUpperCase() === name.toUpperCase())
    )
      env[name] = value;
  }
  env.T3_PLUGIN_PROTOCOL = PLUGIN_PROTOCOL;
  env.T3_PLUGIN_DIR = directory;
  return env;
};

export interface PluginRunOptions {
  readonly cwd: string;
  readonly values?: Readonly<Record<string, string | undefined>>;
  /** Null waits as long as the command runs, as `git worktree add` does. */
  readonly timeoutMs?: number | null;
  readonly maxOutputBytes?: number;
  readonly onStdoutChunk?: (chunk: Uint8Array) => void;
  /** False keeps a failure out of the plugin's last error in Settings. */
  readonly reportFailures?: boolean;
  /** For `runJson`: output that is not a JSON object counts as `{}`, for all-optional fields. */
  readonly anyOutput?: boolean;
}

export interface PluginCommandRunner {
  readonly kind: VcsDriverKind;
  readonly label: string;
  readonly has: (command: ManifestCommandName) => boolean;
  readonly run: (
    command: ManifestCommandName,
    options: PluginRunOptions,
  ) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
  readonly runJson: <S extends Schema.Top>(
    command: ManifestCommandName,
    schema: S,
    options: PluginRunOptions,
  ) => Effect.Effect<S["Type"], VcsError, S["DecodingServices"]>;
}

export const makePluginCommandRunner = Effect.fn("pluginCommandRunner.make")(function* (input: {
  readonly directory: string;
  readonly manifest: PluginManifest;
  readonly reportError: (operation: string, message: string) => Effect.Effect<void>;
}) {
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { manifest, directory } = input;
  // A host's id has the same shape as a VCS's, and names the plugin in errors the same way.
  const kind = VcsDriverKind.make(manifest.id);
  const commands: Readonly<Record<string, ReadonlyArray<string> | undefined>> =
    manifest.commands ?? {};
  const argvFor = (command: ManifestCommandName) =>
    command === "check" ? manifest.check : commands[command];

  const unsupported = (command: ManifestCommandName, detail: string) =>
    new VcsUnsupportedOperationError({ operation: `${kind}.${command}`, kind, detail });

  const run: PluginCommandRunner["run"] = Effect.fn("pluginCommandRunner.run")(
    function* (command, options) {
      yield* Effect.annotateCurrentSpan({ "plugin.id": manifest.id, "plugin.command": command });
      const argv = argvFor(command);
      if (argv === undefined)
        return yield* unsupported(command, `${manifest.label} has no ${command} command.`);
      const executable = classifyExecutable(argv[0]!);
      let resolved: string;
      if (executable.kind === "plugin") {
        const file = yield* resolvePluginFile(fs, path, directory, executable.relativePath);
        if (file === null)
          return yield* unsupported(command, `${argv[0]} is not a file in the plugin folder.`);
        resolved = file;
      } else if (executable.kind === "path") {
        resolved = executable.name;
      } else {
        return yield* unsupported(command, `The command ${executable.reason}.`);
      }
      const rendered = renderArgv(argv, options.values ?? {});
      if ("missing" in rendered)
        return yield* unsupported(command, `No value for {${rendered.missing}} here.`);
      const operation = `plugin.${kind}.${command}`;
      const output = yield* vcsProcess.run({
        operation,
        command: resolved,
        args: rendered.argv.slice(1),
        cwd: options.cwd,
        cleanEnv: true,
        // Arguments are an argv, never a command line a shell could reinterpret.
        forbidShell: true,
        env: pluginEnvironment(directory, process.env),
        timeoutMs:
          options.timeoutMs === null
            ? Number.POSITIVE_INFINITY
            : (options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        ...(options.onStdoutChunk ? { onStdoutChunk: options.onStdoutChunk } : {}),
        outputMode: options.onStdoutChunk ? "truncate" : "error",
        allowNonZeroExit: true,
        // A host lookup first needs the remotes; they get a slot apart from the VCS's other
        // commands, so a lookup never waits behind them.
        pluginPool:
          command === "listRemotes"
            ? { id: `${manifest.kind}:${manifest.id}:listRemotes`, limit: 1 }
            : {
                id: `${manifest.kind}:${manifest.id}`,
                limit: manifest.kind === "host" ? HOST_PLUGIN_PROCESSES : VCS_PLUGIN_PROCESSES,
              },
      });
      if (output.exitCode === 0) return output;
      const detail = stderrReason(output.stderr) ?? "Process exited with a non-zero status.";
      // The log keeps what was asked, to retry it by hand. Only the last stderr line is promised
      // to be free of secrets, so earlier lines stay out.
      yield* Effect.logWarning("Plugin command failed", {
        plugin: manifest.id,
        command,
        argv: [resolved, ...rendered.argv.slice(1)],
        cwd: options.cwd,
        exitCode: output.exitCode,
        reason: detail,
      });
      return yield* new VcsProcessExitError({
        operation,
        command: resolved,
        cwd: options.cwd,
        exitCode: Number(output.exitCode),
        detail,
        stderrLength: output.stderr.length,
        stderrTruncated: output.stderrTruncated,
      });
    },
  );

  const runJson: PluginCommandRunner["runJson"] = (command, schema, options) =>
    run(command, options).pipe(
      Effect.flatMap((output) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(output.stdout).pipe(
          Effect.catchTags({
            // The command already succeeded; output that is not the optional JSON says nothing.
            SchemaError: (error) =>
              options.anyOutput === true
                ? Schema.decodeEffect(Schema.fromJsonString(schema))("{}")
                : Effect.fail(error),
          }),
          Effect.catchTags({
            SchemaError: (error) => {
              const detail = output.stdout.trim() === "" ? "stdout was empty" : error.message;
              return input
                .reportError(command, `Output does not match ${PLUGIN_PROTOCOL}: ${detail}`)
                .pipe(
                  Effect.andThen(
                    Effect.fail(new VcsPluginOutputError({ operation: command, kind, detail })),
                  ),
                );
            },
          }),
        ),
      ),
      Effect.tapError((error) =>
        error._tag === "VcsPluginOutputError" ||
        error._tag === "VcsUnsupportedOperationError" ||
        options.reportFailures === false
          ? Effect.void
          : input.reportError(command, error.message),
      ),
    );

  return {
    kind,
    label: manifest.label,
    has: (command) => argvFor(command) !== undefined,
    run: (command, options) =>
      run(command, options).pipe(
        Effect.tapError((error) =>
          error._tag === "VcsUnsupportedOperationError" || options.reportFailures === false
            ? Effect.void
            : input.reportError(command, error.message),
        ),
      ),
    runJson,
  } satisfies PluginCommandRunner;
});
