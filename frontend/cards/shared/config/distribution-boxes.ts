import type { DistributionBox, RoomCircuit } from "../../helman-api";
import { asJsonArray, asJsonObject, getValueAtPath, setValueAtPath, stringItems } from "./config-document";
import { iterDevices, ownGroup, uniqueDeviceId, type GroupedDeviceEntry } from "./devices";
import type { JsonObject, JsonValue, PathSegment } from "./types";

/** The two wires a box can hang on, reserved as box ids. Mirrors `DISTRIBUTION_LINES`. */
export const DISTRIBUTION_LINES = ["backup_line", "grid_line"] as const;

export function isDistributionLine(id: string): boolean {
  return (DISTRIBUTION_LINES as readonly string[]).includes(id);
}

/** What a breaker can power in its areas, with the icon of each. Mirrors `ROOM_CIRCUITS`. */
export const ROOM_CIRCUITS: readonly { id: RoomCircuit; icon: string }[] = [
  { id: "lights", icon: "mdi:lightbulb" },
  { id: "sockets", icon: "mdi:power-plug" },
];

export const DISTRIBUTION_BOXES_PATH: PathSegment[] = ["devices", "distribution_boxes"];

/** The three keys only a top-level device has. */
const BREAKER_KEYS = ["distribution_box", "breaker", "room_circuit"] as const;

/** A box of the draft, and its place in the list. */
export type DraftDistributionBox = DistributionBox & { index: number };

const text = (value: JsonValue | undefined) => (typeof value === "string" && value.trim() ? value : null);

/** What feeds a box, nearest first, ending at a line or where a loop closes. Mirrors `distribution_box_feeds`. */
function feedsOf(box: DistributionBox, boxes: readonly DistributionBox[]): string[] {
  const feeds: string[] = [];
  for (let feed = box.fedBy; feed && !feeds.includes(feed);) {
    feeds.push(feed);
    feed = isDistributionLine(feed) ? null : boxes.find(({ id }) => id === feed)?.fedBy ?? null;
  }
  return feeds;
}

/** The draft's boxes in config order, as the backend reads them. */
export function draftDistributionBoxes(config: JsonObject | null | undefined): DraftDistributionBox[] {
  const boxes = (asJsonArray(asJsonObject(config?.devices)?.distribution_boxes) ?? []).flatMap((value, index) => {
    const box = asJsonObject(value);
    const id = text(box?.id);
    return box && id
      ? [{ id, name: text(box.name), areaId: text(box.area), fedBy: text(box.fed_by), backedUp: null, index }]
      : [];
  });
  return boxes.map((box) => {
    const line = feedsOf(box, boxes).pop();
    return { ...box, backedUp: line === "backup_line" ? true : line === "grid_line" ? false : null };
  });
}

/** The boxes that can feed `box`: neither itself nor one it feeds. */
export function possibleFeeds<T extends DistributionBox>(box: DistributionBox, boxes: readonly T[]): T[] {
  return boxes.filter((other) => other.id !== box.id && !feedsOf(other, boxes).includes(box.id));
}

/** The top-level device's box, if it exists. */
function ownDistributionBox(device: JsonObject, boxes: readonly DistributionBox[]): string | null {
  return boxes.find(({ id }) => id === device.distribution_box)?.id ?? null;
}

export function isBreaker(device: JsonObject): boolean {
  return device.breaker === true;
}

/** What a breaker powers in its areas; empty for any other device. */
export function ownRoomCircuit(device: JsonObject): RoomCircuit[] {
  const stored = stringItems(device.room_circuit);
  return isBreaker(device) ? ROOM_CIRCUITS.map(({ id }) => id).filter((id) => stored.includes(id)) : [];
}

/** Every top-level device with its box as its `group`. */
export function consumerBoxes(config: JsonObject | null | undefined): GroupedDeviceEntry[] {
  const boxes = draftDistributionBoxes(config);
  return iterDevices(config)
    .filter(({ parent }) => parent === null)
    .map((entry) => ({ ...entry, group: ownDistributionBox(entry.device, boxes) }));
}

