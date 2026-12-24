/// <reference lib="dom" />

import { assertEquals, assertGreater } from "@std/assert";
import { fromFileUrl } from "@std/path";
import * as esbuild from "npm:esbuild@0.28.1";
import { chromium } from "playwright";
import { preactResolverPlugin } from "../../../build/preact.ts";
import { startFixtureServer } from "../../../tests/fixtures/app/server.ts";

const ROOT = new URL("../../../", import.meta.url);
const PICKER_UI_HARNESS = new URL("tests/e2e/picker-ui-harness.tsx", ROOT);

interface PickerUiSummary {
  readonly activeLabel: string | null | undefined;
  readonly composerRect:
    | {
      readonly height: number;
      readonly left: number;
      readonly top: number;
      readonly width: number;
    }
    | undefined;
  readonly composerOpen: boolean;
  readonly composerValue: string | undefined;
  readonly error: string | null | undefined;
  readonly focusedLabel: string | null | undefined;
  readonly latestCount: number;
  readonly latestKind: string | undefined;
  readonly latestReason: string | undefined;
  readonly overlayCount: number;
  readonly preview:
    | {
      readonly left: number;
      readonly top: number;
      readonly width: number;
      readonly height: number;
    }
    | undefined;
  readonly primaryCount: number;
  readonly savedNotes: readonly string[];
  readonly selectionCount: number;
  readonly toolbarPresent: boolean;
}

interface PickerUiHarness {
  cancelComposer(): Promise<void>;
  failCapture(): void;
  focusDocumentElement(): void;
  reenter(): Promise<void>;
  reset(): void;
  saveNote(text: string, fail?: boolean): Promise<void>;
  summary(): PickerUiSummary;
}

Deno.test("note composer saves text and preserves it after persistence failure", async () => {
  const fixture = startFixtureServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1_000, height: 900 } });
    await page.goto(`${fixture.base}/index.html`);
    await page.addScriptTag({ content: await bundlePickerUiHarness() });
    const target = page.getByTestId("save-note");

    await target.hover();
    await target.click();
    await page.waitForTimeout(30);
    await page.evaluate(async () => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      await harness.saveNote("The button is clipped.");
    });
    const saved = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(saved.savedNotes, ["The button is clipped."]);
    assertEquals(saved.composerOpen, false);
    assertEquals(saved.activeLabel, "Select");

    await target.hover();
    await target.click();
    await page.waitForTimeout(30);
    await page.evaluate(async () => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      await harness.saveNote("Keep this text.", true);
    });
    const failed = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(failed.composerOpen, true);
    assertEquals(failed.error, "IndexedDB unavailable.");
    assertEquals(failed.savedNotes, ["The button is clipped."]);
    assertEquals(failed.composerRect?.height, 216);
    assertGreater(failed.composerRect?.top ?? -1, 0);
    assertGreater(900, (failed.composerRect?.top ?? 900) + (failed.composerRect?.height ?? 0));
    await page.evaluate(async () => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      await harness.cancelComposer();
      harness.focusDocumentElement();
    });
    const nonFocusableTarget = page.locator("#ambiguous-classes .card").first();
    await nonFocusableTarget.hover();
    await nonFocusableTarget.click();
    await page.waitForTimeout(30);
    await page.evaluate(async () => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      await harness.cancelComposer();
    });
    const cancelled = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(cancelled.focusedLabel, "Select");
    await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      harness.failCapture();
    });
    await target.hover();
    await target.click();
    await page.waitForTimeout(30);
    const captureFailure = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(captureFailure.composerOpen, false);
    assertEquals(captureFailure.activeLabel, "Select");
    assertEquals(captureFailure.error, "Screenshot capture failed.");
  } finally {
    await browser.close();
    await fixture.close();
  }
});

async function bundlePickerUiHarness(): Promise<string> {
  try {
    const buildOutput = await esbuild.build({
      absWorkingDir: fromFileUrl(ROOT),
      bundle: true,
      entryPoints: [fromFileUrl(PICKER_UI_HARNESS)],
      format: "iife",
      jsx: "automatic",
      jsxImportSource: "preact",
      loader: { ".css": "text", ".svg": "text" },
      plugins: [preactResolverPlugin],
      target: ["chrome116", "firefox109"],
      write: false,
    });
    const bundle = buildOutput.outputFiles?.[0];
    if (bundle === undefined) throw new Error("picker UI test harness emitted no JavaScript");
    return bundle.text;
  } finally {
    await esbuild.stop();
  }
}

