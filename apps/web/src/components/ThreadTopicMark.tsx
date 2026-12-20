import { HashIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { type ThreadTopicColorSource, threadTopicColorClassName } from "../threadTopicColor";

// Atelier fork: the colored `#` before a topic's name. Without a tile, unlike a project monogram.

/** `className` sets the size; it must not set a text color. */
export function ThreadTopicMark(props: {
  readonly topic: ThreadTopicColorSource;
  readonly className?: string;
}) {
  return (
    <HashIcon
      aria-hidden
      className={cn("shrink-0", props.className, threadTopicColorClassName(props.topic))}
    />
  );
}
