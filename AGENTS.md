# Agent instructions

## Keep the documentation in step with the code

The user manual is an MkDocs site in `docs/`, published to GitHub Pages from `main` (https://scarfsail.github.io/hass-helman/). It is part of the feature: a change that adds, changes or removes user-visible behaviour updates the manual **in the same PR**.

That includes a new or changed feature, optimizer, condition, card, card option, config field, default value, entity, action or UI flow, and a removed one. Pure refactors and internal fixes with no visible effect need no docs change.

Where things live:

| Change | Page(s) |
| --- | --- |
| Concepts every feature builds on (devices, forecasts, schedule, day types) | `docs/concepts/` |
| A card or dialog: what it shows and how to use it | `docs/using/` |
| An optimizer kind, its settings or conditions | `docs/automation/<kind>.md`, the table in `docs/automation/condition-groups.md`, and `docs/automation/recipes.md` if a recipe is affected |
| Device tree, appliance kinds, EV charger, groupings, hardware profiles | `docs/devices/` |
| Training and learned models | `docs/learning/index.md` |
| Card options, entities, actions, background jobs, troubleshooting | `docs/reference/` |
| A main selling point or a new use case | also `docs/index.md` and `README.md` |
| A new page | add it to `nav` in `mkdocs.yml` |

How to write it:

- Answer **why** and **how**: what problem it solves, what the user sees, what to set. Brief and factual, no marketing filler.
- Check every default and behaviour you state against the code (`const.py`, `config_defaults.py`, the optimizer modules). Don't copy it from older text.
- One line per paragraph, no hard wrapping.
- `README.md` is a short landing page with the selling points. Details belong in the manual, not there.
- Screenshots (`docs/assets/images/`) are English UI, dark theme, with device names translated to English. Replace any screenshot that a UI change makes wrong.

Before pushing, check the build: `python3 -m mkdocs build --strict` (broken links and anchors fail it, as in CI). To preview with live reload: `scripts/docs_serve.sh`, which serves on http://127.0.0.1:8100/hass-helman/.

## Tests

- Test each behaviour once, at the cheapest layer that can see it: pure logic in backend unit tests (`tests/`, pytest or `unittest`; each file keeps its own style), websocket and coordinator wiring in backend tests through the real handlers, rendering and interaction in the Playwright specs (`frontend/tests/`).
- Reuse the shared builders and fakes before writing a new one: `tests/_fakes.py` (`FakeHass`, `FakeStates`, `FakeServices`, `FakeRecorder`, `make_coordinator`, the `frozen_now`/`freeze_now` clock), `tests/automation_pipeline_support.py` and `tests/automation_config_builders.py` for automation, `frontend/tests/support/` for the frontend. Extend a shared one rather than copying it into a test file.
- Cases that vary by data only are one table-driven test: `pytest.mark.parametrize` or `subTest`, a loop over cases in Playwright.
- Assert the property that matters, not a whole payload. At most one contract or golden snapshot per response.
- Tests read state only through public API or public read-only getters, and feed input only through real inputs: fake hass states, mocked websocket replies, the fake clock. No reads or writes of private fields.
- Every patch is undone: `patch`, `patch.object`, `monkeypatch` or `frozen_now`/`freeze_now`, never a bare `module.attr = …`. The backend suite runs in one process (`python -m pytest -n auto tests/`); a test that leaks into another is fixed in the leaking test.
- No fixed sleeps or `waitForTimeout`: wait for the event, state or element itself.
- No migrations, and no tests, for config shapes older than the current version.
- A PR that removes a test names the test that still covers that behaviour, or says the behaviour is gone.
