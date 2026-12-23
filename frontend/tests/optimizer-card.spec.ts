import { test, expect, type Page, type Locator } from "@playwright/test";
import { mountConfigEditor } from "./support/config-editor";

/**
 * The schema-driven optimizer card, end to end in a bare page.
 *
 * The point of the unification is that editing *any* optimizer feels the same,
 * and that this is true by construction rather than by discipline: one renderer
 * builds every card from the schema the backend serves. These tests pin the
 * properties that would otherwise quietly rot — that a kind's fields come from
 * its schema, that the group list enforces "at least one group", and that a
 * group's override sub-form is the same form as the master block with the
 * inherited values as placeholders.
 */

/** The schema the backend serves, trimmed to the kinds these tests exercise. */
const SCHEMA = {
    version: 2,
    kinds: [
        {
            kind: "export_price",
            target: [],
            params: [],
            bucket: "system",
            conditionTypes: [
                {
                    key: "when_price_below",
                    scope: "slot",
                    field: { key: "when_price_below", type: "number", default: 0 },
                },
            ],
            newDraft: { conditions: [{ when_price_below: 0 }] },
        },
        {
            kind: "charge_hold",
            target: [],
            bucket: "system",
            params: [
                {
                    key: "window",
                    type: "object",
                    fields: [
                        { key: "start", type: "time" },
                        { key: "end", type: "time" },
                    ],
                },
                {
                    key: "battery_first",
                    type: "object",
                    fields: [
                        { key: "target_soc", type: "number", minimum: 0, maximum: 100 },
                        { key: "min_soc", type: "number", minimum: 0, maximum: 100, default: 0 },
                        { key: "margin_pct", type: "number", minimum: 0, default: 0 },
                    ],
                },
            ],
            conditionTypes: [
                {
                    key: "run_when",
                    scope: "day",
                    field: {
                        key: "run_when",
                        type: "day_classifications",
                        choices: ["surplus", "tight", "deficit"],
                        default: ["surplus", "tight", "deficit"],
                    },
                },
                // A `choices` condition. The renderer dispatches on `choices`
                // before type, because a numeric fall-through renders a picker
                // field as a box its value cannot be typed into. No shipped
                // condition is string-valued today — `ensure_self_sustainability`
                // was, until its two words became one number — so the fixture
                // carries a hypothetical one: the contract belongs to the
                // renderer, not to whichever key happens to use it.
                {
                    key: "run_mode",
                    scope: "run",
                    field: {
                        key: "run_mode",
                        type: "string",
                        required: false,
                        choices: ["soft", "strict"],
                    },
                },
            ],
            newDraft: {
                params: {
                    window: { start: "06:00", end: "14:00" },
                    battery_first: { target_soc: 100, margin_pct: 20 },
                },
                conditions: [{ run_when: ["surplus"] }],
            },
        },
    ],
};

const CONFIG = {
    automation: {
        enabled: true,
        system_optimizers: [
            {
                id: "morning-hold",
                kind: "charge_hold",
                enabled: true,
                params: {
                    window: { start: "06:00", end: "12:00" },
                    battery_first: { target_soc: 90, margin_pct: 10 },
                },
                conditions: [
                    { run_when: ["surplus"], params: { battery_first: { target_soc: 95 } } },
                    { name: "Otherwise", run_when: ["tight", "deficit"] },
                ],
            },
        ],
    },
};

/** The same optimizer with one, named group. */
const LONE_GROUP = {
    automation: {
        enabled: true,
        system_optimizers: [
            {
                ...CONFIG.automation.system_optimizers[0],
                conditions: [{ name: "Sunny", run_when: ["surplus"] }],
            },
        ],
    },
};

async function mountEditor(
    page: Page,
    config: unknown = CONFIG,
    schemaDocument: unknown = SCHEMA,
    hass: Record<string, unknown> = {},
): Promise<Locator> {
    return mountConfigEditor(page, {
        config,
        hass,
        arg: schemaDocument,
        replies: (schema) => {
            // A card enters YAML mode only once `ha-yaml-editor` is defined --
            // in a real dashboard it walks HA's developer-tools chunk for it,
            // which does not exist here. A stub short-circuits that walk, and
            // the YAML tests below drive it with the `value-changed` the real
            // editor fires.
            if (!customElements.get("ha-yaml-editor")) {
                customElements.define("ha-yaml-editor", class extends HTMLElement {});
            }
            return { "helman/get_optimizer_schema": schema };
        },
        // Every section of the tab starts collapsed.
        tab: "Automation",
    });
}

/** Open the single optimizer card and return its body. */
async function openCard(panel: Locator): Promise<Locator> {
    const card = panel.locator(".optimizer-card").first();
    await card.locator("summary").first().click();
    return card;
}

/** A folded row by its `data-row`: an optimizer's own, or one inside a group's row. */
function foldedRow(scope: Locator, row: string): Locator {
    return scope.locator(`details.more-row[data-row="${row}"]`);
}

/** Open a folded row and return it. */
async function openRow(scope: Locator, row: string): Promise<Locator> {
    const details = foldedRow(scope, row);
    await details.locator(":scope > summary").click();
    return details;
}

/** The rows of the condition groups, when there are several. */
function groupRows(card: Locator): Locator {
    return card.locator('details.more-row[data-row^="group:"]');
}

/** Press the Automation tab's "Add optimizer" leaf in the system section. */
async function openAddMenu(panel: Locator): Promise<Locator> {
    const add = panel.locator(".add-optimizer").first();
    await add.getByRole("button", { name: "+ Add optimizer" }).click();
    return add.locator(".add-optimizer-menu");
}

/** The optimizers the panel would save now. */
function savedOptimizers(panel: Locator): Promise<Record<string, any>[]> {
    return panel.evaluate((element: any) => element.config.automation.system_optimizers);
}

