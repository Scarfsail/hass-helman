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
