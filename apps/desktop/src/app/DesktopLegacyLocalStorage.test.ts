import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";

function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** One complete LevelDB log record, the framing MANIFEST and .log files share. */
function logRecord(payload: ReadonlyArray<number>): Uint8Array {
  const typed = Uint8Array.of(1, ...payload);
  const crc = crc32c(typed);
  const header = new DataView(new ArrayBuffer(6));
  header.setUint32(0, (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0, true);
  header.setUint16(4, payload.length, true);
  return Uint8Array.of(...new Uint8Array(header.buffer), ...typed);
}

const latin1 = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

// Atelier fork: a readable V1 profile of the official app must never reach the Atelier profile.
it.effect("never imports Local Storage from the official app's V1 profiles", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const appDataDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-atelier-v1-" });
    const origin = ElectronProtocol.getDesktopUrl(false).replace(/\/$/, "");
    const key = [...latin1(`_${origin}\u0000`), 1, ...latin1("composer-draft")];
    const value = [1, ...latin1("official draft")];
    // A write batch: sequence 1, one record, which puts the key.
    const put = [1, key.length, ...key, value.length, ...value];
    const batch = [1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, ...put];
    for (const profile of ["T3 Code (Alpha)", "t3code"]) {
      const leveldb = path.join(appDataDirectory, profile, "Local Storage", "leveldb");
      yield* fs.makeDirectory(leveldb, { recursive: true });
      yield* fs.writeFileString(path.join(leveldb, "CURRENT"), "MANIFEST-000001\n");
      // Log number 3, next file 4, last sequence 1.
      yield* fs.writeFile(path.join(leveldb, "MANIFEST-000001"), logRecord([2, 3, 3, 4, 4, 1]));
      yield* fs.writeFile(path.join(leveldb, "000003.log"), logRecord(batch));
    }

    const imported = yield* Effect.gen(function* () {
      const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
      yield* legacy.load(appDataDirectory);
      return yield* legacy.take;
    }).pipe(
      Effect.provide(
        DesktopLegacyLocalStorage.layer.pipe(
          Layer.provide(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              isDevelopment: false,
              appDataDirectory,
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          ),
        ),
      ),
    );

    assert.deepStrictEqual(imported, Option.none());
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
