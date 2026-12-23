import type { DayChart, DayBand } from "./support/elements";
import { test, expect, type Page } from "@playwright/test";
import { nextFrame } from "./support/card-page";

import { FIXED_NOW_ISO } from "./support/fixed-clock";
import { selectSlots } from "./support/inspector";
import {
    STOP_MONTH_VIEW,
    STOP_SLOT_60,
    clickStop,
    columns,
    dblClickColumn,
    loadCardBundle,
    mountAggregateInspector as mountAggregateInspector,
    waitForAggregateChart,
} from "./support/inspector-aggregate-harness";
import {
    DAY_MS,
    TODAY,
    TOMORROW,
    YESTERDAY,
    mountThreeDays,
    mouseDrag,
    plotBox,
    pressDay,
    readPanels,
    readView,
    releaseDay,
    touchDrag,
    watchForLoading,
} from "./support/pan-inspector";

/**
 * Dragging the solar inspector's day view freely through time.
 *
 * A left-button or one-finger drag on the chart and the strips under it moves
 * the window continuously, across midnight, and leaves it where it is dropped.
 * The part past midnight draws the neighbouring day, aligned with the selected
 * one, and whichever day covers most of the window becomes the selected day --
 * the pills, the totals and the slot detail follow it, with no load.
 *
 * The three-day fixture lives in `support/pan-inspector`.
 */

