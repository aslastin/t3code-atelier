import { parseLinkIconPattern } from "@t3tools/shared/linkIcons";
import { T, Var } from "gt-react";

// Atelier fork: a link icon rule's pattern and what it covers.

export function PatternText({ pattern }: { pattern: string }) {
  const parsed = parseLinkIconPattern(pattern);
  if (parsed === null) return <span className="font-mono text-sm">{pattern}</span>;
  return (
    <span className="font-mono text-sm break-all">
      {parsed.wildcard ? <span className="text-warning">*.</span> : null}
      <span className="text-foreground">{parsed.host}</span>
      {parsed.path ? <span className="text-primary">{parsed.path}</span> : null}
    </span>
  );
}

export function PatternCoverage({ pattern }: { pattern: string }) {
  const parsed = parseLinkIconPattern(pattern);
  if (parsed === null) return null;
  const path = parsed.path;
  if (parsed.wildcard && path) {
    return (
      <T>
        Subdomains, <Var>{path}</Var> and pages under it
      </T>
    );
  }
  if (parsed.wildcard) return <T>All subdomains</T>;
  if (path) {
    return (
      <T>
        <Var>{path}</Var> and pages under it
      </T>
    );
  }
  return <T>Whole site</T>;
}
