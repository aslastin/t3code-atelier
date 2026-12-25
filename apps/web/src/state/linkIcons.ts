import { createLinkIconEnvironmentAtoms } from "@t3tools/client-runtime/state/link-icons";
import type { EnvironmentId, LinkIcon } from "@t3tools/contracts";
import { type CompiledLinkIconPattern, compileLinkIcons } from "@t3tools/shared/linkIcons";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";

// Atelier fork: the user's own link icons, per environment.

export const linkIconEnvironment = createLinkIconEnvironmentAtoms(connectionAtomRuntime);

export type CompiledLinkIconRules = ReadonlyArray<CompiledLinkIconPattern<LinkIcon>>;

const EMPTY_RULES: CompiledLinkIconRules = [];
const EMPTY_SOURCE: ReadonlyArray<LinkIcon> = [];

function sameIcons(left: ReadonlyArray<LinkIcon>, right: ReadonlyArray<LinkIcon>) {
  return (
    left.length === right.length &&
    left.every((icon, index) => {
      const other = right[index]!;
      return (
        icon.file === other.file &&
        icon.patterns.length === other.patterns.length &&
        icon.patterns.every((pattern, at) => pattern === other.patterns[at])
      );
    })
  );
}

// The icons each compiled list came from, so an unrelated settings change keeps the list.
const sources = new WeakMap<CompiledLinkIconRules, ReadonlyArray<LinkIcon>>();

/** Parsed once per change of the icons, so every link on screen only compares hosts and paths. */
export const linkIconRulesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): CompiledLinkIconRules => {
    // A cached or partial config can lack settings, and an older server lacks the key.
    const rules =
      get(serverEnvironment.configValueAtom(environmentId))?.settings?.linkIcons ?? EMPTY_SOURCE;
    if (rules.length === 0) return EMPTY_RULES;
    const previous = Option.getOrNull(get.self<CompiledLinkIconRules>());
    const previousSource = previous === null ? undefined : sources.get(previous);
    if (previous !== null && previousSource !== undefined && sameIcons(previousSource, rules)) {
      return previous;
    }
    const compiled = compileLinkIcons(rules);
    sources.set(compiled, rules);
    return compiled;
  }).pipe(Atom.withLabel(`web-link-icon-rules:${environmentId}`)),
);

export const EMPTY_LINK_ICON_RULES_ATOM = Atom.make(EMPTY_RULES).pipe(
  Atom.withLabel("web-link-icon-rules:none"),
);
