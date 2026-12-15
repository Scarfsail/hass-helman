import type { LocalizeFunction } from "../localize/localize";
import { GRID_SURPLUS_DISPLAY_ZERO_THRESHOLD_KWH } from "./schedule/model/grid-surplus-display";

/**
 * Shared power and energy formatting utilities for helman cards.
 */

export interface FormattedPower {
    value: string;
    unit: string;
    display: string; // combined "X.X kW" or "XXX W"
}

/** What a device box's primary figure means, and so how it is formatted. */
export type ValueKind = "power" | "energy";

/**
 * Formats a watt value for display.
 * Selects the unit by absolute magnitude and preserves the sign.
 * - |watts| < 1000 W  → "XXX W"
 * - |watts| ≥ 1000 W  → "X.X kW"
 */
export function formatPower(watts: number): FormattedPower {
    if (Math.abs(watts) >= 1000) {
        const value = (watts / 1000).toFixed(1);
        return { value, unit: "kW", display: `${value} kW` };
    }
    const value = watts.toFixed(0);
    return { value, unit: "W", display: `${value} W` };
}

/** Named display contexts preserve deliberate gauge and axis precision. */
export type EnergyPrecision = "tile" | "gauge" | "axis";
export type MoneyPrecision = "money" | "axis" | "compact" | "ranking";

export function formatEnergyWh(wh: number, { signed = false, compact = false }: { signed?: boolean; compact?: boolean } = {}): FormattedPower {
    const unit = Math.abs(wh) >= 1000 ? "kWh" : "Wh";
    const value = (signed && wh > 0 ? "+" : "") + (unit === "kWh" ? (wh / 1000).toFixed(1) : wh.toFixed(0));
    return { value, unit, display: `${value}${compact ? "" : " "}${unit}` };
}

export function formatKwh(kwh: number, { precision = "tile" }: { precision?: EnergyPrecision } = {}): string {
    const magnitude = Math.abs(kwh);
    const decimals = precision === "axis" ? 1 : magnitude >= 10 ? 0 : precision === "gauge" || magnitude >= 1 ? 1 : 2;
    return kwh.toFixed(decimals);
}

/** Prices and money use two decimals unless the caller names an axis/compact context. */
export function formatMoney(amount: number, unit: string | null, { precision = "money" }: { precision?: MoneyPrecision } = {}): string {
    const decimals = precision === "axis" || precision === "ranking" ? 1 : precision === "compact" ? (Math.abs(amount) >= 10 ? 0 : 1) : 2;
    return `${amount.toFixed(decimals)}${unit ? " " + unit : ""}`;
}

export function orNa(value: number | null | undefined, fmt: (value: number) => string, naText: string): string {
    return value == null || !Number.isFinite(value) ? naText : fmt(value);
}

export function formatValue(value: number, kind: ValueKind): FormattedPower {
    return kind === "energy" ? formatEnergyWh(value) : formatPower(value);
}

export const ZERO_KWH_DISPLAY_THRESHOLD = GRID_SURPLUS_DISPLAY_ZERO_THRESHOLD_KWH;
export function isZeroKwhDisplayValue(kwh: number): boolean {
    return Math.abs(kwh) < ZERO_KWH_DISPLAY_THRESHOLD;
}

/** Minutes as "1 h 5 min", rounded once, so 119.7 reads 2 h 0 min, never 1 h 60 min. */
export function formatMinutes(minutes: number): string {
    const total = Math.round(minutes);
    const hours = Math.floor(total / 60);
    return hours > 0 ? `${hours} h ${total % 60} min` : `${total} min`;
}

/** How long before `nowMs` a time was, at the coarsest useful unit ("21 h ago"), or null when it does not parse. */
export function formatAge(iso: string, nowMs: number, localize: LocalizeFunction): string | null {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) {
        return null;
    }
    const minutes = Math.max(0, Math.round((nowMs - ms) / 60_000));
    if (minutes < 60) {
        return `${minutes} ${localize("forecast_health.age.minutes")}`;
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 48) {
        return `${hours} ${localize("forecast_health.age.hours")}`;
    }
    return `${Math.floor(hours / 24)} ${localize("forecast_health.age.days")}`;
}

/**
 * Seconds as "30 seconds", "2 min 30 s", "5 minutes", "1 h 30 min" or "2 hours":
 * a whole unit is spelled out in the locale, a mixed one keeps the compact
 * form. From an hour up the seconds are dropped (rounded to the minute).
 */
export function formatSeconds(seconds: number, locale?: string): string {
    const total = Math.round(seconds);
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    const long = (value: number, unit: "second" | "minute" | "hour") =>
        new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(value);
    if (total >= 3600) {
        const wholeMinutes = Math.round(total / 60);
        const hours = Math.floor(wholeMinutes / 60);
        const left = wholeMinutes % 60;
        return left === 0 ? long(hours, "hour") : `${hours} h ${left} min`;
    }
    if (minutes === 0) return long(rest, "second");
    return rest === 0 ? long(minutes, "minute") : `${minutes} min ${rest} s`;
}
