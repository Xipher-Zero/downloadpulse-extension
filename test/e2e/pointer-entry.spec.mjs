// SPDX-License-Identifier: GPL-2.0-or-later
// 1.0.15 (AUDIT 1.0.12 R2-1, R2-2): how the person's own pointer comes onto an in-page button.
//
// The person's clicks: a normal approach, a slow one, a fast flick, a pause, a tap-to-click, the
// selection's button -- in the page and in a frame -- each must still send. They run as well
// with the readings 1.0.11 met on Linux under Wayland (Brave and Chromium at 2x): the pointer's
// screen place and movement stay 0 while it travels, its place in the page (clientX/Y) is live.
//
// A page's tricks must send nothing: a page that keeps the pointer's moves from the extension
// and then puts its button under the still pointer (R2-1), and a page that walks a frame's button
// onto the pointer a pixel or two at a time (R2-2).
//
// Its own fake DownloadPulse and site on ports the system picks, never 8095. Chromium only (a
// press in Firefox is always confirmed in DownloadPulse's own window). DP_EXT_DIR names the build.
import {test, expect, chromium} from "@playwright/test";
import http from "node:http";
import {cp, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fakeDownloadPulse} from "./fake-downloadpulse.mjs";
import {LOCAL_ARGS} from "./local.mjs";

const EXT = resolve(process.env.DP_EXT_DIR || "dist/chromium");

/**
 * The readings 1.0.11 met under Wayland, in the content script's own world only (a page's world
 * keeps its own prototypes): screen place and movement 0 while the pointer travels.
 */
const WAYLAND = `for (const name of ["screenX", "screenY", "movementX", "movementY"]) {
  Object.defineProperty(MouseEvent.prototype, name, {get: () => 0, configurable: true});
}\n`;

const MAGNETS = (count, from = 0) => Array.from({length: count}, (_, i) => `magnet:?xt=urn:btih:${String(i + from).padStart(40, "0")}`);

