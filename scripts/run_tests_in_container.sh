#!/usr/bin/env bash
#
# Run the Python unit test suite inside the Home Assistant dev container.
#
# The host Python has no Home Assistant, so the tests can also run in the HA dev
# container, against its own Python and Home Assistant `dev`. This copies the
# integration and the tests into a scratch dir in the container and runs pytest
# there with xdist workers. It does not install requirements-test.txt (that pins
# a released Home Assistant); it only adds pytest-xdist when it is missing.
#
# Config (env vars):
#   HELMAN_TEST_CONTAINER   docker container name/id   (default: bold_gagarin)
#   HELMAN_TEST_DIR         scratch dir in container    (default: /tmp/helman_test)
#
# Usage:
#   scripts/run_tests_in_container.sh                          # whole suite
#   scripts/run_tests_in_container.sh tests/test_schedule.py   # specific files
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTAINER="${HELMAN_TEST_CONTAINER:-bold_gagarin}"
DIR="${HELMAN_TEST_DIR:-/tmp/helman_test}"

if ! docker inspect -f '{{.State.Running}}' "$CONTAINER" >/dev/null 2>&1; then
  echo "error: container '$CONTAINER' is not running." >&2
  echo "Set HELMAN_TEST_CONTAINER to your HA dev container name (see 'docker ps')." >&2
  exit 2
fi

echo "Syncing sources into $CONTAINER:$DIR ..."
docker exec "$CONTAINER" bash -lc "rm -rf '$DIR' && mkdir -p '$DIR/custom_components/helman' '$DIR/frontend/cards'"
docker cp "$REPO_ROOT/custom_components/helman/." "$CONTAINER:$DIR/custom_components/helman/" >/dev/null
docker cp "$REPO_ROOT/tests"                       "$CONTAINER:$DIR/" >/dev/null
docker cp "$REPO_ROOT/pytest.ini"                  "$CONTAINER:$DIR/pytest.ini" >/dev/null
# Read by tests: the Solax registry snapshot, the release script and the card's
# translation bundles.
docker cp "$REPO_ROOT/dev"                         "$CONTAINER:$DIR/" >/dev/null
docker cp "$REPO_ROOT/scripts"                     "$CONTAINER:$DIR/" >/dev/null
docker cp "$REPO_ROOT/frontend/cards/localize"     "$CONTAINER:$DIR/frontend/cards/" >/dev/null
# Drop stale bytecode so imports resolve against the freshly-copied sources.
docker exec "$CONTAINER" bash -lc "find '$DIR' -name __pycache__ -type d -prune -exec rm -rf {} + 2>/dev/null || true"

# The container's Python may have no pip (Home Assistant's dev venv is built
# with uv), so install through uv when there is no pip.
docker exec "$CONTAINER" bash -lc "python -c 'import xdist' 2>/dev/null || {
  echo 'Installing pytest-xdist ...'
  if python -m pip --version >/dev/null 2>&1; then
    python -m pip install --quiet pytest-xdist
  else
    uv pip install --quiet --python \"\$(command -v python)\" pytest-xdist
  fi
}"

# Home Assistant's dev venv auto-loads its own pytest plugins (pytest_homeassistant
# among them), which set up a Home Assistant test harness these unit tests don't
# use and break their collection; load only xdist.
echo "Running suite in container ..."
docker exec "$CONTAINER" bash -lc 'cd "$1" && shift && PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 python -m pytest -p xdist.plugin -n auto "$@"' _ "$DIR" "${@:-tests/}"
