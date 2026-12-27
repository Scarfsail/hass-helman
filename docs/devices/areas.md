# Areas

A breaker or a power strip often feeds several rooms, but in Home Assistant a device has one area only. Helman works out every area a device serves, so you can see what each room draws now, and which rooms go dark before you switch a breaker off.

## Where a device's areas come from

A device serves, in this order and each area once:

1. **Its own area in Home Assistant**: the area of each of its entities (meter, power, switch), or of the Home Assistant device the entity belongs to when the entity has none of its own.
2. **Areas you add** to it in Helman.
3. **The areas of the devices under it**, at every level.

Assign areas in Home Assistant first. Often that is all: a breaker gets its areas from the devices you nested under it. Add areas in Helman only for what the tree cannot know, such as a breaker for the bedroom sockets with no metered device behind them.

An area you add stays until you remove it, also when it is an area a device under this one has already. Add it to keep a breaker in a room even when that device moves elsewhere.

A device's areas are where its power goes, not where its breaker is. Do not assign a breaker to the utility room only because the distribution box is there: Helman would count it as powering that room. Give the breaker's place through its [distribution box](distribution-boxes.md#a-boxs-area-and-a-breakers-areas), which has an area of its own.

A change of an area in Home Assistant shows on the cards after a page refresh. An area you delete there disappears from the device too.

## Where its consumption counts

What a device itself consumes counts in one place only. For a device with others under it, that is the **rest**: what its meter reads beyond them. The devices under it count on their own.

| The device | Its consumption counts in |
| --- | --- |
| Has an area picked in **Count the rest in** | That area, as long as the device still serves it. Otherwise the rows below apply |
| Serves two or more areas | **Shared between areas** |
| Serves one area, its own or added by you | That area |
| Serves one area, known only from the devices under it | That area. But **No area** when one of those devices, at any level, has no area and nothing under it |
| Serves no area | **No area** |

A power strip without an area of its own does not send the rest to **No area** when the devices plugged into it have one.

Helman never splits shared consumption between the areas, because any split would be a guess. If you know where the rest is used, pick the area.

A breaker that also feeds a room with none of your configured devices counts that room's consumption in the wrong area, because Helman cannot know about it. Add the room to the breaker, and the rest is shared between both.

## Setting it up

Open the device in the editor, or press **Settings** in its [detail](../using/node-details.md), then **More settings → Areas**.

![Areas of a device in the editor](../assets/images/cfg-device-areas.png){ .shot }

| Setting | Default | Meaning |
| --- | --- | --- |
| **From Home Assistant** | | The areas read from Home Assistant, each with the devices under this one that serve it. They are locked here: change them in Home Assistant, or on the device under this one if you added them there. They come from the saved configuration, so a device you have just added shows its area after saving |
| **Added by you** | None | Areas you add with **Add area** and remove with **✕**. The list offers also the areas the device already serves, with where they come from: *Living room · already from TV*, or *already in Home Assistant* for its own. An area added here stays, even when no device under this one is in it any more |
| **Count the rest in** | Automatic | Shown for a device with others under it, or with an area already picked. *Automatic* follows the table above. Or pick one of the areas the device serves |

In YAML these are `extra_areas`, a list of area ids, and `rest_area`, an area id.

## Where you see it

- **[Flow card](../using/flow-card.md#areas)**: **Group by → Areas** shows what each area draws now, with its devices under the breakers that feed them and how much each adds there.
- **[Node detail](../using/node-details.md)**: a device lists the areas it serves, and the area of each of its subdevices.
