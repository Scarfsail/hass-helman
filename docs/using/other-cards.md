# Other cards

## Simple card

`custom:helman-simple-card` shows solar, grid, house and battery as a small diagram with the flows between them and the inverter's mode. The House icon shows the active [house mode](node-details.md#house-mode) as a badge, the mode's icon on a disc in the mode's colour, when the select is available and outside Normal. It needs no configuration and fits a wall tablet or a phone.

![Simple card](../assets/images/simple-card.png){ .shot .shot--narrow }

While the battery charges, solar charges the battery first, then covers the house, and the grid supplies the rest, which is what a hybrid inverter does: its panels charge the battery before anything reaches the house.

## Device card

`custom:helman-device-card` is a tile for one device or one energy node, with fields you choose, for example connection, mode, power and today's energy for an EV charger. Target House to see the same mode badge as on the Simple card. It can hide fields while the device is idle. Tapping it opens the [node detail](node-details.md).

![Device card](../assets/images/device-card.png){ .shot .shot--narrow }

```yaml
type: custom:helman-device-card
device: sensor.ev_charger_energy_total   # the device's energy entity
fields: [connection, mode, power, energy_today]
hide_when_idle: [power, energy_today]
```

All options: [Card options](../reference/cards.md).
