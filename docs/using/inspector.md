# Inspector

`custom:helman-solar-inspector-card` shows one day at a time on a shared time axis. For a past day it shows what happened. For today and the days ahead it shows what is planned. Give it a full-width view.

![Inspector, a past day](../assets/images/inspector-past-day.png){ .shot }

## Reading it, top to bottom

- **Day pills.** One pill per day. Each shows the day's solar (kWh) and the battery's lowest and highest SoC. Pick one to see that day. The calendar opens any date.
- **Energy chart.** Above zero: solar. Below zero: where energy went, meaning the house, battery charging and export. Solid areas are measured, dashed lines are what was forecast for them, and hatched areas are the forecast for slots still ahead. The blue line is *now*.
- **Grey dots.** Measured production of a past day that was kept out of training. Hover a dot for why: *snow on the panels* marks a slot inside a [snow episode](../learning/index.md#snow-cover).
- **Battery.** The state of charge per slot: green charging, red discharging, grey idle.
- **Prices.** Import (dark) and export (light) price per slot.
- **Money.** What each slot cost or earned.
- **Scheduled actions.** The lanes of the [schedule](../concepts/schedule.md), with the **Execute actions** switch. Tap a lane to [edit it](schedule-editor.md).
- **Daily totals.** Solar, house, grid and battery energy and the money for the day: measured first, forecast beside it, striped. The **Forecast corrections** tile beside Solar production shows what each layer of the solar correction did to the day's forecast: [Raw › Slots › Snow › Live](node-details.md#forecast-corrections). It carries the same asterisk as the solar forecast when that has gaps. Click it to draw the forecast before each correction as dashed lines on the chart: grey for raw, violet after the slot profile, light blue after snow (only on a day with snow). Click again to hide them; the outlined tile shows they are on. The same click shows the correction-impact strip under the chart and the per-slot factors in the slot detail.
- **Slot detail.** Tap a slot, or select several, for every value of the selection and the same Forecast corrections cells for it. While the correction lines are on, it adds the slot's correction factor and the training days behind it.
- **D and M.** The span totals end with the Forecast corrections summed over the month or year in view. They have no lines to draw. Each column counts only the hours Helman recorded every layer for, so a column from before that is left out of the sum, and so are the earlier hours of the column the recording started in. An asterisk on the tile says how many columns are short.

![Inspector, tomorrow](../assets/images/inspector-tomorrow.png){ .shot }

## Controls

- **15 / 30 / 60** set the slot width of the chart. **D** shows a month of days and **M** a year of months.
- **☀** crops the chart to the hours with sun. For today, the chart starts an hour before now (never before sunrise), keeps that width and moves on with the clock every hour, so it shows what is still ahead. After sunset it runs on into the night and tomorrow's morning. At midnight it moves to the new day.
- **Drag** the chart sideways to move through time, past midnight into the neighbouring day. A drag stops today's view from following now; press today's pill to bring it back. A dragged view keeps its place when you switch 15 / 30 / 60, or go to D or M and back to the same day.
- **⟳** reloads.

## What it is good for

- **Checking the solar correction.** Open the correction lines and compare the raw forecast, each correction and the actual production. A correction that works brings the corrected forecast onto the measured area; the Forecast corrections tile says which layer moved it. On a past day the corrected forecast is the one Helman planned on then, as its [forecast sensors](../reference/entities.md#forecasts) recorded it each slot. Slots from before these were recorded use the raw forecast with today's slot profile for the profiled and snow-aware steps; the corrected forecast is still the recorded one wherever it was.
- **Checking the plan.** Look at tomorrow: does the battery reach full? Does it fall to the reserve before the cheap night tariff? Are the appliances where you expect them?
- **Understanding a bill.** Pick a past day and read the money row and totals.

!!! info "Older days"
    Recorder keeps detailed history for a limited time. For days older than that, the inspector falls back to hourly statistics and says so. The archived forecast for those days cannot be recovered.

Card options, including hiding rows or limiting the chart to some series: [Card options](../reference/cards.md#inspector).
