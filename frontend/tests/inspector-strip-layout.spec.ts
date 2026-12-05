import { test, expect, type Page } from "@playwright/test";
import { loadBundle } from "./support/card-page";
import { mountInspector } from "./support/inspector";
import { daySeries } from "./support/payload-builders";

async function mount(page: Page): Promise<void> {
    await loadBundle(page, "helman-solar-inspector");
    const date = "2026-07-18";
    await mountInspector(page, {
        day: {
            date, status: "ok", priceUnit: "CZK/kWh",
            range: { minDate: date, maxDate: date, isFuture: true },
            series: daySeries({
                corrected: () => ({ valueWh: 100 }),
                impact: () => ({ rawWh: 0, correctedWh: 0, impactWh: 0, factor: 1 }),
                batterySocForecast: () => ({ pct: 50 }),
                importPrice: () => ({ value: 4 }),
                exportPrice: () => ({ value: 1 }),
                moneyForecast: () => ({ cost: 0.4, gain: 0.1 }),
            }),
            availability: { hasProfile: true },
        },
        props: { daylightOnlyDefault: false },
    });
    const root = page.locator("helman-solar-inspector");
    for (const strip of ["helman-solar-day-chart .soc-strip-wrap svg", "helman-solar-price-strip", "helman-solar-money-strip", "helman-solar-schedule-band-strip"]) {
        await expect(root.locator(strip).first()).toBeAttached();
    }
}

