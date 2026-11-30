import { describe, expect, it } from "vite-plus/test";

import { buildPrContentPrompt, buildThreadTitlePrompt } from "./textGenerationPrompts.ts";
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

describe("buildThreadTitlePrompt", () => {
  it("names the project to leave out and puts the user's instructions above the limits", () => {
    for (const previousTitle of [undefined, "Hyperdrive Config Crash"]) {
      const { prompt } = buildThreadTitlePrompt({
        message: "hyperdrive init crashes without a config",
        previousTitle,
        projectTitle: "Hyperdrive",
        instructions: "Prefix every title with the team name.",
      });
      expect(prompt).toContain('Never include the project name ("Hyperdrive")');
      expect(prompt).not.toContain("fewer than 40 characters");
      expect(prompt).toContain("Title instructions from the user:\nPrefix every title");
    }
    expect(buildThreadTitlePrompt({ message: "Fix login", instructions: " " }).prompt).toContain(
      "3-8 words, fewer than 40 characters.",
    );
  });
});

describe("buildPrContentPrompt", () => {
  it("puts a host's writing guidance beside the repository's template", () => {
    const changes = {
      baseBranch: "main",
      headBranch: "feature",
      commitSummary: "abc Add feature",
      diffSummary: "a.txt | 1 +",
      diffPatch: "+one",
    };
    const { prompt } = buildPrContentPrompt({
      ...changes,
      changeRequestTemplate: "## What changed",
      changeRequestAuthoringHint: "  Write a note as {% note info %}.  ",
    });
    expect(prompt).toContain("Repository change request template:\n## What changed");
    expect(prompt).toContain(
      "Host writing guidance (how this host formats change request text):\nWrite a note as {% note info %}.",
    );
    expect(prompt).toContain("write the body in the host's format");
    // Without a hint the prompt does not mention a host format at all.
    expect(buildPrContentPrompt(changes).prompt).not.toContain("Host writing guidance");
  });
});
