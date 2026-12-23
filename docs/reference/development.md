# Development
Frontend TypeScript source lives at repo-root `frontend/` (dev-only, never shipped to users).

```bash
npm --prefix frontend ci
npm --prefix frontend run build   # → custom_components/helman/frontend_compiled/
npm --prefix frontend run watch   # dev/watch mode
```

## Running tests

**Working rule:** while making a change, run the targeted tests for it first (the backend files and frontend specs that cover what you touched). Before pushing, run both full suites once.

### Backend

The backend tests import the real Home Assistant package, so they need an interpreter with `homeassistant` installed (Python ≥3.14.2, matching HA's floor). The whole suite runs in one pytest invocation; `-n auto` spreads it over `pytest-xdist` workers, one per CPU. Tests share one interpreter, so a test that patches a module or the clock undoes it (`patch`, `monkeypatch`, or the `frozen_now`/`freeze_now` clock helpers in `tests/_fakes.py`).

```bash
scripts/setup_test_venv.sh                        # once — creates .venv and installs requirements-test.txt (idempotent)
.venv/bin/python -m pytest -n auto tests/         # run the whole suite on xdist workers
.venv/bin/python -m pytest tests/test_schedule.py # run specific files
.venv/bin/python -m pytest tests/                 # run the whole suite serially, in one interpreter
```

To run against the Home Assistant dev container (its own Python and Home Assistant `dev`) instead of a local venv, use `scripts/run_tests_in_container.sh`, optionally with specific test files. It copies the integration and the tests into the container, installs `pytest-xdist` there if it is missing, and runs `python -m pytest -n auto`.

### Frontend

The frontend tests are Playwright component tests that mount the built card in a bare page; no running Home Assistant is needed. Each run rebuilds both bundles first (through `frontend/tests/global-setup.ts`), so the tests always exercise the current source.

```bash
npm --prefix frontend test                                         # run the whole suite
npm --prefix frontend test -- tests/node-detail-ev-charger.spec.ts # run specific specs
```

The node-detail specs also capture review screenshots, tagged `@screens` and left out of the default run. To capture one spec's screenshots, point `SCREENS` at a directory:

```bash
SCREENS=/tmp/shots npm --prefix frontend test -- tests/node-detail-battery.spec.ts
```

### CI

CI (`.github/workflows/release.yml`) runs both suites on every push and pull request: the backend job runs `python -m pytest -n auto tests/` against `requirements-test.txt` (pip cached), and the frontend job runs `npm --prefix frontend test` with 4 Playwright workers. The release job depends on both passing, so a red test run blocks the release.

A second workflow (`.github/workflows/validate.yml`) runs on every pull request and on pushes to `main`. Its HACS check covers what the Marketplace catalog asks of the repository: description, topics, license, `hacs.json` and the brand icon. `hassfest` checks the integration itself, such as `manifest.json`, the translations and the service descriptions. Both always run at their newest version, so an outside rule change can turn them red; they do not block a release.
