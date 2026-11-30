import { describe, expect, it } from "vite-plus/test";

import { buildPrContentPrompt } from "./textGenerationPrompts.ts";
import { normalizeCliError } from "./textGenerationUtils.ts";

describe("normalizeCliError", () => {
  it("does not expose CLI failure details in the public error message", () => {
    const result = normalizeCliError(
      "codex",
      "generateCommitMessage",
      new Error("request failed with access_token=secret-token"),
      "Failed to generate a commit message",
    );

    expect(result.detail).toBe("Failed to generate a commit message");
    expect(result.message).not.toContain("secret-token");
  });
});

describe("buildPrContentPrompt", () => {
  const change = {
    baseBranch: "main",
    headBranch: "feature/subtract",
    commitSummary: "Add subtract helper",
    diffSummary: "math.ts | 4 ++++",
    diffPatch: "+export function subtract(a: number, b: number) {",
  };
  const requiredHeadings =
    "body must be markdown and include headings '## Summary' and '## Testing'";

  it("lets custom instructions replace the default body format", () => {
    const { prompt } = buildPrContentPrompt({
      ...change,
      policy: {
        kind: "custom",
        inferRepositoryConventions: false,
        changeRequestInstructions:
          "Always leave the PR/MR description completely empty. Do not include headings, summaries, testing notes, or attribution.",
      },
    });
    expect(prompt).toContain("Always leave the PR/MR description completely empty.");
    expect(prompt).not.toContain(requiredHeadings);
  });

  it("puts a host's writing guidance beside the repository's template", () => {
    const { prompt } = buildPrContentPrompt({
      ...change,
      changeRequestTemplate: "## What changed",
      changeRequestAuthoringHint: "  Write a note as {% note info %}.  ",
    });
    expect(prompt).toContain("Repository change request template:\n## What changed");
    expect(prompt).toContain(
      "Host writing guidance (how this host formats change request text):\nWrite a note as {% note info %}.",
    );
    expect(prompt).toContain("write the body in the host's format");
    // Without a hint the prompt does not mention a host format at all.
    expect(buildPrContentPrompt(change).prompt).not.toContain("Host writing guidance");
  });
});
