import { css, html, nothing } from "lit";
import { flowGlow, flowHalo } from "../shared/flow-style";

/** A node's halo, while it has a flow: its ratio and its colour. */
export interface Halo {
    r: number;
    color: string;
}

/**
 * A halo's place behind its node, which positions and isolates it and gives
 * `.halo-level` its illustration's top and size. Its beat is `flowBeatStyles`.
 */
export const haloStyles = css`
    .halo-level {
        position: absolute;
        left: 50%;
        transform: translateX(-50%);
        z-index: -1;
        pointer-events: none;
    }
    .halo {
        position: absolute;
        border-radius: 50%;
    }
`;

/** A node's halo: the level and size on a static wrapper, only the opacity animated, at its own rate. */
export function renderHalo(halo: Halo | null) {
    if (!halo) return nothing;
    const glow = flowGlow(halo.r);
    const { extent, background } = flowHalo(halo.color, glow.size);
    return html`
        <div class="halo-level" style="opacity: ${glow.level}">
            <div class="halo" data-beat="glow" data-rate=${glow.rate}
                style="inset: -${extent}px; background: ${background}"></div>
        </div>`;
}
