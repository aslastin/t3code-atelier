/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

// Atelier fork: a link already on screen follows link icon rule changes without a reload.

const svg = (color: string) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="${color}"/></svg>`,
  ).toString("base64");

test(
  "A link in an open thread follows link icon rule changes",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("link-icons");
    const thread = await t3.thread({
      project,
      title: "Link icons",
      messages: ["Hello"],
    });
    // The icon in the sent message and in the unsent draft, which must always agree.
    const iconSource = () =>
      browser.evaluate(() => {
        const href = "https://tracker.example.com/queue/OPS/7";
        const message = document.querySelector(`.chat-markdown a[href="${href}"]`);
        const draft = document.querySelector(
          '[data-testid="composer-editor"] .composer-link-favicon',
        );
        if (!message || !draft) return "no link";
        const source = (icon: Element | null | undefined) =>
          icon?.querySelector("img[src*='/api/assets/']")?.getAttribute("src") ?? "no rule icon";
        const inMessage = source(message);
        const inDraft = source(draft);
        return inMessage === inDraft ? inMessage : `message ${inMessage}, draft ${inDraft}`;
      });
    const waitForIcon = async (predicate: (source: string) => boolean) => {
      await expect.poll(async () => predicate(await iconSource())).toBe(true);
      return iconSource();
    };
    const pattern = "tracker.example.com/queue";
    const save = (color: string) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          // `editing` makes a later save replace the icon's image instead of being refused.
          yield* client["linkIcons.save"]({
            patterns: [pattern],
            editing: [pattern],
            image: { data: svg(color) },
          });
        }).pipe(Effect.scoped),
      );
    const remove = () =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client["linkIcons.remove"]({ patterns: [pattern] });
        }).pipe(Effect.scoped),
      );

    await t3.open(thread);
    const composer = screen.getByTestId("composer-editor");
    await composer.tap();
    await composer.pressSequentially("See [the queue](https://tracker.example.com/queue/OPS/7) ");
    await composer.press("Enter");
    await composer.pressSequentially("Draft [queue](https://tracker.example.com/queue/OPS/7) ");
    await waitForIcon((source) => source === "no rule icon");

    await save("red");
    const first = await waitForIcon((source) => source.startsWith("http"));
    await app.screenshot("rule-added");

    // A new image is a new file, so the link's icon URL changes too.
    await save("blue");
    await waitForIcon(
      (source) => source.startsWith("http") && source.split("/").pop() !== first.split("/").pop(),
    );
    await app.screenshot("image-replaced");

    await remove();
    await waitForIcon((source) => source === "no rule icon");
    await app.screenshot("rule-removed");
  },
);
