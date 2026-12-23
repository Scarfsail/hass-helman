"""Promote a preview release to stable, or warn when too many previews wait.

Every release starts as a GitHub pre-release. Promoting clears that flag and
replaces the notes with those of all previews since the latest stable release.
Nothing is built again. The Promote workflow runs it; an empty ``VERSION`` means
the newest preview:

    VERSION=5.133.0 python3 scripts/promote_release.py

The release job runs it with ``--count``, which only prints a warning.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from typing import NoReturn

ASSET_NAME = "helman.zip"
# The Marketplace reads only the 30 newest releases.
PREVIEW_WARNING_COUNT = 20

LEADING_SECTIONS = (
    "BREAKING CHANGES",
    "Features",
    "Bug Fixes",
    "Performance Improvements",
)
OTHER_SECTION = "Other"

_VERSION_HEADING = re.compile(r"\A##? .*")
_SECTION_HEADING = re.compile(r"^### (.+)$", re.MULTILINE)
_TRAILER = re.compile(
    r"\n*^(?:co-authored-by|claude-session):.*$", re.IGNORECASE | re.MULTILINE
)
# Anything after a `#` counts as an issue, a colour such as `#facc15` included.
_ISSUE_OR_COMMIT_LINK = r"\[(?:[^\]\s]*#[^\]\s]+|[0-9a-f]{7,})\]\([^)\s]+\)"
_LINKS_AT_LINE_END = re.compile(
    rf"(?: ?\({_ISSUE_OR_COMMIT_LINK}(?:, ?{_ISSUE_OR_COMMIT_LINK})*\)"
    rf"|, closes(?: {_ISSUE_OR_COMMIT_LINK})+)+$",
    re.MULTILINE,
)


def gh(*args: str, stdin: str | None = None) -> str:
    return subprocess.run(
        ["gh", *args], input=stdin, stdout=subprocess.PIPE, text=True, check=True
    ).stdout


def version_of(release: dict) -> tuple[int, ...]:
    return tuple(int(part) for part in release["tag_name"].removeprefix("v").split("."))


def fetch_releases() -> list[dict]:
    """Return the published releases, the highest version first."""
    pages = json.loads(
        gh("api", "--paginate", "--slurp", "repos/{owner}/{repo}/releases?per_page=100")
    )
    releases = [release for page in pages for release in page if not release["draft"]]
    return sorted(releases, key=version_of, reverse=True)


def refuse(reason: str) -> NoReturn:
    sys.exit(f"::error::{reason}")


def select_preview(
    releases: list[dict], stable: dict, previews: list[dict], wanted: str
) -> dict:
    """Return the preview to promote; an empty ``wanted`` means the newest one."""
    if wanted:
        tag = f"v{wanted.removeprefix('v')}"
        release = next((r for r in releases if r["tag_name"] == tag), None)
        if release is None:
            refuse(f"There is no published release {tag}.")
        if not release["prerelease"]:
            refuse(f"{tag} is already stable.")
        if release not in previews:
            refuse(f"{tag} is older than the latest stable release {stable['tag_name']}.")
    elif previews:
        release = previews[0]
    else:
        refuse(f"No preview is newer than the latest stable release {stable['tag_name']}.")

    if not any(
        asset["name"] == ASSET_NAME and asset["state"] == "uploaded"
        for asset in release["assets"]
    ):
        refuse(f"{ASSET_NAME} of {release['tag_name']} is missing or incomplete.")
    return release


def combine_notes(bodies: list[str]) -> str:
    """Merge release notes section by section, without hashes and issue links."""
    sections: dict[str, list[str]] = {}
    for body in bodies:
        # Notes edited on the GitHub page come back with CRLF line ends.
        text = "\n".join(body.splitlines())
        for pattern in (_VERSION_HEADING, _TRAILER, _LINKS_AT_LINE_END):
            text = pattern.sub("", text)
        before_sections, *rest = _SECTION_HEADING.split(text)
        for title, lines in (
            *zip(rest[::2], rest[1::2]),
            (OTHER_SECTION, before_sections),
        ):
            if lines.strip():
                sections.setdefault(title, []).append(lines.strip())

    further = [t for t in sections if t not in (*LEADING_SECTIONS, OTHER_SECTION)]
    return "\n\n".join(
        f"### {title}\n\n" + "\n".join(sections[title])
        for title in (*LEADING_SECTIONS, *further, OTHER_SECTION)
        if title in sections
    )


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--count",
        action="store_true",
        help="only warn when many previews wait for a promotion",
    )
    args = parser.parse_args(argv)

    releases = fetch_releases()
    stable = next(release for release in releases if not release["prerelease"])
    previews = releases[: releases.index(stable)]

    if args.count:
        if len(previews) >= PREVIEW_WARNING_COUNT:
            print(
                f"::warning::{len(previews)} previews since the stable release"
                f" {stable['tag_name']}. Run the Promote workflow before there are 30,"
                " or Helman can no longer be installed from a link."
            )
        return

    release = select_preview(
        releases, stable, previews, os.environ.get("VERSION", "").strip()
    )
    # Every release above the latest stable one is a preview, newest first.
    # GitHub returns null for empty notes.
    notes = combine_notes([r["body"] or "" for r in previews[previews.index(release) :]])
    tag = release["tag_name"]
    gh(
        "release", "edit", tag, "--prerelease=false", "--latest", "--notes-file", "-",
        stdin=notes,
    )
    print(f"Promoted {tag} to stable.")


if __name__ == "__main__":
    main()
