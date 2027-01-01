# Card rendering discipline

Home Assistant replaces the `hass` object on every state change anywhere in the
house — measured here at 17–24 times a second. Lit decides whether to re-render
by comparing identity. So two habits are forbidden in this codebase.

## A new `hass` is not a change signal

`hass` is a conduit: it carries `connection`, `callWS`, `config.time_zone` and
`language`, and it carries `states`. A component may hold it and read through
it, but it must never re-render merely because it was handed a new one.

The card at the top of each tree decides what a change *is* — the identity of `connection`, the value of the fields it reads, and the state objects of the entities it actually looks up — and only then passes the new `hass` down. `EnergyCardHost.setHass` in [`shared/energy-card-host.ts`](shared/energy-card-host.ts), which both `helman-card` and `helman-simple-card` hand their `hass` to, is the worked example; the two predicates in [`shared/hass-change.ts`](shared/hass-change.ts) are the shared, policy-free half of it.

What an *empty* watch set means is a per-card policy and stays where that card's `hass` is filtered. `EnergyCardHost.setHass` reads it, for `helman-card` and `helman-simple-card` both, as "the device tree has not hydrated yet" and passes everything through. `helman-solar-inspector-card` reads it as "watch nothing" — its subtree can legitimately watch no entity for a long time, or forever while the schedule band is collapsed, and passing everything through would mean never filtering at all.

## A value crossing a component boundary keeps its identity while its meaning is unchanged

Object literals, `.map()` results, spread copies and closures returned by
factory functions are new objects every time they are built. Built inside
`render()` or inside a getter, they read as "changed" to the child's dirty check
and to any memo keyed on them, forever.

Build them in `willUpdate` behind a memo, or hoist them to a frozen module
constant (`EMPTY_ARRAY` in `helman-card.ts` is the shape), or keep them as a
bound field (`_localize` in `helman-solar-inspector.ts` is the shape).

Memo keys are compared field by field, never by object identity, and every field
in a key must itself be identity-stable.

## `render()` does not assign to state

Lit appends a property set during render to the same `changedProperties` map and
then discards it, so it schedules nothing and is invisible to every instrument —
but the assignment stands, and the new identity is handed to a child on that very
render. A loader called from `render()` that wrote a fresh `[]` into a child's
property while it waited is how one memo became structurally incapable of ever hitting, at 69 %
of all browser CPU.

The same rule forbids dispatching derived facts from `render()`: the
`helman-watched-entities` event is dispatched from the load that resolved the
ids, never from the render that draws them.

## Corollary: a pointer is not a data change

A mouse reports far more often than the screen repaints, and what it reports is where the pointer is — never what the day contains. So nothing derived from the data may be built on the pointer's path. `helman-solar-inspector` derives its whole day model in `willUpdate` behind keys naming the inputs each step actually reads (`_rebuildDayModelIfNeeded`), and the strips below it do the same for their columns, cells and lanes; a hover then changes a highlight and a popup and reaches nothing else.

Two habits make that hold. Pointer reports are coalesced to one `requestAnimationFrame`, so a burst between two frames costs one update rather than ten. And the popup's *coordinates* never enter reactive state at all — they are written onto its element directly, because they change with every pixel while what the popup says changes only at a slot boundary.

[`../tests/inspector-hover-cost.spec.ts`](../tests/inspector-hover-cost.spec.ts) is the guard, and like the discipline tests it states hard zeros rather than budgets.

## Corollary: `hass` churn is not a clock

`_nowMs` in `helman-solar-inspector` and `helman-solar-schedule-band-strip` used
to be advanced from the `hass` setter. That works only while the churn exists;
the moment the churn is filtered out, the "now" marker freezes — and in the band
strip `_nowMs` is the only memo key that moves on an idle installation, so its
whole derived model freezes with it while the parts that read `hass.states` keep
repainting. Anything that needs the wall clock owns a timer.

But a timer is not a licence either, and [`shared/now-clock.ts`](shared/now-clock.ts) is where the limits on one live. It does not run while `document.hidden`, and it ticks once on the way back rather than leaving the reader up to half a minute behind. Each tick then has to earn its write: `helman-solar-inspector`'s `_tickNow` moves `_nowMs` only for the two things that read it — today's "now" line and the day rollover — so a past day or a month of totals, which mark no moment anywhere, cost nothing between two midnights. And a model keyed on the clock is keyed on the clock's *meaning* to it: everything `scheduling-day-editor-host` derives is a slot-boundary test, so its memo takes `clockSlotMs`, the edge the clock last reached, and the forecast map, day view, lanes and days stand until the schedule actually moves under them. The marker keeps the fine clock; only the model waits.

---

Measurement lives next door in [`../perf/README.md`](../perf/README.md), which
can count renders per `hass` update and is how the numbers above were obtained.

---

