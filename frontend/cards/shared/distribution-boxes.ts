import type { HomeAssistant } from "../../types/ha";
import type { DistributionBox } from "../helman-api";
import type { LocalizeFunction } from "../localize/localize";

/** Whether a box works in a power cut, in words; empty while no line is known above it. */
function backedUpLabel(backedUp: boolean | null, localize: LocalizeFunction): string {
    return backedUp === null ? "" : localize(backedUp ? "distribution_box.backed_up" : "distribution_box.grid_only");
}

/** A box's display name: its own, else its area's with the label, else its id. */
export function distributionBoxName(box: DistributionBox, hass: HomeAssistant | undefined, localize: LocalizeFunction): string {
    const area = box.areaId ? hass?.areas?.[box.areaId]?.name : undefined;
    return box.name || (area ? [area, backedUpLabel(box.backedUp, localize)].filter(Boolean).join(", ") : box.id);
}

/**
 * The boxes with a box directly followed by the ones it feeds, else in config
 * order, and how many boxes are above each. Boxes that feed each other in a
 * circle come last.
 */
export function inChainOrder<T extends DistributionBox>(boxes: readonly T[]): { box: T; depth: number }[] {
    const ordered = new Map<T, number>();
    const add = (box: T, depth: number) => {
        if (ordered.has(box)) return;
        ordered.set(box, depth);
        for (const fed of boxes) if (fed.fedBy === box.id) add(fed, depth + 1);
    };
    for (const box of boxes) if (!boxes.some(({ id }) => id === box.fedBy)) add(box, 0);
    for (const box of boxes) add(box, 0);
    return [...ordered].map(([box, depth]) => ({ box, depth }));
}
