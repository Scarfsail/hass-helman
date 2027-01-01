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
- **Search** (the magnifier above the devices) finds a device by name in the whole tree, also inside closed rows and beyond the first few. It starts with the first letter and stays until you close it with ✕ or Esc, so you can open several results in a row. Closing brings back the list with the same rows open, and a grouping you switched during the search stays.
    - A name matches when it contains every word you type, in any order. Case and accents do not matter: *obyv svet* finds *Světlo obývák*. The matching part is highlighted.
    - When nothing matches, close spellings are tried: one wrong letter in a word of 4 to 7 letters, two in a longer one. Two swapped neighbouring letters count as one, so *kitchne* finds *Kitchen*.
    - A found device is shown under its parents. A row that matches by its own name keeps everything under it, any other row lists only the branches with a match. Power, percentages and order stay the same as without the search.
    - With **Group by** on, the search covers what that view lists, including the names of the groups. You can switch the grouping during a search. *Untracked consumption* is never found.

    ![Searching the devices for kitchen](../assets/images/flow-card-search.png){ .shot }

- **More** shows the devices beyond the first few.
- **Group by** re-files the tree by one of your [groupings](../devices/groupings.md), for example by what to turn off at night. Children assigned to a different group than their parent move to that group, and the parent's power drops accordingly, so the totals of a grouping add up.
- **Group by → Modes** lists the devices each [house mode](../devices/house-mode-devices.md) turns off, including those it takes from another mode, with the power they draw now. The current mode's icon is filled. The chip is there once a mode has a device.
    - A device is listed under every mode that turns it off, so the mode totals overlap and do not add up to the house.
    - A child stays under a parent the mode turns off, even when the child itself is not off in that mode. When the mode leaves the parent on, the child is listed on its own.
    - *Others* lists top-level devices no mode turns off, excluding any branches shown under a mode.

![Flow card grouped by Modes](../assets/images/flow-card-group-by-modes.png){ .shot }

### Areas

**Group by → Areas** shows what each Home Assistant area draws now. The chip is there once a device has an [area](../devices/areas.md).

![Flow card grouped by Areas](../assets/images/flow-card-group-by-areas.png){ .shot }

- **Devices keep their tree.** Each group lists its devices under the parents that feed them, so opening *Living room* and its sockets breaker shows the TV.
- **A row shows what it adds to the group it is in**, in its power, its history and its percentage. A breaker for two rooms shows in each room only what its devices there draw. When a device draws more than the row shows, its whole power is under it: *of 210 W*.
- **Every watt counts once.** Devices, groups and areas count by the meters: the rows of a group add up to the group, and all the groups to the house without its *Untracked consumption*. When the devices under a parent read more than the parent does, their sum is used.
- **The *Untracked consumption* row under a parent is the exception**: it shows Helman's own value, the same as in the other groupings. The sum of the rows under a parent can therefore differ from the parent by a watt, because Helman rounds to whole watts, and by more for some time after a change, because Helman smooths the value and does not publish every small change (see [When they update](../reference/entities.md#when-they-update)).
- **Shared between areas** holds what cannot be placed in one room: a device that serves several areas, such as an air conditioner for two rooms, and what a breaker for several rooms reads beyond the devices under it. In each of those areas a device like that adds 0 W of its own.
- **A dashed row** is a device that serves two or more areas. The other ones are under its name: *Also in Bedroom*, or *Also in 6 other areas* when there are more than two.
- **No area** holds devices without an area, under their parents. A parent's remaining power is here too when the only area it serves is known from the devices under it and one of them has no area and nothing under it. Give a device an area in Home Assistant or with **Add area** in the [device editor](../devices/areas.md#setting-it-up), and a parent's remaining power one with **Count the rest in** there.
- Tap a device in any of the groups to open its detail, with all its subdevices.

### Distribution boxes

**Group by → Distribution boxes** shows what each [distribution box](../devices/distribution-boxes.md) draws now. The chip is there once you have a box.

![Flow card grouped by Distribution boxes](../assets/images/flow-card-group-by-boxes.png){ .shot .shot--narrow }

- **Each top-level device is in one box, with everything under it**, so every watt counts once. A device without a power sensor of its own counts with what the devices under it read.
- **The boxes follow the wiring**, not their power: a box is followed by the ones it feeds. The devices inside a box are sorted by power as usual.
- **No distribution box** is last and holds the devices in none.

## Why the numbers add up

A device with children shows its **own meter**, which already includes the children. Only when [grouped by areas](#areas) does it show the part that belongs to the group, with its own meter beside it. Helman does not sum children into the parent; it subtracts them to compute *untracked consumption*. A device without a meter of its own, for example one of four air conditioners behind a shared breaker meter, gets an **estimated** share of that meter, based on its learned power. It is marked as estimated wherever it appears. See [The Helman device](../concepts/devices.md#power-for-devices-without-a-meter).