# Embedding the device detail

Another dashboard's card can open a Helman device's detail for an entity instead of HA's more-info. The card bundle registers [`helman-entity-detail`](entity-detail/helman-entity-detail.ts) on every dashboard, and that element is the whole contract:

- Tag: **`helman-entity-detail`**. Detection = `customElements.whenDefined("helman-entity-detail")`.
- Static: `HelmanEntityDetail.entityIds(hass): Promise<ReadonlySet<string>>` — every entity id that opens a device detail (a config device's switch, cover, power sensor, energy meter or climate entity). It is a one-shot read: call it once at load; a Helman config edit is picked up on the next page load. The promise rejects if Helman's backend is not ready (e.g. right after an HA restart), so a consumer may retry.
- Static: `HelmanEntityDetail.entityIdsByArea(hass): Promise<ReadonlyMap<string, readonly string[]>>` — for each Home Assistant area id, one entity per device that serves the area, in tree order: the device's switch, else its cover, else the first of its other entities. A device that serves several areas is under each of them, and so is a parent of a device there. Read the states from `hass`. A one-shot read with the same rejection as `entityIds`; a changed area is picked up on the next page load too.
- Static: `HelmanEntityDetail.electricityTree(hass): Promise<ElectricityTree>` — the way from the supply to every device: the house meter, the house modes with their name, icon and colour (any CSS colour), the distribution boxes in chain order (a box is followed by the ones it feeds) and the device tree. The shape is in [`entity-detail/electricity-tree.ts`](entity-detail/electricity-tree.ts). A one-shot read with the same rejection as `entityIds`, for admin and non-admin users. Box and mode names are in the user's language.
    - It gives structure and entity ids only. Read the values from `hass.states`; a power sensor can report in W, kW or MW, so convert by its unit as [`shared/power-reading.ts`](shared/power-reading.ts) does. The house's raw reading × `housePower.sign` is its consumption.
    - `detailEntityId` is the entity to open that device's detail with. Devices may share a switch, which opens the first one's detail.
    - `boxId` of a device under another one is the box of its top-level device. `isBreaker` and `roomCircuit` are set on top-level devices only.
    - What a parent reads beyond its children is not listed among them. Read it from Helman's own sensor: `unmeasuredPowerEntityId` of a device, `houseUnmeasuredPowerEntityId` of the house, each `null` where there is none. The sensor is smoothed and can be unavailable, and Helman's own cards hide the row below 1 W. The id is the sensor's default one: after a rename in Home Assistant it points to nothing.
    - Without a house power sensor there is no device tree, so `devices` is empty.
- Instance: properties `hass` and `entityId`. Rendered into the consumer's tree, it opens that entity's device detail; when the dialog closes it fires a non-bubbling **`closed`** event and the consumer removes it.
- Instance: property `node`, one of `"solar"`, `"battery"`, `"grid"` and `"house"`, used instead of `entityId`: it opens that energy node's detail, with the same single `closed`. Moving to another node or device inside the open detail does not close it. When the config has no such node, or Helman's data fails to load, it fires `closed` at once, without a more-info.
- If the entity no longer maps to a device (config changed since the lookup), it fires `hass-more-info` for the entity (bubbling, composed) and then `closed`. The same happens when Helman's data fails to load. If a config refresh removes the device while its detail is open, the dialog goes away and `closed` fires.

All the lookups and the open path match entities through [`shared/data/device-entities.ts`](shared/data/device-entities.ts); nothing else derives that mapping.

## The house icon and the source pills

[`helman-house-status`](entity-detail/helman-house-status.ts) shows what supplies the house now, with the house detail's own icon and pills. It arrived together with the `node` property above, so one check covers both: `customElements.get("helman-house-status")`.

- Properties: `hass` and `variant`. Place one element per variant.
    - `variant="house"` (the default): the 40 px house icon as a button, in the colour of the source that gives the house the most now, with the simple card's halo in that colour. The halo reaches up to 26 px past the icon, so leave it room and don't clip it. There is no halo without a flow, and no house mode badge.
    - `variant="sources"`: the solar, battery and grid pills, as wide as the element's container and 30 px high. A pill shows its watts and its share of the house's supply; a narrow one leaves the share out.
- Both show exactly what the house detail shows for the same states: nothing flows while the house uses 50 W or less, or while the solar, battery or house reading is missing.
- Event: a tap fires **`helman-open-node`**, bubbling and composed, with `detail: { node: "house" | "solar" | "battery" | "grid" }`. The element opens nothing itself; hand the node to `helman-entity-detail`.
- Until Helman's data has loaded for the first time, the element is invisible at its own height. It loads again when a Helman config is saved, when `hass` brings a new connection, or when the element is put back into the page; if that fails, it keeps what it had.
- Hand it every new `hass`: it renders only when a state it shows changes.
