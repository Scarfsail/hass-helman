import { test, expect } from "@playwright/test";

import { DayHistoryBlocks } from "../cards/helman-solar-inspector/day-history-blocks";
import type { DayAggregatesPayload } from "../cards/shared/data/helman-commands";

/**
 * The measured days behind the ribbon and the calendar: what is asked for, and what an
 * answer is allowed to change. The loader knows no card, so it runs here with a
 * fetch the test answers.
 */

/** A day row as the backend sends it, with `solarWh` to tell answers apart. */
const row = (date: string, solarWh: number) => ({
    date, solarWh, gridImportKwh: 1, gridExportKwh: 1, batteryMinSocPct: 20, batteryMaxSocPct: 80,
}) as DayAggregatesPayload["days"][number];

function loader() {
    const requests: Array<{ range: string; answer: (reply: Partial<DayAggregatesPayload>) => Promise<void>; fail: () => Promise<void> }> = [];
    const settled = () => new Promise<void>((resolve) => { setTimeout(resolve); });
    const blocks = new DayHistoryBlocks((start, end) => new Promise((resolve, reject) => requests.push({
        range: `${start}..${end}`,
        answer: (reply) => { resolve({ days: [], ...reply } as DayAggregatesPayload); return settled(); },
        fail: () => { reject(new Error("offline")); return settled(); },
    })), () => undefined);
    return { blocks, requests, ranges: () => requests.map((request) => request.range), solarOf: (date: string) =>
        blocks.history.days.find((day) => day.dayKey === date)?.solarWh };
}

test("days are asked for in blocks of up to 14, back from the newest one missing", async () => {
    const { blocks, requests, ranges } = loader();
    blocks.ensureDay("2026-10-21");
    // Five days in view, the newest of them on its way.
    blocks.ensureSpan("2026-10-17", "2026-10-21", "2025-10-21");
    expect(ranges()).toEqual(["2026-10-21..2026-10-21", "2026-10-07..2026-10-20"]);

    // Nothing more while those are pending, or once they are answered.
    blocks.ensureSpan("2026-10-10", "2026-10-21", "2025-10-21");
    await requests[1].answer({ days: [row("2026-10-10", 5000)] });
    blocks.ensureSpan("2026-10-10", "2026-10-20", "2025-10-21");
    expect(requests).toHaveLength(2);

    // A gap is filled up to the days known, and a wide view takes several blocks.
    blocks.ensureSpan("2026-09-28", "2026-10-07", "2025-10-21");
    blocks.ensureSpan("2026-08-10", "2026-08-30", "2026-08-05");
    expect(ranges().slice(2)).toEqual([
        "2026-09-23..2026-10-06",
        "2026-08-17..2026-08-30",
        // Not past the first day navigation reaches.
        "2026-08-05..2026-08-16",
    ]);
});

test("an answered day without data is not one still waiting", async () => {
    const { blocks, requests, solarOf } = loader();
    blocks.ensureSpan("2026-10-19", "2026-10-20", "2026-10-19");
    expect(blocks.history.answered.size).toBe(0);
    await requests[0].answer({ days: [row("2026-10-20", 5000)] });
    expect([...blocks.history.answered].sort()).toEqual(["2026-10-19", "2026-10-20"]);
    expect(solarOf("2026-10-20")).toBe(5000);
    expect(solarOf("2026-10-19")).toBeUndefined();
});

test("a failed read leaves its days unanswered, and they are asked for when they next come into view", async () => {
    for (const failure of ["rejected", "statistics"] as const) {
        const { blocks, requests } = loader();
        blocks.ensureSpan("2026-10-10", "2026-10-12", "2026-10-10");
        await (failure === "rejected" ? requests[0].fail() : requests[0].answer({ days: [row("2026-10-11", 0)], statisticsFailed: true }));
        expect(blocks.history.answered.size, failure).toBe(0);

        // Not while the reader stays on them.
        const [here, away] = [{ first: "2026-10-10", last: "2026-10-15" }, { first: "2026-10-14", last: "2026-10-20" }];
        blocks.forgetFailuresEntering({ first: "2026-10-09", last: "2026-10-14" }, here);
        blocks.ensureSpan("2026-10-10", "2026-10-12", "2026-10-10");
        // Nor while they are out of view.
        blocks.forgetFailuresEntering(away, here);
        blocks.ensureSpan("2026-10-10", "2026-10-12", "2026-10-10");
        expect(requests, failure).toHaveLength(1);

        blocks.forgetFailuresEntering(here, away);
        blocks.ensureSpan("2026-10-10", "2026-10-12", "2026-10-10");
        expect(requests, failure).toHaveLength(2);

        // Also when it fails with the reader gone, and at once after a reconnect.
        blocks.forgetFailuresEntering(away, here);
        await requests[1].fail();
        blocks.forgetFailuresEntering(here, away);
        blocks.ensureSpan("2026-10-10", "2026-10-12", "2026-10-10");
        expect(requests, failure).toHaveLength(3);
        await requests[2].fail();
        blocks.forgetFailures();
        blocks.ensureSpan("2026-10-10", "2026-10-12", "2026-10-10");
        expect(requests, failure).toHaveLength(4);
    }
});

test("a refreshed day keeps its figures until the new ones land, and an older answer does not undo them", async () => {
    const { blocks, requests, solarOf } = loader();
    blocks.ensureDay("2026-10-21");
    await requests[0].answer({ days: [row("2026-10-21", 1000)] });

    blocks.refresh("2026-10-21");
    blocks.ensureRefreshed();
    blocks.refresh("2026-10-21");
    blocks.ensureRefreshed();
    expect(requests).toHaveLength(3);
    expect(solarOf("2026-10-21")).toBe(1000);

    await requests[2].answer({ days: [row("2026-10-21", 3000)] });
    await requests[1].answer({ days: [row("2026-10-21", 2000)] });
    expect(solarOf("2026-10-21")).toBe(3000);

    // A refresh that fails takes nothing away. It is still due, but not in a loop: when the day comes into view.
    blocks.refresh("2026-10-21");
    blocks.ensureRefreshed();
    await requests[3].fail();
    expect(solarOf("2026-10-21")).toBe(3000);
    blocks.ensureRefreshed();
    expect(requests).toHaveLength(4);
    blocks.forgetFailuresEntering({ first: "2026-10-20", last: "2026-10-25" }, null);
    blocks.ensureRefreshed();
    expect(requests).toHaveLength(5);
    await requests[4].answer({ days: [row("2026-10-21", 4000)] });
    expect(solarOf("2026-10-21")).toBe(4000);
    blocks.ensureRefreshed();
    expect(requests).toHaveLength(5);
});

test("a reconnect forgets every day, and the answers still on their way", async () => {
    const { blocks, requests } = loader();
    blocks.ensureDay("2026-10-21");
    blocks.ensureDay("2026-10-20");
    await requests[0].answer({ days: [row("2026-10-21", 1000)] });
    blocks.clear();
    await requests[1].answer({ days: [row("2026-10-20", 1000)] });
    expect(blocks.history).toEqual({ days: [], answered: new Set() });
    blocks.ensureDay("2026-10-21");
    expect(requests).toHaveLength(3);
});
