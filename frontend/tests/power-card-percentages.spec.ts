import { test, expect } from "@playwright/test";
import { mountSimpleCard, state } from "./support/node-detail-harness";
import { cardTree, treeNode } from "./support/payload-builders";

/**
 * The percentages on the power card's source and consumer rows (#411): each
 * tile's share of its own row's sum, whatever the published totals say. Those
 * lag the tiles by up to their publication step.
 */

const SUPPLY_TOTAL = "sensor.helman_house_supply_power";
const CONSUMER_TOTAL = "sensor.helman_consumer_total_power";

/** Watts per tile in row order, and the totals published for them. */
const CASES = [
    {
        name: "split the row's sum, not the lagging total",
        sources: { solar: 3000, grid: 0, battery: 1000 }, supplyTotal: 3600, sourceShares: ["75%", "0%", "25%"],
        consumers: { house: 3000, export: 900 }, consumerTotal: 3600, consumerShares: ["77%", "23%"],
    },
    {
        name: "give one tile that takes everything 100 %",
        sources: { solar: 110, grid: 0, battery: 0 }, supplyTotal: 100, sourceShares: ["100%", "0%", "0%"],
        consumers: { house: 110, export: 0 }, consumerTotal: 100, consumerShares: ["100%", "0%"],
    },
    {
        // Counted as -5 W it would read -1 %, and leave a sum of 495 W and the battery at 101 %.
        name: "count a slightly negative solar reading as 0 W",
        sources: { solar: -5, grid: 0, battery: 500 }, supplyTotal: 490, sourceShares: ["0%", "0%", "100%"],
        consumers: { house: 500, export: 0 }, consumerTotal: 490, consumerShares: ["100%", "0%"],
    },
    {
        name: "read 0 % on an idle row",
        sources: { solar: 0, grid: 0, battery: 0 }, supplyTotal: 8, sourceShares: ["0%", "0%", "0%"],
        consumers: { house: 0, export: 0 }, consumerTotal: 8, consumerShares: ["0%", "0%"],
    },
];

for (const { name, sources, supplyTotal, sourceShares, consumers, consumerTotal, consumerShares } of CASES) {
    test(`the tiles' percentages ${name}`, async ({ page }) => {
        const tree = {
            ...cardTree(), productionTotalSensorId: SUPPLY_TOTAL, consumptionTotalSensorId: CONSUMER_TOTAL,
        };
        tree.consumers.push(treeNode({ id: "export", displayName: "Export", powerSensorId: "sensor.export", sourceType: "grid" }));
        const watts = { ...sources, ...consumers, helman_house_supply_power: supplyTotal, helman_consumer_total_power: consumerTotal };
        await mountSimpleCard(page, {
            tree,
            states: Object.fromEntries(Object.entries(watts).map(([id, value]) => [`sensor.${id}`, state(String(value), "W")])),
        }, "helman-card");

        // The card's rows: the sources, the distribution, the consumers.
        const rows = page.locator("helman-card .card-content > helman-tree-item-list");
        await expect(rows.nth(0).locator(".powerPercentages")).toHaveText(sourceShares);
        await expect(rows.nth(2).locator(".powerPercentages")).toHaveText(consumerShares);
    });
}
