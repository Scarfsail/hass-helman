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

## Releases

Every release starts as a preview, so users get a stable version only when the owner decides. After a merge into `main`, semantic-release picks the version from the commit types, commits it to `manifest.json`, tags it, uploads `helman.zip` to a draft release and publishes the draft as a GitHub pre-release. Merges of types such as `docs:` or `test:` make no release, and merges that land close together share one.

### Promote a preview to stable

Run the **Promote** workflow (**Actions → Promote → Run workflow**, `.github/workflows/promote.yml`). Enter a version such as `5.133.0`, or leave it empty for the newest preview. It marks that release as stable and latest, and replaces its notes with the features and fixes of all previews since the previous stable release, without hashes and links. Nothing is built again, so users get the exact zip that was tested.

It changes nothing and says why when no preview is newer than the latest stable release, or when the chosen version does not exist, is already stable, is older than the latest stable release or has no complete `helman.zip`.

The release job warns from 20 previews since the latest stable release on. The Marketplace reads only the 30 newest releases, so with 30 previews on top nobody could install Helman from a link any more. Run Promote before that.

### When publishing fails

The release job turns red and the release stays a hidden draft. If even creating the draft failed, there is only the tag. Running the job again does not help: the tag exists by then, so it makes no release. Finish the release by hand, and never delete the draft, or its notes would be missing from the next stable release.

1. Run `gh release view <tag> --json assets`. If it shows `helman.zip` with the state `uploaded`, go to step 4.
2. Build the zip in a fresh clone, because an existing checkout can hold old build files that would end up in it: `git clone --branch <tag> https://github.com/Scarfsail/hass-helman.git`. In the clone, run `npm --prefix frontend ci`, `npm --prefix frontend run build` and the `zip` command in `package.json`.
3. Still in the clone, upload the zip to the draft: `gh release upload <tag> helman.zip --clobber`. If step 1 found no release, create the draft instead, with the notes from the tagged commit: `git log -1 --format=%b <tag> | gh release create <tag> helman.zip --draft --title <tag> --notes-file -`.
4. Publish it as a preview: `gh release edit <tag> --draft=false --prerelease --latest=false`.