Deno.test("element picker highlights, pins, drags, and Escape removes every overlay", async () => {
  const fixture = startFixtureServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1_000, height: 900 } });
    await page.goto(`${fixture.base}/index.html`);
    await page.addScriptTag({ content: await bundlePickerUiHarness() });
    const target = page.locator("#ambiguous-classes .card").nth(2);
    const targetRect = await target.boundingBox();
    if (targetRect === null) throw new Error("ambiguous fixture target has no box");
    const originalStyle = await target.getAttribute("style");

    await page.mouse.move(
      targetRect.x + targetRect.width / 2,
      targetRect.y + targetRect.height / 2,
    );
    await page.waitForTimeout(30);
    const hover = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(hover.overlayCount, 1);
    assertGreater(hover.preview?.width ?? 0, 0);
    assertEquals(await target.getAttribute("style"), originalStyle);

    await page.mouse.click(
      targetRect.x + targetRect.width / 2,
      targetRect.y + targetRect.height / 2,
    );
    await page.waitForTimeout(30);
    const pinned = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(pinned.latestKind, "elements");
    assertEquals(pinned.latestCount, 1);
    assertEquals(pinned.primaryCount, 1);
    assertEquals(pinned.composerOpen, true);
    const pinnedPreview = pinned.preview;
    const otherTargetRect = await page.locator("#ambiguous-classes .card").nth(0).boundingBox();
    if (otherTargetRect === null) throw new Error("other ambiguous target has no box");
    await page.mouse.move(
      otherTargetRect.x + otherTargetRect.width / 2,
      otherTargetRect.y + otherTargetRect.height / 2,
    );
    await page.mouse.click(
      otherTargetRect.x + otherTargetRect.width / 2,
      otherTargetRect.y + otherTargetRect.height / 2,
    );
    const afterMove = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(afterMove.preview, pinnedPreview);
    assertEquals(afterMove.selectionCount, 1);

    await page.keyboard.press("Escape");
    const escaped = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(escaped.overlayCount, 0);
    assertEquals(escaped.preview, undefined);
    assertEquals(escaped.activeLabel, undefined);
    assertEquals(escaped.toolbarPresent, false);

    await page.evaluate(async () => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      harness.reset();
      await harness.reenter();
    });
    const reentered = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(reentered.activeLabel, "Select");
    const row = page.locator("#without-identity .row");
    const rowRect = await row.boundingBox();
    if (rowRect === null) throw new Error("identity-free row has no box");
    await page.keyboard.down("Shift");
    await page.mouse.move(rowRect.x + 2, rowRect.y + 2);
    await page.mouse.down();
    await page.mouse.move(rowRect.x + rowRect.width - 2, rowRect.y + rowRect.height - 2);
    await page.mouse.up();
    await page.keyboard.up("Shift");
    const dragged = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(dragged.latestKind, "elements");
    assertGreater(dragged.latestCount, 1);
    assertEquals(dragged.primaryCount, 1);
  } finally {
    await browser.close();
    await fixture.close();
  }
});

Deno.test("element picker supports keyboard-only traversal and confirmation", async () => {
  const fixture = startFixtureServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1_000, height: 900 } });
    await page.goto(`${fixture.base}/index.html`);
    await page.evaluate(() => {
      const row = document.querySelector<HTMLElement>("#without-identity .row");
      if (row === null) throw new Error("identity-free row is missing");
      row.tabIndex = 0;
      row.focus();
    });
    await page.addScriptTag({ content: await bundlePickerUiHarness() });
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(30);

    const confirmed = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(confirmed.latestKind, "elements");
    assertEquals(confirmed.latestCount, 1);
    assertEquals(confirmed.primaryCount, 1);
    assertEquals(confirmed.composerOpen, true);
    assertGreater(confirmed.overlayCount, 0);
  } finally {
    await browser.close();
    await fixture.close();
  }
});

Deno.test("element picker reports a cross-origin iframe instead of silently selecting it", async () => {
  const fixture = startFixtureServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1_000, height: 900 } });
    await page.goto(`${fixture.base}/iframe.html`);
    await page.addScriptTag({ content: await bundlePickerUiHarness() });
    const frameRect = await page.locator('[data-testid="cross-origin-frame"]').boundingBox();
    if (frameRect === null) throw new Error("cross-origin frame has no box");
    await page.mouse.move(
      frameRect.x + frameRect.width / 2,
      frameRect.y + frameRect.height / 2,
    );
    await page.mouse.click(
      frameRect.x + frameRect.width / 2,
      frameRect.y + frameRect.height / 2,
    );
    await page.waitForTimeout(30);

    const result = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(result.latestKind, "unreachable");
    assertEquals(result.latestReason, "cross-origin-iframe");
    await page.keyboard.press("Escape");
    const escaped = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return harness.summary();
    });
    assertEquals(escaped.overlayCount, 0);
  } finally {
    await browser.close();
    await fixture.close();
  }
});