test.describe("schema-driven optimizer card", () => {
    test("renders a kind's params from the served schema", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);

        // window.start/end and battery_first.target_soc/min_soc/margin_pct, all derived
        // from the schema — no charge_hold-specific TypeScript involved.
        const open = await card.locator(".appliance-body > .field-grid label").allInnerTexts();
        expect(open).toEqual(["Window start", "Window end", "Target SoC"]);
        const folded = await openRow(card, "battery_first");
        expect(await folded.locator("label").allInnerTexts()).toEqual(["Min SoC", "Charge energy margin"]);
    });

    test("a kind with no params renders no master settings block", async ({ page }) => {
        const panel = await mountEditor(page, {
            automation: {
                enabled: true,
                system_optimizers: [
                    {
                        id: "export",
                        kind: "export_price",
                        enabled: true,
                        conditions: [{ when_price_below: 0 }],
                    },
                ],
            },
        });
        const card = await openCard(panel);

        // Nothing at all — `export_price` is fully described by its
        // conditions, so `params` is empty and nothing is invented for it, and
        // the id is generated on save, never shown or asked for.
        expect(await card.locator(".appliance-body label").allInnerTexts()).toEqual(["When price below"]);
    });

    test("every declared condition group is listed", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);

        await expect(groupRows(card)).toHaveCount(2);
        // A named group is labelled by its name; an unnamed one by its position.
        await expect(card.locator(".condition-group-name")).toHaveText([
            "Group 1",
            "Otherwise",
        ]);
    });

    test("a choices condition renders a picker, not a number box", async ({
        page,
    }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        // No place in the layout, so it is under "Other settings" rather than gone.
        const group = await openRow(card, "group:0");
        const field = (await openRow(group, "other_conditions"))
            .locator(".field")
            .filter({ hasText: "run_mode" });

        await expect(field.locator("select")).toHaveCount(1);
        await expect(field.locator("input")).toHaveCount(0);
        // Blank first, because an optional condition left unset means
        // unconstrained rather than "pick one".
        expect(
            await field.locator("select option").evaluateAll((options) =>
                options.map((option) => (option as HTMLOptionElement).value),
            ),
        ).toEqual(["", "soft", "strict"]);
    });

    test("an untranslated choices option falls back to the raw value", async ({
        page,
    }) => {
        // The translated path has no live subject: no shipped condition is
        // string-valued any more, so there is no `editor.choices` entry to hit.
        // What still matters is that an unknown option renders as itself rather
        // than as a raw translation key.
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        // No place in the layout, so it is under "Other settings" rather than gone.
        const group = await openRow(card, "group:0");
        const field = (await openRow(group, "other_conditions"))
            .locator(".field")
            .filter({ hasText: "run_mode" });

        const labels = await field
            .locator("select option")
            .evaluateAll((options) => options.map((option) => option.textContent));
        expect(labels.slice(1)).toEqual(["soft", "strict"]);
    });

    test("a group's override shows the inherited value as a placeholder", async ({
        page,
    }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        const overrides = await openRow(await openRow(card, "group:1"), "overrides");

        // The second group overrides nothing, so `window.start` is empty and
        // shows what it inherits from the master block.
        const windowStart = overrides.locator("input").first();
        await expect(windowStart).toHaveValue("");
        await expect(windowStart).toHaveAttribute("placeholder", "06:00");
    });

    test("a non-overridable param is offered by the master block only", async ({
        page,
    }) => {
        // The reader rejects such an override outright, so offering it here
        // would build a config the user cannot save. Driven by the schema flag
        // alone — nothing in the editor names the field.
        const schema = JSON.parse(JSON.stringify(SCHEMA));
        const chargeHold = schema.kinds.find(
            (kind: { kind: string }) => kind.kind === "charge_hold",
        );
        chargeHold.params.push({
            key: "max_consecutive_skips",
            type: "integer",
            minimum: 0,
            default: 0,
            overridable: false,
        });
        const panel = await mountEditor(page, CONFIG, schema);
        const card = await openCard(panel);

        const other = await openRow(card, "other_params");
        await expect(other.locator("label")).toHaveText(["Max consecutive skips"]);

        // The override form keeps its five overridable fields (window
        // start/end, target SoC, min SoC, margin) and gains no sixth — so this
        // is a filter, not a broken form.
        const overrides = await openRow(await openRow(card, "group:0"), "overrides");
        await expect(overrides.locator("input")).toHaveCount(5);
    });

    test("adding a group appends one seeded from the kind's draft", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);

        await card.getByRole("button", { name: "+ Condition group" }).click();

        await expect(groupRows(card)).toHaveCount(3);
    });

    test("a lone group is drawn flat and splitting turns it into rows", async ({ page }) => {
        const panel = await mountEditor(page, LONE_GROUP);
        const card = await openCard(panel);

        await expect(card.getByText("Runs when", { exact: true })).toBeVisible();
        await expect(groupRows(card)).toHaveCount(0);
        await expect(card.locator('[data-value="surplus"]')).toHaveAttribute("aria-pressed", "true");
        // Nothing to override against a single group, and nothing to remove.
        await expect(foldedRow(card, "overrides")).toHaveCount(0);
        await expect(card.locator(".remove-condition-group")).toHaveCount(0);
        // Its stored name stays in sight and renamable.
        await expect(card.locator(".condition-group-name")).toHaveText("Sunny");
        await card.locator(".rename-condition-group").click();
        await card.locator(".condition-group-name-input").fill("Summer");
        await card.locator(".condition-group-name-input").press("Enter");

        await card.getByRole("button", { name: "+ Split into condition groups" }).click();

        await expect(groupRows(card)).toHaveCount(2);
        await expect(card.locator(".condition-group-name")).toHaveText(["Summer", "Group 2"]);
        await expect(card.locator(":scope > summary .summary-chip")).toHaveText([
            "2 groups",
            "06:00–12:00",
            "90 %",
        ]);
        const [optimizer] = await savedOptimizers(panel);
        expect(optimizer.conditions).toEqual([
            { name: "Summer", run_when: ["surplus"] },
            { run_when: ["surplus"] },
        ]);
    });

    test("stored overrides of a lone group stay visible and can be cleared", async ({ page }) => {
        const config = structuredClone(LONE_GROUP);
        const [group] = config.automation.system_optimizers[0].conditions as Record<string, unknown>[];
        group.params = { battery_first: { target_soc: 95 } };
        const panel = await mountEditor(page, config);
        const card = await openCard(panel);

        await expect(foldedRow(card, "overrides").locator(".more-row-summary")).toHaveText("1 overridden");
        // The chips say what the optimizer runs with.
        const chips = card.locator(":scope > summary .summary-chip");
        await expect(chips).toHaveText(["06:00–12:00", "95 %"]);
        const overrides = await openRow(card, "overrides");
        const target = overrides.locator(".field", { hasText: "Target SoC" }).locator("input");
        await expect(target).toHaveValue("95");
        await target.fill("");
        await target.blur();

        await expect(foldedRow(card, "overrides")).toHaveCount(0);
        await expect(chips).toHaveText(["06:00–12:00", "90 %"]);
        const [optimizer] = await savedOptimizers(panel);
        expect(optimizer.conditions).toEqual([{ name: "Sunny", run_when: ["surplus"] }]);
    });

    /** `export_price` as the backend serves it: no params, one optional condition. */
    const PRICE_SCHEMA = {
        version: 2,
        kinds: [{
            kind: "export_price",
            target: [],
            params: [],
            bucket: "system",
            conditionTypes: [{
                key: "when_price_below",
                scope: "slot",
                field: { key: "when_price_below", type: "number", required: false },
            }],
            newDraft: { conditions: [{ when_price_below: 0 }] },
        }],
    };
    const priceConfig = (conditions: object[], forecast?: object) => ({
        ...(forecast ? { energy_nodes: { grid: { forecast } } } : {}),
        automation: {
            enabled: true,
            system_optimizers: [{ id: "export", kind: "export_price", enabled: true, conditions }],
        },
    });

    test("clearing the only price limit leaves a blank one, not an export stop at any price", async ({ page }) => {
        const cases = [{ when_price_below: 0.5 }, { name: "Cheap", when_price_below: 0.5 }];
        for (const group of cases) {
            const panel = await mountEditor(page, priceConfig([group]), PRICE_SCHEMA);
            const card = await openCard(panel);
            const limit = card.locator(".field", { hasText: "When price below" }).locator("input");
            await limit.fill("");
            await limit.blur();

            // The backend refuses a blank number; an absent one would mean "always".
            expect((await savedOptimizers(panel))[0].conditions).toEqual([{ ...group, when_price_below: "" }]);
            await expect(limit).toHaveValue("");

            await limit.fill("0.2");
            await limit.blur();
            expect((await savedOptimizers(panel))[0].conditions).toEqual([{ ...group, when_price_below: 0.2 }]);
        }
    });

    test("removing the limited group does not leave the export stop unlimited", async ({ page }) => {
        const panel = await mountEditor(page, priceConfig([{}, { when_price_below: 0.5 }]), PRICE_SCHEMA);
        const card = await openCard(panel);
        await expect(groupRows(card).locator(":scope > summary .more-row-summary")).toHaveText(["always", "below 0.5"]);
        page.on("dialog", (dialog) => void dialog.accept());
        await card.locator(".remove-condition-group").nth(1).click();

        await expect(groupRows(card)).toHaveCount(0);
        expect((await savedOptimizers(panel))[0].conditions).toEqual([{ when_price_below: "" }]);
    });

    test("a price limit is in the unit of the grid sell price", async ({ page }) => {
        const cases = [
            { states: { "sensor.sell": { state: "1", attributes: { unit_of_measurement: "CZK/kWh" } } }, unit: ["CZK/kWh"], chip: "below 0.5 CZK/kWh" },
            { states: {}, unit: [], chip: "below 0.5" },
        ];
        for (const { states, unit, chip } of cases) {
            const panel = await mountEditor(
                page,
                priceConfig([{ when_price_below: 0.5 }], { sell_price_entity_id: "sensor.sell", import_price_unit: "EUR/kWh" }),
                PRICE_SCHEMA,
                { states },
            );
            const card = await openCard(panel);
            await expect(card.locator(":scope > summary .summary-chip")).toHaveText([chip]);
            await expect(card.locator(".number-input-suffix")).toHaveText(unit);
        }
    });

    test("an optional object without a place is one switch under Other settings", async ({ page }) => {
        const schema = structuredClone(SCHEMA) as any;
        schema.kinds.find((kind: any) => kind.kind === "charge_hold").params.push({
            key: "foo",
            type: "object",
            required: false,
            fields: [
                { key: "a", type: "number", default: 1 },
                { key: "b", type: "number", default: 2 },
            ],
        });
        const panel = await mountEditor(page, CONFIG, schema);
        const card = await openCard(panel);
        const toggle = (await openRow(card, "other_params")).locator(".optional-param-group input[type=checkbox]");
        await expect(toggle).toHaveCount(1);
        await toggle.check();
        expect((await savedOptimizers(panel))[0].params.foo).toEqual({ a: 1, b: 2 });
    });

    test("clearing a group's only condition keeps the group", async ({ page }) => {
        const panel = await mountEditor(page, {
            automation: {
                enabled: true,
                system_optimizers: [{
                    id: "hold",
                    kind: "charge_hold",
                    enabled: true,
                    conditions: [{ run_mode: "soft" }, { name: "Otherwise", run_when: ["tight"] }],
                }],
            },
        });
        const card = await openCard(panel);
        const other = await openRow(await openRow(card, "group:0"), "other_conditions");
        await other.locator("select").selectOption("");

        // Gone, it would leave the second group alone to decide; empty, it still matches any day.
        await expect(groupRows(card)).toHaveCount(2);
        await expect(groupRows(card).first().locator(":scope > summary .more-row-summary")).toHaveText("any day");
        const [optimizer] = await savedOptimizers(panel);
        expect(optimizer.conditions).toEqual([{}, { name: "Otherwise", run_when: ["tight"] }]);
    });

    test("battery first saves from its open and its folded part, and keeps the rest", async ({ page }) => {
        const panel = await mountEditor(page, LONE_GROUP);
        const card = await openCard(panel);
        const row = foldedRow(card, "battery_first");
        // The margin is stored, the min SoC is the schema's default.
        await expect(row.locator(".more-row-summary")).toHaveText("min SoC 0 % · charge margin 10 %");

        const target = card.locator(".appliance-body > .field-grid .field", { hasText: "Target SoC" }).locator("input");
        await target.fill("80");
        await target.blur();
        await openRow(card, "battery_first");
        const minSoc = row.locator(".field", { hasText: "Min SoC" }).locator("input");
        await minSoc.fill("15");
        await minSoc.blur();

        await expect(row.locator(".more-row-summary")).toHaveText("min SoC 15 % · charge margin 10 %");
        await expect(card.locator(":scope > summary .summary-chip")).toHaveText(["06:00–12:00", "80 %"]);
        const [optimizer] = await savedOptimizers(panel);
        expect(optimizer.params).toEqual({
            window: { start: "06:00", end: "12:00" },
            battery_first: { target_soc: 80, margin_pct: 10, min_soc: 15 },
        });
    });

    test("removing a group down to the last one leaves it flat", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        // Removing asks first, the same way the editor already asks before
        // throwing unsaved work away.
        page.on("dialog", (dialog) => void dialog.accept());

        await card.locator(".remove-condition-group").first().click();

        // Zero groups is an unsavable automation, so the last one has no button.
        await expect(groupRows(card)).toHaveCount(0);
        await expect(card.locator(".remove-condition-group")).toHaveCount(0);
        const [optimizer] = await savedOptimizers(panel);
        expect(optimizer.conditions).toEqual([{ name: "Otherwise", run_when: ["tight", "deficit"] }]);
    });

    test("the rename field is seeded with the label, default names included", async ({
        page,
    }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        const group = groupRows(card).first();

        await group.locator(".rename-condition-group").click();

        // Group 1 has no `name`, so it shows its position — and renaming starts
        // from what the user is looking at, not from an empty box.
        await expect(group.locator(".condition-group-name-input")).toHaveValue("Group 1");
    });

    test("the rename field takes focus with its text selected", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        const group = groupRows(card).first();

        await group.locator(".rename-condition-group").click();

        // One click to rename, and typing replaces the old name rather than
        // appending to it.
        await expect(group.locator(".condition-group-name-input")).toBeFocused();
        await page.keyboard.type("Sunny");
        await expect(group.locator(".condition-group-name-input")).toHaveValue("Sunny");
    });

    test("renaming a group updates its heading", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        const group = groupRows(card).first();

        await group.locator(".rename-condition-group").click();
        await group.locator(".condition-group-name-input").fill("Sunny days");
        await group.locator(".condition-group-name-input").press("Enter");

        await expect(group.locator(".condition-group-name")).toHaveText("Sunny days");
    });

    test("committing the untouched default keeps the name implicit", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        const group = groupRows(card).nth(0);

        await group.locator(".rename-condition-group").click();
        await group.locator(".condition-group-name-input").press("Enter");

        // Still the fallback, so the group renumbers when it moves rather than
        // freezing "Group 1" into the config.
        await expect(group.locator(".condition-group-name")).toHaveText("Group 1");
        // Groups reorder by dragging now, and `ha-sortable` is undefined in a
        // bare page -- so the move is the event a real drag would have fired.
        await card.locator("ha-sortable").first().evaluate((sortable) => {
            sortable.dispatchEvent(
                new CustomEvent("item-moved", {
                    detail: { oldIndex: 1, newIndex: 0 },
                    bubbles: true,
                    composed: true,
                }),
            );
        });
        await expect(
            groupRows(card).nth(1).locator(".condition-group-name"),
        ).toHaveText("Group 2");
    });

    test("Escape abandons a rename", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        const group = groupRows(card).first();

        await group.locator(".rename-condition-group").click();
        await group.locator(".condition-group-name-input").fill("Discarded");
        await group.locator(".condition-group-name-input").press("Escape");

        await expect(group.locator(".condition-group-name")).toHaveText("Group 1");
    });

    test("a space typed into a group's name does not fold or open its row", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        const group = groupRows(card).first();
        await group.locator(".rename-condition-group").click();
        const input = group.locator(".condition-group-name-input");
        await expect(input).toBeFocused();

        await input.pressSequentially("Sunny days");

        await expect(input).toHaveValue("Sunny days");
        await expect(group).not.toHaveAttribute("open", "");
    });

    test("starting a rename does not open the group", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        const group = groupRows(card).first();
        await group.locator(".rename-condition-group").click();

        // The icon lives inside <summary>; without stopping the event the click
        // would toggle the disclosure under the input.
        await expect(group.locator(".condition-group-name-input")).toBeVisible();
        await expect(group).not.toHaveAttribute("open", "");
    });

    test("the add menu lists every kind the backend serves and seeds the chosen one", async ({ page }) => {
        // A kind this frontend has never heard of is listed too, without a description.
        const schema = {
            ...SCHEMA,
            kinds: [...SCHEMA.kinds, { ...SCHEMA.kinds[0], kind: "from_the_future" }],
        };
        const panel = await mountEditor(page, CONFIG, schema);
        await expect(panel.locator(".add-optimizer-menu")).toHaveCount(0);

        const menu = await openAddMenu(panel);
        await expect(menu.locator("button")).toHaveText([
            /Export price\s+Stops export when the price is low/,
            /Charge hold\s+Exports the dearer surplus/,
            /^\s*from_the_future\s*$/,
        ]);
        await menu.locator('button[data-add-kind="export_price"]').click();

        await expect(panel.locator(".add-optimizer-menu")).toHaveCount(0);
        const cards = panel.locator(".optimizer-card");
        await expect(cards).toHaveCount(2);
        await expect(cards.nth(1)).toHaveAttribute("data-kind", "export_price");
        expect((await savedOptimizers(panel))[1]).toEqual({
            id: "export-price",
            kind: "export_price",
            enabled: true,
            conditions: [{ when_price_below: 0 }],
        });
    });
});

