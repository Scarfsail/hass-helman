# Devices

The **Devices** tab describes everything in the house that uses electricity, as a tree of [Helman devices](../concepts/devices.md). The tree drives the flow card, the reports, the house forecast and, for schedulable devices, the automation.

![Device editor](../assets/images/cfg-consumers.png){ .shot }

## The tree follows your meters

Arrange devices the way your meters are wired:

```
House (house meter)
├── EV charger                 own meter, schedulable
├── Pool filtration            own meter, schedulable
├── Living room sockets        breaker meter, passive
│   ├── TV socket              own meter
│   └── TV backlight           no meter → estimated share
└── Air conditioning           breaker meter, passive
    ├── AC living room         no meter, schedulable (climate)
    └── AC bedroom             no meter, schedulable (climate)
```

- **A parent's reading includes its children.** Helman never sums children into the parent. Whatever the children do not explain becomes **👻 Untracked consumption** under it.
- **Only a passive device with a meter can hold children.** The children are the devices drawing from that meter.
- **Do not count twice.** Every meter in the tree must be a true sub-meter of the one above it and of the house total.

**Import from Energy dashboard** builds a first tree from the individual devices configured in Home Assistant's Energy dashboard.

### Export to the Energy dashboard

Once the tree is in Helman, the Energy dashboard's **individual devices** can follow it instead of being kept by hand. **Export to Energy dashboard** (next to the import) previews what would change and writes only when you press **Apply**:

- Energy's device list becomes exactly Helman's devices: the same set, the same nesting (`included_in_stat`), the same names the card shows, in tree order.
- A child without its own meter is exported through the share sensors Helman publishes for it (`sensor.helman_share_energy_…`, `sensor.helman_share_power_…`), nested under its parent's meter.
- It is an **overwrite**: an Energy row that is not a Helman device, an external statistic included, is removed. The preview lists every addition, removal, change, order change and skipped device.
- Only the device list is written. Grid, solar, battery, water, gas and costs are never touched.
- The export reads the **saved** config, so it is disabled with a "Save first" hint while the Devices draft has unsaved changes. If Energy or Helman changes after the preview, **Apply** is refused; preview again.

Turn on **Keep the Energy dashboard in sync** (`devices.energy_dashboard_sync`, off by default) to export after every successful save. Every save counts, including one from the device or optimizer dialog or a card control, and turning the setting on syncs at once. It writes only when Energy differs. An empty device tree clears Energy's device list. A failed sync never fails the save: the config is saved and the editor shows a warning. While a device's hardware profile does not fully resolve (its integration is down, so a meter is missing), the sync writes nothing and the save warns, so an outage cannot delete Energy rows; a manual export still works and its preview shows the removals. A gap in the inverter's profile does not hold the sync back, since it adds no Energy device rows.

Export and import round-trip: importing right after an export adds nothing, because Helman recognises its own share sensors (renamed ones too) and matches a hardware profile's meters to their device.

After a child is added, Energy may briefly flag its new share-energy sensor as having no statistics, until the first hour is compiled.

A device without a **name** is named after its power, energy or control entity. For an integration that doesn't name its entities after their device, Helman uses the entity's own name (your rename, else its original name), not the device name Home Assistant puts in front of it.

## Passive or schedulable

| | Passive | Schedulable |
| --- | --- | --- |
| Helman | Measures it | Measures, plans and switches it |
| In the house forecast | Part of the learned **baseline** | Taken out of the baseline, added back as **planned demand** |
| Optimizer target | No | Yes |

Make a device schedulable only when Helman may really decide when it runs. Its energy then leaves the baseline, and the forecast expects it only where the plan puts it. A device with children cannot be schedulable; make the children schedulable instead.

## Device kinds

| Kind | Control | Example |
| --- | --- | --- |
| **Generic** | A switch, light, fan or media player | Pool pump, heater, boiler relay |
| **Climate** | A `climate` entity and a mode | Air conditioner, pool heat pump |
| **EV charger** | Charge switch, use mode, eco gear, vehicles | Wallbox → [EV charger](ev-charger.md) |

How Helman estimates what an appliance draws: [Appliances](appliances.md).

## Shared meters

