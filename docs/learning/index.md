# Data and learning

Helman trains three models on your own recorded history. Everything it predicts rests on them, so the **Data and learning** tab shows each model's status, what it was trained on and why it might be degraded.

![Training status](../assets/images/cfg-training.png){ .shot }

Training runs **once a night** at the training time (03:00 by default), because it reads a lot of Recorder history. Each model can also be trained on demand with **Train now**. Changing a model's settings retrains it right away. The results are stored, so a restart does not recompute them.

Each model is one section. Its header says when the result in use was trained and whether it is healthy; open, it shows the result in use and the last attempt with **Train now** beside them. Settings you rarely change are rows under **More settings** that show their values and open in place. **Diagnostics** is the last row. The **?** beside a title explains what the model does.

## Solar forecast correction

Learns how your forecast provider is wrong for your array, per 15-minute time of day. Why and how: [Forecasts → Solar](../concepts/forecasts.md#solar-your-providers-forecast-corrected-for-your-roof).

![Solar correction](../assets/images/cfg-solar-bias.png){ .shot }

| Setting | Default | Meaning |
| --- | --- | --- |
| **Bias correction** | on | Trains the correction and applies it. Off: the raw forecast is used as it is |
| **Training window**: minimum / maximum training window days | 10 / 90 | Fewer usable days than the minimum: no correction. Older than the maximum: ignored |
| **Training window**: minimum valid days per slot | 5 | A time of day is corrected only with this many usable days for it |
| **Clamp and aggregation**: min / max forecast clamp | 0 / 3 | Bounds for a correction factor |
| **Clamp and aggregation**: max interpolated consecutive slots | 2 | Short gaps between corrected slots are interpolated |
| **Live day ratio** | on | Scales the rest of today by how today is going. Fully trusted after half of the day's forecast; bounded 0.3–2. Its effect shows as **Live** in the [forecast corrections](../using/node-details.md#forecast-corrections) |
| **Snow cover** | on, with a weather entity | Scales the forecast by the snow on the panels and keeps snow slots out of training. See [Snow cover](#snow-cover) |
| **Slot invalidation** | curtailment off | Setting *Max battery SoC %* turns curtailment detection on: a slot with the battery at or above it, export within the 50 W deadband and production below 0.8 × forecast is excluded. Meter glitches (spikes, false zeros) are excluded too |

**Diagnostics** shows the factors, how many slots were omitted or invalidated, and the inspector with the correction lines on.

When you tune these settings, the [forecast corrections](../using/node-details.md#forecast-corrections) in the diagnostics' inspector and in the solar detail show each layer's effect in its own row: **Slots** for the learned profile, **Snow** for the snow cover, **Live** for the live day ratio.

### Snow cover

A row under **More settings**, shown once a weather entity is set under **Energy nodes → Solar**, and on by default. What it does: [Forecasts → Snow on the panels](../concepts/forecasts.md#snow-on-the-panels).

| Setting | Default | Meaning |
| --- | --- | --- |
| **Detect snow on the panels** | on | Models the snow cover and scales the forecast by it. Needs no trained profile |
| Snow temperature | 1 °C | Precipitation at or below this counts as snow, as does any *snowy* or *snowy-rainy* hour |
| Snowfall for full cover | 1 mm | The snowfall, in mm of water, that covers the panels fully |
| Melt per degree-hour | 0.004 | Cover melted per degree above freezing per hour |
| Clearing per sun-hour | 0.25 | Cover cleared per hour of full sun: the raw forecast at the inverter's rated power, or at the solar max power without a rating. While snow lies, a measured slot where no string makes half its forecast credits no sun, since the forecast sun may be behind a cloud |

The four constants were calibrated on three snow events on one roof, so the predicted clearing can be a day off. In daylight the measured production corrects the cover within the hour.

**Snow is kept out of training.** Every 15-minute slot inside a snow episode is invalidated like a curtailed slot, so a covered week never drags the correction factors down. The rest of the day still trains. Helman keeps a log of the episodes for the training window: a start, an end and where it came from (*weather*, *manual* or *bootstrap*).

**The first update fills the past.** The weather history is too short to rebuild past snow, so the first update after snow cover is switched on does it once. It opens a live episode at the start of the last *snowy* run in the weather entity's recorded states (about 10 days), unless a logged episode already ended after it. And it logs the past days whose production collapsed over the training window: at least 3 hours with a raw forecast of 1 kWh or more that produced under 12 % of it. String divergence is not used for the past, because without temperature it also flags summer clipping days.

**A cover more than a day old is dropped.** When snow cover was switched off, or Home Assistant was down, for over a day, Helman cannot know what happened on the panels meanwhile. It ends any open episode where tracking stopped, so the gap is never kept out of training, and starts every string clear.

## House consumption forecast

Learns what the household consumes in each hour of the week. It learns the **baseline**: the house total minus every schedulable appliance's own meter.

![House forecast](../assets/images/cfg-house-forecast.png){ .shot }

| Setting | Default | Meaning |
| --- | --- | --- |
| Minimum training window days | 14 | Less history than this: no forecast |
| Maximum training window days | 56 | How far back the fit reads. A [house mode with its own forecast](#house-modes) that has less time in it than the minimum also reads its older time. The largest driver of the nightly training cost |

**Diagnostics** lists every meter the model reads, with how much detailed and long-term history it has.

### House modes

A house used differently for days should not change what Helman learns about normal days. A [house mode](../devices/index.md#house-modes) with **Own consumption forecast** on has a profile of its own and leaves Normal's alone. A mode without it counts as Normal: its hours train Normal's profile. Why and how: [Forecasts → House modes](../concepts/forecasts.md#house-modes).

Helman learns whole hours, including hours shared by touching periods in the same mode. A switch partway through an hour between Normal and a mode with its own forecast, or between two such modes, excludes that hour. Changing **Own consumption forecast** retrains the house model on save only if it changes the period history covered by the last fit.

The modes, the switch and what each mode has learned are in **Energy nodes → House**, not here.

## Device energy

Learns how every device uses energy: its typical day, its runs (how many, how long, how much) and its average power while running. These figures fill the device details. An appliance on the **history average** strategy also learns its energy per hour while on, which its forecast then uses. For a device without its own meter, it also learns its power, from how much the parent's power moves when the device is switched on or off. Changing who shares a meter, or **All devices on this circuit are in Helman**, retrains right away. How each figure is calculated: [learned device energy](../device-energy.md).

## Recent power history

Not a model: Helman's live sampler, which draws the power history behind the rows of the flow card and averages the battery time-to-full and time-to-empty. By default it takes a reading every 5 seconds and keeps the last 60, so 5 minutes.