/**
 * The card's own Visual / YAML switch.
 *
 * Owned by `helman-optimizer-editor` rather than by whoever mounted it, so it
 * is the same switch in the config panel and in the inspector's edit dialog.
 * `ha-yaml-editor` is stubbed here, so these drive it with the `value-changed`
 * the real one fires.
 */
test.describe("an optimizer's YAML mode", () => {
    const modeButton = (card: Locator, name: "Visual" | "YAML") =>
        card.locator(".mode-toggle button", { hasText: name });

    /** What `ha-yaml-editor` reports as the reader types. */
    async function yamlEdit(
        card: Locator,
        detail: { value?: unknown; isValid: boolean; errorMsg?: string },
    ): Promise<void> {
        await card.locator("ha-yaml-editor").evaluate((editor, payload) => {
            editor.dispatchEvent(
                new CustomEvent("value-changed", {
                    detail: payload,
                    bubbles: true,
                    composed: true,
                }),
            );
        }, detail);
    }

    /** Two optimizers, so a move has somewhere to move to. */
    const TWO = {
        automation: {
            enabled: true,
            system_optimizers: [
                {
                    id: "morning-hold",
                    kind: "charge_hold",
                    enabled: true,
                    params: { window: { start: "06:00", end: "12:00" } },
                    conditions: [{ run_when: ["surplus"] }],
                },
                {
                    id: "export",
                    kind: "export_price",
                    enabled: true,
                    conditions: [{ when_price_below: 0 }],
                },
            ],
        },
    };

    test("the summary switches the card between visual and YAML", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);

        await modeButton(card, "YAML").click();

        // The YAML editor replaces the form rather than joining it: one editor
        // of record on screen.
        await expect(card.locator(".yaml-surface")).toHaveCount(1);
        await expect(card.locator(".appliance-body > .field-grid")).toHaveCount(0);
        // Switching the mode must not collapse the card out from under it.
        await expect(card).toHaveAttribute("open", "");

        await modeButton(card, "Visual").click();
        await expect(card.locator(".yaml-surface")).toHaveCount(0);
        await expect(card.locator(".appliance-body > .field-grid")).toHaveCount(1);
    });

    test("a valid YAML edit lands in the draft and shows in the form", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        await modeButton(card, "YAML").click();

        await yamlEdit(card, {
            isValid: true,
            value: {
                id: "renamed-hold",
                kind: "charge_hold",
                enabled: true,
                params: { window: { start: "07:00", end: "12:00" } },
                conditions: [{ run_when: ["surplus"] }],
            },
        });

        // The edit went through the same `optimizer-config-changed` a form edit
        // does, so the panel is dirty and its Save button is live.
        await expect(panel.getByRole("button", { name: "Save" })).toBeEnabled();

        await modeButton(card, "Visual").click();
        // This schema declares no target, so the card is titled by its kind —
        // never by the id the YAML just renamed.
        await expect(card.locator(".card-title strong")).toHaveText("Charge hold");
        const values = await card
            .locator(".appliance-body > .field-grid input")
            .evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value));
        expect(values[0]).toBe("07:00");
        expect(values).not.toContain("renamed-hold");
    });

    test("a YAML card keeps the kind for its title", async ({ page }) => {
        // The real `charge_hold` targets the one inverter, so the kind is what
        // names it, in either mode — YAML hides the form, not the summary.
        const schema = {
            ...SCHEMA,
            kinds: SCHEMA.kinds.map((kind) => kind.kind !== "charge_hold" ? kind : {
                ...kind,
                target: [{ key: "controllable_id", type: "string", default: "inverter" }],
                controllableKinds: ["inverter"],
            }),
        };
        const config = {
            energy_nodes: { inverter: { controls: {} } },
            automation: {
                ...CONFIG.automation,
                system_optimizers: [{
                    ...CONFIG.automation.system_optimizers[0],
                    target: { controllable_id: "inverter" },
                }],
            },
        };
        const panel = await mountEditor(page, config, schema);
        const card = await openCard(panel);
        await expect(card.locator(".card-subtitle")).toHaveText("Inverter · system");
        // There is nothing to pick while the one inverter is the target.
        await expect(card.locator("select.controllable-target-picker")).toHaveCount(0);

        await modeButton(card, "YAML").click();

        await expect(card.locator(".yaml-surface")).toHaveCount(1);
        await expect(card.locator(".card-title strong")).toHaveText("Charge hold");
    });

    test("invalid YAML shows the error and blocks the way back", async ({ page }) => {
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        await modeButton(card, "YAML").click();

        await yamlEdit(card, { isValid: false, errorMsg: "bad indentation" });

        // The editor's own message names the line, so it is preferred over our
        // generic one.
        await expect(card.locator(".yaml-surface .message.error")).toHaveText("bad indentation");
        await modeButton(card, "Visual").click();
        await expect(card.locator(".yaml-surface")).toHaveCount(1);

        // And a value YAML parses but the optimizer cannot be is refused too.
        await yamlEdit(card, { isValid: true, value: "just a string" });
        await expect(card.locator(".yaml-surface .message.error")).toHaveCount(1);
        await modeButton(card, "Visual").click();
        await expect(card.locator(".yaml-surface")).toHaveCount(1);

        // Fixing it unblocks the switch: the error is a gate, not a trap.
        await yamlEdit(card, {
            isValid: true,
            value: { id: "morning-hold", kind: "charge_hold", enabled: true, conditions: [{}] },
        });
        await modeButton(card, "Visual").click();
        await expect(card.locator(".yaml-surface")).toHaveCount(0);
    });

    test("a list where the optimizer should be is refused, not applied", async ({ page }) => {
        // Pasting a whole `system_optimizers:` block into one optimizer is the
        // easy way to do this by accident. Applying it used to be
        // unrecoverable: the card renders from `asJsonObject(...)` and drew
        // nothing at all for a list, taking the mode toggle and the YAML
        // surface down with it and leaving a dirty draft with no way back in.
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        await modeButton(card, "YAML").click();

        await yamlEdit(card, {
            isValid: true,
            value: [{ id: "morning-hold", kind: "charge_hold" }],
        });

        await expect(card.locator(".yaml-surface .message.error")).toHaveCount(1);
        await expect(panel.locator(".optimizer-card")).toHaveCount(1);
        await expect(card.locator(".yaml-surface")).toHaveCount(1);

        // `null` parses to an object by `typeof`, so it needs saying too.
        await yamlEdit(card, { isValid: true, value: null });
        await expect(panel.locator(".optimizer-card")).toHaveCount(1);
        await expect(card.locator(".yaml-surface")).toHaveCount(1);
    });

    test("retyping the kind keeps the editor open through the unknown middle", async ({
        page,
    }) => {
        // Fixing a kind by hand passes through an unknown one on nearly every
        // keystroke. The visual and unsupported cards are two different
        // templates, so crossing between them tore the `<details>` down and
        // rebuilt it closed, losing the editor's focus and formatting with it.
        // YAML mode renders one shell for both, outside that branch.
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        await modeButton(card, "YAML").click();

        await yamlEdit(card, {
            isValid: true,
            value: { id: "morning-hold", kind: "charge_hol", enabled: true },
        });

        await expect(card.locator(".yaml-surface")).toBeVisible();
        await expect(card.locator(".raw-preview")).toHaveCount(0);

        // And once the kind is whole again, still open and still in YAML.
        await yamlEdit(card, {
            isValid: true,
            value: { id: "morning-hold", kind: "charge_hold", enabled: true },
        });
        await expect(card.locator(".yaml-surface")).toBeVisible();
    });

    test("flipping Enabled leaves the open YAML editor alone", async ({ page }) => {
        // The Enabled switch lives in the summary, so it stays live while the
        // body is a YAML editor -- and flipping it rewrites `enabled` at this
        // very path, which used to look like a different optimizer arriving and
        // closed YAML mode mid-edit. With an error showing, that silently threw
        // away the very text `_exitYamlMode` refuses to let the reader abandon.
        const panel = await mountEditor(page);
        const card = await openCard(panel);
        await modeButton(card, "YAML").click();
        await yamlEdit(card, { isValid: false, errorMsg: "bad indentation" });

        await card
            .locator(".summary-toggle ha-switch")
            .evaluate((element: HTMLElement & { checked: boolean }) => {
                element.checked = false;
                element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
            });

        // Still in YAML, still holding the error, so the unsaved text survives.
        await expect(card.locator(".yaml-surface")).toHaveCount(1);
        await expect(card.locator(".yaml-surface .message.error")).toHaveText("bad indentation");

        // And the toggle did land: this is not the switch being ignored.
        await expect(card.locator(".summary-toggle ha-switch")).toHaveJSProperty(
            "checked",
            false,
        );

        // A real replacement still closes it -- the rule did not just go away.
        await yamlEdit(card, {
            isValid: true,
            value: { id: "someone-else", kind: "charge_hold", enabled: false },
        });
        await modeButton(card, "Visual").click();
        await expect(card.locator(".yaml-surface")).toHaveCount(0);
    });

    test("a kind the schema does not describe is fixable as YAML", async ({ page }) => {
        // Raw YAML is the only way to fix an unknown kind -- the form has no
        // fields to offer for it -- so that card carries the switch too.
        const panel = await mountEditor(page, {
            automation: {
                enabled: true,
                system_optimizers: [{ id: "mystery", kind: "from_the_future", enabled: true }],
            },
        });
        const card = panel.locator(".optimizer-card");
        await card.locator("summary").first().click();
        await expect(card.locator(".raw-preview")).toHaveCount(1);

        await modeButton(card, "YAML").click();

        await expect(card.locator(".yaml-surface")).toHaveCount(1);
        await expect(card.locator(".raw-preview")).toHaveCount(0);
    });

    test("moving the card returns it to visual, still editing its own optimizer", async ({
        page,
    }) => {
        const panel = await mountEditor(page, TWO);
        const card = panel.locator(".optimizer-card").first();
        await card.locator("summary").first().click();
        await modeButton(card, "YAML").click();
        await expect(card.locator(".yaml-surface")).toHaveCount(1);

        // Lit reuses the element by list position, so after a drag the element
        // that was in YAML mode is handed a different optimizer -- and would
        // otherwise go on editing the one that moved away.
        await panel
            .locator("ha-sortable")
            .filter({ has: page.locator("helman-optimizer-editor") })
            .first()
            .evaluate((sortable) => {
                sortable.dispatchEvent(
                    new CustomEvent("item-moved", {
                        detail: { oldIndex: 0, newIndex: 1 },
                        bubbles: true,
                        composed: true,
                    }),
                );
            });

        await expect(panel.locator(".optimizer-card .card-title strong").first()).toHaveText(
            "Export price",
        );
        await expect(panel.locator(".yaml-surface")).toHaveCount(0);
    });
});