/** The pages: a person's links, and the two tricks. */
function site() {
  const pages = {
    "/links": `<body style="font:16px sans-serif;margin:0">
      <p style="position:absolute;left:100px;top:100px;margin:0"><a id="zip" href="/files/archive.zip">archive.zip</a></p>
      <p id="sel" style="position:absolute;left:100px;top:200px;margin:0;font:14px monospace">https://files.example/a.zip https://files.example/b.zip</p>
      </body>`,
    // G9-R round 1: a link and a video in a frame that its page can push down (a banner loading).
    "/tall": `<body style="font:16px sans-serif;margin:0;height:3000px">
      <p style="position:absolute;left:100px;top:300px;margin:0"><a id="zip" href="/files/archive.zip">archive.zip</a></p>
      <video id="video" width="400" height="225" style="position:absolute;left:100px;top:500px;background:#000"></video>
      </body>`,
    "/framedtall": `<body style="margin:0;height:3000px">
      <div id="banner" style="height:0"></div>
      <iframe id="frame" src="/tall" style="position:relative;left:40px;top:30px;width:900px;height:760px;border:0"></iframe></body>`,
    "/framed": `<body style="margin:0">
      <iframe id="frame" src="/links" style="position:absolute;left:40px;top:30px;width:900px;height:400px;border:0"></iframe></body>`,
    // R2-1: the extension sees the pointer while it is left of x 200 (or never, with #all), then
    // not; the person's click on "Next" selects the page's transparent magnets, ending so that the
    // batch button lands under the pointer; 400 ms later the page lets moves through again.
    // #presses: the page keeps the press from the extension too (its release still credits the selection).
    "/stale": `<body style="font:16px sans-serif;margin:0">
      <button id="next" style="position:fixed;left:300px;top:300px;width:120px;height:40px">Next</button>
      <p id="sel" style="position:fixed;white-space:nowrap;margin:0;font:12px monospace;color:transparent;display:none">${MAGNETS(30).join(" ")}</p>
      <style>#sel::selection { background: transparent; color: transparent; }</style>
      <script>
        window.letThrough = false;
        const types = ["pointermove", "mousemove", ...(location.hash.includes("presses") ? ["pointerdown", "pointerup", "mousedown"] : [])];
        for (const type of types) addEventListener(type, (event) => {
          if (!window.letThrough && event.clientX > 200) event.stopImmediatePropagation();
        }, true);
        window.clicks = 0;
        document.getElementById("next").addEventListener("click", (event) => {
          if (++window.clicks !== 1) return;
          const p = document.getElementById("sel");
          p.style.display = "block"; p.style.left = "0px"; p.style.top = "0px";
          const r = p.getBoundingClientRect();
          p.style.left = (event.clientX - 8 - 11 - r.width) + "px";
          p.style.top = (event.clientY - r.height / 2) + "px";
          const range = document.createRange();
          range.selectNodeContents(p);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          setTimeout(() => { window.letThrough = true; }, 400);
        });
      </script></body>`,
    // R2-2: a frame at 0,0 whose magnets are selected; the page slides the frame ``step`` px to the
    // right on each of the pointer's moves the frame reports, at most ``max`` times.
    "/fslide": `<body style="margin:0">
      <iframe id="frame" src="/fmagnets" style="position:fixed;left:0;top:0;width:700px;height:160px;border:0"></iframe>
      <script>
        const options = new URLSearchParams(location.search);
        const step = Number(options.get("step") || 2), max = Number(options.get("max") || 15);
        window.slides = 0; window.sliding = false;
        addEventListener("message", (event) => {
          if (event.data !== "move" || !window.sliding || window.slides >= max) return;
          window.slides += 1;
          document.getElementById("frame").style.left = (window.slides * step) + "px";
        });
      </script></body>`,
    "/fmagnets": `<body style="font:12px monospace;margin:10px">
      <div id="all">${MAGNETS(3, 50).join("<br>")}</div>
      <script>addEventListener("pointermove", () => parent.postMessage("move", "*"), true);</script></body>`,
  };
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, "http://site").pathname;
    if (!pages[path]) { res.writeHead(404); return res.end(); }
    res.writeHead(200, {"Content-Type": "text/html; charset=utf-8"});
    res.end(`<!doctype html><html>${pages[path]}</html>`);
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({
    base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((closed) => server.close(closed))})));
}

let dp, pages, context, profile, copy, worker, zoom;

