<p align="center">
  <img src="https://raw.githubusercontent.com/Scarfsail/hass-helman/main/docs/assets/logo.png" alt="Helman — House Electricity Manager" width="220">
</p>

<p align="center">
  <b>Solar, battery and appliances, planned 48 hours ahead and run by Home Assistant.</b><br>
  <a href="https://scarfsail.github.io/hass-helman/">Manual</a> ·
  <a href="https://scarfsail.github.io/hass-helman/getting-started/">Getting started</a> ·
  <a href="https://scarfsail.github.io/hass-helman/automation/recipes/">Recipes</a>
</p>

---

Helman is a Home Assistant integration for houses with solar panels and a home battery. It learns what your roof produces and what your household consumes, plans the next 48 hours in 15-minute slots, and drives your inverter and appliances by that plan. When a plan changes, Helman can show you why.

## The problem it solves

A battery on its default setting fills at dawn and runs empty after dark. Appliances run on timers set months ago. The result:

- **You sell cheap and store expensive.** The battery fills from morning sun that would have sold well, and the cheap noon surplus is what gets exported.
- **You buy at the peak.** On a short day the battery is empty by the afternoon, and the evening runs on the most expensive grid hours.
- **An outage finds the battery empty.**
- **The pool pump runs at 10:00 on a grey day** and stays off on a bright evening.

Helman replaces fixed rules with a plan built from tomorrow's forecast, your tariff and the day-ahead export prices.

## What it does

<table>
<tr>
<td width="50%" valign="top">

**See where every watt goes.** Live solar, battery, grid and house power, with the house broken down into a tree of devices, breakers and sockets. The consumption no meter explains has its own row.

**Power for devices without a meter.** Helman bundles a device's switch, meter and power sensor into one *Helman device*. A light with only a switch, sitting on a metered circuit, can still get its own power, energy, runs and cost: Helman learns what it draws from how the circuit's power moves when it is switched, and says so when it cannot tell.

</td>
<td width="50%" valign="top">

<img src="https://raw.githubusercontent.com/Scarfsail/hass-helman/main/docs/assets/images/flow-card.png" alt="Energy flow card">

</td>
</tr>
</table>

**Forecasts you can trust.** Your solar forecast is corrected for the repeating errors of your own roof (a tree at 8:30, an optimistic provider), scaled live as the day unfolds and cut while snow covers the panels. Household consumption is learned per hour of the week, and a vacation or a week with guests gets a forecast of its own without spoiling the normal one. A battery projection follows every planned action.

**A 48-hour plan that acts.** You describe goals and optimizers turn them into actions, slot by slot:

| Goal | Optimizer |
| --- | --- |
| Fill the battery from the cheapest export slots and sell the dear ones | Charge hold |
| Always keep an outage reserve, topped up from the cheap tariff before expensive hours | Battery reserve |
| Stop exporting when the price goes negative | Export price |
| Charge the car at night without draining the house battery into it | Battery hold while EV charges |
| Charge the car from spare sun, house battery first, and stop when the sun is gone | EV solar charging |
| Run the pool pump 4 h a day in the cheapest sunny hours; heat the pool only on surplus | Appliance runtime |

<img src="https://raw.githubusercontent.com/Scarfsail/hass-helman/main/docs/assets/images/inspector-past-day.png" alt="Inspector: forecast against reality, battery, prices and money for one day">

*The inspector: one day of solar forecast against production, house use, battery, prices and money, with the plan for the slots ahead.*

**Every decision explained.** Tap any planned slot to see which conditions held, which did not, and what is re-checked right before running. You can override any slot by hand, and your manual slots are never changed by automation.

<img src="https://raw.githubusercontent.com/Scarfsail/hass-helman/main/docs/assets/images/schedule-explain.png" alt="Schedule editor explaining why a slot was planned">

**Know what each device costs.** Reports rank every device by energy and money over any period, split by where its energy came from: sun, battery or grid.

**What each room draws.** Group the flow card by Home Assistant areas. A breaker that feeds several rooms is listed in each of them and counted once, and its detail shows every room it serves.

**What runs in a power cut.** Say which distribution box each breaker sits in and what feeds the box. The flow card then groups by boxes, and one named after its area says if it is backed up or grid only.

**House modes that switch devices.** Night, Away, Vacation: pick the devices each mode turns off, and Helman switches them when the mode changes, confirms each one and retries those that did not follow.

**Preview the schedule.** Helman starts planning at setup and applies scheduled actions only when you turn on **Execute actions**. The separate **House modes control devices** switch is on by default and lets house modes switch the devices you assign.

## What you need

- Home Assistant with Recorder history
- A hybrid inverter with a battery. **SolaX** (`solax_modbus`) works out of the box through a hardware profile; other inverters work through a few [helper entities](https://scarfsail.github.io/hass-helman/supporting-entities/)
- A solar forecast integration with daily energy sensors (Forecast.Solar and compatible)
- Optional but recommended: an export price entity with day-ahead prices, and your import tariff windows

<!-- ha-marketplace:exclude-start -->
## Install

[![Open Helman in the Marketplace of your Home Assistant](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=Scarfsail&repository=hass-helman&category=integration)

1. Open Helman in your Marketplace with the button above and confirm adding the repository. By hand: **Settings → Marketplace → Add from link** → `https://github.com/Scarfsail/hass-helman`. Adding from a link needs a connected GitHub account.
2. Install **Helman Energy**. The first install needs no restart, an update does.
3. **Settings → Devices & services → Add integration → Helman Energy**.
4. Open **Helman Energy Config** in the sidebar and follow [First setup](https://scarfsail.github.io/hass-helman/getting-started/first-setup/).

The Lovelace cards are registered automatically.
<!-- ha-marketplace:exclude-end -->

## Documentation

The full manual lives at **[scarfsail.github.io/hass-helman](https://scarfsail.github.io/hass-helman/)**. It covers setup, the concepts, everyday use, every optimizer with its reasoning, devices, learning and a reference.

Contributing or building from source: [Development](https://scarfsail.github.io/hass-helman/reference/development/).
