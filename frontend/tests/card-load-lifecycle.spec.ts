import type { EnergyCard } from "./support/elements";
import type { TreeItem } from "../cards/shared/data/tree-item";
import { installMockHass } from "./support/mock-hass";
import { treeNode, treePayload, uiConfig } from "./support/payload-builders";
import { test, expect, type Page } from "@playwright/test";
import { CARD_BUNDLE } from "./support/card-page";

/**
 * A load that resolves after its card is gone must commit nothing.
 *
 * `connectedCallback` starts a load and then awaits the device tree and the
 * history. `disconnectedCallback` stops the engine that is installed *at that
 * moment* — which is none, while the load is still in flight. So the response
 * arriving afterwards used to install a fresh `HistoryEngine` on a detached
 * card and start its interval, and nothing was left holding a reference that
 * could ever stop it again. That is finding F3 of #229: the reproduction is a
 * card with `isConnected === false` and a live bucket interval.
 *
 * The guard is a per-card load generation, bumped on disconnect and by every
 * replacement load, and re-checked after each await. These tests hold the two
 * responses open independently, so "resolved after removal" is an assertion
 * rather than a race, and they state hard zeros: not one timer, not one
 * animation frame, not one committed field.
 */

/** Bucket duration of the fixture, in seconds — the discriminator for its interval. */
const BUCKET_SECONDS = 7;

declare global {
    interface Window {
        /** Let the held `helman/get_device_tree` responses return. */
        __resolveTree: () => void;
        __rejectTree: () => void;
        __resolveTreeAt: (index: number) => void;
        __rejectTreeAt: (index: number) => void;
        /** Let the held `helman/get_history` responses return. */
        __resolveHistory: () => void;
        __rejectHistory: () => void;
        __resolveHistoryAt: (index: number) => void;
        __rejectHistoryAt: (index: number) => void;
        __resolveInverter: () => void;
        /** How many requests of each kind are still held open. */
        __pending: () => { tree: number; history: number; inverter: number };
        __setTreeBuckets: (count: number) => void;
        __omitHouseHistory: () => void;
        /** Start counting timer and animation-frame installs from now. */
        __mark: () => void;
        /** Timers and frames installed since `__mark`. */
        __sinceMark: () => { intervals: number; frames: number };
        /** Interval ids still running with the fixture's bucket delay. */
        __liveBucketIntervals: () => number[];
        /** The real `requestAnimationFrame`, so the drain below is not itself counted. */
        __rawRaf: (cb: FrameRequestCallback) => number;
        __hass: Record<string, unknown>;
        /** Run every live bucket timer once, as the clock would at its next tick. */
        __tickBuckets: () => void;
        /** The card `mountLoaded` mounted, kept so a detached card can still be read. */
        __loadedCard: EnergyCard;
        __heldInverter: unknown;
        __heldWatched: string[];
        __heldHouse: TreeItem;
    }
}

/**
 * The page-side fixture: a Home Assistant whose device-tree and history reads
 * are held open until the test releases them, plus counters over `setInterval`
 * and `requestAnimationFrame`.
 */