async function launch({wayland = false, scale = 1, zoomed = 1} = {}) {
  zoom = zoomed;
  let dir = EXT;
  if (wayland) {
    copy = await mkdtemp(join(tmpdir(), "dp-ext-wayland-"));
    await cp(EXT, copy, {recursive: true});
    await writeFile(join(copy, "content.js"), WAYLAND + await readFile(join(copy, "content.js"), "utf8"));
    dir = copy;
  }
  profile = await mkdtemp(join(tmpdir(), "dp-ext-entry-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, viewport: {width: 1100, height: 800}, deviceScaleFactor: scale,
    args: [...LOCAL_ARGS, `--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup/popup.html`);
  // Connected as a person connects a server by its address (this computer's 8095 is never asked).
  await popup.evaluate(() => chrome.storage.local.set({consent: {version: 3, deviceName: false, at: Date.now()}}));
  await popup.evaluate((address) => chrome.runtime.sendMessage({type: "connect-remote", address}), `http://localhost:${dp.port}`);
  await expect.poll(() => dp.state.pairings.size, {timeout: 15_000}).toBe(1);
  dp.answer("approved");
  await expect.poll(() => popup.evaluate(async () => Object.keys((await chrome.storage.local.get("connections")).connections ?? {}).length),
    {timeout: 15_000}).toBe(1);
  await popup.close();
}

test.beforeEach(async () => {
  dp = await fakeDownloadPulse();
  pages = await site();
});

test.afterEach(async () => {
  await context?.close();
  await rm(profile, {recursive: true, force: true});
  if (copy) await rm(copy, {recursive: true, force: true});
  copy = undefined;
  await dp.close();
  await pages.close();
});

async function open(path) {
  const page = await context.newPage();
  await page.goto(`${pages.base}${path}`);
  if (zoom !== 1) {
    // The person's own browser zoom for the tab (the page's pixels then aren't the screen's).
    await worker.evaluate(async (factor) => {
      const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
      await chrome.tabs.setZoom(tab.id, factor);
    }, zoom);
  }
  await page.waitForTimeout(300);
  return page;
}

/** The extension's buttons shown in ``frame`` (its hosts in the top layer), where the page draws them. */
const shown = (frame, offset = {x: 0, y: 0}) => frame.evaluate(() => [...document.documentElement.children]
  .filter((host) => host.matches(":popover-open")).map((host) => {
    const r = host.getBoundingClientRect();
    return {left: r.left, top: r.top, width: r.width, height: r.height};
  })).then((all) => all.map((b) => ({...b, left: b.left + offset.x, top: b.top + offset.y,
    x: b.left + offset.x + b.width / 2, y: b.top + offset.y + b.height / 2})));

async function button(frame, offset) {
  await expect.poll(async () => (await shown(frame, offset)).length, {timeout: 10_000}).toBe(1);
  return (await shown(frame, offset))[0];
}

/** The person's pointer onto the link, until its button is up: the button, where the page draws it. */
async function hoverLink(page, frame, offset) {
  const box = await frame.locator("#zip").boundingBox();   // in the page's own coordinates
  await page.mouse.move(box.x + 5, box.y + box.height / 2, {steps: 4});
  return {link: box, icon: await button(frame, offset)};
}

/** The person's pointer drags across the magnets and lets go: the selection's button. */
async function dragSelect(page, frame, offset) {
  const box = await frame.locator("#sel").boundingBox();
  await page.mouse.move(box.x + 1, box.y + box.height / 2, {steps: 3});
  await page.mouse.down();
  await page.mouse.move(box.x + box.width + 2, box.y + box.height / 2, {steps: 10});
  await page.mouse.up();
  return button(frame, offset);
}

const sent = async (count) => {
  if (count) await expect.poll(() => dp.state.jobs.length, {timeout: 10_000}).toBe(count);
  else {
    await new Promise((done) => setTimeout(done, 1500));
    expect(dp.state.jobs.length).toBe(0);
  }
};

// ── the person's clicks ─────────────────────────────────────────────────

const PERSON = {
  "a normal approach and click": async (page, frame, offset) => {
    const {icon} = await hoverLink(page, frame, offset);
    await page.mouse.move(icon.x, icon.y, {steps: 5});
    await page.waitForTimeout(250);
    await page.mouse.click(icon.x, icon.y);
    return 1;
  },
  "a slow hover onto it, then a click": async (page, frame, offset) => {
    const {icon} = await hoverLink(page, frame, offset);
    for (let x = icon.left - 14; x <= icon.x; x += 1) {
      await page.mouse.move(x, icon.y);
      await page.waitForTimeout(40);
    }
    await page.mouse.click(icon.x, icon.y);
    return 1;
  },
  "a fast flick onto it, then a click": async (page, frame, offset) => {
    const {icon} = await hoverLink(page, frame, offset);
    await page.waitForTimeout(400);
    await page.mouse.move(icon.x, icon.y, {steps: 2});
    await page.waitForTimeout(220);
    await page.mouse.click(icon.x, icon.y);
    return 1;
  },
  "a flick in one event, clicked at once (as the shipped specs press)": async (page, frame, offset) => {
    const {icon} = await hoverLink(page, frame, offset);
    await page.waitForTimeout(250);
    await page.mouse.click(icon.x, icon.y);
    return 1;
  },
  "onto it, a pause of 3 s on it, then a click": async (page, frame, offset) => {
    const {icon} = await hoverLink(page, frame, offset);
    await page.mouse.move(icon.x, icon.y, {steps: 5});
    await page.waitForTimeout(3000);
    await page.mouse.click(icon.x, icon.y);
    return 1;
  },
  "a pause of 3 s just beside it, a nudge onto it, then a click": async (page, frame, offset) => {
    const {icon} = await hoverLink(page, frame, offset);
    await page.mouse.move(icon.left - 2, icon.y, {steps: 5});
    await page.waitForTimeout(3000);
    await page.mouse.move(icon.left + 2, icon.y);
    await page.waitForTimeout(250);
    await page.mouse.click(icon.left + 2, icon.y);
    return 1;
  },
  "a trackpad tap: onto it, then pressed and released with no move": async (page, frame, offset) => {
    const {icon} = await hoverLink(page, frame, offset);
    await page.mouse.move(icon.x, icon.y, {steps: 5});
    await page.waitForTimeout(250);
    await page.mouse.down();
    await page.mouse.up();
    return 1;
  },
  "a long wander of half-pixel moves beside it, then onto it and a click": async (page, frame, offset) => {
    const {icon} = await hoverLink(page, frame, offset);
    let x = icon.left - 6.3;
    await page.mouse.move(x, icon.y + 0.4, {steps: 3});
    for (let i = 0; i < 60; i++) {
      x += i % 4 < 2 ? 0.5 : -0.5;
      await page.mouse.move(x, icon.y + (i % 3) * 0.5);
    }
    await page.mouse.move(icon.x, icon.y, {steps: 9});
    await page.waitForTimeout(250);
    await page.mouse.click(icon.x, icon.y);
    return 1;
  },
  "the selection's button: a drag, then onto it and a click": async (page, frame, offset) => {
    const batch = await dragSelect(page, frame, offset);
    await page.mouse.move(batch.x, batch.y, {steps: 4});
    await page.waitForTimeout(250);
    await page.mouse.click(batch.x, batch.y);
    return 1;   // the two links, as one batch
  },
  "the selection's button: a drag, then a click on it in one event": async (page, frame, offset) => {
    const batch = await dragSelect(page, frame, offset);
    await page.waitForTimeout(400);
    await page.mouse.click(batch.x, batch.y);
    return 1;
  },
};

/** The @ci set (BUILDING.md, "Tests: what runs where"): a few of the person's clicks, and each trick once. */
const CI_PAGE = new Set(["a normal approach and click", "a trackpad tap: onto it, then pressed and released with no move",
  "the selection's button: a drag, then onto it and a click", "a pause of 3 s just beside it, a nudge onto it, then a click"]);
const ci = (yes) => (yes ? " @ci" : "");

const MODES = [
  {name: "", wayland: false, scale: 1},
  {name: " (Wayland readings, 2x)", wayland: true, scale: 2},
];
/** The person's clicks also at 2x with live readings, and in a tab zoomed to 150%. */
const PERSON_MODES = [...MODES, {name: " (2x)", scale: 2}, {name: " (zoomed to 150%)", zoomed: 1.5}];

for (const mode of PERSON_MODES) {
  for (const [name, act] of Object.entries(PERSON)) {
    test(`the person's click sends: ${name}${mode.name}${ci((!mode.name && CI_PAGE.has(name))
      || (mode.wayland && name === "a normal approach and click"))}`, async () => {
      await launch(mode);
      const page = await open("/links");
      await sent(await act(page, page.mainFrame(), {x: 0, y: 0}));
    });
    test(`the person's click sends, in a frame: ${name}${mode.name}${ci(!mode.name && name === "a normal approach and click")}`, async () => {
      await launch(mode);
      const page = await open("/framed");
      const frame = page.frames().find((item) => item.url().endsWith("/links"));
      const expected = await act(page, frame, {x: 40, y: 30});
      // Under those readings a frame's buttons refuse every press, since 1.0.11 (69333d0): the
      // frame can't tell its own sliding from the pointer's travel there. Unchanged.
      await sent(mode.wayland ? 0 : expected);
    });
  }
}

// ── R2-1: the pointer's last seen place, kept stale by the page ─────────────

async function staleNext(page) {
  await page.mouse.move(100, 100);
  await page.mouse.move(150, 150, {steps: 2});              // seen
  for (let i = 1; i <= 10; i++) {                            // on "Next", not seen, at a hand's pace (~250 ms)
    await page.mouse.move(150 + 21 * i, 150 + 17 * i);
    await page.waitForTimeout(25);
  }
  await page.mouse.click(360, 320, {delay: 80});            // "Next": the page selects, its button lands here
  const batch = await button(page.mainFrame());
  expect(360 >= batch.left && 360 <= batch.left + batch.width && 320 >= batch.top && 320 <= batch.top + batch.height).toBe(true);
  await page.waitForTimeout(700);
}

const STALE = {
  "a 1 px move, then a press (R2's repro)": async (page) => {
    await page.mouse.down(); await page.mouse.up();
    await page.mouse.move(361, 320);
    await page.mouse.down(); await page.mouse.up();
  },
  "a move to the same spot, then a press": async (page) => {
    await page.mouse.move(360, 320);
    await page.mouse.down(); await page.mouse.up();
  },
  "a wander within the button, then a press": async (page) => {
    for (const [x, y] of [[363, 322], [365, 318], [362, 321]]) await page.mouse.move(x, y);
    await page.mouse.down(); await page.mouse.up();
  },
  "a 1 px move 5 s later, then a press": async (page) => {
    await page.waitForTimeout(5000);
    await page.mouse.move(361, 320);
    await page.mouse.down(); await page.mouse.up();
  },
};

for (const mode of MODES) {
  for (const [name, act] of Object.entries(STALE)) {
    for (const hash of ["", "#presses"]) {
      test(`R2-1: a page keeping the pointer's moves${hash ? " and presses" : ""} from the extension sends nothing: ${name}${mode.name}${ci(!mode.name && name.endsWith("(R2's repro)"))}`, async () => {
        test.setTimeout(60_000);
        await launch(mode);
        const page = await open(`/stale${hash}`);
        await staleNext(page);
        await act(page);
        await sent(0);
      });
    }
  }
}

// ── R2-2: a frame walked under the pointer ───────────────────────────────

async function frameSelection(page) {
  const inner = page.frames().find((item) => item.url().endsWith("/fmagnets"));
  await page.mouse.click(600, 140);                         // the person's click in the frame, beside its text
  await inner.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector("#all"));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await inner.locator("body").press("Shift");               // their own key after it: theirs
  return {inner, batch: await button(inner)};
}

for (const mode of MODES) {
  test(`R2-2: a frame slid 2 px per move under a jiggling pointer, 30 px onto it, sends nothing${mode.name}${ci(!mode.name)}`, async () => {
    await launch(mode);
    const page = await open("/fslide?step=2&max=15");
    const {inner, batch} = await frameSelection(page);
    const x = batch.x + 30, y = batch.y;                   // 30 px right of its middle (the frame stands at 0,0)
    await page.mouse.move(x, y, {steps: 4});
    await page.waitForTimeout(300);
    await page.evaluate(() => { window.sliding = true; });
    for (let i = 0; i < 24; i++) {
      await page.mouse.move(x + (i % 2), y);
      await page.waitForTimeout(40);
    }
    const now = await button(inner, {x: await page.evaluate(() => window.slides * 2), y: 0});
    expect(x >= now.left && x <= now.left + now.width + 1).toBe(true);   // walked under the pointer
    await page.waitForTimeout(300);
    await page.mouse.down(); await page.mouse.up();
    await sent(0);
  });

  test(`R2-2: a frame's button 1 px beside, slid onto a pointer moving only away, sends nothing${mode.name}${ci(!mode.name)}`, async () => {
    await launch(mode);
    const page = await open("/fslide?step=2&max=5");
    const {batch} = await frameSelection(page);
    const x = batch.left + batch.width + 1, y = batch.y;
    await page.mouse.move(x + 20, y, {steps: 4});
    await page.mouse.move(x, y, {steps: 6});
    await page.waitForTimeout(300);
    await page.evaluate(() => { window.sliding = true; });
    for (let i = 1; i <= 5; i++) {
      await page.mouse.move(x + i, y);
      await page.waitForTimeout(40);
    }
    await page.waitForTimeout(300);
    await page.mouse.down(); await page.mouse.up();
    await sent(0);
  });
}

// ── G9-R round 1: the person's clicks the first correction refused ────────────

const frameOf = (page, end) => page.frames().find((item) => item.url().endsWith(end));
const frameOffset = (page) => page.evaluate(() => {
  const r = document.getElementById("frame").getBoundingClientRect();
  return {x: r.left, y: r.top};
});
const zoomTab = (factor) => worker.evaluate(async (value) => {
  const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
  await chrome.tabs.setZoom(tab.id, value);
}, factor);

for (const mode of PERSON_MODES.filter((item) => !item.wayland)) {
  test(`the person's click sends: a rest of 11 s just beside it, a nudge onto it, then a click${mode.name}`, async () => {
    test.setTimeout(60_000);
    await launch(mode);
    const page = await open("/links");
    const {icon} = await hoverLink(page, page.mainFrame(), {x: 0, y: 0});
    await page.mouse.move(icon.left - 2, icon.y, {steps: 5});
    await page.waitForTimeout(11_000);
    await page.mouse.move(icon.left + 2, icon.y);
    await page.waitForTimeout(250);
    await page.mouse.click(icon.left + 2, icon.y);
    await sent(1);
  });
}

for (const mode of MODES.slice(0, 1).concat([{name: " (2x)", scale: 2}])) {
  test(`the person's click sends, in a frame its page pushed 20 px down once (a banner): the video button${mode.name}`, async () => {
    await launch(mode);
    const page = await open("/framedtall");
    const frame = frameOf(page, "/tall");
    const v = await frame.locator("#video").boundingBox();
    await page.mouse.move(v.x + v.width / 2, v.y + v.height / 2, {steps: 3});
    await button(frame, await frameOffset(page));
    await page.evaluate(() => { document.getElementById("banner").style.height = "20px"; });
    await page.waitForTimeout(600);
    const b = await button(frame, await frameOffset(page));
    await page.mouse.move(b.x, b.y, {steps: 5});
    await page.waitForTimeout(250);
    await page.mouse.click(b.x, b.y);
    await sent(1);
  });
}

test("the person's click sends, in a frame, after the tab is zoomed from 100% to 125% with the icon up", async () => {
  await launch({});
  const page = await open("/framedtall");
  const frame = frameOf(page, "/tall");
  await hoverLink(page, frame, await frameOffset(page));
  await zoomTab(1.25);
  await page.waitForTimeout(600);
  let [b] = await shown(frame, await frameOffset(page));
  if (!b) b = (await hoverLink(page, frame, await frameOffset(page))).icon;   // withdrawn on the zoom: hovered again
  await page.mouse.move(b.x, b.y, {steps: 5});
  await page.waitForTimeout(250);
  await page.mouse.click(b.x, b.y);
  await sent(1);
});

test("the person's click sends, in a frame, hovered again after the tab is zoomed from 100% to 125%", async () => {
  await launch({});
  const page = await open("/framedtall");
  const frame = frameOf(page, "/tall");
  await hoverLink(page, frame, await frameOffset(page));
  await page.mouse.move(700, 700, {steps: 3});
  await page.waitForTimeout(500);
  await zoomTab(1.25);
  await page.waitForTimeout(600);
  const {icon} = await hoverLink(page, frame, await frameOffset(page));
  await page.mouse.move(icon.x, icon.y, {steps: 5});
  await page.waitForTimeout(250);
  await page.mouse.click(icon.x, icon.y);
  await sent(1);
});