test.describe("battery hold while EV charging", () => {
    /** The kind as the backend serves it. */
    const HOLD_SCHEMA = {
        version: 2,
        applianceKinds: ["climate", "ev_charger", "generic"],
        kinds: [
            {
                kind: "battery_hold_while_ev_charging",
                target: [{ key: "controllable_id", type: "string", default: "inverter" }],
                params: [
                    {
                        key: "ev_chargers",
                        type: "object_list",
                        minItems: 1,
                        overridable: false,
                        fields: [{ key: "controllable_id", type: "string" }],
                    },
                    {
                        key: "sensor_grace_seconds",
                        type: "integer",
                        default: 60,
                        minimum: 0,
                        overridable: false,
                    },
                ],
                conditionTypes: [
                    {
                        key: "when_solar_below_w",
                        scope: "slot",
                        field: {
                            key: "when_solar_below_w",
                            type: "number",
                            required: false,
                            minimum: 0,
                            minimumExclusive: true,
                        },
                    },
                ],
                controllableKinds: ["inverter"],
                bucket: "system",
                newDraft: {
                    target: { controllable_id: "inverter" },
                    params: { ev_chargers: [{ controllable_id: "" }] },
                    conditions: [{}],
                },
            },
        ],
    };
    const HOLD_CONFIG = {
        energy_nodes: { inverter: { controls: {} } },
        devices: {
            consumers: [
                { kind: "ev_charger", schedulable: true, id: "garage-ev", name: "Garage EV" },
                { kind: "ev_charger", schedulable: true, id: "drive-ev", name: "Drive EV" },
                { kind: "generic", schedulable: true, id: "boiler", name: "Boiler" },
            ],
        },
        automation: {
            enabled: true,
            system_optimizers: [
                {
                    id: "ev-hold",
                    kind: "battery_hold_while_ev_charging",
                    enabled: true,
                    params: { ev_chargers: [{ controllable_id: "garage-ev" }] },
                    conditions: [{ when_solar_below_w: 500 }],
                },
            ],
        },
    };

    test("each charger row offers only the draft's EV chargers", async ({ page }) => {
        const panel = await mountEditor(page, HOLD_CONFIG, HOLD_SCHEMA);
        const card = await openCard(panel);
        const rows = card.locator(".controllable-targets .controllable-row");

        await expect(rows).toHaveCount(1);
        const picker = rows.first().locator("select");
        await expect(picker.locator("option")).toHaveText([
            "Select controllable",
            /Garage EV/,
            /Drive EV/,
        ]);
        await expect(picker).toHaveValue("garage-ev");
        // The last row cannot go: the reader needs at least one charger.
        await expect(rows.first().locator("button.danger")).toBeDisabled();

        await card.getByRole("button", { name: "+ EV charger" }).click();
        await expect(rows).toHaveCount(2);
        // A charger chosen in another row is not offered again: the backend
        // would reject it as listed twice.
        await expect(rows.nth(1).locator("select option")).toHaveText(["Select controllable", /Drive EV/]);
        await rows.nth(1).locator("select").selectOption("drive-ev");
        await expect(rows.nth(1).locator("select")).toHaveValue("drive-ev");
        await expect(picker.locator("option")).toHaveText(["Select controllable", /Garage EV/]);
        await expect(rows.first().locator("button.danger")).toBeEnabled();
    });

    test("the system section states that the lower optimizer wins", async ({ page }) => {
        const panel = await mountEditor(page, HOLD_CONFIG, HOLD_SCHEMA);
        const section = panel.locator("details.section-card", { hasText: "System optimizers" });
        await section.locator(":scope > summary .help-btn").click();

        await expect(
            panel.getByText(
                "Runs top to bottom. When two optimizers act on the same inverter slot, the lower one wins; a slot you set by hand is never changed.",
            ),
        ).toBeVisible();
    });
});

