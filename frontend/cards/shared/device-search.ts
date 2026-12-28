import { TreeItem } from "./data/tree-item";

/** A stretch of a name, from its first position up to the one after its last. */
type NameRange = [start: number, end: number];

/** The text without case and accents, with the place in it that each folded letter comes from. */
function fold(text: string): { letters: string; places: NameRange[] } {
    let letters = "";
    const places: NameRange[] = [];
    let end = 0;
    for (const char of text) {
        const start = end;
        end += char.length;
        const folded = char.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
        // An accent written as a character of its own belongs to the letter before it.
        if (!folded && places.length > 0) places[places.length - 1][1] = end;
        for (let i = 0; i < folded.length; i++) places.push([start, end]);
        letters += folded;
    }
    return { letters, places };
}

const wordsOf = (text: string): string[] => fold(text).letters.split(/\s+/).filter(Boolean);

/** How many letters a word may be off by. */
const allowedDifferences = (word: string): number => word.length < 4 ? 0 : word.length < 8 ? 1 : 2;

/**
 * The stretch of the letters closest to the word: the one with the fewest
 * differences and, among equals, the longest. A letter missing, added or
 * changed and two swapped neighbours count as one difference each.
 */
function closestStretch(word: string, letters: string): NameRange | null {
    let closest: NameRange | null = null;
    let fewest = allowedDifferences(word);
    for (let start = 0; start < letters.length; start++) {
        const stretch = letters.slice(start, start + word.length + fewest);
        // rows[i][j]: the differences between the word's first i letters and the stretch's first j.
        const rows = [Array.from({ length: stretch.length + 1 }, (_, j) => j)];
        for (let i = 1; i <= word.length; i++) {
            rows.push([i]);
            for (let j = 1; j <= stretch.length; j++) {
                const changed = word[i - 1] === stretch[j - 1] ? 0 : 1;
                rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + changed);
                if (i > 1 && j > 1 && word[i - 1] === stretch[j - 2] && word[i - 2] === stretch[j - 1]) {
                    rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
                }
            }
        }
        rows[word.length].forEach((differences, length) => {
            const longest = closest ? closest[1] - closest[0] : 0;
            if (differences < fewest || (differences === fewest && length > longest)) {
                fewest = differences;
                closest = [start, start + length];
            }
        });
    }
    return closest;
}

/**
 * The parts of the name to highlight when it contains every word of the text, in
 * any order and whatever the case and accents, else null. `close` also takes a
 * word with a typo.
 */
export function matchName(text: string, name: string, close = false): NameRange[] | null {
    const { letters, places } = fold(name);
    const ranges: NameRange[] = [];
    for (const word of wordsOf(text)) {
        const at = letters.indexOf(word);
        const found: NameRange | null = at >= 0 ? [at, at + word.length] : close ? closestStretch(word, letters) : null;
        if (!found) return null;
        ranges.push([places[found[0]][0], places[found[1] - 1][1]]);
    }
    const merged: NameRange[] = [];
    for (const range of ranges.sort((a, b) => a[0] - b[0])) {
        const last = merged[merged.length - 1];
        if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
        else merged.push(range);
    }
    return merged;
}

/**
 * Copies of the rows to list for the text: those with a match, in their name or
 * under them. One that matches by its own name keeps everything under it, any
 * other only the branches with a match.
 */
function matchingRows(items: TreeItem[], text: string, close: boolean, keepAll = false): TreeItem[] {
    return items.flatMap((item) => {
        const nameMatches = item.isUnmeasured ? null : matchName(text, item.displayName || item.name, close);
        const children = matchingRows(item.children, text, close, keepAll || nameMatches !== null);
        const hasMatchUnder = children.some((child) => child.nameMatches || child.hasMatchUnder);
        if (!keepAll && !nameMatches && !hasMatchUnder) return [];
        return [Object.assign(Object.create(TreeItem.prototype) as TreeItem, item, {
            children, nameMatches: nameMatches ?? undefined, hasMatchUnder,
        })];
    });
}

/**
 * The rows a search for the text lists, or undefined while it has no word. Close
 * spellings count only when nothing matches exactly. The items stay untouched:
 * the normal list and the history engine hold them.
 */
export function searchDevices(items: TreeItem[], text: string): TreeItem[] | undefined {
    if (wordsOf(text).length === 0) return undefined;
    const exact = matchingRows(items, text, false);
    return exact.length > 0 ? exact : matchingRows(items, text, true);
}