Deno.test("capture overlay blocks host-page keyboard shortcuts while active and restores them on Escape", async () => {
  const fixture = startFixtureServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1_000, height: 900 } });
    await page.goto(`${fixture.base}/index.html`);
    await page.evaluate(() => {
      const searchInput = document.createElement("input");
      searchInput.id = "page-search";
      document.body.append(searchInput);

      const triggered: string[] = [];
      const recordShortcut = (source: string) => (event: KeyboardEvent) => {
        if (event.target instanceof HTMLElement && event.target.matches("input, textarea")) return;
        triggered.push(`${source}:${event.type}:${event.key}`);
        if (event.type === "keydown" && event.key === "/") {
          event.preventDefault();
          searchInput.focus();
        }
      };

      document.addEventListener("keydown", recordShortcut("doc-bubble"));
      document.addEventListener("keypress", recordShortcut("doc-bubble"));
      document.addEventListener("keyup", recordShortcut("doc-bubble"));
      globalThis.addEventListener("keydown", recordShortcut("win-bubble"));
      globalThis.addEventListener("keypress", recordShortcut("win-bubble"));
      globalThis.addEventListener("keyup", recordShortcut("win-bubble"));

      const recordCaptureShortcut = (event: KeyboardEvent) => {
        if (event.target instanceof HTMLElement && event.target.matches("input, textarea")) return;
        triggered.push(`doc-capture:${event.type}:${event.key}`);
      };
      document.addEventListener("keydown", recordCaptureShortcut, true);

      (globalThis as unknown as { __pageShortcuts: string[] }).__pageShortcuts = triggered;
    });

    await page.addScriptTag({ content: await bundlePickerUiHarness() });

    // 1. Picker active: non-navigation keys must not trigger page shortcuts (capture or bubble).
    await page.keyboard.press("c");
    await page.keyboard.press("/");
    await page.keyboard.press("?");
    const duringPicker = await page.evaluate(() => {
      return (globalThis as unknown as { __pageShortcuts: string[] }).__pageShortcuts.slice();
    });
    assertEquals(duringPicker, []);

    // 2. Composer open: typing GitHub-like shortcut keys must stay in the note box.
    const target = page.getByTestId("save-note");
    await target.hover();
    await target.click();
    await page.waitForTimeout(30);

    await page.keyboard.type("Fix / search & c?");
    const duringComposer = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      // Shadow-root keystrokes must traverse capture phase to reach the composer textarea, so
      // host-page document capture listeners still observe retargeted host events; bubble-phase
      // document/window listeners must never receive them.
      const shortcuts = (globalThis as unknown as { __pageShortcuts: string[] }).__pageShortcuts
        .filter((entry) => !entry.startsWith("doc-capture:"));
      const searchFocused = document.activeElement?.id === "page-search";
      return {
        composerValue: harness.summary().composerValue,
        searchFocused,
        shortcuts,
      };
    });
    assertEquals(duringComposer.composerValue, "Fix / search & c?");
    assertEquals(duringComposer.searchFocused, false);
    assertEquals(duringComposer.shortcuts, []);

    // 3. Cancel composer -> picker re-activates; keyboard traversal and Escape still work while
    //    host-page shortcuts remain blocked.
    await page.evaluate(async () => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      await harness.cancelComposer();
      const row = document.querySelector<HTMLElement>("#without-identity .row");
      if (row === null) throw new Error("identity-free row is missing");
      row.tabIndex = 0;
      row.focus();
      (globalThis as unknown as { __pageShortcuts: string[] }).__pageShortcuts.length = 0;
    });
    await page.keyboard.press("/");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(30);
    const afterReenter = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return {
        composerOpen: harness.summary().composerOpen,
        shortcuts: (globalThis as unknown as { __pageShortcuts: string[] }).__pageShortcuts.slice(),
      };
    });
    assertEquals(afterReenter.composerOpen, true);
    assertEquals(afterReenter.shortcuts, []);

    await page.keyboard.press("Escape");
    await page.waitForTimeout(30);
    const afterEscape = await page.evaluate(() => {
      const harness = (globalThis as unknown as {
        pointShootPickerUiTest: PickerUiHarness;
      }).pointShootPickerUiTest;
      return {
        overlayCount: harness.summary().overlayCount,
        shortcuts: (globalThis as unknown as { __pageShortcuts: string[] }).__pageShortcuts.slice(),
      };
    });
    assertEquals(afterEscape.overlayCount, 0);
    assertEquals(afterEscape.shortcuts, []);

    // 4. After Escape dismisses the overlay, page shortcuts work again.
    await page.keyboard.press("/");
    const restored = await page.evaluate(() => ({
      searchFocused: document.activeElement?.id === "page-search",
      shortcuts: (globalThis as unknown as { __pageShortcuts: string[] }).__pageShortcuts.slice(),
    }));
    assertEquals(restored.searchFocused, true);
    assertGreater(restored.shortcuts.length, 0);
  } finally {
    await browser.close();
    await fixture.close();
  }
});