async function installFixture(page: Page, bucketSeconds: number): Promise<void> {
    await page.setContent("<!doctype html><html><body></body></html>");
    await installMockHass(page);
    const node = (id: string, sensor: string, sourceType: string | null) =>
        treeNode({ id, displayName: id, powerSensorId: sensor, sourceType, isSource: sourceType !== null });
    const tree = treePayload({
        sources: [node("solar", "sensor.solar", "solar"), node("grid", "sensor.grid_in", "grid")],
        consumers: [node("house", "sensor.house", null)],
        consumptionTotalSensorId: "sensor.consumption_total",
        productionTotalSensorId: "sensor.production_total",
        uiConfig: uiConfig({ history_bucket_duration: bucketSeconds }),
    });
    await page.evaluate(({ bucket, treePayload }) => {
        let currentTree = treePayload;
        const liveIntervals = new Map<number, { delay: number; handler: TimerHandler }>();
        let markedIntervals = 0;
        let markedFrames = 0;
        let marked = false;

        const realSetInterval = window.setInterval.bind(window);
        const realClearInterval = window.clearInterval.bind(window);
        const realRaf = window.requestAnimationFrame.bind(window);
        (window as any).setInterval = (handler: TimerHandler, delay?: number, ...args: any[]) => {
            const id = realSetInterval(handler as any, delay, ...args);
            liveIntervals.set(id, { delay: delay ?? 0, handler });
            if (marked) markedIntervals += 1;
            return id;
        };
        (window as any).clearInterval = (id?: number) => {
            if (id !== undefined) liveIntervals.delete(id);
            return realClearInterval(id as any);
        };
        (window as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
            if (marked) markedFrames += 1;
            return realRaf(cb);
        };

        window.__rawRaf = realRaf;
        window.__mark = () => {
            marked = true;
            markedIntervals = 0;
            markedFrames = 0;
        };
        window.__sinceMark = () => ({ intervals: markedIntervals, frames: markedFrames });
        const bucketTimers = () => [...liveIntervals.entries()].filter(([, timer]) => timer.delay === bucket * 1000);
        window.__liveBucketIntervals = () => bucketTimers().map(([id]) => id);
        window.__tickBuckets = () => bucketTimers().forEach(([, timer]) => (timer.handler as () => void)());

        const historyPayload = {
            entity_history: {
                "sensor.solar": [100, 100, 100],
                "sensor.grid_in": [0, 0, 0],
                "sensor.house": [100, 100, 100],
                "sensor.production_total": [100, 100, 100],
                "sensor.consumption_total": [100, 100, 100],
            },
        };
        window.__setTreeBuckets = (count) => {
            currentTree = { ...currentTree, uiConfig: { ...currentTree.uiConfig, history_buckets: count } };
        };
        window.__omitHouseHistory = () => { delete (historyPayload.entity_history as Record<string, number[]>)["sensor.house"]; };

        const heldTree: Array<{ resolve: () => void; reject: () => void }> = [];
        const heldHistory: Array<{ resolve: () => void; reject: () => void }> = [];
        const heldInverter: Array<() => void> = [];
        window.__resolveTree = () => { heldTree.splice(0).forEach((request) => request.resolve()); };
        window.__rejectTree = () => { heldTree.splice(0).forEach((request) => request.reject()); };
        window.__resolveTreeAt = (index) => { heldTree.splice(index, 1)[0].resolve(); };
        window.__rejectTreeAt = (index) => { heldTree.splice(index, 1)[0].reject(); };
        window.__resolveHistory = () => { heldHistory.splice(0).forEach((request) => request.resolve()); };
        window.__rejectHistory = () => { heldHistory.splice(0).forEach((request) => request.reject()); };
        window.__resolveHistoryAt = (index) => { heldHistory.splice(index, 1)[0].resolve(); };
        window.__rejectHistoryAt = (index) => { heldHistory.splice(index, 1)[0].reject(); };
        window.__resolveInverter = () => { heldInverter.splice(0).forEach((resolve) => resolve()); };
        window.__pending = () => ({ tree: heldTree.length, history: heldHistory.length, inverter: heldInverter.length });

        const states: Record<string, unknown> = {};
        for (const id of Object.keys(historyPayload.entity_history)) {
            states[id] = { state: "100", attributes: {} };
        }

        window.__hass = {
            language: "en",
            locale: { language: "en" },
            config: { time_zone: "UTC" },
            // Identity is what the shared store is keyed on, so it stays one object.
            connection: {
                sendMessagePromise: async () => ({}),
                subscribeMessage: window.__mockHass().connection.subscribeMessage,
            },
            states,
            callWS: window.__mockHass({
                "helman/get_device_tree": async (msg: {
                    type: string;
                }) => {
                    const requestedTree = currentTree;
                    return new Promise((resolve, reject) => heldTree.push({
                        resolve: () => resolve(requestedTree), reject: () => reject(new Error("tree unavailable")),
                    }));
                },
                "helman/get_history": async (msg: {
                    type: string;
                }) => {
                    return new Promise((resolve, reject) => heldHistory.push({
                        resolve: () => resolve(historyPayload), reject: () => reject(new Error("history unavailable")),
                    }));
                },
                "helman/get_node_detail": async (msg: {
                    type: string;
                    node: string;
                }) => {
                    if (msg.node !== "inverter") return {};
                    return new Promise((resolve) => heldInverter.push(() => resolve({
                        node: "inverter",
                        configured: true,
                        mode: { entityId: "select.inverter_mode", actionOptions: { normal: "normal" } },
                        entities: { link_success_rate: "sensor.inverter_link_success_rate" },
                    })));
                }
            }).callWS,
        };
    }, { bucket: bucketSeconds, treePayload: tree });
    await page.addScriptTag({ path: CARD_BUNDLE, type: "module" });
    await page.waitForFunction(() => !!customElements.get("helman-card") && !!customElements.get("helman-simple-card"));
}