/** Puts the top-level device at `path` into a box, or takes it out (`null`); `false` when nothing changes. */
export function assignDistributionBox(config: JsonObject, path: PathSegment[], boxId: string | null): boolean {
  const device = path.length === 3 ? asJsonObject(getValueAtPath(config, path)) : undefined;
  // The stored key, as one naming a box that is gone has to go too.
  if (!device || (boxId === null ? !("distribution_box" in device) : device.distribution_box === boxId)) return false;
  if (boxId === null) delete device.distribution_box;
  else device.distribution_box = boxId;
  return true;
}

/**
 * Removes a box, and every device's and every other box's reference to it,
 * unless its id, written in YAML, is also another box's or a line's.
 */
export function removeDistributionBox(config: JsonObject, { id, index }: DraftDistributionBox): void {
  const list = asJsonArray(asJsonObject(config.devices)?.distribution_boxes) ?? [];
  list.splice(index, 1);
  if (isDistributionLine(id) || list.some((value) => asJsonObject(value)?.id === id)) return;
  for (const value of list) {
    const box = asJsonObject(value);
    if (box?.fed_by === id) delete box.fed_by;
  }
  for (const { device } of iterDevices(config)) if (device.distribution_box === id) delete device.distribution_box;
}

/**
 * One box per group of a grouping, with its name if it has one, and every top-level device
 * into the box of its own group. The grouping and the devices' groups stay.
 */
export function convertGroupingToBoxes(config: JsonObject, grouping: JsonObject): void {
  const groups = (asJsonArray(grouping.groups) ?? []).flatMap((value) => {
    const group = asJsonObject(value);
    const id = text(group?.id);
    return group && id ? [{ id, name: text(group.name) }] : [];
  });
  const groupIds = groups.map(({ id }) => id);
  const boxIds = new Map(groupIds.map((id) => [
    id,
    isDistributionLine(id) ? uniqueDeviceId(id, [...DISTRIBUTION_LINES, ...groupIds]) : id,
  ]));
  setValueAtPath(config, DISTRIBUTION_BOXES_PATH, groups.map(({ id, name }) => ({ id: boxIds.get(id)!, ...(name ? { name } : {}) })));
  for (const { device, parent } of iterDevices(config)) {
    const boxId = boxIds.get(ownGroup(device, String(grouping.id)) ?? "");
    if (parent === null && boxId !== undefined) device.distribution_box = boxId;
  }
}

/** The words that name a breaker and what it powers, in English and Czech, without accents. */
const BREAKER_WORDS = /breaker|jistic/;
const ROOM_CIRCUIT_WORDS: Record<RoomCircuit, RegExp> = { lights: /light|svetl/, sockets: /socket|outlet|zasuvk/ };

/**
 * Marks the top-level devices named as breakers, and what they power, where
 * nobody has said yet whether they are one. Returns how many it marked.
 */
export function suggestBreakers(config: JsonObject, nameOf: (device: JsonObject, path: PathSegment[]) => string): number {
  let marked = 0;
  for (const { device, parent, path } of iterDevices(config)) {
    if (parent !== null || device.breaker != null) continue;
    const switchId = asJsonObject(asJsonObject(device.controls)?.switch)?.entity_id;
    const words = `${nameOf(device, path)} ${text(switchId) ?? ""}`.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    if (!BREAKER_WORDS.test(words)) continue;
    device.breaker = true;
    const circuits = ROOM_CIRCUITS.map(({ id }) => id).filter((id) => ROOM_CIRCUIT_WORDS[id].test(words));
    if (circuits.length > 0) device.room_circuit = circuits;
    marked += 1;
  }
  return marked;
}

/**
 * Deletes what the backend refuses: the three keys on a device under another
 * one, and a room circuit without a breaker. Run at save, not while editing,
 * so that a device moved back keeps its settings.
 */
export function pruneBreakerSettings(config: JsonObject): void {
  for (const { device, parent } of iterDevices(config)) {
    if (parent !== null) for (const key of BREAKER_KEYS) delete device[key];
    else if (!isBreaker(device)) delete device.room_circuit;
  }
}
