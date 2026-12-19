/// <reference lib="dom" />

import { assertEquals } from "@std/assert";
import { fromFileUrl } from "@std/path";
import * as esbuild from "npm:esbuild@0.28.1";
import { chromium } from "playwright";
import { preactResolverPlugin } from "../../../build/preact.ts";
import { startFixtureServer } from "../../../tests/fixtures/app/server.ts";

const ROOT = new URL("../../../", import.meta.url);

async function bundleSplitButtonHarness(): Promise<string> {
  try {
    const output = await esbuild.build({
      absWorkingDir: fromFileUrl(ROOT),
      bundle: true,
      format: "iife",
      jsx: "automatic",
      jsxImportSource: "preact",
      plugins: [preactResolverPlugin],
      stdin: {
        contents: `
          import { render } from "preact";
          import { SplitButton } from "./src/ui/components/SplitButton.tsx";
          const log = [];
          globalThis.__splitLog = log;
          const root = document.createElement("div");
          document.body.appendChild(root);
          render(
            <SplitButton
              items={[
                { id: "a1", label: "Local agent", detail: "Ready" },
                { id: "a2", label: "Remote agent", detail: "Auth" },
              ]}
              label="Send to Local agent"
              menuLabel="Choose agent target"
              onPrimaryClick={() => log.push("primary")}
              onSelectItem={(id) => log.push("select:" + id)}
            />,
            root,
          );
        `,
        loader: "tsx",
        resolveDir: fromFileUrl(ROOT),
        sourcefile: "split-button-harness.tsx",
      },
      target: ["chrome116", "firefox115"],
      write: false,
    });
    const file = output.outputFiles?.[0];
    if (file === undefined) throw new Error("SplitButton harness emitted no JS");
    return file.text;
  } finally {
    await esbuild.stop();
  }
}

Deno.test("SplitButton supports pointer, keyboard navigation, Escape focus return, and outside click", async () => {
  const browser = await chromium.launch();
  const fixture = startFixtureServer();
  try {
    const page = await browser.newPage({ viewport: { height: 600, width: 800 } });
    await page.goto(`${fixture.base}/notes-panel-test.html`);
    await page.addScriptTag({ content: await bundleSplitButtonHarness() });

    await page.getByRole("button", { name: "Send to Local agent" }).click();
    assertEquals(
      await page.evaluate(() => (globalThis as unknown as { __splitLog: string[] }).__splitLog),
      ["primary"],
    );

    const toggle = page.getByRole("button", { name: "Choose agent target" });
    await toggle.click();
    await page.getByRole("menu").waitFor();

    // Escape closes and restores focus to the toggle trigger.
    await page.keyboard.press("Escape");
    assertEquals(await page.getByRole("menu").count(), 0);
    assertEquals(await toggle.evaluate((el) => document.activeElement === el), true);

    // ArrowDown opens, ArrowDown moves to second item, Enter activates it.
    await page.keyboard.press("ArrowDown");
    await page.getByRole("menu").waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assertEquals(
      await page.evaluate(() => (globalThis as unknown as { __splitLog: string[] }).__splitLog),
      ["primary", "select:a2"],
    );

    // Outside click dismisses an open menu.
    await toggle.click();
    await page.getByRole("menu").waitFor();
    await page.mouse.click(5, 5);
    assertEquals(await page.getByRole("menu").count(), 0);
  } finally {
    await browser.close();
    await fixture.close();
  }
});
