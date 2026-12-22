# Inspector

`custom:helman-solar-inspector-card` shows one day at a time on a shared time axis. For a past day it shows what happened. For today and the days ahead it shows what is planned. Give it a full-width view.

![Inspector, a past day](../assets/images/inspector-past-day.png){ .shot }

## Reading it, top to bottom

- **Day pills.** One pill per day. Each shows the day's solar (kWh) and the battery's lowest and highest SoC. Pick one to see that day at the same hours. The calendar opens any date.
- **Window control.** Beside the days, on a phone below them: how many hours are on screen and how fine the slots are, such as **12 h | 30 min**. Press it to [change them](#controls). Next to it stands **Following** while the chart moves with the clock, or **Back to now** when it does not.
- **House mode.** A lane above the chart, on the days a [house mode](node-details.md#house-mode) with its **Own consumption forecast** touches, because such a mode changes the house forecast below it. A bar covers the hours of the mode and says which one it is and until when. One too narrow for that shows only the mode's icon or colour, and its tooltip has the full text. Tap a bar to open the periods in the house detail and change them. Modes without their own forecast are not shown. The times are the quarter hours the forecast is made for, while the house detail keeps the exact ones. A past day shows the periods as they are marked now. Marking one afterwards does not rewrite the forecast recorded for that day.
- **Energy chart.** Above zero: solar. Below zero: where energy went, meaning the house, battery charging and export. Each source is a flat band, one step per slot, so its height is the slot's average power. A bright edge runs along each band, stronger the bigger the source's share of that slot's supply (above zero) or demand (below zero), so a small top-up stays faint and a source that covers the slot draws a full line. Hatched bands with a dashed edge are the forecast for slots still ahead. Dashed lines over measured slots are what was forecast for them. The blue line is *now*.
- **Grey dots.** Measured production of a past day that was kept out of training. Hover a dot for why: *snow on the panels* marks a slot inside a [snow episode](../learning/index.md#snow-cover).
- **Battery.** The state of charge per slot: green charging, red discharging, grey idle.
- **Prices.** Import (dark) and export (light) price per slot. When both rates are on the same side of zero, the nearer one runs from zero and the further one stacks on it, so the part furthest from zero is the spread between them.
- **Money.** What each slot cost or earned. In the Battery, Prices and Money rows each column has a bright edge at its end away from zero. Columns for slots still ahead are fainter, with a dashed edge.
- **Scheduled actions.** The lanes of the [schedule](../concepts/schedule.md), with the **Execute actions** switch. Tap a lane to [edit it](schedule-editor.md).
- **Daily totals.** The whole selected day, named in the heading, also when the chart shows other hours. Three groups side by side, stacked on a phone: **Solar** (production), **Grid** (energy, import cost, export gain, net cost) and **Home** (house, battery and, on a past day in the house diagnostics, the forecast error). Each row has the measured value in the **actual** column and the forecast, striped, in the **forecast** column, so the figures line up down a column. A row with nothing to show for the day, such as the money rows without prices, is left out. Click a row to hide or show its series on the chart. The Solar group starts with the [forecast corrections](node-details.md#forecast-corrections) under the column titles **correction** and **forecast**: the **Raw forecast** row with the total correction, opening into **Slots**, **Snow** and **Live**, each with its change and the forecast after it. Under an **actual · forecast** sub-head follows **Production**, whose forecast is Live's. The raw row carries the same asterisk as the solar forecast when that has gaps, and also when only some of the day's slots had their layers recorded (the day you upgrade): the rows then sum the recorded slots and the ones still ahead, and leave the rest out. Click the raw row to open the layer rows and draw the forecast before each correction as dashed lines on the chart: grey for raw, violet after the slot profile, light blue after snow (only on a day with snow). The same click shows the correction-impact strip under the chart and the per-slot factors in the slot detail. Click it again to close them all.
- **Slot detail.** Tap a slot, or select several, for every value of the selection and the same forecast corrections rows for it, summed over the selected slots that had their layers recorded (and those still ahead): marked with an asterisk when the selection includes slots without them, and *not stored* when none of its slots had them. While the correction lines are on, it adds the slot's correction factor and the training days behind it.
- **Month and Year.** The chart draws one step per day or month in the same style: energy bands with share-weighted edges, the battery's SoC range (the darker part is the lowest SoC, the bright edge the highest) and the money row. The span totals use the same groups with the actual column only, and the forecast corrections leading Solar summed over the month or year in view, above Production under an **actual** sub-head. Opening them draws no lines there. Each column counts only the hours Helman recorded every layer for, so a column from before that is left out of the sum, and so are the earlier hours of the column the recording started in. An asterisk on the raw forecast says how many columns are short.

![Inspector, tomorrow](../assets/images/inspector-tomorrow.png){ .shot }

![A vacation that starts tomorrow at 11:00](../assets/images/inspector-house-mode.png){ .shot }

## Controls

The inspector always opens on 12 hours that start an hour before the current one, and follows the clock: the chart moves on every hour, into tomorrow's morning late in the day, and to the new day at midnight. The window control changes that.

| In the picker | What it does |
| --- | --- |
| **Time on screen** | **−** and **+** change the length by an hour, from 3 to 24. **12 h** and **24 h** set it at once. **24 h** shows the selected day from midnight to midnight, or 24 hours from the current start while following |
| **☀ Sun** | Fits the hours with sun, for each day its own. Not available on a day without any, or with the solar series hidden |
| **Starts at** | The hour the window starts, with shortcuts for midnight (**00**), 6 in the morning (**06**) and noon (**12**). The length stays, except that sun hours shorter than 3 hours become 3. `23:00 (−1d)` means it starts the day before |
| **Detail, minutes** | The slot width of the chart: 15, 30 or 60 |
| **Follow now** | Starts and stops the following |
| **Show a whole** | **Month** shows a month of days and **Year** a year of months. **12 h**, **24 h**, **Sun**, **Back to now** or a double press on a day brings the day view back |

- **Another day keeps the length and the hours**, so you can compare the same afternoon across days. Only with **Sun** does each day get its own hours. Near the last forecast day the window moves earlier to fit.
- **Following stops** when you drag the chart, pick a start, choose **Sun** or switch **Follow now** off. Today then shows the same hours as the other days, until you press **Back to now**. Choosing **24 h** while not following has the same effect on today. If you only looked at another day, choosing today follows again.
- **Drag** the chart sideways to move through time, past midnight into the neighbouring day. The day that covers most of the window becomes the selected one. The length stays.
- **The calendar button** opens the years, months and days to pick from. **The round arrow** reloads.

## What it is good for

- **Checking the solar correction.** Open the forecast corrections by their raw row and compare the raw forecast, each correction and the actual production on the chart. A correction that works brings the corrected forecast onto the measured area; the layer rows say which layer moved it. On a past day the corrected forecast is the one Helman planned on then, as its [forecast sensors](../reference/entities.md#forecasts) recorded it each slot. Slots from before these were recorded use the raw forecast with today's slot profile for the profiled and snow-aware steps; the corrected forecast is still the recorded one wherever it was.
- **Checking the plan.** Look at tomorrow: does the battery reach full? Does it fall to the reserve before the cheap night tariff? Are the appliances where you expect them?
- **Understanding a bill.** Pick a past day and read the money row and totals.

!!! info "Older days"
    Recorder keeps detailed history for a limited time. For days older than that, the inspector falls back to hourly statistics and says so. The archived forecast for those days cannot be recovered.

Card options, including hiding rows or limiting the chart to some series: [Card options](../reference/cards.md#inspector).
