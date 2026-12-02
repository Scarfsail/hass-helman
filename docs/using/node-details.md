# Node details

Tap any icon on the flow card, or any device in the inspector or a report, and its **node detail** opens. Every node has the same layout, so once you know one you know them all:

1. **Headline**: the live value in large type, and what it means in words (*charging 3.1 kW · used between 10 and 100 %*).
2. **Coming from · now**: which sources feed it at this moment. For a device this is the house's current mix, marked as estimated.
3. **Controls**: what you can do here. Switch a device from its headline icon, and use the **control tile** of everything Helman controls (see [Switching by hand](#switching-by-hand)).
4. **Sections** that open on tap, each with a one-line summary so you rarely need to open them: **Schedule**, **Forecast**, **History & statistics**, **Technical details**.

<div class="shots" markdown>
![Battery](../assets/images/detail-battery.png){ .shot }
![House](../assets/images/detail-house.png){ .shot }
</div>

## Per node

| Node | Headline | Worth knowing |
| --- | --- | --- |
| **Solar** | Production now | Forecast section: the production chart, today's [forecast corrections](#forecast-corrections), the day's total, peak and end of production, and the next days. While snow lies on the panels, the [snow cover](#snow-on-the-panels) |
| **Battery** | State of charge | Time to full or empty *at the recent rate*. The plan-based estimate is in Forecast. The battery is controlled through the inverter: its control tile is the inverter's, with the inverter's mode picker and a link to the inverter |
| **Grid** | Import or export now | Per-phase bars when phase sensors exist; prices and planned import/export in Forecast |
| **House** | Consumption now | The largest subdevices as bars; the forecast with planned appliance runs drawn on it |
| **Inverter** | Power through the inverter, with its load against the rated power | Two gauges: what flows into it (solar, battery, grid charging the battery) and out of it (house, battery, grid). The control tile adds *Inverter reports* (✓ when the registers match the last command, ✗ when not) and its mode picker: one segmented bar for up to three modes, a dropdown for more. The full *Did the inverter do what the plan asked?* chain (Plan → Helman sent → Inverter reports) is in Technical details, above the register table; Technical details is shown to admins only |
| **Device** | Power now | A breadcrumb back to its parent, subdevices, the switch, its schedule and its learned usage |
| **EV charger** | Charging state | Connection, car SoC and limit, the charging mode in its control tile, and the charging ledger in History |

<div class="shots" markdown>
![Device with schedule](../assets/images/detail-device-schedule.png){ .shot }
![Inverter](../assets/images/detail-inverter.png){ .shot }
</div>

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

## Switching by hand

Tapping a device's switch tile switches it right away. That holds **until the next planned change**, then the schedule takes over again.

Everything Helman controls (the inverter, the battery through it, the EV charger and each scheduled device) has a **control tile** on its Overview:

- **Who decides**: Helman's schedule, you until a time, or why nothing is applied (execution off, automation off, not automated).
- **Planned now**: what the plan has it doing and who set it.
- The node's own control: the inverter's mode as a dropdown, the EV charging mode as a segmented bar (up to three choices show as a bar, more as a dropdown). A mode picked here is written at once and holds until Helman's next planned window. While a plan window sets the EV mode, the bar is locked and says until when.
- **Override…** opens the [schedule editor](schedule-editor.md) for just this device, to keep a manual state for a range you pick.
- **Return to plan** appears while your override is running and hands the rest of it back to the automation.

A device that drives several lanes, like one meter shared by two pumps, gets one control tile per lane, each titled with its lane's name. The **Schedule** section shows only the plan: the strip, the coming changes, the execution note and the automations.

## History & statistics

For a device, this section shows what it used over a period you pick, where that energy came from (solar, battery, grid) and what it cost, from the same data as the [device reports](device-reports.md). Money is an estimate from the prices Helman knows, not your bill.
