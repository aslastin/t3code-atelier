import type { ProjectIconColor } from "@t3tools/contracts";

import { PROJECT_ICON_COLORS, projectIconColorClassName } from "./projectIconColors";

// Atelier fork: a topic's mark color.

// Gray stays for "No topic", so a topic never looks like one unless the user picks it.
const TOPIC_COLORS = PROJECT_ICON_COLORS.map(({ value }) => value).filter(
  (value) => value !== "gray",
);

/** Hashed from the id, so a rename or a reorder keeps the color. */
export function automaticThreadTopicColor(topicId: string): ProjectIconColor {
  let index = 0;
  for (const glyph of topicId) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % TOPIC_COLORS.length;
  }
  return TOPIC_COLORS[index] ?? "blue";
}

export interface ThreadTopicColorSource {
  readonly id: string;
  readonly color: ProjectIconColor | null;
}

/** The user's pick, or the automatic color while there is none. */
export function threadTopicColor(topic: ThreadTopicColorSource): ProjectIconColor {
  return topic.color ?? automaticThreadTopicColor(topic.id);
}

export function threadTopicColorClassName(topic: ThreadTopicColorSource): string {
  return projectIconColorClassName(threadTopicColor(topic));
}
