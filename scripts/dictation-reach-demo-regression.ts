/**
 * While a take runs, its Cancel and Done stay on screen and on top, and a phone's Back ends it:
 * on a Pixel upright with the keyboard down and up, on its side with the keyboard up (the pill above
 * the composer went under the header there), and on the car screens (1920x720, 800x480). Back is
 * the one control always in reach; before it had an entry of its own it left the page (Ovis Car's
 * WebView goes back) with the mic still open. The keyboard is the repo's stand-in
 * (scripts/mobile-viewport-regression.ts): the visual viewport shrinks, the layout one does not.
 * The browser's recognizer is a stand-in that streams words until stop() or abort().
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import type { BrowserContextOptions, Page } from "playwright-core";
import panes from "../apps/web/site/demo/fixtures/panes.json";
import { withDemoBrowser } from "./demo-browser.ts";
import { openLens } from "./header-lens.ts";

const PIXEL_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 7; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.135 Mobile Safari/537.36";
const PIXEL = { deviceScaleFactor: 2.625, isMobile: true, hasTouch: true, userAgent: PIXEL_UA } satisfies BrowserContextOptions;
const evidence = process.env["UI_EVIDENCE_DIR"];

interface Case { name: string; width: number; height: number; keyboard: number | null; lens: "chat" | "terminal"; dpr?: number }
const CASES: Case[] = [
  { name: "upright", width: 412, height: 915, keyboard: null, lens: "chat" },
  { name: "upright-keyboard", width: 412, height: 915, keyboard: 500, lens: "chat" },
  { name: "upright-keyboard-terminal", width: 412, height: 915, keyboard: 500, lens: "terminal" },
  { name: "side-keyboard", width: 915, height: 412, keyboard: 180, lens: "chat" },
  { name: "side-keyboard-terminal", width: 915, height: 412, keyboard: 180, lens: "terminal" },
  { name: "car-1920x720", width: 1920, height: 720, keyboard: null, lens: "chat", dpr: 1 },
  { name: "car-800x480", width: 800, height: 480, keyboard: null, lens: "chat", dpr: 1 },
];

function init(): void {
  localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", voiceInput: "on" }));
  class Recognition extends EventTarget {
    lang = "en-US"; continuous = false; interimResults = true;
    onaudiostart: ((event: Event) => void) | null = null;
    onresult: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onend: ((event: Event) => void) | null = null;
    #timer = 0;
    #on = false;
    #said = "";
    #emit(type: "audiostart" | "result" | "end", extra: Record<string, unknown> = {}): void {
      const event = Object.assign(new Event(type), extra);
      this[`on${type}`]?.call(this, event);
      this.dispatchEvent(event);
    }
    start(): void {
      this.#on = true;
      setTimeout(() => this.#emit("audiostart"), 30);
      let words = 0;
      this.#timer = window.setInterval(() => {
        words += 1;
        this.#said = "summarize the failing tests and suggest a fix".split(" ").slice(0, words).join(" ");
        this.#emit("result", { resultIndex: 0, results: [Object.assign([{ transcript: this.#said, confidence: 0.8 }], { isFinal: false })] });
      }, 150);
    }
    #end(final: boolean): void {
      if (!this.#on) return;
      this.#on = false;
      clearInterval(this.#timer);
      if (final && this.#said !== "") this.#emit("result", { resultIndex: 0, results: [Object.assign([{ transcript: this.#said, confidence: 0.9 }], { isFinal: true })] });
      setTimeout(() => this.#emit("end"), 20);
    }
    /** stop() hands over what was heard, as a recognizer does; abort() drops it */
    stop(): void { this.#end(true); }
    abort(): void { this.#end(false); }
  }
  Object.assign(window, { SpeechRecognition: Recognition, webkitSpeechRecognition: Recognition });
  const viewport = window.visualViewport!;
  const real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height")!;
  let height: number | null = null;
  Object.defineProperty(viewport, "height", { get: () => height ?? (real.get?.call(viewport) as number) });
  Object.assign(window, { keyboardQA: (value: number) => { height = value; viewport.dispatchEvent(new Event("resize")); } });
}

