import type { ContextMenuItem, ProjectIconColor } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { PROJECT_ICON_COLORS } from "../../projectIconColors";
import {
  automaticThreadTopicColor,
  threadTopicColor,
  type ThreadTopicColorSource,
} from "../../threadTopicColor";

// Atelier fork: a topic's color, in its header's menu and in the menu of a thread filed under it.

const SWATCH_PIXELS = 32;
export const TOPIC_COLOR_MENU_ID = "topic:color";
const COLOR_PREFIX = "topic:color:";
const AUTOMATIC_ID = "topic:color:automatic";

export type TopicColorMenuId = `topic:color${string}`;

// Swatch fills ignore the theme, so each color rasterizes once per session.
const swatchByColor = new Map<ProjectIconColor, string | null>();

// Native menus only take bitmaps; the fill comes from the same class the project icon picker uses.
function swatchImage(color: ProjectIconColor, swatchClassName: string): string | null {
  const cached = swatchByColor.get(color);
  if (cached !== undefined) return cached;
  let image: string | null = null;
  const probe = document.createElement("span");
  probe.className = swatchClassName;
  probe.style.cssText = "position:fixed;left:-10000px;top:0;width:1px;height:1px;";
  document.body.append(probe);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = SWATCH_PIXELS;
    canvas.height = SWATCH_PIXELS;
    const context = canvas.getContext("2d");
    if (context !== null) {
      context.fillStyle = getComputedStyle(probe).backgroundColor;
      context.beginPath();
      context.arc(SWATCH_PIXELS / 2, SWATCH_PIXELS / 2, SWATCH_PIXELS * 0.375, 0, Math.PI * 2);
      context.fill();
      image = canvas.toDataURL("image/png");
    }
  } catch {
    image = null;
  } finally {
    probe.remove();
  }
  swatchByColor.set(color, image);
  return image;
}

function swatchImageOf(color: ProjectIconColor) {
  const option = PROJECT_ICON_COLORS.find((candidate) => candidate.value === color);
  const image = option ? swatchImage(color, option.swatchClassName) : null;
  return image === null ? {} : { iconImage: image };
}

/** Automatic, then the project icon colors; the topic's current choice is checked. */
export function topicColorMenuItem(
  topic: ThreadTopicColorSource,
  input: {
    readonly label: string;
    readonly disabled: boolean;
    /** False where the menu renders its own icons, as the command palette does. */
    readonly swatches?: boolean;
  },
): ContextMenuItem<TopicColorMenuId> {
  const swatchOf = input.swatches === false ? () => ({}) : swatchImageOf;
  return {
    id: TOPIC_COLOR_MENU_ID,
    label: input.label,
    disabled: input.disabled,
    ...swatchOf(threadTopicColor(topic)),
    children: [
      {
        id: AUTOMATIC_ID,
        label: m(msg({ context: "topic color, taken from the topic itself" })`Automatic`),
        checked: topic.color === null,
        ...swatchOf(automaticThreadTopicColor(topic.id)),
      },
      ...PROJECT_ICON_COLORS.map(({ value, label }, index) => ({
        id: `${COLOR_PREFIX}${value}` as const,
        label: typeof label === "string" ? label : m(label),
        checked: topic.color === value,
        separatorBefore: index === 0,
        ...swatchOf(value),
      })),
    ],
  };
}

/** The color a Color choice sets: null for Automatic; undefined for any other menu item. */
export function topicColorOfMenuId(id: string): ProjectIconColor | null | undefined {
  if (id === AUTOMATIC_ID) return null;
  if (!id.startsWith(COLOR_PREFIX)) return undefined;
  const value = id.slice(COLOR_PREFIX.length);
  return PROJECT_ICON_COLORS.find((option) => option.value === value)?.value;
}
