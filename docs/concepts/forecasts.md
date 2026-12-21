# Forecasts

A plan is only as good as what it plans against. Helman builds four forecasts for the next 48 hours, all in 15-minute slots, and rebuilds them every 15 minutes.

## Solar: your provider's forecast, corrected for your roof

Solar forecast services are wrong in ways that repeat. A tree shades the array at 8:30 every morning. A provider is optimistic in haze. A slightly misjudged azimuth makes the afternoon read high. Helman learns those errors and removes them.

**How.** Every night Helman compares, for each 15-minute time of day, the forecast published for that slot with what the array produced, over up to the last 90 days (at least 10 usable ones). The result is a correction factor per time of day (the 09:15 slot may be ×0.6, the 13:30 slot ×1.05), applied to every future forecast.

**What it ignores.** A slot is no evidence when the battery was full and nothing was exported: the inverter was throttling the array, so production reads low even though the forecast was right. Once you turn curtailment detection on, such *curtailed* slots are thrown out before training, together with meter glitches. Night slots and slots with too few usable days are not corrected at all.

**Today, live.** The nightly correction treats every day alike. The **live day ratio** adds today's own evidence: as the sun comes up, Helman compares today's production with the corrected forecast for the same slots and scales the rest of today by that ratio. A day running at half its forecast plans its afternoon at about half. The ratio is trusted more as the day goes on, fully once half of today's forecast energy should have arrived, and it stays between 0.3 and 2. The [forecast corrections](../using/node-details.md#forecast-corrections) show what the slot profile, snow and the live day ratio each changed.

<div class="shots" markdown>
![Solar forecast in the solar detail](../assets/images/detail-solar-forecast.png){ .shot }
![Solar correction settings](../assets/images/cfg-solar-bias.png){ .shot }
</div>

