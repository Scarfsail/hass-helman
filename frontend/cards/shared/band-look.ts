import { svg } from "lit";

/**
 * The look every stacked band in Helman is drawn in: the node rows' power
 * history (`helman-power-history-area`) and the solar inspector's charts and
 * strips, so a source reads the same in both cards.
 *
 * A band is a flat fill at one strength, whatever its source or stack position.
 * What carries the make-up is its lit outer edge, whose brightness follows the
 * band's share of what it is stacked in: 12 % + 88 % of the share, in five
 * steps, so a 5 % blip stays quiet while a source that carries the whole stack
 * draws a full-strength line.
 */

/**
 * Fill strength of every band, whatever its source or stack position. Low
 * enough that a forecast outline drawn over a measured band reads through it.
 * The device reports' ranking bars take it too, so a measured quantity looks
 * the same wherever it is drawn.
 */
export const BAND_FILL_OPACITY = 0.32;

/** The edge brightness steps: 12 % + 88 % x share, rounded to five levels. */
export const EDGE_LEVELS = [0.12, 0.34, 0.56, 0.78, 1] as const;

/** Stroke width of a lit edge, in px. */
export const EDGE_WIDTH = 1.7;

/** The `EDGE_LEVELS` index for a share in [0, 1], or -1 for no share at all (no edge). */
export function edgeLevelIndex(share: number): number {
    return share > 0 ? Math.round(share * (EDGE_LEVELS.length - 1)) : -1;
}

/**
 * A band's lit edge as SVG paths, one per brightness step, for the inspector's
 * stepped charts (`steppedEdgePaths` builds them). Never takes the pointer, so
 * clicks and hovers still reach whatever sits under the band. `dash` marks a
 * forecast.
 */
export function renderEdgePaths(
    paths: readonly { opacity: number; d: string }[],
    look: { className: string; color: string; dash?: string },
) {
    return paths.map(({ opacity, d }) => svg`
        <path class=${look.className} d=${d} fill="none" stroke=${look.color}
              stroke-width=${EDGE_WIDTH} stroke-opacity=${opacity} stroke-linejoin="round"
              stroke-dasharray=${look.dash ?? ""} pointer-events="none"></path>
    `);
}
