import { test, expect } from "@playwright/test";
import { matchName, searchDevices } from "../cards/shared/device-search";
import { TreeItem } from "../cards/shared/data/tree-item";

/**
 * What the device search matches and what it lists (#931). It touches no DOM,
 * so it runs here directly rather than through the bundle.
 */

/** The name with its highlighted parts in brackets, or null without a match. */
function marked(text: string, name: string, close?: boolean): string | null {
    const ranges = matchName(text, name, close);
    return ranges && ranges.reduceRight((rest, [start, end]) =>
        `${rest.slice(0, start)}[${rest.slice(start, end)}]${rest.slice(end)}`, name);
}

const EXACT: [title: string, text: string, name: string, expected: string | null][] = [
    ["case and accents, any word order", "obyv svet", "Světlo obývák", "[Svět]lo [obýv]ák"],
    ["accents typed, none in the name", "SVĚT", "Svetlo", "[Svet]lo"],
    ["an accent as a character of its own", "sve", "Světlo".normalize("NFD"), "[Svě]tlo".normalize("NFD")],
    ["after an emoji", "night", "😴 Night off", "😴 [Night] off"],
    ["overlapping words", "kit itchen", "Kitchen LED", "[Kitchen] LED"],
    ["every word is needed", "kitchen tv", "Kitchen LED", null],
    ["letters scattered across the name", "tv", "Trativod", null],
    ["a typo", "kitchne", "Kitchen", null],
];

const CLOSE: typeof EXACT = [
    ["swapped neighbours", "kitchne", "Kitchen LED", "[Kitchen] LED"],
    ["a missing letter", "kichen", "My kitchen", "My [kitchen]"],
    ["an extra letter", "lammp", "Hall lamp", "Hall [lamp]"],
    ["two differences in 7 letters", "kitxhxn", "Kitchen", null],
    ["two differences in 8 letters", "bexroxms", "Bedrooms", "[Bedrooms]"],
    ["three differences in 8 letters", "xexroxms", "Bedrooms", null],
    ["one difference in 3 letters", "fam", "Fan", null],
    ["a typo beside an exact short word", "tv kitchne", "Kitchen TV", "[Kitchen] [TV]"],
];

for (const [group, cases, close] of [["exact", EXACT, false], ["close", CLOSE, true]] as const) {
    test(`a name matches, ${group}`, () => {
        for (const [title, text, name, expected] of cases) expect(marked(text, name, close), title).toBe(expected);
    });
}

function item(name: string, children: TreeItem[] = [], fields: Partial<TreeItem> = {}): TreeItem {
    return Object.assign(new TreeItem(name, name, null, null, 3), { children }, fields);
}

const tree = () => [
    item("Kitchen breaker", [
        item("Fridge"),
        item("Lights", [item("Kitchen LED")]),
        item("Kitchen rest", [], { isUnmeasured: true }),
    ]),
    item("Back rooms", [item("Kitchen lamp"), item("Hall lamp"), item("Boiler")]),
    item("dev_1", [], { displayName: "Pump" }),
    item("Bump"),
    item("Kitchen untracked", [], { isUnmeasured: true }),
];

/** The rows by name, indented by their depth: * matches itself, > has a match under it. */
const lines = (rows: TreeItem[], indent = ""): string[] => rows.flatMap((row) =>
    [`${indent}${row.name}${row.nameMatches ? " *" : ""}${row.hasMatchUnder ? " >" : ""}`, ...lines(row.children, indent + "  ")]);

test("the rows a search lists", () => {
    const cases: [title: string, text: string, expected: string[] | undefined][] = [
        ["a matching row keeps everything, another only its matches", "kitchen", [
            "Kitchen breaker * >", "  Fridge", "  Lights >", "    Kitchen LED *", "  Kitchen rest",
            "Back rooms >", "  Kitchen lamp *",
        ]],
        ["nothing under a matching row matches", "back", ["Back rooms *", "  Kitchen lamp", "  Hall lamp", "  Boiler"]],
        ["the shown name, and no close spelling beside an exact match", "pump", ["dev_1 *"]],
        ["not the name behind the shown one", "dev_1", []],
        ["never an untracked row", "untracked", []],
        ["a close spelling when nothing matches exactly", "boilre", ["Back rooms >", "  Boiler *"]],
        ["no word", "  ", undefined],
    ];
    for (const [title, text, expected] of cases) {
        const rows = searchDevices(tree(), text);
        expect(rows && lines(rows), title).toEqual(expected);
    }
});

test("the searched items stay as they were, also when a found row is opened", () => {
    const items = tree();
    // As a grouped view's copy: opening it writes through to the shared item.
    const fridge = items[0].children[0];
    items[0].children[0] = Object.defineProperty(item("Fridge"), "childrenCollapsed", {
        get: () => fridge.childrenCollapsed,
        set: (collapsed: boolean) => { fridge.childrenCollapsed = collapsed; },
    });
    const before = JSON.stringify(items);
    const open = (rows: TreeItem[]) => rows.forEach((row) => { row.childrenCollapsed = false; open(row.children); });
    open(searchDevices(items, "kitchen")!);
    expect(JSON.stringify(items)).toBe(before);
});
