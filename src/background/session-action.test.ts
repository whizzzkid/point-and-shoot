import { assertEquals, assertRejects } from "@std/assert";
import type {
  ActionClickedListener,
  MessageListener,
  StorageChangedListener,
} from "../shared/browser.ts";
import { GET_ACTIVE_SESSION_SUMMARY_MESSAGE } from "../shared/messages.ts";
import { SESSION_REVISION_STORAGE_KEY } from "../shared/session.ts";
import { SCHEMA_VERSION, type Session } from "../shared/schema.ts";
import type { ActivationController, ActivationOutcome } from "./activation.ts";
import type { SessionService } from "./session.ts";
import {
  createSessionActionController,
  registerSessionActionHandler,
  registerSessionStateHandlers,
  type SessionActionBrowser,
} from "./session-action.ts";

function session(noteCount: number): Session {
  return {
    createdAt: "2026-07-30T12:00:00.000Z",
    domain: "example.com",
    endedAt: null,
    id: "session-1",
    name: "Untitled session",
    notes: Array.from({ length: noteCount }, (_, index) => ({
      createdAt: "2026-07-30T12:01:00.000Z",
      elements: [],
      id: `note-${index + 1}`,
      pageTitle: "Fixture",
      pageUrl: "https://example.com",
      region: {
        box: { height: 10, width: 10, x: 0, y: 0 },
        screenshot: "data:image/webp;base64,V0VCUA==",
        truncated: false,
        viewport: { height: 600, width: 800 },
      },
      text: "",
    })),
    schemaVersion: SCHEMA_VERSION,
  };
}

function createFakes(initial: Session | null = null): {
  readonly activation: ActivationController;
  readonly browser: SessionActionBrowser;
  readonly calls: string[];
  readonly service: SessionService;
  click(tabId: number, title?: string, url?: string): void;
  setMounted(value: boolean): void;
  setMountOutcome(outcome: ActivationOutcome): void;
} {
  const calls: string[] = [];
  let active = initial;
  let mounted = initial !== null && initial.pausedAt == null;
  let mountOutcome: ActivationOutcome = { mounted: true, result: "injected" };
  let clickListener: ActionClickedListener | undefined;
  const activation: ActivationController = {
    isMounted(tabId) {
      calls.push(`activation.isMounted:${tabId}`);
      return Promise.resolve(mounted);
    },
    mount(tabId) {
      calls.push(`activation.mount:${tabId}`);
      if (mountOutcome.result !== "unavailable") mounted = true;
      return Promise.resolve(mountOutcome);
    },
    toggle: () => Promise.reject(new Error("not used")),
    unmount(tabId) {
      calls.push(`activation.unmount:${tabId}`);
      mounted = false;
      return Promise.resolve({ mounted: false, result: "toggled" });
    },
  };
  const browser: SessionActionBrowser = {
    action: {
      onClicked: {
        addListener(listener) {
          clickListener = listener;
        },
      },
      setBadgeText({ text }) {
        calls.push(`action.badge:${text}`);
        return Promise.resolve();
      },
      setTitle({ title }) {
        calls.push(`action.title:${title}`);
        return Promise.resolve();
      },
    },
    openPanel(tabId) {
      calls.push(`panel.open:${tabId}`);
      return Promise.resolve();
    },
  };
  const service: SessionService = {
    append: () => Promise.reject(new Error("not used")),
    end() {
      calls.push("session.end");
      if (active === null) return Promise.resolve(null);
      active = { ...active, endedAt: "2026-07-30T12:30:00.000Z" };
      return Promise.resolve(active);
    },
    pause() {
      calls.push("session.pause");
      if (active === null) return Promise.resolve(null);
      active = { ...active, pausedAt: "2026-07-30T12:15:00.000Z" };
      return Promise.resolve(active);
    },
    resume() {
      calls.push("session.resume");
      if (active === null) return Promise.resolve(null);
      active = { ...active, pausedAt: null };
      return Promise.resolve(active);
    },
    loadActive() {
      calls.push("session.load");
      return Promise.resolve(active);
    },
    start(pageTitle?: string, pageUrl?: string) {
      const urlSuffix = pageUrl === undefined ? "" : `:${pageUrl}`;
      calls.push(`session.start:${pageTitle ?? ""}${urlSuffix}`);
      active = session(0);
      return Promise.resolve(active);
    },
  };
  return {
    activation,
    browser,
    calls,
    click(tabId, title, url) {
      const tab: { id: number; title?: string; url?: string } = { id: tabId };
      if (title !== undefined) tab.title = title;
      if (url !== undefined) tab.url = url;
      clickListener?.(tab);
    },
    service,
    setMounted(value) {
      mounted = value;
    },
    setMountOutcome(outcome) {
      mountOutcome = outcome;
    },
  };
}

