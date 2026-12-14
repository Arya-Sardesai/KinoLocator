"""Seasonal collections: web/collections.json, read by the page.

    {
      "collections": [
        {
          "id": "halloween",
          "name": "Halloween",
          "start": "10-01", "end": "11-01",
          "accent": "#F07A2E",
          "strip": {"heading": "Halloween at Vancouver's independent cinemas", "until": "10-31"},
          "rules": {
            "genres": ["Horror"],
            "title_keywords": ["live score"],
            "late_from_hour": 22,
            "tmdb_ids": [948]
          }
        }
      ]
    }

start and end are inclusive Vancouver dates, either "MM-DD" (every year) or
"YYYY-MM-DD" (that year only); start must not come after end. While today
falls in that range the page shows the collection as a chip on the shelf;
ticking it filters the shelf and the map to its listings. Its accent (a
#RRGGBB hex) colours only its own chip and strip; times and lit map dots stay
amber.

While a collection is active the shelf also opens with its strip: its
screenings from now to strip.until (inclusive, same date form as start and
end, between them; default end), headed by strip.heading (default "<name> at
Vancouver's independent cinemas"). Tapping the heading ticks the collection.
strip is optional.

snow (optional, a boolean) draws gently falling snow over the map while the
collection is active: on a canvas above the tiles and below the venue dots and
labels, never over the shelf. The map has a "Snow" toggle, remembered in the
browser; anyone who prefers reduced motion gets no snow and no toggle.

icons (optional) names small line icons drawn in the collection's accent:
chip, on its chip; badge, on map dots for cinemas with one of its screenings
still to come on the picked day, and beside its films on the shelf. Each is
"snowflake" or "star".

decorations (optional) names a set of line-art decorations that web/app.js
draws while the collection is active, and only then: "holidays" is string
lights along the top of the map, Santa and a snowman in the shelf header
(when they fit), tiny pine trees for the timeline's showtime marks, and a
garland and holly sprig on the collection's strip.

A listing belongs to a collection when it is dated (Vancouver) within this
year's start..end and any rule matches. The date comes first, so a title
word alone doesn't pull in a screening from outside the season ("Bitter
Christmas" on 2 January is not in Holidays, 12-01 to 12-31). The rules:

* genres: a TMDB genre of its film, by name ("Horror", "Family");
* title_keywords: a word or phrase in its listed or TMDB title, ignoring case
  and accents and matched on word boundaries ("elf" doesn't match "itself");
* late_from_hour: it starts at this hour or later (0-23), or before 4 AM;
* tmdb_ids: its film is one of these TMDB ids.

Validated by the tests, like overrides.json. Top-level keys starting with "_"
are ignored, for comments.
"""

from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

DEFAULT_PATH = Path("web") / "collections.json"
_FIELDS = {"id", "name", "start", "end", "accent", "rules", "note", "strip", "snow", "icons", "decorations"}
_ICON_SLOTS = {"chip", "badge"}
_ICONS = {"snowflake", "star"}  # drawn by web/app.js (ICONS)
_DECORATIONS = {"holidays"}  # drawn by web/app.js (DECOR)
_STRIP = {"heading", "until"}
_RULES = {"genres", "title_keywords", "late_from_hour", "tmdb_ids"}
_DATE = re.compile(r"^(?:(\d{4})-)?(\d{2})-(\d{2})$")
_HEX = re.compile(r"^#[0-9A-Fa-f]{6}$")
_ID = re.compile(r"^[a-z0-9][a-z0-9_-]*$")


class CollectionsError(ValueError):
    pass


def _date_key(value: Any, where: str) -> tuple[int | None, int, int]:
    m = _DATE.match(value) if isinstance(value, str) else None
    if not m:
        raise CollectionsError(f"{where}: expected \"MM-DD\" or \"YYYY-MM-DD\", got {value!r}")
    year = int(m[1]) if m[1] else None
    try:
        date(year or 2024, int(m[2]), int(m[3]))  # 2024: a leap year, so 02-29 is allowed
    except ValueError as e:
        raise CollectionsError(f"{where}: not a real date: {value!r}") from e
    return year, int(m[2]), int(m[3])


def _strings(value: Any, where: str) -> list[str]:
    if not isinstance(value, list) or not value or not all(isinstance(v, str) and v.strip() for v in value):
        raise CollectionsError(f"{where}: expected a non-empty list of strings")
    return value