for (const tag of ["helman-card", "helman-simple-card"] as const) {
    test.describe(`${tag}: a load that outlives its card`, () => {
        test.beforeEach(async ({ page }) => {
            await installFixture(page, BUCKET_SECONDS);
        });

        test("a device tree resolved after removal starts nothing and commits nothing", async ({ page }) => {
            const result = await page.evaluate(async (name) => {
                const card = document.createElement(name) as EnergyCard;
                await card.setConfig({ type: `custom:${name}` });
                card.hass = window.__hass;
                document.body.appendChild(card);
                await new Promise<void>((done) => setTimeout(done, 0));

                card.remove();
                window.__mark();
                window.__resolveTree();
                window.__resolveHistory();
                await new Promise<void>((done) => window.__rawRaf(() => setTimeout(done, 0)));

                return {
                    connected: card.isConnected,
                    committedTree: card.cardState.deviceTree.length,
                    ...window.__sinceMark(),
                    liveBucketIntervals: window.__liveBucketIntervals().length,
                };
            }, tag);

            expect(result.connected).toBe(false);
            expect(result.committedTree).toBe(0);
            expect(result.intervals).toBe(0);
            expect(result.frames).toBe(0);
            // The reproduction in #232: a detached card holding a running interval.
            expect(result.liveBucketIntervals).toEqual(0);
        });

        test("a history resolved after removal starts nothing", async ({ page }) => {
            // The other half: the tree lands while the card is still on screen,
            // so only the second await is outstanding when it is removed.
            const result = await page.evaluate(async (name) => {
                const card = document.createElement(name) as EnergyCard;
                await card.setConfig({ type: `custom:${name}` });
                card.hass = window.__hass;
                document.body.appendChild(card);
                await new Promise<void>((done) => setTimeout(done, 0));

                window.__resolveTree();
                await new Promise<void>((done) => setTimeout(done, 0));
                const historyWasPending = window.__pending().history > 0;

                card.remove();
                window.__mark();
                window.__resolveHistory();
                await new Promise<void>((done) => window.__rawRaf(() => setTimeout(done, 0)));

                return {
                    historyWasPending,
                    connected: card.isConnected,
                    ...window.__sinceMark(),
                    liveBucketIntervals: window.__liveBucketIntervals().length,
                };
            }, tag);

            expect(result.historyWasPending).toBe(true);
            expect(result.connected).toBe(false);
            expect(result.intervals).toBe(0);
            expect(result.frames).toBe(0);
            expect(result.liveBucketIntervals).toEqual(0);
        });

        test("disconnect and reconnect while pending leaves exactly one engine", async ({ page }) => {
            const result = await page.evaluate(async (name) => {
                const card = document.createElement(name) as EnergyCard;
                await card.setConfig({ type: `custom:${name}` });
                card.hass = window.__hass;
                document.body.appendChild(card);
                await new Promise<void>((done) => setTimeout(done, 0));

                // Removed and re-added with both reads still in flight — the
                // shared store hands the second load the same promises, so one
                // release feeds both the obsolete load and the current one.
                card.remove();
                document.body.appendChild(card);
                await new Promise<void>((done) => setTimeout(done, 0));

                window.__resolveTree();
                await new Promise<void>((done) => setTimeout(done, 0));
                window.__resolveHistory();
                await new Promise<void>((done) => window.__rawRaf(() => setTimeout(done, 0)));

                return {
                    connected: card.isConnected,
                    loaded: card.cardState.loaded,
                    liveBucketIntervals: window.__liveBucketIntervals().length,
                };
            }, tag);

            expect(result.connected).toBe(true);
            // The card is loaded, and one engine is ticking: the obsolete load started none.
            expect(result).toMatchObject({ loaded: true, liveBucketIntervals: 1 });
        });

        test("a normal mount still installs a running engine", async ({ page }) => {
            const result = await page.evaluate(async (name) => {
                const card = document.createElement(name) as EnergyCard;
                await card.setConfig({ type: `custom:${name}` });
                card.hass = window.__hass;
                document.body.appendChild(card);
                await new Promise<void>((done) => setTimeout(done, 0));

                window.__resolveTree();
                await new Promise<void>((done) => setTimeout(done, 0));
                window.__resolveHistory();
                await new Promise<void>((done) => window.__rawRaf(() => setTimeout(done, 0)));

                return {
                    liveBucketIntervals: window.__liveBucketIntervals().length,
                    committed: card.cardState.deviceTree.length,
                    loaded: card.cardState.loaded,
                };
            }, tag);

            expect(result.liveBucketIntervals).toBe(1);
            expect(result.committed).toBeGreaterThan(0);
            expect(result.loaded).toBe(true);
        });
    });
}