test.describe("dragging the inspector's day view", () => {
    test("a left drag moves the window later and draws the next day in the overhang, aligned", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day" });
        expect(await readView(page)).toMatchObject({ selected: TODAY, start: 0, end: 1440, overlayDate: null });
        await page.evaluate(() => {
            const chart = document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-day-chart") as DayChart;
            (window as any).__modelBefore = { view: chart.view, stacks: chart.stacks };
        });

        // A third of the plot is a third of the 24 h window: eight hours later.
        await mouseDrag(page, -1 / 3);
        await expect.poll(() => readView(page)).toMatchObject({
            selected: TODAY, start: 480, end: 1920, overlayDate: TOMORROW, overlayStart: 480 - 1440,
        });
        // A drag moves the scales only: the day's view and stacks are the very
        // objects they were before it.
        expect(await page.evaluate(() => {
            const chart = document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-day-chart") as DayChart;
            const before = (window as any).__modelBefore;
            return chart.view === before.view && chart.stacks === before.stacks;
        })).toBe(true);

        const drawn = await page.evaluate(() => {
            const root = document.querySelector("helman-solar-inspector")!.shadowRoot!;
            const base = root.querySelector("helman-solar-day-chart:not([overlay])") as any;
            const overlay = root.querySelector("helman-solar-day-chart[overlay]") as any;
            const priceBase = root.querySelector("helman-solar-price-strip:not([overlay])") as any;
            const priceOverlay = root.querySelector("helman-solar-price-strip[overlay]") as any;
            const moneyBase = root.querySelector("helman-solar-money-strip:not([overlay])") as any;
            const moneyOverlay = root.querySelector("helman-solar-money-strip[overlay]") as any;
            const midnightX = base.layout.xForMinutes(1440);
            const band = root.querySelector("helman-solar-schedule-band-strip")!.shadowRoot!
                .querySelector("scheduling-entity-day-band") as DayBand;
            const tomorrowStartMs = Date.parse(`${overlay.date}T00:00:00Z`);
            const rects = (element: any) => [...element.shadowRoot.querySelectorAll("svg rect[fill-opacity]")]
                .map((rect: Element) => Number(rect.getAttribute("x")));
            return {
                // The same instant has one x on both instances: tomorrow 06:00 is
                // the selected day's 30:00.
                aligned: Math.abs(base.layout.xForMinutes(1440 + 360) - overlay.layout.xForMinutes(360)) < 0.01,
                overlayPlotPaths: overlay.shadowRoot.querySelectorAll(".main-chart-wrap svg g[clip-path] path").length,
                overlayAxisText: overlay.shadowRoot.querySelectorAll(".main-chart-wrap svg text").length,
                priceGeometry: [priceOverlay.geometry.startMinutes, priceOverlay.geometry.endMinutes],
                priceDate: priceOverlay.date,
                priceShared: priceBase.valueScale === priceOverlay.valueScale && priceBase.valueScale !== null,
                priceOverlayBars: rects(priceOverlay),
                moneyGeometry: [moneyOverlay.geometry.startMinutes, moneyOverlay.geometry.endMinutes],
                moneyShared: moneyBase.valueScale === moneyOverlay.valueScale && moneyBase.valueScale !== null,
                moneyOverlayBars: rects(moneyOverlay),
                midnightX,
                powerAxisShared: base.layout.maxKw === overlay.layout.maxKw,
                bandWindowEnd: band.windowEndMs,
                bandSpanEnd: band.day.endMs,
                tomorrowStartMs,
                tomorrowRun: band.lanes.some((lane: any) => lane.blocks.some((block: any) => block.startMs >= tomorrowStartMs)),
                midnightLines: base.shadowRoot.querySelectorAll(".main-chart-wrap svg line.midnight-line").length,
                axisHours: [...base.shadowRoot.querySelectorAll(".main-chart-wrap svg text")]
                    .map((text: Element) => text.textContent?.trim() ?? "")
                    .filter((text: string) => /^\d{2}$/.test(text)),
            };
        });
        expect(drawn.aligned).toBe(true);
        expect(drawn.overlayPlotPaths).toBeGreaterThan(0);
        // The overlay is plot content only: no axis of its own.
        expect(drawn.overlayAxisText).toBe(0);
        expect(drawn.priceGeometry).toEqual([480 - 1440, 1920 - 1440]);
        expect(drawn.priceDate).toBe(TOMORROW);
        expect(drawn.priceShared).toBe(true);
        expect(drawn.moneyGeometry).toEqual([480 - 1440, 1920 - 1440]);
        expect(drawn.moneyShared).toBe(true);
        expect(drawn.powerAxisShared).toBe(true);
        // Every bar the neighbour draws lies right of the selected day's midnight.
        expect(drawn.priceOverlayBars.length).toBeGreaterThan(0);
        expect(drawn.priceOverlayBars.every((x) => x >= drawn.midnightX - 0.5)).toBe(true);
        expect(drawn.moneyOverlayBars.length).toBeGreaterThan(0);
        expect(drawn.moneyOverlayBars.every((x) => x >= drawn.midnightX - 0.5)).toBe(true);
        // The schedule band reaches into tomorrow and draws tomorrow's run there.
        expect(drawn.bandWindowEnd).toBe(drawn.tomorrowStartMs + 480 * 60_000);
        expect(drawn.bandSpanEnd).toBe(drawn.tomorrowStartMs + 86_400_000);
        expect(drawn.tomorrowRun).toBe(true);
        // Midnight is marked, and the hours past it read as the clock.
        expect(drawn.midnightLines).toBe(1);
        expect(drawn.axisHours).toContain("00");
        expect(drawn.axisHours.every((hour) => Number(hour) < 24)).toBe(true);

        // No value label reaches over midnight into the other day's half, so
        // the two instances' figures cannot run together at the seam. Read on
        // a phone's width, where the columns are narrower than the figures.
        await page.setViewportSize({ width: 400, height: 1000 });
        await expect.poll(() => page.evaluate(() => (document.querySelector("helman-solar-inspector")!.shadowRoot!
            .querySelector("helman-solar-day-chart:not([overlay])") as any).layout.width)).toBeLessThan(450);
        const seamCrossings = await page.evaluate(() => {
            const root = document.querySelector("helman-solar-inspector")!.shadowRoot!;
            const base = root.querySelector("helman-solar-day-chart:not([overlay])") as any;
            // Every row's viewBox is the layout's width, so one x serves them all.
            const midnight = base.layout.xForMinutes(1440);
            const labels = (selector: string, overlay: boolean) => {
                const host = root.querySelector(`${selector}${overlay ? "[overlay]" : ":not([overlay])"}`) as any;
                return [...host.shadowRoot.querySelectorAll("svg text[font-size='9']")].map((text: any) => {
                    const box = text.getBBox();
                    return { overlay, left: box.x, right: box.x + box.width, text: text.textContent.trim() };
                });
            };
            const all = ["helman-solar-day-chart", "helman-solar-price-strip", "helman-solar-money-strip"]
                .flatMap((selector) => [...labels(selector, false), ...labels(selector, true)]);
            return {
                count: all.length,
                crossing: all.filter((label) => label.overlay ? label.left < midnight : label.right > midnight),
            };
        });
        expect(seamCrossings.count).toBeGreaterThan(0);
        expect(seamCrossings.crossing).toEqual([]);

        // Dropped is where it stays.
        await nextFrame(page);
        expect(await readView(page)).toMatchObject({ selected: TODAY, start: 480, end: 1920 });
    });

    test("dragging past halfway hands the selection to the next day without a load", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day" });
        // A slot picked by a plain press, so the slot detail has something to say.
        const plot = await plotBox(page);
        await page.mouse.click(plot.left + plot.width * (14.25 / 24), plot.top + 40);
        await expect.poll(() => readView(page).then((view) => view.selection)).toEqual(["14:00"]);

        // What the panels say about each day, read the ordinary way.
        await pressDay(page, TOMORROW);
        await expect.poll(() => readView(page).then((view) => view.selected)).toBe(TOMORROW);
        await expect.poll(() => readPanels(page)).not.toEqual([]);
        const tomorrowPanels = await readPanels(page);
        await pressDay(page, TODAY);
        await expect.poll(() => readPanels(page)).not.toEqual(tomorrowPanels);
        const requestsBefore = await page.evaluate(() => (window as any).__requestedDates.length);

        await watchForLoading(page);
        await mouseDrag(page, -0.6);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, overlayDate: TODAY });
        const view = await readView(page);
        // The window keeps its 24 h and its place: 0.6 of a day later, now
        // counted from tomorrow's midnight.
        expect(view.end - view.start).toBe(1440);
        // 864 minutes later is 14:24 tomorrow less a day, snapped to the slot grid.
        expect(view.start).toBe(Math.round((864 - 1440) / 30) * 30);
        expect(view.selection).toEqual(["14:00"]);
        // Today, now in the overhang, is washed as past only up to now: the
        // band's span takes the earlier day's editable start, not tomorrow's.
        expect(await page.evaluate(() => (document.querySelector("helman-solar-inspector")!.shadowRoot!
            .querySelector("helman-solar-schedule-band-strip")!.shadowRoot!
            .querySelector("scheduling-entity-day-band") as DayBand).day.editableFromMs))
            .toBe(Date.parse(FIXED_NOW_ISO));
        expect(await readPanels(page)).toEqual(tomorrowPanels);
        expect(await page.evaluate(() => (window as any).__sawLoading)).toBe(false);
        // Both days were already at hand: nothing was fetched.
        expect(await page.evaluate(() => (window as any).__requestedDates.length)).toBe(requestsBefore);
    });

    test("with today in yesterday's overhang, the clock keeps moving today's now marker", async ({ page }) => {
        // Early enough that a window held mostly in yesterday still shows now.
        await mountThreeDays(page, { openingWindow: "day", nowIso: `${TODAY}T06:00:00.000Z` });
        // 0.6 of a day earlier: yesterday 09:36 to today 09:36.
        await mouseDrag(page, 0.6);
        await expect.poll(() => readView(page)).toMatchObject({ selected: YESTERDAY, overlayDate: TODAY });

        const nowMarkerX = () => page.evaluate(() => {
            const overlay = document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-day-chart[overlay]") as any;
            const line = overlay.shadowRoot.querySelector(".main-chart-wrap svg line[vector-effect='non-scaling-stroke']");
            return line === null ? null : Number(line.getAttribute("x1"));
        });
        const before = await nowMarkerX();
        expect(before).not.toBeNull();

        // An hour on, and the clock's catch-up tick on returning to the tab.
        await page.clock.setFixedTime(new Date(`${TODAY}T07:00:00.000Z`));
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await expect.poll(nowMarkerX).toBeGreaterThan(before!);
    });

    test("with yesterday selected, the band still draws today's runs in the overhang", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day", nowIso: `${TODAY}T06:00:00.000Z` });
        await mouseDrag(page, 0.6);
        await expect.poll(() => readView(page)).toMatchObject({ selected: YESTERDAY, overlayDate: TODAY });

        const band = await page.evaluate(() => {
            const band = document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-schedule-band-strip")!.shadowRoot!
                .querySelector("scheduling-entity-day-band") as DayBand;
            return band === null ? null : {
                windowStartMs: band.windowStartMs,
                windowEndMs: band.windowEndMs,
                spanStartMs: band.day.startMs,
                spanEndMs: band.day.endMs,
                editableFromMs: band.day.editableFromMs,
                runStarts: band.lanes.flatMap((lane: any) => lane.blocks.map((block: any) => block.startMs)),
            };
        });
        expect(band).not.toBeNull();
        const todayStartMs = Date.parse(`${TODAY}T00:00:00Z`);
        const yesterdayStartMs = todayStartMs - DAY_MS;
        // The window counts from yesterday's midnight, which has no schedule day.
        const view = await readView(page);
        expect(band!.windowStartMs).toBe(yesterdayStartMs + view.start * 60_000);
        expect(band!.windowEndMs).toBe(yesterdayStartMs + view.end * 60_000);
        expect(band!.spanStartMs).toBe(yesterdayStartMs);
        expect(band!.spanEndMs).toBe(todayStartMs + DAY_MS);
        // Yesterday washes as past up to now, today's own boundary.
        expect(band!.editableFromMs).toBe(Date.parse(`${TODAY}T06:00:00.000Z`));
        expect(band!.runStarts).toContain(todayStartMs + 20 * 3_600_000);
    });

    test("an hourly neighbour beside a 15-minute day keeps its own buckets and its true power", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day", slotMinutes: 15, hourlyDates: [YESTERDAY] });
        const readAxes = () => page.evaluate(() => {
            const root = document.querySelector("helman-solar-inspector")!.shadowRoot!;
            const chart = root.querySelector("helman-solar-day-chart:not([overlay])") as any;
            const overlay = root.querySelector("helman-solar-day-chart[overlay]") as any;
            const strip = root.querySelector("helman-solar-price-strip[overlay]") as any;
            return {
                maxKw: chart.layout.maxKw,
                slotWidth: chart.layout.slotWidth,
                overlay: overlay === null ? null : {
                    slotMinutes: overlay.slotMinutes,
                    stripSlotMinutes: strip.slotMinutes,
                    maxKw: overlay.layout.maxKw,
                    slotWidth: overlay.layout.slotWidth,
                    corrected: overlay.view.series.corrected
                        .filter((point: { valueWh: number }) => point.valueWh > 0)
                        .map((point: { slot: string }) => point.slot),
                },
            };
        });
        const before = await readAxes();

        // Today keeps the majority, so yesterday stays a neighbour in the overhang.
        await mouseDrag(page, 0.3);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, overlayDate: YESTERDAY });
        const after = await readAxes();
        // Yesterday's 800 Wh an hour is 800 W, under today's 1.2 kW: the shared
        // axis is today's alone, not a 3.2 kW peak read off 15-minute buckets.
        expect(after.maxKw).toBe(before.maxKw);
        expect(after.overlay).toMatchObject({ slotMinutes: 60, stripSlotMinutes: 60, maxKw: before.maxKw });
        // Its columns are whole hours, on the same x scale as today's quarters.
        expect(after.overlay!.slotWidth).toBeCloseTo(4 * after.slotWidth, 6);
        expect(after.overlay!.corrected).toEqual(["10:00", "11:00", "12:00", "13:00"]);
    });

    test("a drag keeps the window's length, also into a day whose sun hours are longer", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "sun" });
        expect(await readView(page)).toMatchObject({ selected: TODAY, start: 480, end: 960 });

        // Two drags of most of a plot: the second carries most of the window past midnight.
        await mouseDrag(page, -0.9);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 900, end: 1380 });
        await mouseDrag(page, -0.9);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, start: -120, end: 360, overlayDate: TODAY });
    });

    const pressCalendar = (page: Page) => page.locator("helman-solar-inspector .nav-more").click();
    for (const [name, drag, act, selected] of [
        ["takes over once it lands", mouseDrag, async () => {}, TOMORROW],
        ["does not once the reader has pressed something else", mouseDrag, pressCalendar, TODAY],
        ["does not once the reader has pressed something else after a touch drag, which makes no click",
            async (page: Page, fraction: number) => touchDrag(page, fraction * (await plotBox(page)).width, 4), pressCalendar, TODAY],
        // A key press that makes no click.
        ["does not once the keyboard has chosen a training day", mouseDrag, (page: Page) =>
            page.locator("helman-solar-inspector .contribution-table tbody tr").press("Enter"), TODAY],
    ] as const) {
        test(`the day a released drag still waits for ${name}`, async ({ page }) => {
            await mountThreeDays(page, { openingWindow: "day", heldDates: [TOMORROW], explainability: { trainedAt: `${YESTERDAY}T03:00:00+00:00`, slots: { "12:00": {
                factor: 1.1, rawRatio: 1.1, clamped: false, forecastSumWh: 2000, actualSumWh: 2200, interpolated: false, interpolationAnchors: null,
                rows: [{ date: TODAY, forecastWh: 2000, actualWh: 2200, ratio: 1.1, status: "included", reason: null }],
            } } } });
            await selectSlots(page, ["12:00"]);
            await page.locator("helman-solar-inspector .contribution-toggle").click();
            await drag(page, -0.6);
            await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 870, overlayDate: null });
            await act(page);
            await releaseDay(page, TOMORROW);
            await expect.poll(() => readView(page)).toMatchObject(selected === TODAY
                ? { selected, start: 870, end: 2310, overlayDate: TOMORROW }
                : { selected, start: -570, end: 870, overlayDate: TODAY });
        });
    }

    test("a press without movement selects a slot, a drag does not", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day" });
        const plot = await plotBox(page);
        await page.mouse.click(plot.left + plot.width * (10.25 / 24), plot.top + 40);
        await expect.poll(() => readView(page).then((view) => view.selection)).toEqual(["10:00"]);

        // Clear it with a press in the axis gutter, then drag across the plot.
        await page.mouse.click(plot.left - 20, plot.top + 40);
        await expect.poll(() => readView(page).then((view) => view.selection)).toEqual([]);
        await mouseDrag(page, -0.2);
        await expect.poll(() => readView(page).then((view) => view.start)).toBeGreaterThan(0);
        expect((await readView(page)).selection).toEqual([]);
    });

    test("a press over the neighbour's overhang leaves the selection alone", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day" });
        const plot = await plotBox(page);
        await page.mouse.click(plot.left + plot.width * (10.25 / 24), plot.top + 40);
        await expect.poll(() => readView(page).then((view) => view.selection)).toEqual(["10:00"]);

        await mouseDrag(page, -1 / 3);
        await expect.poll(() => readView(page)).toMatchObject({ start: 480, overlayDate: TOMORROW });
        // 0.9 of the plot is 21:36 past 08:00 -- tomorrow 05:36.
        await page.mouse.click(plot.left + plot.width * 0.9, plot.top + 40);
        // And on a strip under the chart, which resolves its own clicks.
        const priceY = await page.evaluate(() => {
            const rect = (document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-price-strip:not([overlay])") as HTMLElement).getBoundingClientRect();
            return rect.top + rect.height / 2;
        });
        await page.mouse.click(plot.left + plot.width * 0.9, priceY);
        await nextFrame(page);
        expect((await readView(page)).selection).toEqual(["10:00"]);
    });

    // A slow device delivers a drag's click only some time after the release, and a touch drag has none.
    test("the click of a drag is none, however late, and the next press is one also without it", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day" });
        const plot = await plotBox(page);
        const spot = (minutes: number) => ({ x: plot.left + plot.width * (minutes / 1440), y: plot.top + 40 });
        const click = (minutes: number, detail: number) => page.evaluate(async ({ x, y, detail }) => {
            // Behind every task the release itself has queued.
            await new Promise((resolve) => setTimeout(resolve));
            const chart = document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-day-chart:not([overlay])") as any;
            chart.shadowRoot.querySelector(".main-chart-wrap svg").dispatchEvent(new MouseEvent("click", {
                clientX: x, clientY: y, detail, bubbles: true, composed: true, cancelable: true,
            }));
        }, { ...spot(minutes), detail });

        await touchDrag(page, -plot.width / 4, 4);
        await expect.poll(() => readView(page)).toMatchObject({ start: 360, end: 1800 });
        await click(615 - 360, 1);
        await nextFrame(page);
        expect((await readView(page)).selection).toEqual([]);

        // A keyboard's click has no press before it.
        await touchDrag(page, plot.width / 4, 4);
        await expect.poll(() => readView(page)).toMatchObject({ start: 0, end: 1440 });
        await click(615, 0);
        await expect.poll(() => readView(page).then((view) => view.selection)).toEqual(["10:00"]);

        await touchDrag(page, -plot.width / 4, 4);
        await expect.poll(() => readView(page)).toMatchObject({ start: 360, end: 1800 });
        const { x, y } = spot(735 - 360);
        await page.mouse.click(x, y);
        await expect.poll(() => readView(page).then((view) => view.selection)).toEqual(["12:00"]);
    });

    test("a mouse moving with no button held ends a press its release never reached", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day" });
        await page.evaluate(() => {
            const chart = document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-day-chart:not([overlay])") as any;
            const svg = chart.shadowRoot.querySelector(".main-chart-wrap svg") as SVGSVGElement;
            const rect = svg.getBoundingClientRect();
            const x0 = rect.left + rect.width / 2;
            const y0 = rect.top + 60;
            const send = (type: string, x: number, buttons: number) => svg.dispatchEvent(new PointerEvent(type, {
                pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons,
                clientX: x, clientY: y0, bubbles: true, composed: true, cancelable: true,
            }));
            send("pointerdown", x0, 1);
            // The release is lost; the mouse then hovers on, no button down.
            for (let step = 1; step <= 10; step += 1) send("pointermove", x0 - 20 * step, 0);
        });
        await nextFrame(page);
        expect(await readView(page)).toMatchObject({ start: 0, end: 1440, overlayDate: null });
    });

    test("with the impact row on and empty, the neighbour's SoC row stays level", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day" });
        // Open the forecast corrections by their raw row.
        await page.locator("helman-solar-inspector .metrics-section", { hasText: "Daily totals" }).locator("[data-corrections] [data-layer=raw]").click();
        await mouseDrag(page, -1 / 3);
        await expect.poll(() => readView(page)).toMatchObject({ overlayDate: TOMORROW });
        const tops = await page.evaluate(() => {
            const root = document.querySelector("helman-solar-inspector")!.shadowRoot!;
            const socTop = (selector: string) => (root.querySelector(selector) as any).shadowRoot
                .querySelector(".soc-strip-wrap svg").getBoundingClientRect().top;
            return [socTop("helman-solar-day-chart:not([overlay])"), socTop("helman-solar-day-chart[overlay]")];
        });
        expect(Math.abs(tops[0] - tops[1])).toBeLessThan(0.5);
    });

    test("a sideways touch drag pans and an upright one does not", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day" });
        const plot = await plotBox(page);

        // Synthetic pointer events skip touch-action, so check it directly: a
        // scroll container between the chart and the pan surface stops the
        // surface's pan-y reaching the chart, unless it declares its own, and
        // the browser then cancels a sideways drag that starts on the chart.
        expect(await page.evaluate(() => {
            const chart = document.querySelector("helman-solar-inspector")!.shadowRoot!
                .querySelector("helman-solar-day-chart:not([overlay])") as any;
            let element: Element | null = chart.shadowRoot.querySelector(".main-chart-wrap");
            const unpanned: string[] = [];
            while (element && !element.classList.contains("pan-surface")) {
                const style = getComputedStyle(element);
                const scrolls = style.overflowX !== "visible" || style.overflowY !== "visible";
                if (scrolls && style.touchAction !== "pan-y") unpanned.push(element.className.toString() || element.tagName);
                element = element.parentElement ?? ((element.getRootNode() as ShadowRoot).host ?? null);
            }
            return unpanned;
        })).toEqual([]);

        await touchDrag(page, 8, 200);
        await nextFrame(page);
        expect(await readView(page)).toMatchObject({ start: 0, end: 1440 });

        await touchDrag(page, -plot.width / 4, 4);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: 360, end: 1800 });
    });

    test("the window cannot be dragged before the first day or past the last", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day" });
        for (let drag = 0; drag < 3; drag += 1) {
            await mouseDrag(page, -0.9);
            await nextFrame(page);
        }
        await expect.poll(() => readView(page)).toMatchObject({ selected: TOMORROW, start: 0, end: 1440 });

        for (let drag = 0; drag < 5; drag += 1) {
            await mouseDrag(page, 0.9);
            await nextFrame(page);
        }
        await expect.poll(() => readView(page)).toMatchObject({ selected: YESTERDAY, start: 0, end: 1440 });
    });
    test("a dragged window keeps its place, snapped, across a change of slot width", async ({ page }) => {
        await mountThreeDays(page, { openingWindow: "day", slotMinutes: 30 });
        // A tenth of the day earlier, which a 30-minute grid leaves off the hour.
        await mouseDrag(page, 0.1);
        await expect.poll(() => readView(page).then((view) => view.start)).toBeLessThan(0);
        const dragged = await readView(page);
        expect(Math.abs(dragged.start % 30)).toBe(0);

        await clickStop(page, STOP_SLOT_60);
        const snapped = Math.round(dragged.start / 60) * 60;
        await expect.poll(() => readView(page)).toMatchObject({
            selected: TODAY, start: snapped, end: snapped + 1440, overlayDate: YESTERDAY,
        });
    });

    test("a dragged window keeps its hours on the day opened from the month", async ({ page }) => {
        // The aggregate harness, whose backend serves the month its columns to press.
        await page.setViewportSize({ width: 1200, height: 1000 });
        await loadCardBundle(page);
        await mountAggregateInspector(page);
        await expect(page.locator("helman-solar-day-ribbon .day.selected")).toBeAttached();
        await mouseDrag(page, 0.25);
        await expect.poll(() => readView(page)).toMatchObject({ selected: TODAY, start: -360, end: 1080 });

        await clickStop(page, STOP_MONTH_VIEW);
        await waitForAggregateChart(page);
        await dblClickColumn(page, (await columns(page)).indexOf(YESTERDAY));
        await expect.poll(() => readView(page)).toMatchObject({ selected: YESTERDAY, start: -360, end: 1080 });
    });
});