test.describe("appliance runtime", () => {
    const number = (key: string, extra: object = {}) => ({
        key,
        scope: "slot",
        field: { key, type: "number", required: false, ...extra },
    });
    /** The kind as the backend serves it. */
    const RUNTIME_SCHEMA = {
        version: 2,
        applianceKinds: ["climate", "ev_charger", "generic"],
        kinds: [
            {
                kind: "appliance_runtime",
                target: [
                    {
                        key: "controllables",
                        type: "object_list",
                        minItems: 1,
                        fields: [{ key: "controllable_id", type: "string" }],
                    },
                ],
                params: [
                    {
                        key: "daily_minimum",
                        type: "object",
                        required: false,
                        fields: [
                            { key: "min_hours_per_day", type: "number" },
                            { key: "max_consecutive_skips", type: "integer", overridable: false },
                        ],
                    },
                    {
                        key: "window",
                        type: "object",
                        required: false,
                        fields: [
                            { key: "start", type: "time" },
                            { key: "end", type: "time" },
                        ],
                    },
                ],
                conditionTypes: [
                    {
                        key: "run_when",
                        scope: "day",
                        field: {
                            key: "run_when",
                            type: "day_classifications",
                            default: ["surplus", "tight", "deficit"],
                        },
                    },
                    {
                        key: "requires_appliance",
                        scope: "slot",
                        field: { key: "requires_appliance", type: "string", required: false },
                    },
                    number("max_run_price"),
                    number("min_soc_pct"),
                    number("min_solar_coverage_pct"),
                    number("ensure_self_sustainability"),
                    number("self_sustainability_margin_pct", { required: undefined, default: 5 }),
                ],
                controllableKinds: ["generic"],
                bucket: "system",
                newDraft: { conditions: [{ run_when: ["surplus"] }] },
            },
        ],
    };

    const runtimeConfig = (conditions: object[], params?: object) => ({
        devices: {
            consumers: [
                { kind: "generic", schedulable: true, id: "heater", name: "Heater" },
                { kind: "generic", schedulable: true, id: "pump", name: "Pump" },
            ],
        },
        automation: {
            enabled: true,
            system_optimizers: [
                {
                    id: "heat",
                    kind: "appliance_runtime",
                    enabled: true,
                    target: { controllables: [{ controllable_id: "heater" }] },
                    ...(params ? { params } : {}),
                    conditions,
                },
            ],
        },
    });

    test("a group's row says what the group requires", async ({ page }) => {
        const threshold = (type: string, number: number) => ({
            condition: "temperature.is_value",
            target: { entity_id: "sensor.pool" },
            options: { threshold: { type, value: { number, unit_of_measurement: "°C" } } },
        });
        const cases: { group: Record<string, unknown>; summary: string }[] = [
            {
                group: { run_when: ["surplus", "tight"], max_run_price: 0.5, min_soc_pct: 20, requires_appliance: "pump" },
                summary: "surplus, tight · price ≤ 0.5 · battery ≥ 20 % · needs Pump",
            },
            // Zero is a limit, an empty day list is "never", an unset one is every day.
            { group: { run_when: [], max_run_price: 0 }, summary: "no day · price ≤ 0" },
            { group: {}, summary: "any day" },
            // A condition with no short wording goes by its label.
            { group: { ensure_self_sustainability: 0 }, summary: "any day · self-sustainability tolerance 0 %" },
            {
                group: { ensure_self_sustainability: 10, self_sustainability_margin_pct: 8 },
                summary: "any day · self-sustainability tolerance 10 % · required reserve above min SoC 8 %",
            },
            { group: { min_solar_coverage_pct: 90, custom: [threshold("below", 31)] }, summary: "any day · solar ≥ 90 % · sensor.pool below 31 °C" },
            {
                group: { custom: [{ condition: "numeric_state", entity_id: "sensor.pool", above: 5 }] },
                summary: "any day · sensor.pool above 5",
            },
            { group: { custom: [{ alias: "Nobody home", condition: "state" }] }, summary: "any day · Nobody home" },
            // One that has no short wording makes the summary a count.
            { group: { custom: [threshold("above", 1), { condition: "sun" }] }, summary: "any day · 2 conditions" },
        ];
        const panel = await mountEditor(page, runtimeConfig(cases.map(({ group }) => group)), RUNTIME_SCHEMA);
        const card = await openCard(panel);

        await expect(card.locator('details[data-row^="group:"] > summary .more-row-summary')).toHaveText(
            cases.map(({ summary }) => summary),
        );
    });

    test("on a phone a group's summary sits under its name on a line of its own", async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 800 });
        const panel = await mountEditor(page, runtimeConfig([{ run_when: ["surplus", "tight"], max_run_price: 0.5, min_soc_pct: 20 }, {}]), RUNTIME_SCHEMA);
        const card = await openCard(panel);
        const row = groupRows(card).first();
        const box = async (selector: string) => (await row.locator(`:scope > summary ${selector}`).first().boundingBox())!;
        const summary = await box(".more-row-summary");
        const title = await box(".more-row-title");
        const whole = (await row.boundingBox())!;
        const remove = await box(".remove-condition-group");

        expect(summary.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
        expect(summary.width).toBeGreaterThan(whole.width / 2);
        expect(remove.y).toBeLessThan(summary.y);
        expect(summary.x + summary.width).toBeLessThanOrEqual(whole.x + whole.width);
        expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    });

    test("a battery reserve group's row names every reserve setting it stores", async ({ page }) => {
        const condition = (key: string, type = "number") => ({
            key,
            scope: "run",
            field: { key, type, required: key === "reserve_floor_soc" },
        });
        const schema = {
            version: 2,
            kinds: [{
                kind: "battery_reserve",
                target: [],
                params: [{ key: "charge_start_margin_slots", type: "integer", default: 2 }],
                bucket: "system",
                conditionTypes: [
                    condition("reserve_floor_soc"),
                    condition("expensive_window_buffer_pct"),
                    condition("hold_reserve_in_expensive_windows", "boolean"),
                    condition("solar_dip_floor_soc"),
                    condition("solar_dip_buffer_pct"),
                ],
                newDraft: { conditions: [{ reserve_floor_soc: 30 }] },
            }],
        };
        const cases = [
            { group: { reserve_floor_soc: 30, hold_reserve_in_expensive_windows: false }, summary: "Reserve 30 %" },
            {
                group: {
                    reserve_floor_soc: 20,
                    expensive_window_buffer_pct: 10,
                    hold_reserve_in_expensive_windows: true,
                    solar_dip_floor_soc: 12,
                    solar_dip_buffer_pct: 0,
                },
                summary: "Reserve 20 % · expensive-window buffer 10 % · hold reserve in expensive windows"
                    + " · solar dip floor SoC 12 % · solar dip buffer 0 %",
            },
            // Required and cleared: refused on save, so not "always".
            { group: { reserve_floor_soc: null }, summary: "not set" },
        ];
        const panel = await mountEditor(page, {
            automation: {
                enabled: true,
                system_optimizers: [{
                    id: "reserve", kind: "battery_reserve", enabled: true, conditions: cases.map(({ group }) => group),
                }],
            },
        }, schema);
        const card = await openCard(panel);
        await expect(groupRows(card).locator(":scope > summary .more-row-summary")).toHaveText(
            cases.map(({ summary }) => summary),
        );
    });

    test("the overrides leave out a nested field no group may override, and keep a stored one", async ({ page }) => {
        const panel = await mountEditor(
            page,
            runtimeConfig(
                [{ params: { daily_minimum: { max_consecutive_skips: 3 } } }, {}],
                { daily_minimum: { min_hours_per_day: 8, max_consecutive_skips: 1 } },
            ),
            RUNTIME_SCHEMA,
        );
        const card = await openCard(panel);
        const overrides = await openRow(await openRow(card, "group:0"), "overrides");
        await expect(overrides.locator("label")).toHaveText(["Min hours per day", "Window start", "Window end"]);

        const hours = overrides.locator("input").first();
        await hours.fill("5");
        await hours.blur();
        expect((await savedOptimizers(panel))[0].conditions[0].params).toEqual({
            daily_minimum: { min_hours_per_day: 5, max_consecutive_skips: 3 },
        });
    });

    test("a lone group's folded rows say what they are set to", async ({ page }) => {
        const cases = [
            { group: {}, limits: "none", sustainability: "off", chips: ["any day"] },
            {
                group: { run_when: ["surplus"], min_soc_pct: 30, ensure_self_sustainability: 0 },
                limits: "battery ≥ 30 %",
                sustainability: "tolerance 0 % · reserve 5 %",
                chips: ["Surplus"],
            },
        ];
        for (const { group, limits, sustainability, chips } of cases) {
            const panel = await mountEditor(page, runtimeConfig([group]), RUNTIME_SCHEMA);
            const card = await openCard(panel);
            await expect(foldedRow(card, "slot_limits").locator(".more-row-summary")).toHaveText(limits);
            await expect(foldedRow(card, "self_sustainability").locator(".more-row-summary")).toHaveText(sustainability);
            await expect(foldedRow(card, "custom").locator(".more-row-summary")).toHaveText("none");
            await expect(card.locator(":scope > summary .summary-chip")).toHaveText(chips);
        }
    });

    test("an optional window is switched on and off as a whole", async ({ page }) => {
        const panel = await mountEditor(page, runtimeConfig([{}]), RUNTIME_SCHEMA);
        const card = await openCard(panel);
        const group = card.locator(".optional-param-group", { hasText: "Daily window" });
        const inputs = group.locator("input:not([type=checkbox])");
        await expect(inputs).toHaveCount(0);

        await group.locator("input[type=checkbox]").check();
        await expect(inputs).toHaveCount(2);
        await inputs.nth(0).fill("08:00");
        await inputs.nth(0).blur();
        await inputs.nth(1).fill("18:00");
        await inputs.nth(1).blur();
        await expect(card.locator(":scope > summary .summary-chip")).toHaveText(["08:00–18:00"]);
        expect((await savedOptimizers(panel))[0].params).toEqual({ window: { start: "08:00", end: "18:00" } });

        await group.locator("input[type=checkbox]").uncheck();
        await expect(inputs).toHaveCount(0);
        expect((await savedOptimizers(panel))[0]).not.toHaveProperty("params");
    });
});

