import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Atelier: a fork build appends `+atelier.<N>`, N ≥ 1, to the upstream version it is built from.
const ATELIER_BUILD = /\+atelier\.([1-9]\d*)$/u;

export const isAtelierVersion = (version: string) => ATELIER_BUILD.test(version);

/** 0 for an upstream version, so every fork build of it is newer. */
export const atelierBuildNumber = (version: string) =>
  BigInt(ATELIER_BUILD.exec(version)?.[1] ?? 0);

const decodeDescriptorVersion = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ serverVersion: Schema.String })),
);

/** Whether a `/.well-known/t3/environment` body comes from a fork server. */
export const describesAtelierServer = (descriptorJson: string) =>
  Option.exists(decodeDescriptorVersion(descriptorJson), ({ serverVersion }) =>
    isAtelierVersion(serverVersion),
  );