def parse_collections(data: Any) -> list[dict[str, Any]]:
    if not isinstance(data, dict) or not isinstance(data.get("collections"), list):
        raise CollectionsError("expected an object with a \"collections\" list")
    seen: set[str] = set()
    out = []
    for i, c in enumerate(data["collections"]):
        where = f"collections[{i}]"
        if not isinstance(c, dict):
            raise CollectionsError(f"{where}: expected an object")
        where = f"collection {c.get('id', i)!r}"
        if extra := set(c) - _FIELDS:
            raise CollectionsError(f"{where}: unknown field(s) {sorted(extra)}; allowed: {sorted(_FIELDS)}")
        if not isinstance(c.get("id"), str) or not _ID.match(c["id"]):
            raise CollectionsError(f"{where}: \"id\" must be lower-case letters, digits, - or _")
        if c["id"] in seen:
            raise CollectionsError(f"{where}: duplicate id")
        seen.add(c["id"])
        if not isinstance(c.get("name"), str) or not c["name"].strip():
            raise CollectionsError(f"{where}: \"name\" must be a non-empty string")
        start, end = _date_key(c.get("start"), f"{where} start"), _date_key(c.get("end"), f"{where} end")
        if (start[0] is None) != (end[0] is None):
            raise CollectionsError(f"{where}: start and end must both have a year or both leave it out")
        if (start[0] or 0, start[1], start[2]) > (end[0] or 0, end[1], end[2]):
            raise CollectionsError(f"{where}: start comes after end")
        if not isinstance(c.get("accent"), str) or not _HEX.match(c["accent"]):
            raise CollectionsError(f"{where}: \"accent\" must be a #RRGGBB colour")
        if "strip" in c:
            strip = c["strip"]
            if not isinstance(strip, dict):
                raise CollectionsError(f"{where} strip: expected an object")
            if extra := set(strip) - _STRIP:
                raise CollectionsError(f"{where} strip: unknown field(s) {sorted(extra)}; allowed: {sorted(_STRIP)}")
            if "heading" in strip and (not isinstance(strip["heading"], str) or not strip["heading"].strip()):
                raise CollectionsError(f"{where} strip heading: must be a non-empty string")
            if "until" in strip:
                until = _date_key(strip["until"], f"{where} strip until")
                if (until[0] is None) != (start[0] is None):
                    raise CollectionsError(f"{where} strip until: give a year only if start and end do")
                key = lambda d: (d[0] or 0, d[1], d[2])
                if not key(start) <= key(until) <= key(end):
                    raise CollectionsError(f"{where} strip until: must fall between start and end")
        if "snow" in c and not isinstance(c["snow"], bool):
            raise CollectionsError(f"{where} snow: expected true or false")
        if "decorations" in c and c["decorations"] not in _DECORATIONS:
            raise CollectionsError(f"{where} decorations: expected one of {sorted(_DECORATIONS)}, got {c['decorations']!r}")
        if "icons" in c:
            icons = c["icons"]
            if not isinstance(icons, dict) or not icons:
                raise CollectionsError(f"{where} icons: expected an object with chip and/or badge")
            if extra := set(icons) - _ICON_SLOTS:
                raise CollectionsError(f"{where} icons: unknown field(s) {sorted(extra)}; allowed: {sorted(_ICON_SLOTS)}")
            for slot, name in icons.items():
                if name not in _ICONS:
                    raise CollectionsError(f"{where} icons {slot}: expected one of {sorted(_ICONS)}, got {name!r}")
        rules = c.get("rules")
        if not isinstance(rules, dict) or not rules:
            raise CollectionsError(f"{where}: \"rules\" must be an object with at least one rule")
        if extra := set(rules) - _RULES:
            raise CollectionsError(f"{where}: unknown rule(s) {sorted(extra)}; allowed: {sorted(_RULES)}")
        for key in ("genres", "title_keywords"):
            if key in rules:
                _strings(rules[key], f"{where} {key}")
        if "late_from_hour" in rules:
            h = rules["late_from_hour"]
            if not isinstance(h, int) or isinstance(h, bool) or not 0 <= h <= 23:
                raise CollectionsError(f"{where} late_from_hour: expected a whole hour, 0 to 23")
        if "tmdb_ids" in rules:
            ids = rules["tmdb_ids"]
            if not isinstance(ids, list) or not ids or not all(isinstance(x, int) and not isinstance(x, bool) and x > 0 for x in ids):
                raise CollectionsError(f"{where} tmdb_ids: expected a non-empty list of TMDB ids")
        out.append(c)
    return out