test.describe("solar inspector strip layout", () => {
    test("keeps every strip persistent while ordinary labels stay vertical", async ({ page }) => {
        await mount(page);
        const layout = await page.evaluate(() => {
            const root = (document.querySelector("helman-solar-inspector") as any).shadowRoot;
            // The day chart draws its own rows above the strips, in its own shadow root.
            const chart = root.querySelector("helman-solar-day-chart").shadowRoot;
            const both = (selector: string) => [...chart.querySelectorAll(selector), ...root.querySelectorAll(selector)];
            const labels = both(".compact-strip-label").map((label: Element) => ({
                text: label.textContent?.trim(),
                writingMode: getComputedStyle(label).writingMode,
                transform: getComputedStyle(label).transform,
            }));
            const scheduleHeader = root.querySelector(".strip-header-row") as HTMLElement;
            const scheduleHours = [...scheduleHeader.querySelectorAll(".schedule-header-hour")]
                .map((hour: Element) => hour.textContent?.trim());
            const chartHours = [...root.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelectorAll(".chart-wrap svg text")]
                .map((text: Element) => text.textContent?.trim())
                .filter((text): text is string => /^\d{2}$/.test(text ?? ""));
            return {
                bodies: {
                    soc: !!root.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".soc-strip-wrap svg"),
                    prices: !!root.querySelector("helman-solar-price-strip"),
                    money: !!root.querySelector("helman-solar-money-strip"),
                    schedule: !!root.querySelector("helman-solar-schedule-band-strip"),
                },
                collapseControls: root.querySelectorAll(
                    ".strip-collapse-toggle, .strip-section [aria-expanded], .compact-strip-section [aria-expanded]",
                ).length,
                labels,
                scheduleTitle: scheduleHeader.querySelector(".schedule-header-title")?.textContent?.trim(),
                scheduleTitleTag: scheduleHeader.querySelector(".schedule-header-title")?.tagName,
                executionSwitch: !!scheduleHeader.querySelector("ha-switch"),
                scheduleHours,
                chartHours,
                scheduleHourFontSizes: [...scheduleHeader.querySelectorAll(".schedule-header-hour")]
                    .map((hour: Element) => getComputedStyle(hour).fontSize),
                mainChartOutline: getComputedStyle(root.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".main-chart-wrap") as HTMLElement).outlineStyle,
                separators: both(".chart-separator")
                    .map((separator: Element) => getComputedStyle(separator).borderTopWidth),
                separatorWidths: both(".chart-separator")
                    .map((separator: Element) => (separator as HTMLElement).getBoundingClientRect().width),
                widths: {
                    chart: (root.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".chart-wrap svg") as SVGSVGElement).getBoundingClientRect().width,
                    soc: (root.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".soc-strip-wrap svg") as SVGSVGElement).getBoundingClientRect().width,
                    prices: (root.querySelector("helman-solar-price-strip") as HTMLElement).getBoundingClientRect().width,
                    money: (root.querySelector("helman-solar-money-strip") as HTMLElement).getBoundingClientRect().width,
                },
                heights: {
                    soc: (root.querySelector("helman-solar-day-chart")?.shadowRoot?.querySelector(".soc-strip-wrap svg") as SVGSVGElement).getBoundingClientRect().height,
                    prices: (root.querySelector("helman-solar-price-strip") as HTMLElement).getBoundingClientRect().height,
                    money: (root.querySelector("helman-solar-money-strip") as HTMLElement).getBoundingClientRect().height,
                },
            };
        });

        expect(layout.bodies).toEqual({ soc: true, prices: true, money: true, schedule: true });
        expect(layout.collapseControls).toBe(0);
        expect(layout.labels).toEqual([
            expect.objectContaining({ text: "Energy", writingMode: "vertical-rl" }),
            expect.objectContaining({ text: "Battery", writingMode: "vertical-rl" }),
            expect.objectContaining({ text: "Prices", writingMode: "vertical-rl" }),
            expect.objectContaining({ text: "Money", writingMode: "vertical-rl" }),
        ]);
        expect(layout.labels.every((label) => label.transform !== "none")).toBe(true);
        expect(layout.scheduleTitle).toBe("Scheduled actions");
        expect(layout.scheduleTitleTag).toBe("SPAN");
        expect(layout.executionSwitch).toBe(true);
        expect(layout.scheduleHours).toEqual(layout.chartHours);
        expect(layout.scheduleHourFontSizes).toEqual(
            Array(layout.scheduleHours.length).fill("11px"),
        );
        expect(layout.mainChartOutline).toBe("none");
        expect(layout.separators).toEqual(["1px", "1px", "1px", "1px"]);
        expect(layout.separatorWidths).toEqual([
            layout.widths.chart,
            layout.widths.chart,
            layout.widths.chart,
            layout.widths.chart,
        ]);
        expect(layout.widths.soc).toBe(layout.widths.chart);
        expect(layout.widths.prices).toBe(layout.widths.chart);
        expect(layout.widths.money).toBe(layout.widths.chart);
        expect(layout.heights).toEqual({ soc: 65, prices: 65, money: 65 });
    });
});

// Review fixture: opt-in artifacts alongside the existing node-detail captures.
test("screenshots of price and money strips", { tag: "@screens" }, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await mount(page);
    for (const name of ["price", "money"]) {
        const strip = page.locator(`helman-solar-${name}-strip`);
        await strip.screenshot({ path: `${process.env.SCREENS}/inspector-${name}-strip.png` });
        await strip.evaluate((element: any) => {
            const svg = element.shadowRoot.querySelector("svg");
            const box = svg.getBoundingClientRect();
            const geometry = element.geometry;
            const svgX = geometry.marginLeft + geometry.plotWidth * (1439 - geometry.startMinutes) / (geometry.endMinutes - geometry.startMinutes);
            svg.dispatchEvent(new MouseEvent("mousemove", {
                clientX: box.left + svgX / geometry.width * box.width,
                clientY: box.top + box.height / 2,
                bubbles: true,
            }));
        });
        const tooltip = page.locator(".hover-tooltip");
        await expect(tooltip).toBeVisible();
        // Keep the end-of-day review popup fully readable at the viewport edge.
        await tooltip.evaluate((element: HTMLElement) => { element.style.left = "50vw"; });
        await tooltip.screenshot({ path: `${process.env.SCREENS}/inspector-${name}-tooltip.png` });
        await page.mouse.move(0, 0);
    }
});
