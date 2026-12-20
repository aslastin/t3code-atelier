import { describe, expect, it } from "vite-plus/test";

import { PROJECT_ICON_COLORS } from "./projectIconColors";
import { threadTopicColor } from "./threadTopicColor";

const topicIds = Array.from(
  { length: 400 },
  (_, index) => `${index.toString(16).padStart(8, "0")}-4b1d-4c2e-9f3a-${index * 7919}`,
);

describe("threadTopicColor", () => {
  // Changing the hash or the palette order recolors every topic users already have.
  it("keeps the color existing topics already show", () => {
    expect(threadTopicColor("3f2c9a1e-7b4d-4e8a-9c21-5d6f7a8b9c0d")).toBe("green");
    expect(threadTopicColor("a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d")).toBe("sky");
  });

  it("never picks gray, which marks No topic", () => {
    expect(topicIds.map(threadTopicColor)).not.toContain("gray");
  });

  it("spreads topics over every other palette color", () => {
    const used = new Set(topicIds.map(threadTopicColor));
    expect(used).toEqual(
      new Set(PROJECT_ICON_COLORS.map(({ value }) => value).filter((value) => value !== "gray")),
    );
  });
});
