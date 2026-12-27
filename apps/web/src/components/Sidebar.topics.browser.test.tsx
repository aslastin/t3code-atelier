// oxlint-disable t3code/no-mock-soup-in-tests -- Atelier fork: the socket is the only fake, as in upstream's AppRoot browser tests on the legacy allowlist.
import { createMemoryHistory } from "@tanstack/react-router";
import { ThreadTopicId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
// The filter's list scrolls by its own styles.
import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { topicScopeKey } from "~/components/Sidebar.topicScope.logic";
import { useUiStateStore } from "~/uiStateStore";
import {
  answerThreadTopics,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("drags a folder thread out of its topic onto the folder", async () => {
  await page.viewport(1400, 900);
  const [member, loose] = [threadWithHistory("member", 1), threadWithHistory("loose", 1)];
  using _environment = installFakeEnvironment([member, loose], {
    capabilities: { threadTopics: true },
  });
  using topics = answerThreadTopics();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${loose.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const folder = page.getByRole("button", { name: /^render/ });
  await expect.element(folder).toHaveAttribute("aria-expanded", "true");
  const memberRow = page.getByTestId("sidebar-row-folder").filter({ hasText: member.title });
  await expect.element(memberRow).toBeInTheDocument();

  // The user's own key makes the topic's arrival their move, so the shift guard keeps the press.
  await userEvent.keyboard("{Shift}");
  await topics.emit({
    topics: [
      {
        id: ThreadTopicId.make("topic-auth"),
        projectId: PROJECT_ID,
        title: "Auth",
        orderKey: "n",
        color: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    memberships: [{ threadId: member.id, topicId: ThreadTopicId.make("topic-auth") }],
  });
  const topic = page.getByRole("button", { name: "Auth", exact: true });
  await expect.element(topic).toHaveAttribute("aria-expanded", "true");
  await expect
    .element(memberRow.element().closest<HTMLElement>("[data-sidebar-row]")!)
    .toHaveAttribute("data-sidebar-parent", `topic:${ENVIRONMENT_ID}:topic-auth`);

  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
    });
  // Focusing the composer can scroll the page; hit testing needs the rows on screen.
  folder.element().scrollIntoView({ block: "start" });
  const from = memberRow.element().getBoundingClientRect();
  const to = folder.element().getBoundingClientRect();
  await act(() => {
    memberRow.element().dispatchEvent(pointer("pointerdown", from.x + 20, from.y + 10));
    document.dispatchEvent(pointer("pointermove", from.x + 20, from.y + 30));
    document.dispatchEvent(pointer("pointermove", to.x + 40, to.y + to.height / 2));
  });
  await vi.waitFor(() => {
    expect(folder.element().hasAttribute("data-topic-drop-target")).toBe(true);
  });
  await act(() => document.dispatchEvent(pointer("pointerup", to.x + 40, to.y + to.height / 2)));
  await vi.waitFor(() => {
    expect(topics.mutations).toEqual([
      { type: "topic.assign", threadIds: [member.id], topicId: null },
    ]);
  });
  expect(folder.element().hasAttribute("data-topic-drop-target")).toBe(false);
});

it("files the open thread under a topic from the chat header menu in the ungrouped sidebar", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("header", 1);
  using _environment = installFakeEnvironment([thread], { capabilities: { threadTopics: true } });
  using topics = answerThreadTopics();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await topics.emit({
    topics: [
      {
        id: ThreadTopicId.make("topic-auth"),
        projectId: PROJECT_ID,
        title: "Auth",
        orderKey: "n",
        color: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    memberships: [],
  });

  await page.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  await page.getByRole("menuitem", { name: "Move to topic" }).click();
  await page.getByRole("menuitemradio", { name: "Auth" }).click();
  await vi.waitFor(() => {
    expect(topics.mutations).toEqual([
      { type: "topic.assign", threadIds: [thread.id], topicId: ThreadTopicId.make("topic-auth") },
    ]);
  });

  // A topic's color is the topic's own action, not a thread's.
  await topics.emit({
    topics: [
      {
        id: ThreadTopicId.make("topic-auth"),
        projectId: PROJECT_ID,
        title: "Auth",
        orderKey: "n",
        color: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    memberships: [{ threadId: thread.id, topicId: ThreadTopicId.make("topic-auth") }],
  });
  await page.getByRole("button", { name: `Thread actions for ${thread.title}` }).click();
  await expect.element(page.getByRole("menuitem", { name: "Move to topic" })).toBeVisible();
  expect(page.getByRole("menuitem", { name: "Topic color" }).elements()).toHaveLength(0);
  await userEvent.keyboard("{Escape}");
});

it("finds a topic in the project filter and shows only its threads until No topic joins it", async () => {
  await page.viewport(1400, 900);
  const [member, loose] = [threadWithHistory("member", 1), threadWithHistory("loose", 1)];
  using _environment = installFakeEnvironment([member, loose], {
    capabilities: { threadTopics: true },
  });
  using topics = answerThreadTopics();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${member.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const row = (thread: typeof member) =>
    document.querySelector(`[data-sidebar-row="${ENVIRONMENT_ID}:${thread.id}"]`);
  await vi.waitFor(() => expect(row(loose)).not.toBeNull());
  await topics.emit({
    topics: [
      {
        id: ThreadTopicId.make("topic-auth"),
        projectId: PROJECT_ID,
        title: "Auth",
        orderKey: "n",
        color: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    memberships: [{ threadId: member.id, topicId: ThreadTopicId.make("topic-auth") }],
  });

  await userEvent.click(page.getByRole("combobox", { name: "Projects", exact: true }));
  await userEvent.type(page.getByPlaceholder("Search projects..."), "Auth");
  await userEvent.click(page.getByRole("option", { name: /^Auth/ }));
  const filter = page.getByRole("combobox", { name: /^Projects: .+ \/ Auth$/ });
  await expect.element(filter).toBeVisible();
  await vi.waitFor(() => expect(row(loose)).toBeNull());
  expect(row(member)).not.toBeNull();

  // The narrowed project now lists its topics without a search.
  await userEvent.click(filter);
  await expect
    .element(page.getByRole("option", { name: "Auth", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await userEvent.click(page.getByRole("option", { name: "No topic", exact: true }), {
    modifiers: ["Shift"],
  });
  await vi.waitFor(() => expect(row(loose)).not.toBeNull());
  expect(row(member)).not.toBeNull();
});

it("manages a topic from its row in the project filter, and makes an empty one", async () => {
  await page.viewport(1400, 900);
  // The filter persists; the case before this one leaves topics picked.
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarTopicScopeKeys: [] });
  const member = threadWithHistory("member", 1);
  using _environment = installFakeEnvironment([member], { capabilities: { threadTopics: true } });
  using topics = answerThreadTopics();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${member.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const topic = (id: string, title: string, orderKey: string) => ({
    id: ThreadTopicId.make(id),
    projectId: PROJECT_ID,
    title,
    orderKey,
    color: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  // Billing has no threads: the filter still lists it, and its menu works the same.
  await topics.emit({
    topics: [topic("topic-auth", "Auth", "c"), topic("topic-billing", "Billing", "n")],
    memberships: [{ threadId: member.id, topicId: ThreadTopicId.make("topic-auth") }],
  });

  const filter = page.getByRole("combobox", { name: "Projects", exact: true });
  await userEvent.click(filter);
  await userEvent.type(page.getByPlaceholder("Search projects..."), "Auth");
  await userEvent.click(page.getByRole("option", { name: /^Auth/ }), { button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Move up" })).toBeDisabled();
  await page.getByRole("menuitem", { name: "Move down" }).click();
  await vi.waitFor(() => {
    expect(topics.mutations).toEqual([
      {
        type: "topic.reorder",
        topicId: ThreadTopicId.make("topic-auth"),
        afterTopicId: ThreadTopicId.make("topic-billing"),
      },
    ]);
  });
  // Opening the menu does not pick the topic.
  await userEvent.keyboard("{Escape}");
  await expect.element(filter).toBeVisible();

  await userEvent.click(filter);
  await userEvent.type(page.getByPlaceholder("Search projects..."), "Billing");
  await userEvent.hover(page.getByRole("option", { name: /^Billing/ }));
  await userEvent.click(page.getByTitle("Topic actions for Billing"));
  await expect.element(page.getByRole("menuitem", { name: "Move down" })).toBeDisabled();
  await page.getByRole("menuitem", { name: "Color" }).click();
  await page.getByRole("menuitemradio", { name: "Rose" }).click();
  await vi.waitFor(() => {
    expect(topics.mutations.at(-1)).toEqual({
      type: "topic.setColor",
      topicId: ThreadTopicId.make("topic-billing"),
      color: "rose",
    });
  });

  // The name dialog closes the filter, which opens again on the topic: its project is not
  // picked, so it searches for the new name.
  const search = page.getByPlaceholder("Search projects...");
  await userEvent.hover(page.getByRole("option", { name: /^Billing/ }));
  await userEvent.click(page.getByTitle("Topic actions for Billing"));
  await page.getByRole("menuitem", { name: "Rename topic…" }).click();
  await expect.element(page.getByPlaceholder("Topic name")).toHaveValue("Billing");
  await userEvent.fill(page.getByPlaceholder("Topic name"), "Invoices");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(topics.mutations.at(-1)).toEqual({
      type: "topic.rename",
      topicId: ThreadTopicId.make("topic-billing"),
      title: "Invoices",
    });
  });
  await expect.element(search).toHaveValue("Invoices");
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(filter).toBeVisible();

  await userEvent.click(filter);
  await userEvent.hover(page.getByRole("option", { name: /^render/ }));
  await userEvent.click(page.getByTitle("New topic in render"));
  await userEvent.type(page.getByPlaceholder("Topic name"), "Later{Enter}");
  await vi.waitFor(() => {
    expect(topics.mutations.at(-1)).toEqual(
      expect.objectContaining({
        type: "topic.create",
        projectId: PROJECT_ID,
        title: "Later",
        threadIds: [],
      }),
    );
  });
  await expect.element(search).toHaveValue("Later");
});

it("opens the project filter again on a topic deep in a long list after its name dialog", async () => {
  await page.viewport(1400, 900);
  const member = threadWithHistory("member", 1);
  using _environment = installFakeEnvironment([member], { capabilities: { threadTopics: true } });
  using topics = answerThreadTopics();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${member.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const names = Array.from({ length: 30 }, (_, index) => `Topic${String(index).padStart(2, "0")}`);
  await topics.emit({
    topics: names.map((title, index) => ({
      id: ThreadTopicId.make(`topic-${index}`),
      projectId: PROJECT_ID,
      title,
      orderKey: `k${String(index).padStart(2, "0")}`,
      color: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })),
    memberships: [{ threadId: member.id, topicId: ThreadTopicId.make("topic-3") }],
  });
  // A picked topic narrows its project, which then lists its topics without a search.
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [],
    sidebarTopicScopeKeys: [topicScopeKey(ENVIRONMENT_ID, ThreadTopicId.make("topic-3"))],
  });

  const deep = page.getByRole("option", { name: "Topic25", exact: true });
  const renameDeepTopicAndCancel = async (input: { close: boolean }) => {
    await userEvent.click(page.getByRole("combobox", { name: /^Projects: / }));
    const listbox = page.getByRole("listbox").element();
    const scroller = [listbox, ...listbox.querySelectorAll("*")].find(
      (node) => node.scrollHeight > node.clientHeight + 1,
    )!;
    scroller.scrollTop = scroller.scrollHeight;
    await userEvent.click(deep.getByText("Topic25", { exact: true }), { button: "right" });
    await page.getByRole("menuitem", { name: "Rename topic…" }).click();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByPlaceholder("Search projects...")).toHaveValue("");
    await expect.element(deep).toBeInViewport();
    if (input.close) await userEvent.keyboard("{Escape}");
  };
  await renameDeepTopicAndCancel({ close: true });

  // A project picked whole has its row selected, which opening would scroll to.
  await userEvent.click(page.getByRole("combobox", { name: /^Projects: / }));
  await userEvent.click(page.getByRole("option", { name: /^render/ }));
  await expect.element(page.getByRole("combobox", { name: "Projects: render" })).toBeVisible();
  await renameDeepTopicAndCancel({ close: false });

  // Leaving a reopened filter through a menu action still lets the next open find the pick.
  await userEvent.click(deep.getByText("Topic25", { exact: true }), { button: "right" });
  await page.getByRole("menuitem", { name: "New thread in topic" }).click();
  await userEvent.click(page.getByRole("combobox", { name: "Projects: render" }));
  await expect
    .element(page.getByRole("option", { name: /^render/ }))
    .toHaveAttribute("data-highlighted");
});

it("manages a project's topics from its settings, with the name edited in place", async () => {
  await page.viewport(1400, 900);
  const member = threadWithHistory("member", 1);
  using _environment = installFakeEnvironment([member], { capabilities: { threadTopics: true } });
  using topics = answerThreadTopics();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/settings/projects"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const topic = (id: string, title: string, orderKey: string) => ({
    id: ThreadTopicId.make(id),
    projectId: PROJECT_ID,
    title,
    orderKey,
    color: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  await topics.emit({
    topics: [topic("topic-auth", "Auth", "c"), topic("topic-billing", "Billing", "n")],
    memberships: [{ threadId: member.id, topicId: ThreadTopicId.make("topic-auth") }],
  });
  await userEvent.click(page.getByRole("dialog").getByText("render", { exact: true }));
  const rows = page.getByTestId("settings-topic");
  await expect.element(rows.nth(0)).toHaveTextContent("Auth1 thread");
  await expect.element(rows.nth(1)).toHaveTextContent("BillingNo threads");
  await expect.element(page.getByRole("button", { name: "Move Auth up" })).toBeDisabled();

  await userEvent.click(page.getByRole("button", { name: "Billing", exact: true }));
  await userEvent.fill(page.getByRole("textbox", { name: "Topic name" }), "Invoices");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(topics.mutations).toEqual([
      { type: "topic.rename", topicId: ThreadTopicId.make("topic-billing"), title: "Invoices" },
    ]);
  });
  await expect.element(page.getByRole("button", { name: "Billing", exact: true })).toHaveFocus();

  await userEvent.click(page.getByRole("button", { name: "Move Auth down" }));
  await vi.waitFor(() => {
    expect(topics.mutations.at(-1)).toEqual({
      type: "topic.reorder",
      topicId: ThreadTopicId.make("topic-auth"),
      afterTopicId: ThreadTopicId.make("topic-billing"),
    });
  });

  // No dialog: the new row opens with its name field. Left empty, it stays until the click that
  // closes it lands, so that click still opens a new one.
  const newTopic = page.getByRole("button", { name: "New topic", exact: true });
  await userEvent.click(newTopic);
  await userEvent.click(newTopic);
  await expect.element(page.getByRole("textbox", { name: "Topic name" })).toHaveFocus();
  await userEvent.type(page.getByRole("textbox", { name: "Topic name" }), "Later{Enter}");
  await vi.waitFor(() => {
    expect(topics.mutations.at(-1)).toEqual(
      expect.objectContaining({
        type: "topic.create",
        projectId: PROJECT_ID,
        title: "Later",
        threadIds: [],
      }),
    );
  });

  // The sidebar's undo notice is under the dialog, so the section offers its own.
  await userEvent.click(page.getByRole("button", { name: "Disband Auth" }));
  await vi.waitFor(() => {
    expect(topics.mutations.at(-1)).toEqual({
      type: "topic.disband",
      topicId: ThreadTopicId.make("topic-auth"),
    });
  });
  const notice = page.getByText("Disbanded 1 topic");
  await userEvent.click(notice.element().parentElement!.querySelector("button")!);
  await vi.waitFor(() => {
    expect(topics.mutations.at(-1)).toEqual(
      expect.objectContaining({
        type: "topic.create",
        topicId: ThreadTopicId.make("topic-auth"),
        threadIds: [member.id],
        restore: true,
      }),
    );
  });
});