test.describe("EV solar charging", () => {
    const param = (key: string, type: string, value: number) => ({ key, type, default: value });
    /** The kind as the backend serves it. */
    const SOLAR_SCHEMA = {
        version: 2,
        applianceKinds: ["climate", "ev_charger", "generic"],
        kinds: [
            {
                kind: "ev_solar_charging",
                target: [{ key: "controllable_id", type: "string" }, { key: "vehicle_id", type: "string" }],
                params: [
                    param("cloud_tolerance_pct", "number", 5),
                    param("battery_target_soc", "number", 100),
                    param("min_solar_w", "integer", 100),
                    param("export_price_margin", "number", 0),
                ],
                conditionTypes: [],
                controllableKinds: ["ev_charger"],
                bucket: "appliance",
                newDraft: {
                    target: { controllable_id: "", vehicle_id: "" },
                    params: {
                        cloud_tolerance_pct: 5, battery_target_soc: 100, min_solar_w: 100, export_price_margin: 0,
                    },
                    conditions: [{}],
                },
            },
        ],
    };
    const charger = (id: string, name: string, vehicles: string[]) => ({
        kind: "ev_charger",
        schedulable: true,
        id,
        name,
        vehicles: vehicles.map((vehicle) => ({ id: vehicle, name: vehicle.toUpperCase() })),
    });
    const GARAGE = charger("garage-ev", "Garage EV", ["kona"]);
    const CARPORT = charger("carport-ev", "Carport EV", ["ioniq"]);
    const DRIVE = charger("drive-ev", "Drive EV", ["leaf", "zoe"]);
    const solarConfig = (chargers: object[], target: object) => ({
        energy_nodes: { grid: { forecast: { import_price_unit: "EUR/kWh" } } },
        devices: { consumers: chargers },
        automation: {
            enabled: true,
            appliance_optimizers: [
                { id: "sun", kind: "ev_solar_charging", enabled: true, target, conditions: [{}] },
            ],
        },
    });
    const savedTarget = (panel: Locator) =>
        panel.evaluate((element: any) => element.config.automation.appliance_optimizers[0].target);

    test("the card is titled by its charger and says what the settings are", async ({ page }) => {
        const panel = await mountEditor(
            page,
            solarConfig([GARAGE], { controllable_id: "garage-ev", vehicle_id: "kona" }),
            SOLAR_SCHEMA,
        );
        const card = await openCard(panel);

        await expect(card.locator(".card-title strong").first()).toHaveText("Garage EV");
        await expect(card.locator(":scope > summary .summary-chip")).toHaveText([
            "tolerance 5 %",
            "battery first to 100 %",
        ]);
        for (const label of ["Cloud tolerance", "Battery first to"]) {
            await expect(card.getByText(label, { exact: true })).toBeVisible();
        }
        await expect(card.getByText("Minimum solar power", { exact: true })).toBeHidden();
        // No system conditions, so no heading over an empty list.
        await expect(card.locator(".optimizer-heading")).toHaveCount(0);
        const limits = foldedRow(card, "sun_and_price");
        await expect(limits.locator(".more-row-summary")).toHaveText("min solar 100 W · price margin 0 EUR/kWh");
        await openRow(card, "sun_and_price");
        await expect(card.getByText("Minimum solar power", { exact: true })).toBeVisible();
        await expect(limits.getByText("EUR/kWh", { exact: true })).toBeVisible();
    });

    test("with one charger only its picker is hidden, not the car's", async ({ page }) => {
        const panel = await mountEditor(
            page,
            solarConfig([DRIVE], { controllable_id: "drive-ev", vehicle_id: "leaf" }),
            SOLAR_SCHEMA,
        );
        const card = await openCard(panel);
        const picker = card.locator(".vehicle-target select");

        await expect(card.locator(".controllable-target-picker")).toHaveCount(0);
        await expect(picker.locator("option")).toHaveText(["Select car", "LEAF", "ZOE"]);
        await expect(picker).toHaveValue("leaf");
        await picker.selectOption("zoe");
        expect(await savedTarget(panel)).toEqual({ controllable_id: "drive-ev", vehicle_id: "zoe" });
    });

    test("another charger clears the car, and its only car is preselected", async ({ page }) => {
        const panel = await mountEditor(
            page,
            solarConfig([GARAGE, CARPORT, DRIVE], { controllable_id: "", vehicle_id: "" }),
            SOLAR_SCHEMA,
        );
        const card = await openCard(panel);
        const chargers = card.locator(".controllable-target-picker");
        const picker = card.locator(".vehicle-target select");

        await chargers.selectOption("garage-ev");
        await expect(picker).toHaveValue("kona");
        expect(await savedTarget(panel)).toEqual({ controllable_id: "garage-ev", vehicle_id: "kona" });

        await chargers.selectOption("carport-ev");
        await expect(picker).toHaveValue("ioniq");

        await chargers.selectOption("drive-ev");
        await expect(picker).toHaveValue("");
        expect(await savedTarget(panel)).toEqual({ controllable_id: "drive-ev", vehicle_id: "" });
    });
});