Deno.test("session action toolbar click opens the panel and toggles the session", async () => {
  const fake = createFakes();
  const controller = createSessionActionController(fake.browser, fake.activation, fake.service);
  registerSessionActionHandler(fake.browser, controller);

  fake.click(7, "Checkout");
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  assertEquals(fake.calls.includes("panel.open:7"), true);
  assertEquals(fake.calls.includes("activation.mount:7"), true);
  assertEquals(fake.calls.includes("session.start:Checkout"), true);
  assertEquals(fake.calls.at(-2), "action.badge:0");
  assertEquals(fake.calls.at(-1), "action.title:Point and Shoot — Pause session (0 notes)");
});

Deno.test("session action forwards the clicked tab URL to session start", async () => {
  const fake = createFakes();
  const controller = createSessionActionController(fake.browser, fake.activation, fake.service);
  registerSessionActionHandler(fake.browser, controller);

  fake.click(7, "Checkout", "https://shop.example.com/cart");
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  assertEquals(
    fake.calls.includes("session.start:Checkout:https://shop.example.com/cart"),
    true,
  );
});

Deno.test("session action starts capture and renders a zero-note badge and tooltip", async () => {
  const fake = createFakes();
  const controller = createSessionActionController(fake.browser, fake.activation, fake.service);

  assertEquals(await controller.toggle(7, "Checkout"), {
    noteCount: 0,
    sessionId: "session-1",
    state: "started",
  });
  assertEquals(fake.calls, [
    "session.load",
    "activation.mount:7",
    "session.start:Checkout",
    "action.badge:0",
    "action.title:Point and Shoot — Pause session (0 notes)",
  ]);
});

Deno.test(
  "session action pauses capture without clearing the badge or ending the session",
  async () => {
    const fake = createFakes(session(3));
    const controller = createSessionActionController(fake.browser, fake.activation, fake.service);

    assertEquals(await controller.toggle(7), {
      noteCount: 3,
      sessionId: "session-1",
      state: "paused",
    });
    assertEquals(fake.calls, [
      "session.load",
      "activation.isMounted:7",
      "activation.unmount:7",
      "session.pause",
      "action.badge:3",
      "action.title:Point and Shoot — Resume session (3 notes)",
    ]);
  },
);

Deno.test(
  "session action resumes a paused session by mounting the overlay and clearing pausedAt",
  async () => {
    const paused = { ...session(2), pausedAt: "2026-07-30T12:20:00.000Z" };
    const fake = createFakes(paused);
    const controller = createSessionActionController(fake.browser, fake.activation, fake.service);

    assertEquals(await controller.toggle(7), {
      noteCount: 2,
      sessionId: "session-1",
      state: "resumed",
    });
    assertEquals(fake.calls, [
      "session.load",
      "activation.mount:7",
      "session.resume",
      "action.badge:2",
      "action.title:Point and Shoot — Pause session (2 notes)",
    ]);
  },
);

Deno.test("session action does not create a session when the page is restricted", async () => {
  const fake = createFakes();
  fake.setMountOutcome({ mounted: false, result: "unavailable" });
  const controller = createSessionActionController(fake.browser, fake.activation, fake.service);

  assertEquals(await controller.toggle(7), { state: "unavailable" });
  assertEquals(fake.calls, [
    "session.load",
    "activation.mount:7",
    "action.badge:!",
    "action.title:Point and Shoot — unavailable on this page",
  ]);
});

Deno.test("session action caps the badge while keeping the tooltip count exact", async () => {
  const fake = createFakes(session(120));
  const controller = createSessionActionController(fake.browser, fake.activation, fake.service);

  await controller.synchronize();

  assertEquals(fake.calls, [
    "session.load",
    "action.badge:99+",
    "action.title:Point and Shoot — Pause session (120 notes)",
  ]);
});

Deno.test("session state handlers answer summaries and refresh the action after revisions", async () => {
  let messageListener: MessageListener | undefined;
  let storageListener: StorageChangedListener | undefined;
  let synchronizations = 0;
  const responses: unknown[] = [];
  registerSessionStateHandlers(
    {
      runtime: {
        onMessage: {
          addListener(listener) {
            messageListener = listener;
          },
        },
      },
      storage: {
        onChanged: {
          addListener(listener) {
            storageListener = listener;
          },
          removeListener: () => undefined,
        },
      },
    },
    {
      summary: () => Promise.resolve({ active: true, noteCount: 2, sessionId: "session-1" }),
      synchronize: () => {
        synchronizations += 1;
        return Promise.resolve();
      },
      toggle: () => Promise.resolve({ state: "unavailable" }),
    },
  );
  messageListener?.(
    GET_ACTIVE_SESSION_SUMMARY_MESSAGE,
    {},
    (response) => responses.push(response),
  );
  storageListener?.({ [SESSION_REVISION_STORAGE_KEY]: { newValue: 2 } }, "local");
  storageListener?.({ [SESSION_REVISION_STORAGE_KEY]: { newValue: 3 } }, "sync");
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  assertEquals(responses, [{ active: true, noteCount: 2, sessionId: "session-1" }]);
  assertEquals(synchronizations, 1);
});