for (const tag of ["helman-card", "helman-simple-card"] as const) {
    for (const failedRead of ["tree", "history"] as const) {
        test(`${tag}: failed ${failedRead} refresh recovers a superseded initial load`, async ({ page }) => {
            await installFixture(page, BUCKET_SECONDS);
            await page.evaluate((name) => {
                const card = document.createElement(name) as EnergyCard;
                card.setConfig({ type: `custom:${name}` });
                card.hass = window.__hass;
                document.body.appendChild(card);
            }, tag);
            await expect.poll(() => page.evaluate(() => window.__pending().tree)).toBe(1);
            await page.evaluate(() => {
                window.__setTreeBuckets(4);
                window.__fireDataChanged("config");
            });
            await expect.poll(() => page.evaluate(() => window.__pending().tree)).toBe(2);
            if (failedRead === "tree") {
                await page.evaluate(() => window.__rejectTreeAt(1));
            } else {
                await page.evaluate(() => window.__resolveTreeAt(1));
                await expect.poll(() => page.evaluate(() => window.__pending().history)).toBe(1);
                await page.evaluate(() => window.__rejectHistoryAt(0));
            }
            await expect.poll(() => page.evaluate(() => window.__pending().tree)).toBe(2);
            await page.evaluate(() => window.__resolveTreeAt(1));
            await expect.poll(() => page.evaluate(() => window.__pending().history)).toBe(1);
            await page.evaluate(() => window.__resolveHistory());
            await expect.poll(() => page.evaluate(() => window.__liveBucketIntervals().length)).toBe(1);
            await page.evaluate(() => window.__resolveTreeAt(0));
            expect(await page.evaluate((name) => {
                const card = document.querySelector(name) as EnergyCard;
                return { buckets: card.cardState.uiConfig!.history_buckets, engines: window.__liveBucketIntervals().length };
            }, tag)).toEqual({ buckets: 4, engines: 1 });
        });
    }

    test(`${tag}: initial recovery is bounded and detached responses stay obsolete`, async ({ page }) => {
        await installFixture(page, BUCKET_SECONDS);
        await page.evaluate((name) => {
            const card = document.createElement(name) as EnergyCard;
            card.setConfig({ type: `custom:${name}` });
            card.hass = window.__hass;
            document.body.appendChild(card);
        }, tag);
        await expect.poll(() => page.evaluate(() => window.__pending().tree)).toBe(1);
        await page.evaluate(() => window.__fireDataChanged("config"));
        await expect.poll(() => page.evaluate(() => window.__pending().tree)).toBe(2);
        await page.evaluate(() => window.__rejectTreeAt(1));
        await expect.poll(() => page.evaluate(() => window.__pending().tree)).toBe(2);
        await page.evaluate(() => window.__rejectTreeAt(1));
        expect(await page.evaluate(() => window.__pending())).toEqual({ tree: 1, history: 0, inverter: 0 });
        await page.evaluate((name) => {
            (document.querySelector(name) as EnergyCard).remove();
            window.__resolveTreeAt(0);
        }, tag);
        expect(await page.evaluate((name) => {
            const card = document.querySelector(name) as EnergyCard;
            return { pending: window.__pending(), engines: window.__liveBucketIntervals().length, connected: !!card };
        }, tag)).toEqual({ pending: { tree: 0, history: 0, inverter: 0 }, engines: 0, connected: false });
    });

    test(`${tag}: pending initial recovery stays obsolete after detach`, async ({ page }) => {
        await installFixture(page, BUCKET_SECONDS);
        await page.evaluate((name) => {
            const card = document.createElement(name) as EnergyCard;
            card.setConfig({ type: `custom:${name}` });
            card.hass = window.__hass;
            document.body.appendChild(card);
        }, tag);
        await expect.poll(() => page.evaluate(() => window.__pending().tree)).toBe(1);
        await page.evaluate(() => window.__fireDataChanged("config"));
        await expect.poll(() => page.evaluate(() => window.__pending().tree)).toBe(2);
        await page.evaluate(() => window.__rejectTreeAt(1));
        await expect.poll(() => page.evaluate(() => window.__pending().tree)).toBe(2);
        const result = await page.evaluate(async (name) => {
            const card = document.querySelector(name) as EnergyCard;
            card.remove();
            window.__resolveTree();
            await new Promise<void>((done) => setTimeout(done, 0));
            return { pending: window.__pending(), intervals: window.__liveBucketIntervals().length };
        }, tag);
        expect(result).toEqual({ pending: { tree: 0, history: 0, inverter: 0 }, intervals: 0 });
    });
}

