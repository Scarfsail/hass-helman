"""Promoting a preview release to stable (scripts/promote_release.py)."""

from __future__ import annotations

import json
import subprocess

import pytest

from scripts import promote_release

REPO_URL = "https://github.com/Scarfsail/hass-helman"

NOTES_5_120_0 = f"""\
# [5.120.0]({REPO_URL}/compare/v5.119.0...v5.120.0) (2026-12-15)


### Features

* Automation tab in the device-editor look ([#867]({REPO_URL}/issues/867)) ([d95b3d6]({REPO_URL}/commit/d95b3d6737242d4e211fb47c1197ab79e7afa7bf)), closes [#863]({REPO_URL}/issues/863)
* Data and learning tab in the device-editor look ([#862]({REPO_URL}/issues/862)) ([#865]({REPO_URL}/issues/865)) ([907fca7]({REPO_URL}/commit/907fca7164c858e0829426fa7d51caf96d3cebb0))
"""

NOTES_5_0_0 = f"""\
# [5.0.0]({REPO_URL}/compare/v4.13.0...v5.0.0) (2026-08-27)


* refactor(solar)!: retire the remaining-today forecast entity setting ([e7f9223]({REPO_URL}/commit/e7f92237048a4af10df6740fa8fa39ecd5110706))


### BREAKING CHANGES

* power_devices.solar.entities.remaining_today_energy_forecast
is dropped by the v12 -> v13 config migration. A config that pointed it
somewhere other than Helman's own sensor was pointing at a worse number.

Co-Authored-By: Claude Opus 5 <noreply@anthropic.com>
"""


def _release(version, *, prerelease=True, draft=False, asset_state="uploaded"):
    return {
        "tag_name": f"v{version}",
        "draft": draft,
        "prerelease": prerelease,
        "assets": [{"name": "helman.zip", "state": asset_state}] if asset_state else [],
        "body": f"### Features\n\n* change of {version}\n",
    }


def _stable(version):
    return _release(version, prerelease=False)


class FakeGh:
    """Stands in for ``subprocess.run`` and records the edits."""

    def __init__(self, releases, failing_command=None):
        self.releases = releases
        self.failing_command = failing_command
        self.edits = []

    def __call__(self, command, *, input=None, check=False, **_kwargs):
        stdout = ""
        if command[1] == "api":
            pages = [self.releases[i : i + 30] for i in range(0, len(self.releases), 30)]
            stdout = json.dumps(pages)
        else:
            self.edits.append((command, input))
        result = subprocess.CompletedProcess(
            command, int(command[1] == self.failing_command), stdout
        )
        if check:
            result.check_returncode()
        return result


@pytest.fixture
def run_script(monkeypatch):
    def run(releases, *argv, version="", failing_command=None):
        """Return the fake and what ended the script, if anything did."""
        fake = FakeGh(releases, failing_command)
        monkeypatch.setattr(promote_release.subprocess, "run", fake)
        monkeypatch.setenv("VERSION", version)
        try:
            promote_release.main(list(argv))
        except (SystemExit, subprocess.CalledProcessError) as error:
            return fake, error
        return fake, None

    return run


@pytest.mark.parametrize(
    ("releases", "version", "promoted", "noted"),
    [
        pytest.param(
            [*(_release(f"5.{minor}.0") for minor in range(45, 10, -1)), _stable("5.10.0")],
            "",
            "5.45.0",
            [f"5.{minor}.0" for minor in range(45, 10, -1)],
            id="newest of more than 30 previews",
        ),
        pytest.param(
            [_release("5.4.0"), _release("5.3.0"), _release("5.2.0"), _stable("5.1.0")],
            "5.3.0",
            "5.3.0",
            ["5.3.0", "5.2.0"],
            id="preview in the middle",
        ),
        pytest.param(
            [_release("5.3.0"), _release("5.2.0"), _stable("5.1.0")],
            "v5.2.0",
            "5.2.0",
            ["5.2.0"],
            id="version with a leading v",
        ),
        pytest.param(
            [_release("5.9.0"), _release("5.10.0"), _stable("5.8.0")],
            "",
            "5.10.0",
            ["5.10.0", "5.9.0"],
            id="versions compared as numbers",
        ),
        pytest.param(
            [_release("5.3.0", draft=True), _release("5.2.0"), _stable("5.1.0")],
            "",
            "5.2.0",
            ["5.2.0"],
            id="draft ignored",
        ),
        pytest.param(
            [_release("5.3.0"), {**_release("5.2.0"), "body": None}, _stable("5.1.0")],
            "",
            "5.3.0",
            ["5.3.0"],
            id="release without notes",
        ),
    ],
)
def test_promotes_with_one_edit(run_script, releases, version, promoted, noted):
    fake, error = run_script(releases, version=version)

    assert error is None
    [(command, notes)] = fake.edits
    assert command == [
        "gh", "release", "edit", f"v{promoted}",
        "--prerelease=false", "--latest", "--notes-file", "-",
    ]
    assert notes == "### Features\n\n" + "\n".join(f"* change of {v}" for v in noted)


