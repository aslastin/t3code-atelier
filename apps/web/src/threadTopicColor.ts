import type { ProjectIconColor } from "@t3tools/contracts";

import { PROJECT_ICON_COLORS, projectIconColorClassName } from "./projectIconColors";

// Atelier fork: a topic's mark color.

// Gray stays for "No topic", so a topic never looks like one.
const TOPIC_COLORS = PROJECT_ICON_COLORS.map(({ value }) => value).filter(
  (value) => value !== "gray",
);

/** Hashed from the id, so a rename or a reorder keeps the color. */
export function threadTopicColor(topicId: string): ProjectIconColor {
  let index = 0;
  for (const glyph of topicId) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % TOPIC_COLORS.length;
  }
  return TOPIC_COLORS[index] ?? "blue";
}

export function threadTopicColorClassName(topicId: string): string {
  return projectIconColorClassName(threadTopicColor(topicId));
}