Deno.test("session state handlers return an inactive summary when loading fails", async () => {
  let messageListener: MessageListener | undefined;
  const responses: unknown[] = [];
  const errors: unknown[] = [];
  registerSessionStateHandlers(
    {
      runtime: {
        onMessage: {
          addListener(listener) {
            messageListener = listener;
          },
        },
      },
      storage: {
        onChanged: {
          addListener: () => undefined,
          removeListener: () => undefined,
        },
      },
    },
    {
      summary: () => Promise.reject(new Error("IndexedDB unavailable.")),
      synchronize: () => Promise.resolve(),
      toggle: () => Promise.resolve({ state: "unavailable" }),
    },
    (error) => errors.push(error),
  );

  messageListener?.(
    GET_ACTIVE_SESSION_SUMMARY_MESSAGE,
    {},
    (response) => responses.push(response),
  );
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  assertEquals(responses, [{ active: false }]);
  assertEquals((errors[0] as Error).message, "IndexedDB unavailable.");
});

Deno.test("session action rolls back the overlay and reports a start failure", async () => {
  const fake = createFakes();
  const controller = createSessionActionController(fake.browser, fake.activation, {
    ...fake.service,
    start: () => Promise.reject(new Error("Storage quota exceeded.")),
  });

  await assertRejects(() => controller.toggle(7), Error, "Storage quota exceeded.");

  assertEquals(fake.calls, [
    "session.load",
    "activation.mount:7",
    "activation.unmount:7",
    "action.badge:!",
    "action.title:Point and Shoot — session could not start",
  ]);
});

Deno.test("session action restores the overlay and reports a pause failure", async () => {
  const fake = createFakes(session(3));
  const controller = createSessionActionController(fake.browser, fake.activation, {
    ...fake.service,
    pause: () => Promise.reject(new Error("IndexedDB unavailable.")),
  });

  await assertRejects(() => controller.toggle(7), Error, "IndexedDB unavailable.");

  assertEquals(fake.calls, [
    "session.load",
    "activation.isMounted:7",
    "activation.unmount:7",
    "activation.mount:7",
    "action.badge:!",
    "action.title:Point and Shoot — session could not pause",
  ]);
});

Deno.test(
  "session action mounts overlay without pausing when a running session has no overlay on the tab",
  async () => {
    const fake = createFakes(session(2));
    fake.setMounted(false);
    const controller = createSessionActionController(fake.browser, fake.activation, fake.service);

    assertEquals(await controller.toggle(7, "Issues", "https://example.com/issues"), {
      noteCount: 2,
      sessionId: "session-1",
      state: "resumed",
    });
    assertEquals(fake.calls, [
      "session.load",
      "activation.isMounted:7",
      "activation.mount:7",
      "action.badge:2",
      "action.title:Point and Shoot — Pause session (2 notes)",
    ]);
  },
);

Deno.test(
  "session action reports unavailable without pausing when an unmounted tab rejects injection",
  async () => {
    const fake = createFakes(session(2));
    fake.setMounted(false);
    fake.setMountOutcome({ mounted: false, result: "unavailable" });
    const controller = createSessionActionController(fake.browser, fake.activation, fake.service);

    assertEquals(await controller.toggle(7, "Extensions", "chrome://extensions/"), {
      state: "unavailable",
    });
    assertEquals(fake.calls, [
      "session.load",
      "activation.isMounted:7",
      "activation.mount:7",
      "action.badge:!",
      "action.title:Point and Shoot — unavailable on this page",
    ]);
  },
);

Deno.test(
  "session action starts a fresh session when clicked on a different domain than the active session",
  async () => {
    const fake = createFakes(session(2));
    fake.setMounted(false);
    const controller = createSessionActionController(fake.browser, fake.activation, fake.service);

    assertEquals(await controller.toggle(9, "GitHub", "https://github.com/whizzzkid"), {
      noteCount: 0,
      sessionId: "session-1",
      state: "started",
    });
    assertEquals(fake.calls, [
      "session.load",
      "activation.mount:9",
      "session.end",
      "session.start:GitHub:https://github.com/whizzzkid",
      "action.badge:0",
      "action.title:Point and Shoot — Pause session (0 notes)",
    ]);
  },
);

Deno.test(
  "session action keeps the active session intact when a different-domain tab is unavailable",
  async () => {
    const fake = createFakes(session(2));
    fake.setMounted(false);
    fake.setMountOutcome({ mounted: false, result: "unavailable" });
    const controller = createSessionActionController(fake.browser, fake.activation, fake.service);

    assertEquals(await controller.toggle(9, "GitHub", "https://github.com/whizzzkid"), {
      state: "unavailable",
    });
    assertEquals(fake.calls, [
      "session.load",
      "activation.mount:9",
      "action.badge:!",
      "action.title:Point and Shoot — unavailable on this page",
    ]);
  },
);