@pytest.mark.parametrize(
    ("releases", "version", "reason"),
    [
        pytest.param(
            [_stable("5.10.0"), _release("5.9.0")], "", "No preview is newer", id="no preview left"
        ),
        pytest.param(
            [_release("5.2.0"), _stable("5.1.0")], "5.3.0", "no published release", id="unknown"
        ),
        pytest.param(
            [_release("5.2.0"), _stable("5.1.0")], "5.1.0", "already stable", id="already stable"
        ),
        pytest.param(
            [_stable("5.10.0"), _release("5.9.0")], "5.9.0", "older than", id="older than stable"
        ),
        pytest.param(
            [_release("5.2.0", asset_state=None), _stable("5.1.0")],
            "",
            "missing or incomplete",
            id="zip missing",
        ),
        pytest.param(
            [_release("5.2.0", asset_state="starter"), _stable("5.1.0")],
            "5.2.0",
            "missing or incomplete",
            id="zip incomplete",
        ),
    ],
)
def test_refusal_sends_no_edit(run_script, releases, version, reason):
    fake, error = run_script(releases, version=version)

    assert isinstance(error, SystemExit)
    assert reason in str(error)
    assert fake.edits == []


@pytest.mark.parametrize("failing_command", ["api", "release"])
def test_failed_gh_call_fails_the_script(run_script, failing_command):
    _, error = run_script(
        [_release("5.2.0"), _stable("5.1.0")], failing_command=failing_command
    )

    assert isinstance(error, subprocess.CalledProcessError)


@pytest.mark.parametrize(("previews", "warns"), [(19, False), (20, True)])
def test_count_warns_from_20_previews(run_script, capsys, previews, warns):
    releases = [_release(f"5.{minor}.0") for minor in range(previews, 0, -1)]

    fake, error = run_script([*releases, _stable("5.0.0"), _release("4.9.0")], "--count")

    assert error is None
    assert capsys.readouterr().out.startswith(f"::warning::{previews} previews") is warns
    assert fake.edits == []


@pytest.mark.parametrize(
    ("bodies", "expected"),
    [
        pytest.param(
            [NOTES_5_120_0, NOTES_5_0_0],
            """\
### BREAKING CHANGES

* power_devices.solar.entities.remaining_today_energy_forecast
is dropped by the v12 -> v13 config migration. A config that pointed it
somewhere other than Helman's own sensor was pointing at a worse number.

### Features

* Automation tab in the device-editor look
* Data and learning tab in the device-editor look

### Other

* refactor(solar)!: retire the remaining-today forecast entity setting""",
            id="real notes",
        ),
        pytest.param(
            [
                "### Reverts\n\n* r2\n\n### Performance Improvements\n\n* p2\n",
                "### Bug Fixes\n\n* b1\n* a1\n\n### Features\n\n* f1\n",
                "* o0\n\n### Bug Fixes\n\n* b0\n\n### Performance Improvements\n\n* p0\n",
            ],
            "### Features\n\n* f1\n\n### Bug Fixes\n\n* b1\n* a1\n* b0\n\n"
            "### Performance Improvements\n\n* p2\n* p0\n\n### Reverts\n\n* r2\n\n"
            "### Other\n\n* o0",
            id="section order, newest release first",
        ),
        pytest.param(
            [
                (f"### Bug Fixes\n\n* grid colour ([25ae668]({REPO_URL}/commit/25ae668)),"
                f" closes [#4ade80]({REPO_URL}/issues/4ade80) [hi#SoC](https://github.com/hi/issues/SoC)\n")
            ],
            "### Bug Fixes\n\n* grid colour",
            id="colour taken for an issue",
        ),
        pytest.param(
            [
                (f"### Features\n\n* show previews ([#908]({REPO_URL}/issues/908), [#910]({REPO_URL}/issues/910))"
                f" ([#913]({REPO_URL}/issues/913)) ([1111111]({REPO_URL}/commit/1111111))\n")
            ],
            "### Features\n\n* show previews",
            id="several issues in one pair of parentheses",
        ),
        pytest.param(
            [
                ("### BREAKING CHANGES\n\n* first\n\nsecond paragraph\n\n"
                "Claude-Session: https://example.com/session\n\n"
                "Co-authored-by: Someone <someone@example.com>\n* next\n")
            ],
            "### BREAKING CHANGES\n\n* first\n\nsecond paragraph\n* next",
            id="commit trailers dropped, paragraphs kept",
        ),
        pytest.param(
            [f"### Features\r\n\r\n* edited ([#1]({REPO_URL}/issues/1))\r\n", "### Features\n\n* b\n"],
            "### Features\n\n* edited\n* b",
            id="notes edited on the GitHub page",
        ),
    ],
)
def test_combined_notes(bodies, expected):
    assert promote_release.combine_notes(bodies) == expected
