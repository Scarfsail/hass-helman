import { svg } from "lit";

/**
 * The hatch a forecast is filled with, in the day chart and in the day
 * ribbon's previews: mostly transparent, so it reads as the same colour, muted.
 */

/** Patterns are referenced by url(#id), so each colour needs a stable id. */
export function hatchId(color: string): string {
  return `stack-hatch-${color.replace("#", "")}`;
}

export function renderHatch(color: string) {
  return svg`
    <pattern id=${hatchId(color)} patternUnits="userSpaceOnUse" width="5" height="5" patternTransform="rotate(45)">
      <rect width="5" height="5" fill=${color} fill-opacity="0.12"></rect>
      <line x1="0" y1="0" x2="0" y2="5" stroke=${color} stroke-width="1.5" stroke-opacity="0.7"></line>
    </pattern>
  `;
}