/** Whether each pill button is inside the visual viewport and the topmost element at its centre. */
function reach(page: Page) {
  return page.evaluate(() => {
    const viewport = window.visualViewport!;
    const pill = document.querySelector(".voice-pill.is-open");
    if (!pill) return { pill: false, buttons: [] };
    return {
      pill: true,
      buttons: [...pill.querySelectorAll("button")].map((button) => {
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
        return {
          label: button.getAttribute("aria-label"),
          box: [Math.round(box.left), Math.round(box.top), Math.round(box.right), Math.round(box.bottom)],
          inside: box.top >= viewport.offsetTop && box.bottom <= viewport.offsetTop + viewport.height && box.left >= 0 && box.right <= viewport.width,
          onTop: hit !== null && button.contains(hit),
          hit: hit === null ? null : `${hit.tagName.toLowerCase()}.${[...hit.classList].slice(0, 2).join(".")}`,
        };
      }),
    };
  });
}

const takeState = (page: Page) => page.evaluate(() => [...document.querySelectorAll(".voice-mic-wrap")].map((wrap) => wrap.getAttribute("data-state")).find((state) => state !== "idle") ?? "idle");

await withDemoBrowser({ tempPrefix: "ovis-dictation-reach-", args: ["--no-sandbox", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] }, async ({ newContext, origin }) => {
  const app = `${origin}/herdr-web-ui/demo/app/?pane=${encodeURIComponent(panes.api)}`;
  for (const at of CASES) {
    const context = await newContext({ ...PIXEL, viewport: { width: at.width, height: at.height }, deviceScaleFactor: at.dpr ?? PIXEL.deviceScaleFactor });
    try {
      await context.grantPermissions(["microphone"]);
      await context.addInitScript(init);
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      // the page the app is reached from: Back past the app's own entries lands here
      await page.goto(`${origin}/herdr-web-ui/demo/`);
      await page.goto(app);
      await page.locator(".conn-live").waitFor();
      await openLens(page, at.lens);
      const field = at.lens === "chat" ? page.getByRole("textbox", { name: "Message", exact: true }) : page.locator(".xterm-helper-textarea");
      await field.focus();
      if (at.keyboard !== null) {
        await page.evaluate((height) => (window as unknown as { keyboardQA(height: number): void }).keyboardQA(height), at.keyboard);
        await page.waitForFunction(() => document.documentElement.hasAttribute("data-keyboard"));
      }
      const mic = page.locator(at.lens === "chat" ? ".composer .voice-mic" : ".key-bar-mic .voice-mic");
      await mic.tap();
      await page.waitForFunction(() => document.querySelector(".voice-mic-wrap[data-state=recording] .voice-mic[aria-pressed=true]") !== null);
      // the pill's entrance has ended (its spring transform is gone) and a few words are in
      await page.waitForFunction(() => {
        const pill = document.querySelector<HTMLElement>(".voice-pill.is-open");
        return pill !== null && getComputedStyle(pill).transform === "none" && getComputedStyle(pill).opacity === "1"
          && (pill.querySelector(".voice-pill-partial")?.textContent ?? "").split(" ").length >= 2;
      });
      const shown = await reach(page);
      if (evidence) await page.screenshot({ path: join(evidence, `dictation-reach-${at.name}.png`) });
      assert.ok(shown.pill, `${at.name}: a recording take shows its pill`);
      assert.equal(shown.buttons.length, 2, `${at.name}: the pill has Cancel and Done (${JSON.stringify(shown)})`);
      for (const button of shown.buttons) {
        assert.ok(button.inside, `${at.name}: ${button.label} is inside the visual viewport (${JSON.stringify(button)})`);
        assert.ok(button.onTop, `${at.name}: nothing is drawn over ${button.label} (${JSON.stringify(button)})`);
      }
      {
        await page.goBack({ waitUntil: "commit" }).catch(() => null);
        await page.waitForFunction(() => document.querySelector(".voice-mic-wrap[data-state=recording]") === null, undefined, { timeout: 5_000 })
          .catch(() => undefined);
        assert.ok(page.url().startsWith(app.split("?")[0]!), `${at.name}: Back with a take running stays in the app (${page.url()})`);
        assert.notEqual(await takeState(page), "recording", `${at.name}: Back ends the take`);
        if (at.lens === "chat") {
          await page.waitForFunction(() => (document.querySelector<HTMLTextAreaElement>(".composer-text")?.value ?? "").includes("summarize"), undefined, { timeout: 5_000 });
        }
      }
      assert.deepEqual(errors, [], `${at.name}: no page errors`);
      console.log(`PASS ${at.name}: Cancel and Done in reach; Back ends the take and stays in the app`);
    } finally {
      await context.close();
    }
  }
});