Several devices often hang on one meter: four air conditioners on one breaker, three lamps on a smart plug. A child **without its own meter**, only a switch, gets an estimate, based on how much the parent's power moves when the child is switched on and off. Helman publishes it as `sensor.helman_share_power_<id>`, with a cumulative `sensor.helman_share_energy_<id>`. Estimated values are marked ≈ everywhere.

Tell Helman what kind of circuit it is, on the parent under **More settings → Share of the meter → All devices on this circuit are in Helman**. Leave it **off** (the default) where anything else may be connected, such as a socket circuit: each child gets only its learned power, and the rest stays unmeasured. Turn it **on** where only the listed children draw power, such as a breaker with two garage doors or four air conditioners: everything the meter reads then goes to them, standby included. The row is there only when the parent has a power sensor. How the learning works: [The Helman device](../concepts/devices.md#power-for-devices-without-a-meter).

## Areas

A device serves its own Home Assistant area, those of the devices under it and any you add, so a breaker shows every room it feeds. The flow card then adds up what each area draws. See [Areas](areas.md).

## Distribution boxes

Which box a device's breaker sits in, what feeds the box and whether the breaker powers a room's lights or sockets. The flow card then adds up what each box draws. See [Distribution boxes and breakers](distribution-boxes.md).

## House modes

A house is not always used the same way: at night, when nobody is home, or during a vacation. **House modes** name those ways. The list is in **Energy nodes → House → House modes**, and you switch between them in the [House detail](../using/node-details.md#house-mode), with the House mode select or from an automation. A mode can also turn devices off: see [Switching devices by house mode](house-mode-devices.md). It can take over the devices of another mode, so that Away turns off everything Night does and more.

![House modes](../assets/images/cfg-house-modes.png){ .shot }

**Normal** is built in and always first. **Vacation** is there from the start, with its own consumption forecast on. It has no effect until a period uses it. **Add mode** adds your own.

| Setting | Default | Meaning |
| --- | --- | --- |
| Order | As added | Drag a mode by its handle. The House buttons, the select and the period form follow this order |
| Icon | House with a clock | Shown on the House buttons and on the House icon of the cards |
| Colour | The next unused one | Shown in the same places, on the mode's periods and in the forecast chart. Reordering keeps it |
| Name | | Renaming keeps the mode's periods, its history and its automation option |
| **Own consumption forecast** | Off | Off: the mode's hours count as Normal in learning and in the forecast. On: the mode learns only from its own time and has its own forecast |
| **Turned off in this mode** | None | The devices the mode turns off. They are on in every other mode. See [Switching devices by house mode](house-mode-devices.md) |
| **Time between devices** | 500 ms | One setting for all modes: the gap between two devices' commands when the mode changes |
| **Pause before a parent turns off** | 5 s | One setting for all modes: how long a device stays on after the devices behind it that the mode also turns off confirmed that they are off. See [what waits for what](house-mode-devices.md#what-happens-when-the-mode-changes) |
| **Pause after a parent turns on** | 20 s | One setting for all modes: how long the devices behind a device wait after it confirmed that it is on, so that they have time to start |

**When to turn the own forecast on.** Turn it on for time that is unlike your normal days and should not change them, such as a vacation or a week with guests. Leave it off for a mode used every day, such as *Night*: Normal must keep learning those hours, or it would forecast them as zero. Next to the switch is how many days the mode has learned. *Under 12 hours learned · uses Normal* means its periods still use the Normal forecast. More: [Forecasts → House modes](../concepts/forecasts.md#house-modes).

**Deleting a mode** also deletes its periods, past and planned, and what it learned. Helman first says how much that is. From then on those hours count as Normal, so a mode with its own forecast may change the normal one. If the house is in that mode, it returns to Normal. Devices added to it lose it, and the dialog says how many and which other modes [took devices from it](house-mode-devices.md#building-modes-on-each-other). Nothing is deleted until you save the settings; reloading the stored config drops the deletion. Removing a mode with periods in YAML is refused.

## Every device's own detail

Each device gets a [node detail](../using/node-details.md) with its power, schedule, forecast, usage and money. Every night Helman learns each device's typical day, its runs and its power while running. See [Data and learning](../learning/index.md#device-energy).
