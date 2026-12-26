import { parseLinkIconPattern } from "@t3tools/shared/linkIcons";
import { T, Var } from "gt-react";

import { cn } from "../../lib/utils";

// Atelier fork: a link icon's site or page, and what it covers.

export function PatternText({ pattern, className }: { pattern: string; className?: string }) {
  const parsed = parseLinkIconPattern(pattern);
  if (parsed === null) {
    return <span className={cn("font-mono text-sm break-all", className)}>{pattern}</span>;
  }
  return (
    <span className={cn("font-mono text-sm break-all", className)}>
      {parsed.wildcard ? <span className="font-semibold text-warning">*.</span> : null}
      <span className="text-foreground">{parsed.host}</span>
      {parsed.segments.map((segment, index) =>
        segment === "*" ? (
          // oxlint-disable-next-line react/no-array-index-key -- Segments repeat; their order is fixed.
          <span key={index}>
            <span className="text-primary">/</span>
            <span className="font-semibold text-warning">*</span>
          </span>
        ) : (
          // oxlint-disable-next-line react/no-array-index-key -- Segments repeat; their order is fixed.
          <span key={index} className="text-primary">
            /{segment}
          </span>
        ),
      )}
    </span>
  );
}

export function PatternCoverage({ pattern }: { pattern: string }) {
  const parsed = parseLinkIconPattern(pattern);
  if (parsed === null) return null;
  const path = parsed.path;
  const star = parsed.segments.includes("*");
  if (parsed.wildcard && path) {
    return star ? (
      <T>
        Subdomains, <Var>{path}</Var> and pages under it; * is any one part
      </T>
    ) : (
      <T>
        Subdomains, <Var>{path}</Var> and pages under it
      </T>
    );
  }
  if (parsed.wildcard) return <T>All subdomains</T>;
  if (path) {
    return star ? (
      <T>
        <Var>{path}</Var> and pages under it; * is any one part
      </T>
    ) : (
      <T>
        <Var>{path}</Var> and pages under it
      </T>
    );
  }
  return <T>Whole site</T>;
}
