import type * as Path from "effect/Path";

/** Atelier fork: where link icon files live, one per rule, named by the server. */
export const linkIconsDir = (stateDir: string, path: Path.Path) =>
  path.join(stateDir, "link-icons");
