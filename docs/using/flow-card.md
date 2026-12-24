# Energy flow card

`custom:helman-card` is the main view: where power comes from and where it goes, right now.

<div class="shots" markdown>
![Energy flow card](../assets/images/flow-card.png){ .shot }
![On a phone](../assets/images/flow-card-phone.png){ .shot }
</div>

## Reading it

- **Top row: sources.** Solar, battery and grid as they *supply* power. A source that is not supplying is dimmed. The battery tile shows the SoC it may discharge to (➜) and, while discharging, when it gets there (🕓) and the time left (⏳) at the recent rate. From 24 h left it shows only the time left, and above 48 h no time at all. The solar tile shows today's production (⚡) and the forecast still to come today (✨).
- **Middle bar: distribution.** The total power flowing, with the inverter's current mode in the middle (*No charging* in the screenshots).
- **Second row: consumers.** House, battery and grid as they *take* power: the house consuming, the battery charging (with its target, the finish and the time to full, by the same 24 h and 48 h rules), the grid receiving export. The House icon shows the active [house mode](node-details.md#house-mode) as a badge in its corner: the mode's icon on a disc in the mode's colour. The badge disappears in Normal or when the select is unavailable. The percentages in this row and in the sources row are each box's share of the power its row carries. On these top three rows, a box's outline glows brighter the more power it carries, and an idle box has none.
- **The house tree.** Every device in the house, largest first. A row with ▸ has children, so tap it to open them. Each row's background is its power over the last few minutes, drawn as smooth bands, one per source, stacked by the house's supply mix at the time: the share of the house that solar, the battery and the grid fed. A band's top edge glows brighter the larger that source's share, so a brief trickle of grid stays faint. The oldest minutes fade out to the left. The history moves one step each time a new reading arrives and stays still in between. On an open card, the middle bar's history and every row's source mix follow Helman's own sensors, which [skip small changes](../reference/entities.md#when-they-update), so a small and short change can be missing there until you reload the card. While the battery charges, solar counts into the battery first.
- **👻 Untracked consumption.** The part of a meter's reading its children do not explain. In the house, it is everything not on a sub-meter.
- **Snow.** While snow takes part of the production, a *❄67%* badge on the sun shows the overall [snow cover](../concepts/forecasts.md#snow-on-the-panels). The solar detail shows it per string.
- **Badges.** A calendar icon marks a device Helman schedules. Group badges (🔋, ⏻😴…) show which [groups](../devices/groupings.md) a device belongs to. Mode icons show the [house modes](../devices/house-mode-devices.md) a device is off in, the active one filled in its colour. A device that did not follow the mode adds a warning: *still on*, *still off* or *unavailable*.

![House mode badges on the flow card](../assets/images/flow-card-house-modes.png){ .shot }

## Doing things

- **Tap an icon** (sun, battery, pylon, house, a device's icon) to open its [node detail](node-details.md).
- **Tap a row** to open or close its children.
- **More** shows the devices beyond the first few.
- **Group by** re-files the tree by one of your [groupings](../devices/groupings.md), for example by breaker box. Children assigned to a different group than their parent move to that group, and the parent's power drops accordingly, so the totals of a grouping add up.
- **Group by → Modes** lists the devices each [house mode](../devices/house-mode-devices.md) turns off, including those it takes from another mode, with the power they draw now. The current mode's icon is filled. The chip is there once a mode has a device.
    - A device is listed under every mode that turns it off, so the mode totals overlap and do not add up to the house.
    - A child stays under a parent the mode turns off, even when the child itself is not off in that mode. When the mode leaves the parent on, the child is listed on its own.
    - *Others* lists top-level devices no mode turns off, excluding any branches shown under a mode.

![Flow card grouped by Modes](../assets/images/flow-card-group-by-modes.png){ .shot }

### Areas

**Group by → Areas** shows what each Home Assistant area draws now. The chip is there once a device has an [area](../devices/areas.md).

![Flow card grouped by Areas](../assets/images/flow-card-group-by-areas.png){ .shot }

- **Devices keep their tree.** In an area, a device is listed under the parent that feeds it, so opening *Living room* and its sockets breaker shows the TV socket. The other groups keep the tree the same way, as far as the parent is listed there.
- **Every watt counts once**, so the totals add up to the house without *Untracked consumption*, as long as the meters agree: a parent whose children read more than it does shows 0 W. A child that counts elsewhere than its parent is taken out of the parent's power, also where it is listed under it. Its percentage is then its share of the whole group.
- **Shared between areas** holds devices that serve several areas, such as a breaker for two rooms, with the areas under the name.
- **A dashed row** is a device that serves the area but counts elsewhere. Its own power, without the devices under it, is not in the area's total. It has no percentage and says where it counts. **+ 121 W shared** under an area's name is the power of its shared devices.
- **No area** holds devices without an area, and parents whose remaining power has no known area. Give a device an area in Home Assistant or with **Add area** in the [device editor](../devices/areas.md#setting-it-up), and a parent's remaining power one with **Count the rest in** there.
- Tap a device in any of the groups to open its detail, with all its subdevices.

## Why the numbers add up

A device with children shows its **own meter**, which already includes the children. Helman does not sum children into the parent; it subtracts them to compute *untracked consumption*. A device without a meter of its own, for example one of four air conditioners behind a shared breaker meter, gets an **estimated** share of that meter, based on its learned power. It is marked as estimated wherever it appears. See [The Helman device](../concepts/devices.md#power-for-devices-without-a-meter).