Settings: [Data and learning → Solar forecast correction](../learning/index.md#solar-forecast-correction).

### Snow on the panels

Snow on the panels cuts production far below any forecast, and a forecast ratio alone cannot tell snow from cloud. With a **weather entity** set in the solar forecast inputs, Helman models the snow cover of each string, from 0 to 100 %, and plans with it.

- **Snowfall arms it.** The weather entity's hourly precipitation counts as snow when it reports *snowy* or *snowy-rainy*, or the temperature is at or below the snow temperature (+1 °C). 1 mm of water covers the panels fully.
- **Production measures it.** While snow lies, each string's production is compared with its share of the corrected forecast in every slot expecting at least 300 W. A string that is clear (at least 50 % of its forecast, held below 20 % cover) is the reference for a covered one, because a cloud dims both strings alike and snow does not. Without a clear string, as on an overcast day, the gap between strings is still evidence: the darker string keeps at least the cover that gap implies, and no string can be covered more than its shortfall against the forecast (a string at 30 % of its forecast is at most 70 % covered). The cover stays within those bounds, so clouds neither add snow nor clear it. Production never arms the snow cover on its own: clouds, dim days and summer clipping look the same.
- **Temperature and sun clear it.** The cover melts with every degree above freezing and with sun (except in a measured slot where no string makes half its forecast, since the sun may be behind a cloud), and the episode ends once every string has stayed below 10 % for two observed hours, or overnight once the model alone takes it there. Nothing clears while snow is still falling, so light snow builds up to full cover.

The corrected forecast of the current slot, the rest of today and the coming days is scaled by the predicted cover, including forecast snowfall. Snow is applied **before** the live day ratio: the live ratio then measures today against the snow-aware forecast and corrects only the weather error that is left, so a snow day is not cut twice. Snow cover works without a trained profile, and the raw forecast stays as the provider published it.

Strings are taken from the inverter's [hardware profile](../devices/hardware-profiles.md). Per string works only for strings facing the same way. Over the last 14 snow-free days, each string's share in every hour of the day is compared with its all-day share, and the deviations are averaged weighted by how much the array produced in that hour, so a few dim or rarely sampled hours weigh little. Above an average deviation of 0.02 the strings face different ways. Then, and with one string or none, the whole array is compared with the whole forecast, read from the solar power sensor (else the sum of the string power sensors, else today's solar energy). A single virtual string has no reference, so on the whole array production only ever lowers the cover.

`sensor.helman_solar_snow_cover` shows the cover, and two buttons set or clear it by hand: see [Entities](../reference/entities.md#snow-cover). The [solar detail](../using/node-details.md#snow-on-the-panels) shows the cover per string, presses the same buttons and shows what snow takes off the forecast, and the [flow card](../using/flow-card.md) marks the sun while snow lies. Settings: [Data and learning → Solar forecast correction → Snow cover](../learning/index.md#snow-cover).

## House: what the household uses, hour by hour

Helman learns a profile of your house consumption for every hour of the week, from the cumulative house energy sensor, over the last 8 weeks by default. Monday 07:00 and Sunday 07:00 are learned separately.

The profile describes the **baseline**: the house total minus every schedulable appliance's own meter. Appliances are added back as **planned demand** where the schedule puts them, using either a fixed hourly energy or one learned from their history. So moving the pool pump in the schedule moves its consumption in the forecast.

![House forecast](../assets/images/detail-house-forecast.png){ .shot .shot--narrow }

### House modes

A week's vacation breaks a learned profile twice: the plan expects a normal, occupied house while nobody is home, and afterwards the empty days are learned as normal ones. **House modes** keep the two apart. You mark a period, ahead or afterwards, in which the house is in another mode, such as **Vacation**. Every other hour is **Normal**.

Only a mode with **Own consumption forecast** on is kept apart like this. Vacation has it on from the start. A mode without it counts as Normal in learning and in the forecast, which fits a mode used every day, such as *Night*: if its hours left Normal's profile, Normal would never see a night. Set it in [House modes](../devices/index.md#house-modes). The rest of this section is about modes with their own forecast.

- **Each mode learns only from its own time.** A marked hour leaves Normal's profile and goes to its mode's. An hour with a mode change inside it trains neither. Touching bookings in the same mode count as continuous time.
- **Each mode has its own forecast.** The forecast and its chart shading round each boundary to the nearest quarter hour. Ties round forward, so 10:37:30 becomes 10:45. A period rounded to zero length disappears from the forecast. Live state and learning keep the exact times. The battery projection, the grid figures, the day types and the automation read this forecast, so the whole plan follows.
- **A new mode starts on Normal.** Its own profile is used from 12 learned hours on. When a mode reaches them during its first period, Helman retrains once right away instead of waiting for the night. An hour of the day the mode has never seen uses the mode's average.
- **Old periods still count.** A mode learns from its time in the training window (the last 56 days by default). If that is less than the minimum history (14 days by default), its older time is added, newest first, until there is enough.
- **An edit takes effect at once.** The forecast is rebuilt after every change of such a period. A change to history through the last completed hour also retrains the house model in the background.

Marking a past period changes what is learned, not the recorded forecasts the inspector shows for those days. Typical days and runs per day of single devices still include marked time. If marking leaves Normal with under 12 learned hours, there is no house forecast until it has more.

Mark periods in the [House detail](../using/node-details.md#house-mode) and name modes under [Energy nodes → House](../devices/index.md#house-modes).

## Battery: where the state of charge goes

The battery projection simulates the battery slot by slot from its live state of charge: forecast solar minus forecast demand, with each planned action applied, bounded by the battery's min and max SoC, maximum charge and discharge power and efficiencies. It is recomputed when a slot is edited, so the battery curve moves the moment you change the plan.

The projection answers the questions the optimizers ask: *will the battery be full by noon?*, *will it drop below 20 % before the cheap night tariff?*, *does running the heater at 18:00 empty it by midnight?*

![Battery forecast](../assets/images/detail-battery-forecast.png){ .shot .shot--narrow }

## Grid and prices

From the solar, house and battery forecasts Helman derives the **grid import and export** per slot, and values them with:

- **Import price**: your tariff, entered as daily windows (for example 22:00–06:00 at 5.03, 06:00–22:00 at 7.33). Published as `sensor.helman_grid_import_price`.
- **Export price**: read from your price entity, including the day-ahead prices, and published as `sensor.helman_grid_export_price`.

These feed the money figures on the cards and every price-driven decision.

## When a forecast goes stale

Forecasts are rebuilt every 15 minutes. If rebuilding fails for over an hour, the cards show a warning banner and keep the last good forecast instead of going blank. The Home Assistant log says why.
