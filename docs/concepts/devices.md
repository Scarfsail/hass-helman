# The Helman device

In Home Assistant, a dishwasher is three unrelated entities: a smart plug's switch, its power sensor and its energy counter. A light on a breaker circuit is one entity, and the circuit's meter is another. Nothing tells Home Assistant that these belong together.

Helman does. It ties the pieces that describe one appliance into a **Helman device**, and every other part of Helman works with these devices rather than with loose entities.

## A device is a bundle

| Piece | Example | What Helman gets from it |
| --- | --- | --- |
| **Energy meter** (kWh, cumulative) | `sensor.dishwasher_energy` | What it used per hour and per day, for reports, training and the house forecast |
| **Power sensor** (W) | `sensor.dishwasher_power` | Live power, runs, power while running |
| **Control** | a switch, light, fan, media player, climate or cover entity | Whether it is on, and a way to switch it |
| **Kind** | generic, climate, EV charger | Which actions the schedule can give it |
| **Place in the tree** | under the *Kitchen sockets* breaker | Whose meter it draws from |
| **Groups and phase** | group *Off at night*, phase L2 | Filing on the card, group actions, per-phase load |
| **Areas** | *Living room*, *Bedroom* | [What each area draws](../devices/areas.md), and what a breaker feeds |
| **Breaker and distribution box** | a breaker in *Utility room, backed up*, for the lights | [What each box draws](../devices/distribution-boxes.md), and what runs in a power cut |
| **Schedulable** | on / off | Whether Helman may plan and switch it |

You pick only the pieces you have. Once the device's entities belong to a **Home Assistant device**, the meter, power and control pickers offer only that device's entities (or all, with *Show entities from all devices* under **More settings → Home Assistant device**).

In the editor a device is one card. Its name, icon, kind, meters, *Schedulable*, controls and consumption estimate are on the card itself. The settings you rarely touch are folded under **More settings**: Hardware profile, Parent device, Groups and phase, Areas, Breaker and distribution box, Home Assistant device, Share of the meter and, for an EV charger, Use modes and Eco gears. Each row shows a one-line summary and opens in place, and a row with a validation problem opens by itself. The id and kind are in the card's header. The help for a field is behind its **?**.

![A device in the editor](../assets/images/cfg-device-meterless.png){ .shot }

## One block, used everywhere

Once a device exists, every feature picks it up without further setup:

- the [flow card](../using/flow-card.md) shows it as a row with live power and its recent power history;
- it gets its own [node detail](../using/node-details.md) with power, schedule, forecast, usage and cost;
- the [device reports](../using/device-reports.md) rank it by energy and money and split its energy by source;
- nightly training learns its typical day, its runs and its power while running;
- [groupings](../devices/groupings.md) and the `helman.group_action` action switch it with the rest of its group;
- if it is **schedulable**, it leaves the house baseline, gets a lane in the [schedule](schedule.md) and can be driven by an [optimizer](../automation/index.md).

## Subdevices: following the wiring

Devices form a tree that follows your meters. A breaker circuit with a meter is a device. The sockets and appliances behind it are its **subdevices**:

```
Living room sockets   breaker meter + power   140 W
├── TV socket         plug with own meter      30 W  measured
├── TV backlight      light entity only       ≈20 W  learned
├── Living room TV    media player only        ≈0 W  learned, off
└── Not measured      the rest                 90 W
```

In the editor, the children's cards hang below their parent's card on a tree line, visible while the parent is closed. **+ Add child device** adds one: on the open card of a device without children, or at the end of the tree of one that has them.

A parent's meter already includes its children, so Helman never adds children up into the parent. It subtracts them, and the remainder is the parent's **untracked consumption**. At the top of the tree, the house meter minus every device is the house's untracked consumption.

![A breaker circuit and its subdevices](../assets/images/detail-meter-children.png){ .shot .shot--narrow }

## Power for devices without a meter

This is where the bundle pays off. A subdevice with **only a switch**, like a light, a TV or an air conditioner on a shared breaker, has no power reading of its own. Helman can still show its power, its energy, its runs and what it cost, once it has learned what the device draws from the meter above it.

**How.** When a light is switched on, the breaker's power goes up by what the light draws, whatever else hangs on the circuit. Every night Helman goes through the parent's power history (30 days, or as much as Recorder still holds) and compares it shortly before and after each on/off change:

| Change | Breaker before | Breaker after | Tells Helman |
| --- | --- | --- | --- |
| TV backlight on | 93 W | 141 W | +48 W |
| TV backlight off | 160 W | 113 W | −47 W |
| TV backlight on at half brightness | 90 W | 114 W | +24 W, so 48 W at full |

A power counts as learned only when enough changes agree with each other, so a light that is merely on while a computer runs does not get the computer's power. Until then the device says **not known yet**. The device's card in the editor shows the result as **Learned power**, with the number of changes behind it. For a light that reports its brightness it is the power at full brightness, and the live figure follows the brightness.

**Live.** What a running child gets of the parent's own power (its reading minus children with their own meters) depends on one switch of the parent, **More settings → Share of the meter → All devices on this circuit are in Helman**:

| | Off (default) | On |
| --- | --- | --- |
| **Use it for** | A circuit where anything else may be connected, such as sockets | A circuit that feeds only this device's children, such as a breaker with two garage doors |
| **A running child gets** | Its learned power, never more | Its part of everything the meter reads, in the ratio of learned power |
| **A running child not learned yet** | No figure (`unavailable`) | Its part, counted as an average child |
| **What the circuit draws at rest** | Stays *Not measured* | Split evenly among the children, running or not |
| **Not measured** | Whatever the known children do not explain | Nothing |

- **Socket circuit: leave it off.** An LED strip shares a breaker with notebooks. The strip shows only what it was seen to draw, or no figure while that is not known, and the notebooks stay in *Not measured*.
- **Garage door circuit: turn it on.** Two doors draw a steady 16 W while nothing moves, and nothing else is on the breaker. Each door then shows 8 W at rest, and the one that moves gets the rest.
- **Air conditioners or a heat pump on their own breaker: turn it on.** Their power varies too much to be read from on/off changes. On such a circuit Helman estimates it from the circuit's energy instead. With the switch off they usually show no power while they run.

Each child gets two entities:

- `sensor.helman_share_power_<id>`: its estimated power now;
- `sensor.helman_share_energy_<id>`: its cumulative energy, back-filled once from history, usable in the Energy dashboard. It holds its total while the power is not known.

Estimated figures are marked **≈** wherever they appear.

![A light without a meter, with its learned usage](../assets/images/detail-meterless-device.png){ .shot .shot--narrow }

!!! tip "Getting the most out of it"
    - **One meter per circuit is enough.** A metered breaker plus the switches you already have gives a per-appliance breakdown without a plug meter on each device.
    - **The meter needs a power sensor.** Both the learning and the live split read it. Children with their own meter need one too, or on/off changes teach nothing on that circuit.
    - **Children with their own meter** are measured, not estimated, and are taken out of the parent before the split.
    - **Two devices always switched together** cannot be told apart, so they get equal parts. Switching each of them alone a few times tells them apart.
    - **A device that is never switched** teaches nothing. A few on/off changes at a quiet moment are enough.

The full method, with worked examples for every learned figure: [learned device energy](../device-energy.md).

## Where to set it up

All of this lives in **Helman Energy Config → Devices**. [Devices](../devices/index.md) walks through building the tree, choosing passive or schedulable, and the appliance kinds.
