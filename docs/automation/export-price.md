# Export price

**Goal:** do not export when the export price is too low, typically when it is negative.

![Export price](../assets/images/opt-export-price.png){ .shot }

## Why

Spot export prices go negative on sunny, windy days: you pay to deliver power. Every kWh exported then costs money, and it is better to curtail the array or store the energy.

## How

In every slot where the export price is below **When price below** and the forecast expects export, the optimizer writes **No export**. The inverter then uses the surplus for the house and the battery and curtails the rest. That is the whole rule: there is no window, ranking or sizing.

With a hardware profile, *No export* sets the inverter's export limit to 0 and restores it to your contract's **max allowed export power** afterwards.

## Settings

| Setting | Meaning |
| --- | --- |
| **When price below** | Threshold in the export price's unit. `0` = only at negative prices |

## Good to know

- **It needs a limit or a custom condition.** With neither, the optimizer would stop export in every slot, so the editor does not let it stand. If you clear the only condition of a single group, **When price below** is left blank and the configuration is refused until you give it a limit, add a custom condition, or remove the optimizer. Switching the optimizer off does not help: a disabled optimizer is validated the same way. With several [condition groups](condition-groups.md), a group with no limit and no custom condition applies to every slot, and nothing is refused.
- **Needs a *No export* mode.** Without one, the optimizer skips and says *the inverter cannot stop export*.
- **Combine with appliances.** Negative prices are the best time to run anything that can use the energy. An [appliance runtime](appliance-runtime.md) group with *Max slot price to run* `0` does exactly that.
- **List order.** Keep it below [Charge hold](charge-hold.md), so a protective *No export* wins a slot both want.