def load_collections(path: Path = DEFAULT_PATH) -> list[dict[str, Any]]:
    """Read and validate a collections file; a missing file means none."""
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text("utf-8"))
    except json.JSONDecodeError as e:
        raise CollectionsError(f"{path}: invalid JSON: {e}") from e
    try:
        return parse_collections(data)
    except CollectionsError as e:
        raise CollectionsError(f"{path}: {e}") from e


# --- link preview ---------------------------------------------------------------
#
# The page's og:image and twitter:image are static HTML, so the deploy picks
# them by date: while a collection is active and web/og-image-<id>.jpg exists,
# `python -m kinolocator.seasonal web` points both tags (and their alt text)
# at it; otherwise they stay on og-image.jpg. Run on the copy being deployed,
# after the data files are copied in (.github/workflows/pages.yml, scrape.yml).

# BC has kept UTC-7 all year since 2026-11-01. A fixed offset, because a
# runner's time-zone data may predate the change.
_VANCOUVER = timezone(timedelta(hours=-7))
_DEFAULT_IMAGE = "og-image.jpg"
# og-image.jpg's alt text, as web/index.html has it (a test keeps them equal).
DEFAULT_ALT = "A dark map of Metro Vancouver with lit dots at the cinemas showing films, beside a list of tonight's screenings."
_META = re.compile(r'(<meta (?:property="og|name="twitter):image(:alt)?" content=")([^"]*)(")')


def _on(value: str, year: int) -> str:
    return value if len(value) == 10 else f"{year}-{value}"


def active_collections(collections: list[dict[str, Any]], today: date) -> list[dict[str, Any]]:
    """Collections whose start..end (inclusive) holds today, as the page decides."""
    t = today.isoformat()
    return [c for c in collections if _on(c["start"], today.year) <= t <= _on(c["end"], today.year)]


def preview_image(collections: list[dict[str, Any]], today: date, available: set[str]) -> tuple[str, str | None]:
    """The link-preview image for today and, for a seasonal one, its alt text."""
    for c in active_collections(collections, today):
        name = f"og-image-{c['id']}.jpg"
        if name in available:
            heading = (c.get("strip") or {}).get("heading") or f"{c['name']} at Vancouver's independent cinemas"
            # Said of the picture as taken: web/og-image-<id>.jpg is a
            # screenshot of the site with the collection's decorations up.
            strung = " strung with holiday lights" if c.get("decorations") == "holidays" else ""
            santa = " and Santa's sleigh" if c.get("decorations") == "holidays" else ""
            return name, (f"A dark map of Metro Vancouver{strung}, with lit dots at the cinemas showing films, beside the day's "
                          f"listings{santa}, headed by “{heading}”.")
    return _DEFAULT_IMAGE, None


def set_preview_image(html: str, image: str, alt: str | None) -> str:
    """Point index.html's og:image and twitter:image at image, with alt (default: og-image.jpg's) as their alt text."""
    found = {"image": 0, "alt": 0}

    def swap(m: re.Match[str]) -> str:
        if m[2]:
            found["alt"] += 1
            return m[1] + _escape(alt or DEFAULT_ALT) + m[4]
        found["image"] += 1
        return m[1] + m[3].rsplit("/", 1)[0] + "/" + image + m[4]

    out = _META.sub(swap, html)
    if found["image"] != 2 or found["alt"] != 2:
        raise CollectionsError("index.html: expected og:image, og:image:alt, twitter:image and twitter:image:alt meta tags")
    return out


def _escape(text: str) -> str:
    return text.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;")


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Pick the link-preview image for today's season in a web/ copy.")
    parser.add_argument("web", type=Path, help="the site directory to deploy (its index.html is rewritten)")
    parser.add_argument("--today", type=date.fromisoformat, help="Vancouver date, YYYY-MM-DD (default: now)")
    args = parser.parse_args(argv)
    today = args.today or datetime.now(_VANCOUVER).date()
    collections = load_collections(args.web / "collections.json")
    available = {p.name for p in args.web.glob("og-image-*.jpg")}
    image, alt = preview_image(collections, today, available)
    index = args.web / "index.html"
    index.write_text(set_preview_image(index.read_text("utf-8"), image, alt), "utf-8")
    print(f"{today}: link preview {image}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
