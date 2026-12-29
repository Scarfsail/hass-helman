# Entities

Helman publishes its live figures and forecasts as entities, so you can use them in your own dashboards and automations.

## Live power

| Entity | Meaning |
| --- | --- |
| `sensor.helman_house_consumption_power` | House consumption |
| `sensor.helman_house_consumption_power_l1` … `_l3` | House consumption per phase |
| `sensor.helman_house_supply_power` | Total power supplied (solar, battery, grid) |
| `sensor.helman_consumer_total_power` | Total power consumed (house, battery charging, export) |
| `sensor.helman_solar_source_ratio`, `_battery_`, `_grid_` | Share of the house's supply from each source, %; while the battery charges, solar is counted into the battery first |
| `sensor.helman_battery_time_to_full`, `…_to_empty` | Minutes at the recent rate; attributes `target_time`, `target_soc` |
| `sensor.helman_unmeasured_power_<device>` | A device's untracked consumption (its meter minus its children) |
| `sensor.helman_share_power_<device>`, `sensor.helman_share_energy_<device>` | The estimated share of a device without its own meter |

A share power is `unavailable` while the device runs and its power is [not known yet](../concepts/devices.md#power-for-devices-without-a-meter), unless all devices on its circuit are in Helman. The share energy holds its total meanwhile, and the unmeasured power includes what the device draws. While the device is off, its share power is 0 W. On a circuit whose devices are all in Helman it is instead an equal part of what the circuit draws at rest, and the share energy keeps counting it.

The two battery times are `unknown` when there is no estimate: the battery has not moved in that direction lately, it is already at its target, or the time would be above 48 h. They are `unavailable` when the battery's SoC, remaining energy, min SoC or max SoC entity is. In an automation, check that the state is a number before you compare it: a template with `float(0)` reads `unknown` as 0 minutes.

### When they update

Helman samples your power sensors every [`sampling_interval_seconds`](background-jobs.md#the-knobs-that-scale-the-cost), but writes a sensor only when its change is worth showing, so that Recorder does not fill with rows nobody can tell apart. Each sample is compared with the value last written, so small changes add up. "After 30 s" is the first sample at least 30 s after the last update.

| Entity | Updates at once when | Otherwise |
| --- | --- | --- |
| `sensor.helman_battery_time_to_full`, `…_to_empty` | the finish time moves by 1 min or 5 % of the remaining time, whichever is more; an estimate appears or disappears; the target SoC changes | after 30 s |
| `sensor.helman_house_supply_power`, `sensor.helman_consumer_total_power` | it changes by 10 W or 2 %, whichever is more | after 30 s |
| `sensor.helman_house_consumption_power`, `…_l1` … `_l3` | it changes by 20 W or 2 %, whichever is more | after 30 s |
| `sensor.helman_solar_source_ratio`, `_battery_`, `_grid_` | it changes by 1 percentage point, or reaches or leaves 0 % | after 30 s |
| `sensor.helman_unmeasured_power_<device>` | it changes by 5 W | after 30 s |
| `sensor.helman_share_power_<device>` | it changes by 5 W | after 30 s |
| `sensor.helman_share_energy_<device>` | its total, in hundredths of a kWh, changes | not until then |

A power sensor or a battery estimate that becomes unavailable, or available again, updates at once too. The exception is untracked consumption whose own meter becomes unavailable, which can take the 30 s.

A short change below the step that is over before the next update never reaches history, statistics (including their minimum and maximum) or automations. If an automation needs finer steps, trigger it from your own power sensors.

## Forecasts

| Entity | Meaning |
| --- | --- |
| `sensor.helman_solar_forecast_today`, `_tomorrow`, `_d2` … `_d7` | Corrected solar forecast per day |
| `sensor.helman_solar_forecast_today_remaining` | Corrected solar still to come today |
| `sensor.helman_solar_forecast_current` | This slot's raw solar forecast, as the provider gave it. Solar training learns from its history |
| `sensor.helman_solar_forecast_current_profiled` | This slot's forecast after the learned slot profile (raw × the slot's factor) |
| `sensor.helman_solar_forecast_current_snow_aware` | The same after the [snow cover](../concepts/forecasts.md#snow-on-the-panels) too |
| `sensor.helman_solar_forecast_current_corrected` | The final forecast Helman plans on: the same after the live day ratio too |
| `sensor.helman_house_consumption_forecast_current` | This slot's house consumption forecast |
| `sensor.helman_battery_soc_forecast_current`, `sensor.helman_battery_net_forecast_current` | This slot's battery forecast |
| `sensor.helman_grid_net_forecast_current`, `…_import_…`, `…_export_…` | This slot's grid forecast |

## Snow cover

Only while snow cover is on, which needs a weather entity in the solar forecast inputs. See [Forecasts → Snow on the panels](../concepts/forecasts.md#snow-on-the-panels).

| Entity | Meaning |
| --- | --- |
| `sensor.helman_solar_snow_cover` | The share of the array's production snow takes away, %. Attributes: `strings` (each string's cover, %, or `total` for the whole array), `episode_start`, `source` (`weather`, `manual` or `bootstrap`), `expected_clear` |
| `button.helman_solar_snow_set` | **Snow on panels**: covers every string fully and opens an episode, exactly like a snowfall. The measured production then takes over |
| `button.helman_solar_snow_clear` | **Panels are clear**: ends the episode and logs it, exactly like the automatic clear |

## Prices

| Entity | Meaning |
| --- | --- |
| `sensor.helman_grid_import_price` | The import price now, from your tariff windows |
| `sensor.helman_grid_export_price` | The export price now and day-ahead, from your price entity |

Keep both in Recorder: the inspector and the reports read past prices from their history.

## Control

| Entity | Meaning |
| --- | --- |
| `select.helman_house_mode` | [Switch house mode now](../using/node-details.md#house-mode) or read the current mode, including scheduled periods. Changing it also [switches the mode's devices](../devices/house-mode-devices.md) |
| `switch.helman_house_mode_devices` | **House modes control devices**: off pauses the [switching of devices by house mode](../devices/house-mode-devices.md#pausing-it), on gives every assigned device the current mode's state. Attributes: `progress` (`target`, `done`, `total`) while a change runs, `waiting` and `failed` (each `device_id` and `target`), and `totals` |
| `select.helman_inverter_mode` | With the SolaX inverter profile: the inverter mode, one option per schedule action |
| `switch.helman_ev_charging_<device>` | With the SolaX EV charger profile: starts and stops charging |

### Switch house mode from an automation

Use this action when leaving. Use `normal` on return. Both actions update the same editable periods as the House buttons.

```yaml
action: select.select_option
target:
  entity_id: select.helman_house_mode
data:
  option: vacation
```

Only one mode is active at a time, so guard an automation that sets a mode with a condition on the current one: [One mode at a time](../devices/house-mode-devices.md#one-mode-at-a-time). Use the option from the select’s `options` attribute in Developer Tools → States. Options stay stable across renames. The native dropdown may show the original ID while Helman shows your configured name. IDs reserved by Home Assistant such as `unknown` use a generated option.
