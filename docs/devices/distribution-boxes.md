# Distribution boxes and breakers

A breaker sits in a distribution box in one room and powers devices in others. The air conditioning breaker is in the utility room, its indoor units are in the bedroom and the living room. Tell Helman which box each breaker is in and what feeds the box, and you see what each box draws now, which devices keep running in a power cut, and what goes dark when a breaker is off.

All of it is optional. Without distribution boxes, nothing changes on the cards.

## Boxes

Open **Helman Energy Config → Devices → Distribution boxes** and press **Add distribution box**.

![Distribution boxes in the Devices tab](../assets/images/cfg-distribution-boxes.png){ .shot }

| Setting | Default | Meaning |
| --- | --- | --- |
| **Name** | From the area | Only needed when the area does not say enough. Without one, the box is named after its area and what feeds it: *Utility room, backed up*. Without an area too, it shows its id |
| **Area** | No area | The room the box is in |
| **Fed by** | Not set | The **Backup line**, the **Grid line** or another box |

A box is listed directly under the box that feeds it, and indented. **Fed by** does not offer the box itself or one it feeds, because that would be a loop.

**Drag a device** to the box its breaker sits in. The last lane, *Not in a box*, holds the rest. Only top-level devices are listed: everything under a device is behind the same breaker, so it is in the same box. A bulb or a plug on a device marks a [room circuit](#breakers-and-room-circuits), a dashed one is not marked as a breaker. **Tap a device** to open its settings.

Removing a box leaves its devices in no box, and the boxes it fed without a feed.

### Backed up or grid only

A line is a wire, not a source of energy. While the inverter runs, both lines carry solar, battery and grid energy. The difference shows in a power cut: the **backup line** keeps working, the **grid line** does not.

Helman follows **Fed by** from box to box up to a line. A box that ends at the backup line is *backed up*, one that ends at the grid line is *grid only*. A box whose way does not reach a line gets no label.

## Breakers and room circuits

Open a top-level device and **More settings → Breaker and distribution box**.

![Breaker and distribution box of a device](../assets/images/cfg-device-breaker.png){ .shot }

| Setting | Default | Meaning |
| --- | --- | --- |
| **Distribution box** | No distribution box | The box the device's breaker sits in |
| **This is a breaker** | Off | On when the device's switch cuts the power to everything behind it. A car charger's switch only starts and stops charging, so it is not a breaker |
| **Room circuit** | None | Shown for a breaker: whether it powers the **Lights** or the **Sockets** of its [areas](areas.md), or both. Leave both off for a breaker with only its own devices behind it, such as the air conditioning |

A device under another one shows the box of its top-level device and has none of these settings of its own. When you move a breaker under another device, they are removed at the next save.

**Suggest breakers** in the *Distribution boxes* section saves most of the clicking. It reads each top-level device's name and the id of its switch. *Breaker* or *jistič* marks a breaker, and on those *light* or *světl* sets lights, and *socket*, *outlet* or *zásuvk* sets sockets. It skips every device where **This is a breaker** has been switched on or off by hand. The suggestions are unsaved changes, so check them before you save.

## A box's area and a breaker's areas

These are two different things:

- The **box's area** is where the breaker *is*.
- The **device's [areas](areas.md)** are where its power *goes*.

!!! warning "Do not assign a breaker to the room of its box"
    Helman counts the Home Assistant area of a breaker's entities as an area the breaker powers. A breaker assigned to the utility room only because its box is there would count as powering the utility room. In Home Assistant, assign it to the area it powers, or to none, and give its place through the box.

## Turning a grouping into boxes

If you sorted your devices by box with a [grouping](groupings.md), open it in **Groupings and phases** and press **Use as distribution boxes**. The button is there while you have no boxes. Every group becomes a box with the group's name, and every top-level device goes to the box of its own group. Then pick each box's **Area** and **Fed by**, which Helman does not guess.

The grouping stays as it is, because your automations and the badges on the card may use it. Remove it yourself when nothing needs it.

## In YAML

```yaml
devices:
  distribution_boxes:
    - id: utility_backup
      area: utility_room       # a Home Assistant area id
      fed_by: backup_line      # backup_line, grid_line or the id of another box
    - id: garage_backup
      name: Garage box
      area: garage
      fed_by: utility_backup
  consumers:
    - id: rear_lights
      consumption:
        energy_entity_id: sensor.rear_lights_energy
      distribution_box: utility_backup
      breaker: true
      room_circuit: [lights]   # lights, sockets or both
```

Only a box's `id` is required. The editor generates it, and it cannot be `backup_line` or `grid_line`.

## Where you see it

- **[Flow card](../using/flow-card.md#distribution-boxes)**: **Group by → Distribution boxes** shows what each box draws now.
- **Other cards** can read the whole way from the supply to each device. See [Embedding the device detail](https://github.com/scarfsail/hass-helman/blob/main/frontend/cards/README.md#embedding-the-device-detail).