/** The held requests of each kind. */
const pending = (page: Page) => page.evaluate(() => window.__pending());
/** The bucket timers running now: one per installed history engine. */
const liveIntervals = (page: Page) => page.evaluate(() => window.__liveBucketIntervals());

/** Mount `tag` as `window.__loadedCard` and answer its first load, until its bucket timer runs. */
async function mountLoaded(page: Page, tag: string): Promise<void> {
    await page.evaluate((name) => {
        const card = document.createElement(name) as EnergyCard;
        card.setConfig({ type: `custom:${name}` });
        card.hass = window.__hass;
        document.body.appendChild(card);
        window.__loadedCard = card;
    }, tag);
    await expect.poll(() => pending(page)).toMatchObject({ tree: 1 });
    await page.evaluate(() => window.__resolveTree());
    await expect.poll(() => pending(page)).toMatchObject({ history: 1 });
    await page.evaluate(() => window.__resolveHistory());
    await expect.poll(async () => (await liveIntervals(page)).length).toBe(1);
}

/** Announce a config change, as the backend does, and let the refresh it starts read `buckets`. */
async function startRefresh(page: Page, buckets?: number): Promise<void> {
    await page.evaluate((count) => {
        if (count !== undefined) window.__setTreeBuckets(count);
        window.__fireDataChanged("config");
    }, buckets);
    await expect.poll(() => pending(page)).toMatchObject({ tree: 1 });
}

/** Fail the started refresh at `failedRead`. The rejection settles in microtasks, before the next evaluate. */
async function failRefresh(page: Page, failedRead: "tree" | "history"): Promise<void> {
    if (failedRead === "tree") {
        await page.evaluate(() => window.__rejectTree());
        return;
    }
    await page.evaluate(() => window.__resolveTree());
    await expect.poll(() => pending(page)).toMatchObject({ history: 1 });
    await page.evaluate(() => window.__rejectHistory());
}

