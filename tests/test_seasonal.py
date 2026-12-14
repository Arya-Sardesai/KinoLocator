import json

import pytest

from datetime import date

from kinolocator.seasonal import DEFAULT_PATH, CollectionsError, load_collections, parse_collections, preview_image, set_preview_image, DEFAULT_ALT
from pathlib import Path

REPO_COLLECTIONS = Path(__file__).resolve().parent.parent / DEFAULT_PATH


def collection(**kw):
    c = {"id": "x", "name": "X", "start": "10-01", "end": "11-01", "accent": "#F07A2E", "rules": {"genres": ["Horror"]}}
    c.update(kw)
    return {"collections": [c]}


def test_repo_collections_file_is_valid():
    ids = [c["id"] for c in load_collections(REPO_COLLECTIONS)]
    assert "halloween" in ids and "holidays" in ids


@pytest.mark.parametrize("change, message", [
    ({"start": "11-02"}, "start comes after end"),
    ({"start": "2026-10-01"}, "both have a year"),
    ({"end": "02-30"}, "not a real date"),
    ({"accent": "orange"}, "#RRGGBB"),
    ({"rules": {"genre": ["Horror"]}}, "unknown rule"),
    ({"rules": {"late_from_hour": 24}}, "0 to 23"),
    ({"rules": {"tmdb_ids": ["948"]}}, "TMDB ids"),
    ({"colour": "#000000"}, "unknown field"),
    ({"strip": {"until": "11-02"}}, "between start and end"),
    ({"strip": {"until": "2026-10-31"}}, "year only if"),
    ({"strip": {"heading": ""}}, "non-empty string"),
    ({"strip": {"title": "X"}}, "strip: unknown field"),
    ({"snow": "yes"}, "true or false"),
    ({"icons": {"chip": "tree"}}, "expected one of"),
    ({"icons": {"dot": "star"}}, "icons: unknown field"),
    ({"decorations": "easter"}, "decorations: expected one of"),
    ({"decorations": True}, "decorations: expected one of"),
])
def test_rejects_bad_entries(change, message):
    with pytest.raises(CollectionsError, match=message):
        parse_collections(collection(**change))


def test_rejects_duplicate_ids():
    data = collection()
    data["collections"].append(dict(data["collections"][0]))
    with pytest.raises(CollectionsError, match="duplicate"):
        parse_collections(data)


def test_load_invalid_json_names_the_file(tmp_path):
    path = tmp_path / "collections.json"
    path.write_text("{", "utf-8")
    with pytest.raises(CollectionsError, match="collections.json: invalid JSON"):
        load_collections(path)


INDEX = Path(__file__).resolve().parent.parent / "web" / "index.html"
HOLIDAYS = [c for c in load_collections(REPO_COLLECTIONS) if c["id"] == "holidays"]


@pytest.mark.parametrize("today, image", [
    ("2026-11-30", "og-image.jpg"),
    ("2026-12-01", "og-image-holidays.jpg"),
    ("2026-12-31", "og-image-holidays.jpg"),
    ("2027-01-01", "og-image.jpg"),
])
def test_preview_image_follows_the_collection_dates(today, image):
    assert preview_image(HOLIDAYS, date.fromisoformat(today), {"og-image-holidays.jpg"})[0] == image


def test_preview_image_needs_the_file():
    assert preview_image(HOLIDAYS, date(2026, 12, 13), set()) == ("og-image.jpg", None)


def test_set_preview_image_rewrites_both_tags_and_is_reversible():
    html = INDEX.read_text("utf-8")
    image, alt = preview_image(HOLIDAYS, date(2026, 12, 13), {"og-image-holidays.jpg"})
    seasonal = set_preview_image(html, image, alt)
    assert seasonal.count("/KinoLocator/og-image-holidays.jpg\"") == 2
    assert "og-image.jpg" not in seasonal
    assert seasonal.count("Christmas at Vancouver's independent cinemas") == 2
    assert seasonal.count("strung with holiday lights") == 2
    assert set_preview_image(seasonal, image, alt) == seasonal
    assert set_preview_image(seasonal, "og-image.jpg", None) == html


def test_default_alt_matches_index_html():
    assert INDEX.read_text("utf-8").count(f'content="{DEFAULT_ALT}"') == 2


def test_every_seasonal_image_names_a_collection():
    # Each og-image-<id>.jpg in web/ belongs to a collection.
    ids = {c["id"] for c in load_collections(REPO_COLLECTIONS)}
    for p in INDEX.parent.glob("og-image-*.jpg"):
        assert p.stem.removeprefix("og-image-") in ids, p.name
