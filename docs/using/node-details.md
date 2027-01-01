# Node details

Tap any icon on the flow card, or any device in the inspector or a report, and its **node detail** opens. Every node has the same layout, so once you know one you know them all:

1. **Headline**: the live value in large type, and what it means in words (*charging 3.1 kW · used between 10 and 100 %*).
2. **Coming from · now**: which sources feed it at this moment. For a device this is the house's current mix, marked as estimated.
3. **Controls**: what you can do here. Switch a device from its headline tile and pick a mode from the tiles under it (see [Switching by hand](#switching-by-hand)). The ↗ button in the dialog header opens the device's own entity in Home Assistant: its thermostat for a device that has one, where you set the temperature.
4. **Sections** that open on tap, each with a one-line summary so you rarely need to open them: **Schedule**, **Forecast**, **History & statistics**, **Technical details**.

<div class="shots" markdown>
![Battery](../assets/images/detail-battery.png){ .shot }
![House](../assets/images/detail-house.png){ .shot }
</div>

## Per node

| Node | Headline | Worth knowing |
| --- | --- | --- |
| **Solar** | Production now | Forecast section: the production chart, today's [forecast corrections](#forecast-corrections), the day's total, peak and end of production, and the next days. While snow lies on the panels, the [snow cover](#snow-on-the-panels) |
| **Battery** | State of charge | Time to full or empty *at the recent rate*, with the weekday of the finish from 24 h left and no time above 48 h. The plan-based estimate is in Forecast. The battery is controlled through the inverter: it shows the inverter's mode tiles and a link to the inverter |
| **Grid** | Import or export now | Per-phase bars when phase sensors exist; prices and planned import/export in Forecast |
| **House** | Consumption now | The largest subdevices as bars; the forecast with planned appliance runs drawn on it; the [house mode](#house-mode) |
| **Inverter** | Power through the inverter, with its load against the rated power | Two gauges: what flows into it (solar, battery, grid charging the battery) and out of it (house, battery, grid). Its mode tiles sit under the headline, and *Inverter reports* (✓ when the registers match the last command, ✗ when not) closes the Overview. The full *Did the inverter do what the plan asked?* chain (Plan → Helman sent → Inverter reports) is in Technical details, above the register table; Technical details is shown to admins only |
| **Device** | Power now | A breadcrumb back to its parent, the [areas](../devices/areas.md) it serves, subdevices with their areas, the switch tile (and a climate device's modes), its schedule and its learned usage |
| **EV charger** | Charging state | Connection, car SoC and limit, the use mode (and eco gear in ECO) as tiles under the headline, the [areas](../devices/areas.md) it serves, and the charging ledger in History |

<div class="shots" markdown>
![Device with schedule](../assets/images/detail-device-schedule.png){ .shot }
![Inverter](../assets/images/detail-inverter.png){ .shot }
![Device with its areas](../assets/images/detail-device-areas.png){ .shot }
</div>

In the **Subdevices** list of the house and of a device, *Not measured* is Helman's own untracked value, the same as on the flow card, so the rows can add up to a little more or less than the headline, mostly for some time after a change (see [When they update](../reference/entities.md#when-they-update)).

## Forecast corrections

Helman corrects your provider's solar forecast in three layers, each scaling the one before it: the learned **slot profile**, **snow** on the panels and the **live day ratio** (see [Solar forecast](../concepts/forecasts.md#solar-your-providers-forecast-corrected-for-your-roof)). The solar detail's Forecast section shows what each layer did to today's forecast, as rows between the production chart and the summary rows. The [inspector](inspector.md) shows the same rows for any day, slot selection or period. Use them to see which layer moves your forecast, and by how much, when you tune the [correction settings](../learning/index.md#solar-forecast-correction).

Each row has two columns: **correction**, the change in energy followed by the same change in % in smaller type, and **forecast**, the forecast after it as a striped chip.

- **Raw forecast** leads, collapsed. Its forecast is your provider's before any correction, and its correction is all three layers together: the corrected forecast minus the raw one, and its % of raw. *Raw forecast −9.4 kWh −53 %, 17.9 kWh* means the layers took 9.4 kWh, 53 %, off a raw forecast of 17.9 kWh.
- **Click the raw forecast** to open a row per layer, **Slots**, **Snow** and **Live**, slightly indented, each in its layer's colour. A row's correction is what that layer changed the layer before it, and its forecast is the forecast after it, so the forecast column reads down the chain: *17.9 › 17.2 › 9.6 › 8.4 kWh*. Click again to close them. The solar detail starts closed every time you open it.
- **Corrected forecast** closes the rows in the solar detail: the forecast Helman plans with, which is Live's forecast. In the inspector the **Production** row below the corrections does that job.
- **The sign** says the direction: **−** the layer cut the forecast, **+** it raised it.
- **&lt;1 %** is a change too small for a whole %, and a raise from a layer that was 0 has no %.
- **±0** is a layer whose change rounds to nothing in the energy shown, for example Snow on a day without snow, or Live before the first measured slot of the day.
- **– and *not stored*** mark a day none of whose slots had every layer recorded, such as a day from before Helman recorded them: only the raw forecast and the final one were kept then, so the raw row has no correction and the layer rows say *not stored*. A day only partly recorded, such as the day you upgrade, shows the figures of the slots that were recorded and of those still ahead of the clock, with an asterisk on the raw forecast; the other slots are left out.

Each % is against the layer before it, not against raw, so the layers multiply: raw × (1 − 4 %) × (1 − 44 %) × (1 − 12 %) is the forecast Helman plans with. Each row is rounded on its own, so the layers' changes can differ from the raw row's total in the last digit. On a day only partly recorded the rows leave out the slots without recorded layers, which the Production row still counts, so the two differ there. For today, elapsed slots count as their layers were recorded, and the rest of today as forecast now.

## Snow on the panels

With [snow cover](../concepts/forecasts.md#snow-on-the-panels) on (a weather entity set in the solar forecast inputs), the solar detail shows what snow does to the panels and to the forecast, and lets you correct it.

![Solar detail during snow](../assets/images/detail-solar-snow.png){ .shot }

- **Strings now.** Each string's row adds *❄ 30 % covered* and a thin bar: the share of that string's production snow takes away. When the cover is not per string (one string, or strings facing different ways), one **Overall** row shows the solar power now and the whole array's cover instead.
- **Chip.** *❄ Snow on panels · 67 % · since 19 Oct*: the overall cover and when the snow episode started.
- **Below the chip.** Where the snow came from (snowfall in the weather forecast, set by hand, or found in the weather history when snow cover was first switched on) and when the panels are expected to be clear: the first slot in which the model predicts the overall cover below 10 %, forecast snowfall and clearing included. Past the end of the forecast it says the panels are not expected to clear within it.
- **Panels are clear** ends the snow episode, exactly like the automatic clear. Without snow, a quiet **❄ Snow on panels** is all that shows: press it when snow covers the panels and the weather missed it. It covers every string fully, and the measured production then takes over in daylight. Both press the same [buttons](../reference/entities.md#snow-cover) an automation can.

While snow covers the current slot or a later one, the **Forecast** section shows what snow takes away:

- **Without snow**, a faint dashed line in the production chart from now on: the same forecast with only the snow cut removed, so the gap between the two lines is what snow takes.
- **Next days.** Each day's bar gets a hatched remainder for the energy snow takes from it. The kWh figure stays the snow-aware forecast the plan uses.
- *❄ Snow takes about 21 kWh over the next 2 days*: the sum of the hatched parts, counted from tomorrow to the last day snow takes energy from.

## House mode

Tell Helman when the house is used differently, for example empty during a vacation, so it can plan for that time and not learn it as normal. Why and how: [Forecasts → House modes](../concepts/forecasts.md#house-modes).

Below the House power reading is a button for each mode, with the mode's icon, in the order of the settings. The active one is lit in the mode's colour. When you leave, tap **Vacation**. Tap **Normal** when you return, even if you had planned to stay away longer. These buttons and the [House mode select](../reference/entities.md#control) save the exact switch time. The lit button follows the select. If the entity is unavailable, you can still edit periods below.

When modes turn [devices](../devices/house-mode-devices.md) off, the buttons are followed by:

- **Progress** while a change runs: *Turning off 3 of 6…*, then *Turning on…*. Off and On commands may overlap: the line shows *Turning off* until all Off commands are done. When the count stands still for a while, a device may be [waiting for its parent or its children](../devices/house-mode-devices.md#what-happens-when-the-mode-changes).
- **A warning box** when devices did not follow: *2 of 6 devices are not off yet*, with each one and why (*still on*, *unavailable*). **Try again** sends the command again to the devices that failed. An unavailable device is switched by itself when it returns.
- **House modes control devices**: turn it off to change modes without switching devices. Turning it on gives every assigned device the current mode's state.

Switching ends the current period permanently. Normal leaves a gap. A new mode stays open until you switch again unless another booking already exists. In that case the new period ends at that booking’s start, even if you later move the booking. Choosing the current mode again leaves its end unchanged.

The **House mode** section of the house detail sits between Schedule and Forecast. Its summary says which mode runs and until when, else the next period, else *Normal*. Open it for the periods, newest first: everything running or planned and the 10 latest past ones. **Show all** adds the older ones.

- **Add period** asks for the mode, the start and the end. Both can be in the past or in the future, on quarter hours, in Home Assistant's time zone.
- **End not known yet** leaves the period open until you switch or enter an end. If you check it by mistake, uncheck it before saving to restore the previous end.
- **Tap a period** to change or delete it. Untouched times keep their exact precision. Changing just the date suggests the nearest quarter hour, possibly midnight the following day. Check both fields before saving. **Save** is disabled while a required date is blank.
- **Periods cannot overlap.** Saving one that does names the period in the way. One period may start exactly where another ends.

In the **Forecast** section the chart shades the hours of a mode with its own consumption forecast in the mode's colour and names it. Other modes count as Normal there.

Any Home Assistant user can edit periods. The list of modes, their icons and colours are part of the configuration: see [House modes](../devices/index.md#house-modes).

## Switching by hand

The Overview acts **now**; the **Schedule** section plans **later**.

At the top, under the headline:

- **The headline tile** switches the device right away: a switch turns on or off, a climate device toggles between off and the last heat or cool mode it was seen in since the page loaded, a cover opens, closes or stops while it moves. When the state doesn't tell what a tap should do (a climate device with no known mode to turn on in or no off mode, a cover in an unknown position), the tap opens the entity in Home Assistant instead. Hold it to open the entity in Home Assistant. A device with both a switch and a cover shows a second tile for the cover.
- **Mode tiles** pick a mode at once: the inverter's modes, the EV charger's use mode (and its eco gear while in ECO), a climate device's heat and cool. A pick while the device is off turns it on too. When the charger's use mode is one Helman doesn't schedule, no tile is lit and a line under the tiles names it. The tiles wrap onto a second row when they don't fit.
- While Helman executes the schedule, a line under the tiles says how long a tap holds: *A tap acts now and holds until the next planned change at 14:00.* Then the plan takes over again.
- While a planned run is in progress for the device, whoever set it, the controls it sets are disabled and the line says *Set by the plan until 14:00. To change it, use the Schedule section below.* Helman applies the run again every 15 minutes, so a tap would not hold. For the EV charger that is the charge tile always, and the use mode and eco gear tiles when the window sets them. Change the run in the Schedule section: **Return to plan** or **×** for yours, or **+ Schedule…** to set your own. The inverter's mode tiles are never locked: a pick holds until the next planned mode.

The **Schedule** section's summary says what runs now and next (*Now: Charging, you · Next: Idle at 22:00*). Open it for the plan:

- The strip and the coming changes. A run you added carries a **You** badge and a **×** that removes it from the plan.
- While your run is in progress, a row says until when, with **Return to plan**, which hands the rest of it back to the automation.
- **+ Schedule…** opens the [schedule editor](schedule-editor.md) for just this device, to keep a manual state for a range you pick.

A device that drives several lanes, like one meter shared by two pumps, gets one block per lane in the Schedule section, each titled with its lane's name.

## History & statistics

For a device, this section shows what it used over a period you pick, where that energy came from (solar, battery, grid) and what it cost, from the same data as the [device reports](device-reports.md). Money is an estimate from the prices Helman knows, not your bill.
