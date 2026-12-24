# Card options

No card needs entity configuration: they read the Helman config. All options below are optional, and each card also has a visual editor.

## Energy flow card

```yaml
type: custom:helman-card
collapsed_consumers_count: 5
show_empty_groups: false
show_others_group: true
```

| Option | Default | Meaning |
| --- | --- | --- |
| `collapsed_consumers_count` | 3 | House devices shown before **More** |
| `card_size` | — | Grid rows the card reports to the dashboard layout |
| `show_empty_groups` | `false` | While *Group by* is active, also list groups with no devices: house modes under **Modes**, Home Assistant areas under **Areas** |
| `show_others_group` | `true` | Show *Others* for devices outside all groups. Under **Modes**, *Others* excludes every device shown under a mode, including children. Under **Areas** it is *No area* |

## Inspector

```yaml
type: custom:helman-solar-inspector-card
slot_minutes: 30
hide_money_strip: false
```

| Option | Default | Meaning |
| --- | --- | --- |
| `slot_minutes` | by width | Slot width at open: `15`, `30` or `60`. A phone opens at 60, a laptop at 30 |
| `daylight_threshold_w` | 100 | Solar power from which a slot counts as having sun, for the [window control's](../using/inspector.md#controls) **Sun** |
| `show_bias_ratio` | `false` | Open with the solar-correction diagnostics on: the forecast before each correction as dashed lines, the correction strip, per-slot factors, with the forecast corrections open. Clicking their raw forecast row switches them at runtime |
| `hide_corrections` | `false` | Hide the [Forecast corrections](../using/node-details.md#forecast-corrections) that lead the inspector's Solar group. They show otherwise, whatever `chart_series` lists |
| `dim_incomplete_slots` | `true` | Dim chart columns whose data is incomplete |
| `hide_schedule_strip` | `false` | Hide the scheduled actions |
| `hide_price_strip` | `false` | Hide the price rows |
| `hide_money_strip` | `false` | Hide the money row and the money rows of the totals |
| `hide_aggregate_views` | `false` | Do not offer the **Month** and **Year** views |
| `house_focus` | `false` | Judge the house consumption forecast: the days and the totals compare actual with predicted, and the days end with today. They show no hours, so pressing one keeps the hours on screen |
| `chart_series` | all | Limit the chart and the day ribbon to some series: `corrected`, `actual`, `houseForecast`, `houseActual`, `batterySocForecast`, `batterySocActual`, `gridForecast`, `gridActual`, `batteryActual`, `batteryForecast`. The grid entries each cover import and export, the battery entries charge and discharge. A `raw` entry from an older config is ignored. A list that names other series but neither `houseForecast` nor `houseActual` also drops the [house mode lane](../using/inspector.md#reading-it-top-to-bottom). In the ribbon, `batterySocActual` stands for the measured [battery bars](../using/inspector.md#the-battery-in-the-day-ribbon) and `batterySocForecast` for the forecast ones, and the lowest and highest SoC cover only what is shown. Without both, the ribbon has no battery part and is lower |
| `phone_day_width` | 72 | Width of a day in the day ribbon on a phone, in pixels, from 48 to 160. The narrower the days, the more of them fit; one may be cut at the edge. It applies while the ribbon is narrower than 480 px. Days under 70 px show the weekday on a line of its own |
| `transparent_background` | `false` | No card background |

A solar-only inspector:

```yaml
type: custom:helman-solar-inspector-card
chart_series: [corrected, actual]
hide_schedule_strip: true
hide_money_strip: true
show_bias_ratio: true
```

## Device reports

```yaml
type: custom:helman-device-reports-card
transparent_background: false
```

## Simple card

```yaml
type: custom:helman-simple-card
width: 200
transparent_background: false
```

| Option | Default | Meaning |
| --- | --- | --- |
| `width` | 200 | Card width in pixels |
| `height` | auto | Card height in pixels |
| `transparent_background` | `false` | No card background |

## Device card

```yaml
type: custom:helman-device-card
device: sensor.pool_filtration_energy
fields: [state, power, energy_today]
hide_when_idle: [power]
```

| Option | Meaning |
| --- | --- |
| `device` | A device, by its energy entity. Use either `device` or `node` |
| `node` | An energy node: `solar`, `battery`, `grid` or `house` |
| `name` | Defaults to the device's or node's name |
| `fields` | Shown fields, in order: `state`, `connection`, `mode`, `power`, `energy_today`, `target_temperature`, `current_temperature`, `soc`, `import_today`, `export_today`. Each target offers the ones that apply to it |
| `hide_when_idle` | Fields hidden while the target is idle |
