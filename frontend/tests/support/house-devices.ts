import type { Page } from "@playwright/test";
import { loadBundle } from "./card-page";

/** The house section's device fixtures, shared by the specs on its groupings and its search. */

export const GROUPINGS = [
    {
        id: "breakers",
        name: "Jističe",
        groups: [
            { id: "fv", name: "Technická FV", short_name: "🔋T" },
            { id: "grid", name: "Technická síť", short_name: "⚡T" },
        ],
    },
    { id: "modes", name: "Režimy", groups: [{ id: "night", name: "Vypnout na noc", short_name: "😴" }] },
];

export function node(id: string, powerValue: number, groups: Record<string, string> = {}, children: unknown[] = [], offInModes: string[] = []) {
    return {
        id,
        name: id,
        groups,
        offInModes,
        areaIds: [],
        children,
        valueType: "default",
        isSource: false,
        isUnmeasured: false,
        powerValue,
        historyBuckets: 3,
        powerHistory: [powerValue, powerValue],
        sourcePowerHistory: [],
    };
}

const DEVICES = [
    // The pump is lifted into its own breaker group, but follows the boiler's mode.
    node("Boiler", 1000, { breakers: "fv", modes: "night" }, [node("Pump", 200, { breakers: "grid" })]),
    node("Washer", 300, { breakers: "fv" }),
    node("Fridge", 50),
    { ...node("Unmeasured", 20), isUnmeasured: true },
];

const HOUSE_MODES = ["normal", "night", "away", "vacation", "party"].map((id) => ({
    id, option: id, name: id === "normal" ? null : `House ${id}`, icon: null, color: null, ownForecast: false,
}));

export const offIn = (id: string, powerValue: number, offInModes: string[], children: unknown[] = []) => node(id, powerValue, {}, children, offInModes);

export const MODE_DEVICES = [
    // The printer stays under the sockets, also in Night, which leaves it out.
    offIn("Sockets", 80, ["night", "away", "vacation"], [offIn("Printer", 30, ["away", "vacation"])]),
    offIn("Oven", 100, ["away"]),
    // On in every mode, but its valve is not.
    offIn("Boiler", 500, [], [offIn("Valve", 60, ["vacation"]), offIn("Heater", 40, [])]),
    offIn("Lamp", 10, ["deleted"]),
    { ...node("Unmeasured", 20), isUnmeasured: true },
];

/** The card's group visibility options, as `helman-card` passes them down. */
interface GroupFlags {
    showEmptyGroups?: boolean;
    showOthersGroup?: boolean;
}

/** The house section on its own, its devices linked to the house as the hydrator does. */
export async function mountSection(
    page: Page,
    uiConfig: Record<string, unknown>,
    flags: GroupFlags = {},
    devices: unknown[] = DEVICES,
): Promise<void> {
    await loadBundle(page, "helman-house-devices-section");
    await page.evaluate(
        async ({ devices, uiConfig, flags, houseModes }) => {
            const el = document.createElement("helman-house-devices-section") as any;
            el.hass = { states: {}, language: "en", locale: { language: "en" } };
            const house = { houseModes };
            // As the hydrator links them.
            (window as any).__setDevices = (devices: any[]) => {
                const link = (items: any[]) => items.forEach((item) => { item.houseNode = house; link(item.children); });
                link(devices);
                el.devices = devices;
            };
            (window as any).__setDevices(devices);
            el.historyBuckets = 3;
            el.uiConfig = uiConfig;
            Object.assign(el, flags);
            document.body.appendChild(el);
            await el.updateComplete;
        },
        { devices, uiConfig, flags, houseModes: HOUSE_MODES },
    );
}