for (const tag of ["helman-card", "helman-simple-card"] as const) {
    for (const failedRead of ["tree", "history"] as const) {
        for (const detach of [false, true]) {
            test(`${tag}: pending inverter ${detach ? "stays obsolete after detach" : "recovers"} when ${failedRead} refresh fails`, async ({ page }) => {
                await installFixture(page, BUCKET_SECONDS);
                await mountLoaded(page, tag);
                const engine = await liveIntervals(page);
                expect((await pending(page)).inverter).toBe(1);

                await startRefresh(page);
                await failRefresh(page, failedRead);
                expect(await liveIntervals(page)).toEqual(engine);
                expect(await page.evaluate(() => window.__loadedCard.cardState.inverter)).toBeNull();

                await page.evaluate((detach) => {
                    if (detach) window.__loadedCard.remove();
                    window.__resolveInverter();
                }, detach);
                const inverter = () => page.evaluate(() => {
                    const host = window.__loadedCard.cardState;
                    return {
                        loaded: host.inverter?.node === "inverter",
                        watching: host.watchedEntityIds.has("select.inverter_mode") && host.watchedEntityIds.has("sensor.inverter_link_success_rate"),
                    };
                });
                if (detach) expect(await inverter()).toEqual({ loaded: false, watching: false });
                else await expect.poll(inverter).toEqual({ loaded: true, watching: true });
            });
        }
        test(`${tag}: failed ${failedRead} refresh retains a healthy inverter without another read`, async ({ page }) => {
            await installFixture(page, BUCKET_SECONDS);
            await mountLoaded(page, tag);
            await page.evaluate(() => window.__resolveInverter());
            await expect.poll(() => page.evaluate(() => window.__loadedCard.cardState.inverter?.node)).toBe("inverter");
            const engine = await liveIntervals(page);
            await page.evaluate(() => {
                window.__heldInverter = window.__loadedCard.cardState.inverter;
                window.__heldWatched = [...window.__loadedCard.cardState.watchedEntityIds];
            });

            await startRefresh(page);
            await failRefresh(page, failedRead);
            expect(await pending(page)).toEqual({ tree: 0, history: 0, inverter: 0 });
            expect(await liveIntervals(page)).toEqual(engine);
            expect(await page.evaluate(() => ({
                inverter: window.__loadedCard.cardState.inverter === window.__heldInverter,
                watched: [...window.__loadedCard.cardState.watchedEntityIds],
            }))).toEqual({ inverter: true, watched: await page.evaluate(() => window.__heldWatched) });
        });
        test(`${tag}: a failed ${failedRead} refresh keeps history live until replacement`, async ({ page }) => {
            await installFixture(page, BUCKET_SECONDS);
            await mountLoaded(page, tag);
            const engine = await liveIntervals(page);
            await page.evaluate((name) => {
                const host = window.__loadedCard.cardState;
                window.__heldHouse = name === "helman-card" ? host.deviceTree[1].children[0] : host.energyNodes.houseNode!;
            }, tag);

            await startRefresh(page);
            // While the refresh reads the tree, the old engine keeps ticking.
            expect(await liveIntervals(page)).toEqual(engine);
            await failRefresh(page, failedRead);
            expect(await liveIntervals(page)).toEqual(engine);
            expect(await page.evaluate((name) => {
                const host = window.__loadedCard.cardState;
                return (name === "helman-card" ? host.deviceTree[1].children[0] : host.energyNodes.houseNode) === window.__heldHouse;
            }, tag)).toBe(true);

            // The old engine's next tick still reads the live state into the kept tree.
            const power = await page.evaluate(() => {
                (window.__hass.states as Record<string, unknown>)["sensor.house"] = { state: "250", attributes: {} };
                window.__tickBuckets();
                return window.__heldHouse.powerValue;
            });
            expect(power).toBe(250);

            await startRefresh(page);
            await page.evaluate(() => window.__resolveTree());
            await expect.poll(() => pending(page)).toMatchObject({ history: 1 });
            await page.evaluate(() => window.__resolveHistory());
            // Replaced: one engine ticks, and it is not the old one.
            await expect.poll(async () => {
                const live = await liveIntervals(page);
                return live.length === 1 && live[0] !== engine[0];
            }).toBe(true);
            await page.evaluate(() => window.__loadedCard.remove());
            expect(await liveIntervals(page)).toEqual([]);
        });
    }
}

test("helman-card: children use the incoming bucket count on mount and refresh", async ({ page }) => {
    await installFixture(page, BUCKET_SECONDS);
    await page.evaluate(() => window.__omitHouseHistory());
    await mountLoaded(page, "helman-card");
    const buckets = () => page.evaluate(() => {
        const consumers = window.__loadedCard.cardState.deviceTree[1];
        return { root: consumers.historyBuckets, child: consumers.children[0].historyBuckets };
    });
    expect(await buckets()).toEqual({ root: 3, child: 3 });

    await startRefresh(page, 5);
    await page.evaluate(() => window.__resolveTree());
    await expect.poll(() => pending(page)).toMatchObject({ history: 1 });
    // The fresh tree waits for its history; the visible one keeps its count.
    expect(await buckets()).toEqual({ root: 3, child: 3 });
    await page.evaluate(() => window.__resolveHistory());
    await expect.poll(buckets).toEqual({ root: 5, child: 5 });
});

test.describe("helman-card: root titles", () => {
    test.beforeEach(async ({ page }) => {
        await installFixture(page, BUCKET_SECONDS);
    });

    for (const [language, sources, consumers] of [
        ["en", "Energy Sources", "Distribution"],
        ["cs", "Zdroje energie", "Distribuce"],
    ] as const) {
        test(`the roots are titled in the HA language (${language})`, async ({ page }) => {
            const names = await page.evaluate(async (lang) => {
                window.__hass.language = lang;
                window.__hass.locale = { language: lang };
                const card = document.createElement("helman-card") as EnergyCard;
                await card.setConfig({ type: "custom:helman-card" });
                card.hass = window.__hass;
                document.body.appendChild(card);
                await new Promise<void>((done) => setTimeout(done, 0));

                window.__resolveTree();
                await new Promise<void>((done) => setTimeout(done, 0));
                window.__resolveHistory();
                await new Promise<void>((done) => window.__rawRaf(() => setTimeout(done, 0)));

                return (card.cardState.deviceTree ?? []).map((item: { name: string }) => item.name);
            }, language);

            expect(names).toEqual([sources, consumers]);
        });
    }
});
