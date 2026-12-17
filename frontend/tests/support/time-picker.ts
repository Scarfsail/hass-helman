import { expect, type Locator, type Page } from "@playwright/test";

import type { SchedulingTimeRangePicker, TimeRangeEnd } from "../../cards/shared/schedule/components/scheduling-time-range-picker";
import { elementOf } from "./elements";

const HOUR_MS = 3_600_000;

/** The button naming one end of the block in the schedule editor's sentence. */
export function timeEnd(scope: Page | Locator, end: TimeRangeEnd): Locator {
    return scope.locator(`.edit-panel [data-end="${end}"]`);
}

/** The tile of the hour starting at `startMs` in the open picker. */
export function hourTile(scope: Page | Locator, startMs: number): Locator {
    return scope.locator(`.edit-panel [data-hour="${startMs}"]`);
}

/** The button for a minute in the edited end's current hour. */
export function minuteButton(scope: Page | Locator, minute: number): Locator {
    return scope.locator(`.edit-panel [data-minute="${minute}"]`);
}

/** Check which end of the selected block is open, or that both are closed. */
export async function expectTimeEnd(scope: Page | Locator, openEnd: TimeRangeEnd | null): Promise<void> {
    for (const end of ["from", "to"] as const) {
        await expect(timeEnd(scope, end)).toHaveAttribute("aria-expanded", String(end === openEnd));
    }
}

/** Open one end's picker, unless it is open already. */
export async function openTimeEnd(scope: Page | Locator, end: TimeRangeEnd): Promise<void> {
    const button = timeEnd(scope, end);
    if (await button.getAttribute("aria-expanded") !== "true") await button.click();
    await expectTimeEnd(scope, end);
}

/** Set one end through the picker, checking each transition before continuing. */
export async function pickTime(scope: Page | Locator, end: TimeRangeEnd, atMs: number): Promise<void> {
    const pastHourMs = atMs % HOUR_MS;
    await openTimeEnd(scope, end);
    await hourTile(scope, atMs - pastHourMs).click();
    await expectTimeEnd(scope, end === "from" ? "to" : null);
    if (pastHourMs !== 0) {
        await timeEnd(scope, end).click();
        await expectTimeEnd(scope, end);
        await minuteButton(scope, pastHourMs / 60_000).click();
        await expectTimeEnd(scope, end === "from" ? "from" : null);
    }
}

/** The range the panel shows, as `from|to` ms, or null with no manual block selected. */
export async function readPickedRange(scope: Page | Locator): Promise<string | null> {
    const picker = elementOf<SchedulingTimeRangePicker>(scope, ".edit-panel scheduling-time-range-picker");
    return await picker.locator.count() === 0
        ? null
        : picker.evaluate(({ range }) => `${range.startMs}|${range.endMs}`);
}
