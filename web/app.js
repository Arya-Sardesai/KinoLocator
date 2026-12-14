/* Kinolocator tonight view. Plain JS, no build step.
 *
 * Reads showtimes.json and manual_listings.json (copied next to this file at
 * deploy time by the GitHub Pages workflows), venues.json, memberships.json and
 * collections.json (seasonal collections, see kinolocator/seasonal.py).
 *
 * Venues come in three kinds (venues.json "listings"): scraped (the default),
 * "hand_entered" (times only from manual_listings.json) and "link_out"
 * (Cineplex, Landmark: a hollow dot whose card links to the venue's own showtimes page;
 * none of its data is copied, and it is left out of every venue count).
 *
 * Times: every showtime's `start` carries its Vancouver offset
 * ("2026-10-19T19:00:00-07:00"), so wall-clock times and dates are read from
 * the string itself rather than through the browser's time-zone data, which
 * may predate BC's move to permanent UTC-7 on 2026-11-01. "Now" in Vancouver
 * uses the offset of the showtime nearest to now for the same reason.
 *
 * Testing: ?at=2026-10-19T18:10 pretends it is that Vancouver time.
 */
(function () {
  "use strict";

  var EVENING = 17 * 60; // 5 PM, minutes after midnight: "Today" becomes "Tonight"
  // The scrubber runs from the day's first screening to its last, each
  // rounded out to the hour; a day with none gets 5 PM to midnight.
  var EMPTY_RANGE = { start: 17 * 60, end: 24 * 60 };
  var CARRY_ON_BELOW = 8; // fewer than this left tonight: carry on into the next day
  var DAYS_AHEAD = 7; // the day row: today and the next six days
  var STORAGE_KEY = "kinolocator.memberships";
  var DAY_MS = 86400000;
  // Shown as tags only when they say something: DCP is the everyday format.
  var EVERYDAY_FORMATS = { DCP: true, Digital: true };
  var LANGUAGE_NAMES = { cn: "Cantonese", zh: "Mandarin", xx: "No dialogue" };
  // The filter menu's formats, and its one-tap language group.
  var FILTER_FORMATS = ["35mm", "70mm"];
  var SOUTH_ASIAN = ["hi", "ta", "te", "kn", "ml", "pa"];
  var RARE_MAX = 8; // screenings in "Rare formats coming up"
  // Film admission in BC carries GST only (no PST). Used to compare a venue
  // that lists prices before GST with venues whose prices include it.
  var GST_RATE = 0.05;
  // TMDB images; posters use its small sizes (w92/w154 in the shelf, w185/w342 in details).
  var TMDB_IMAGES = "https://image.tmdb.org/t/p/";
  var POSTER_WIDTH = 54; // px, in the shelf
  var HOOK_MAX = 160; // characters of synopsis under a shelf listing
  // Words that end in a full stop without ending the sentence ("Dr. Mabuse", "St. Louis").
  var ABBREVIATIONS = /(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|St|Mt|Ft|Jr|Sr|Prof|Rev|Fr|Gen|Col|Capt|Lt|Sgt|Gov|Sen|Rep|Pres|No|Vol|vs|etc|approx|ca|Inc|Co|Ltd|U\.S|U\.K|L\.A|D\.C|N\.Y)\.$/;

  var state = {
    shows: [], // parsed showtimes
    films: {}, // tmdb_id -> TMDB details (showtimes.json "films")
    detail: null, // filmKey of the open detail view
    venues: {}, // id -> venue (venues.json, plus any id only seen in the data)
    venueOrder: [],
    status: {}, // id -> showtimes.json venues[id]
    memberships: [],
    selected: {}, // membership id -> true
    sort: "time", // "time", "price" or "near"
    here: null, // { lat, lng } once the viewer has shared their location for "Near me"
    venueFilter: null,
    langs: {}, // language code -> true: show only listings in these (none = all)
    formats: {}, // "35mm" / "70mm" -> true: show only these formats (none = all)
    collections: [], // collections.json, all of them; active() picks today's
    collection: null, // id of the ticked collection, if any
    stripOpen: {}, // collection id -> true: its strip shows every screening
    hotVenue: null,
    day: null, // the day picked in the day row, "YYYY-MM-DD"; null = today
    scrub: null, // minutes after midnight chosen on the scrubber; null = now (today) or the day's first film
    range: EMPTY_RANGE, // the scrubber's range as last drawn, { start, end } in minutes after midnight
    offset: null, // Vancouver UTC offset in minutes, e.g. -420
    now: null, // { ms, date: "YYYY-MM-DD", minutes }
    pinnedNow: null, // ?at= override, in ms
    generatedAt: null,
  };

  var els = {};
  var map = null;
  var markers = {}; // venue id -> Leaflet marker
  var linkOuts = {}; // link-out venue id -> its hollow marker (never lit, never counted)
  var groups = {}; // "id+id" -> Leaflet marker standing in for venues whose dots overlap
  var mergedInto = {}; // venue id -> its group's key, while merged
  var displayNames = null;

  // --- small helpers -------------------------------------------------------

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function parseWall(iso) {
    var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(iso || "");
    if (!m) return null;
    var offset = null;
    if (m[4] === "Z") offset = 0;
    else if (m[4]) offset = (m[4][0] === "-" ? -1 : 1) * (parseInt(m[4].slice(1, 3), 10) * 60 + parseInt(m[4].slice(4), 10));
    return { date: m[1], minutes: parseInt(m[2], 10) * 60 + parseInt(m[3], 10), offset: offset, ms: Date.parse(iso) };
  }

  // Wall-clock date and minutes in Vancouver for an instant.
  function wallAt(ms) {
    var d = new Date(ms + state.offset * 60000);
    return { ms: ms, date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
  }

  function addDays(date, n) {
    return new Date(Date.parse(date + "T00:00:00Z") + n * DAY_MS).toISOString().slice(0, 10);
  }

  function clockParts(minutes) {
    var h = Math.floor(minutes / 60) % 24;
    var m = minutes % 60;
    return { hm: (h % 12 || 12) + ":" + (m < 10 ? "0" : "") + m, ampm: h < 12 ? "AM" : "PM" };
  }

  function clock(minutes) {
    var p = clockParts(minutes);
    return p.hm + " " + p.ampm;
  }

  // "Mon 19 Oct"
  function dayLabel(date) {
    var d = new Date(date + "T12:00:00Z");
    var part = function (opts) { return d.toLocaleDateString("en-GB", Object.assign({ timeZone: "UTC" }, opts)); };
    return part({ weekday: "short" }) + " " + part({ day: "numeric" }) + " " + part({ month: "short" });
  }

  // "Thu 22", for the day row
  function dayShort(date) {
    var d = new Date(date + "T12:00:00Z");
    return d.toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short" }) + " " + d.getUTCDate();
  }

  // "Thursday 22 October", for screen readers
  function dayLong(date) {
    return new Date(date + "T12:00:00Z").toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" });
  }

  function whenLabel(ms) {
    var w = wallAt(ms);
    var today = state.now.date;
    var day = w.date === today ? "today" : w.date === addDays(today, -1) ? "yesterday" : dayLabel(w.date);
    return day + " at " + clock(w.minutes);
  }

  function agoLabel(ms) {
    var min = Math.max(0, Math.round((state.now.ms - ms) / 60000));
    if (min < 2) return "just now";
    if (min < 60) return min + " min ago";
    var h = Math.round(min / 60);
    if (h < 36) return h + " h ago";
    return Math.round(h / 24) + " days ago";
  }

  // "hollywoodtheatre.ca" from "https://www.hollywoodtheatre.ca/events/x"
  function hostOf(url) {
    var m = /^https?:\/\/(?:www\.)?([^\/?#:]+)/i.exec(url || "");
    return m ? m[1] : "the source";
  }

  function money(x) {
    if (x === 0) return "Free";
    return "$" + (Math.round(x) === x ? String(x) : x.toFixed(2));
  }

  function languageName(code) {
    if (LANGUAGE_NAMES[code]) return LANGUAGE_NAMES[code];
    try {
      displayNames = displayNames || new Intl.DisplayNames(["en"], { type: "language" });
      return displayNames.of(code) || code;
    } catch (e) {
      return code;
    }
  }

  // The one language a listing is tagged with: the language it's screened in
  // when that is a single one (so a Telugu dub of a Tamil film says Telugu),
  // else the film's original language, else the first screening language.
  function mainLanguage(show) {
    var screened = show.screening_language || [];
    if (screened.length === 1) return screened[0];
    return show.original_language || screened[0] || null;
  }

  function storageGet() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      var ids = raw ? JSON.parse(raw) : [];
      return Array.isArray(ids) ? ids : [];
    } catch (e) {
      return [];
    }
  }

  function storageSet(ids) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
    } catch (e) {
      /* private mode or storage blocked: ticks just won't persist */
    }
  }

  function fetchJSON(url) {
    return fetch(url, { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error(url + ": HTTP " + r.status);
      return r.json();
    });
  }

  // --- time -------------------------------------------------------------------

  function updateNow() {
    var ms = state.pinnedNow != null ? state.pinnedNow : Date.now();
    state.now = wallAt(ms);
  }

  // Vancouver's offset now, taken from the showtime nearest to now.
  function pickOffset(nowMs) {
    var best = null;
    state.shows.forEach(function (s) {
      if (s.offset == null) return;
      var d = Math.abs(s.ms - nowMs);
      if (!best || d < best.d) best = { d: d, offset: s.offset };
    });
    if (best) return best.offset;
    return -new Date(nowMs).getTimezoneOffset(); // last resort: the viewer's own zone
  }

  // --- days -------------------------------------------------------------------

  function selectedDay() { return state.day || state.now.date; }

  function dayChoices() {
    var out = [];
    for (var i = 0; i < DAYS_AHEAD; i++) out.push(addDays(state.now.date, i));
    return out;
  }

  // A ?date= that the day row offers (today to six days on), else null.
  function validDay(date) {
    return date && /^\d{4}-\d{2}-\d{2}$/.test(date) && dayChoices().indexOf(date) > 0 ? date : null;
  }

  // The picked day and the filters go in the URL, so a link opens the same
  // view; today and "no filter" leave theirs out.
  function syncURL() {
    if (!window.history || !history.replaceState) return;
    var params = new URLSearchParams(window.location.search);
    if (state.day) params.set("date", state.day);
    else params.delete("date");
    var langs = Object.keys(state.langs).sort(), formats = Object.keys(state.formats).sort();
    if (langs.length) params.set("lang", langs.join(","));
    else params.delete("lang");
    if (formats.length) params.set("format", formats.join(","));
    else params.delete("format");
    if (state.collection) params.set("collection", state.collection);
    else params.delete("collection");
    if (state.detail) params.set("film", filmParam(state.detail));
    else params.delete("film");
    var q = params.toString();
    history.replaceState(null, "", window.location.pathname + (q ? "?" + q : "") + window.location.hash);
  }

  function pickDay(date) {
    state.day = date === state.now.date ? null : date;
    state.scrub = null;
    syncURL();
    render();
    els.shelfBody.scrollTop = 0;
  }

  // --- filters -------------------------------------------------------------------

  // Whether a listing passes the language and format filters. Its language is
  // the one its tag shows (mainLanguage).
  function passes(s) {
    if (state.collection && !inCollection(s, collectionById(state.collection))) return false;
    if (Object.keys(state.formats).length && !state.formats[s.format]) return false;
    if (Object.keys(state.langs).length && !state.langs[mainLanguage(s)]) return false;
    return true;
  }

  // --- seasonal collections ------------------------------------------------------

  // A collection's dates as this year's "YYYY-MM-DD": "MM-DD" dates recur
  // every year, "YYYY-MM-DD" ones are that year only. until is the last day
  // its strip lists (strip.until, else end).
  function windowOf(c) {
    var year = state.now.date.slice(0, 5);
    var on = function (d) { return d.length === 5 ? year + d : d; };
    return { start: on(c.start), end: on(c.end), until: on((c.strip && c.strip.until) || c.end) };
  }

  // Whether today (Vancouver) falls in a collection's inclusive start..end.
  function isActive(c) {
    var w = windowOf(c), today = state.now.date;
    return w.start <= today && today <= w.end;
  }

  function activeCollections() { return state.collections.filter(isActive); }

  function collectionById(id) {
    return activeCollections().filter(function (c) { return c.id === id; })[0] || null;
  }

  function hasWord(text, phrase) {
    var t = " " + fold(text).replace(/[^a-z0-9'’-]+/g, " ") + " ";
    var p = " " + fold(phrase).replace(/[^a-z0-9'’-]+/g, " ").trim() + " ";
    return t.indexOf(p) >= 0;
  }

  // A listing dated within the collection's start..end (this year's) is in it
  // when any rule matches (see kinolocator/seasonal.py). The date comes first:
  // "Bitter Christmas" on 2 January matches "christmas" but isn't a holiday film.
  function inCollection(s, c) {
    if (!c) return true;
    var w = windowOf(c);
    if (s.date < w.start || s.date > w.end) return false;
    var r = c.rules || {};
    var film = filmOf(s);
    if (r.tmdb_ids && s.tmdb_id != null && r.tmdb_ids.indexOf(Number(s.tmdb_id)) >= 0) return true;
    if (r.genres && film && (film.genres || []).some(function (g) { return r.genres.indexOf(g) >= 0; })) return true;
    if (r.late_from_hour != null && (s.minutes >= r.late_from_hour * 60 || s.minutes < 4 * 60)) return true;
    if (r.title_keywords) {
      var titles = [s.title, film && film.title, film && film.original_title];
      if (r.title_keywords.some(function (k) { return titles.some(function (t) { return t && hasWord(t, k); }); })) return true;
    }
    return false;
  }

  // A collection's accent colours only its own chip and strip (--chip-accent,
  // --season); times, lit dots and the rest of the page stay amber.
  function renderCollections() {
    els.collections.innerHTML = activeCollections().map(function (c) {
      var on = state.collection === c.id;
      var icon = c.icons && ICONS[c.icons.chip];
      return '<button type="button" class="collection-chip' + (icon ? " has-icon" : "") + '" data-collection="' + esc(c.id) + '" aria-pressed="' + on + '" style="--chip-accent:' + esc(c.accent) + '"' +
        (c.note ? ' title="' + esc(c.note) + '"' : "") + ">" + (icon ? iconSVG(c.icons.chip) : "") + esc(c.name) + "</button>";
    }).join("");
  }

  // The strip at the top of the shelf, one per active collection: its
  // screenings from now to strip.until, in date order, whatever the day,
  // venue or filters picked. The first few show; the rest behind a button.
  var STRIP_ROWS = 4;

  function stripHTML(c) {
    var until = windowOf(c).until;
    var shows = state.shows.filter(function (s) { return s.ms >= state.now.ms && s.date <= until && inCollection(s, c); });
    if (!shows.length) return "";
    var open = state.stripOpen[c.id] || shows.length <= STRIP_ROWS + 1;
    var on = state.collection === c.id;
    var heading = (c.strip && c.strip.heading) || c.name + " at Vancouver's independent cinemas";
    var chipIcon = c.icons && ICONS[c.icons.chip];
    var holly = c.decorations === "holidays"; // its strip gets a garland, and holly for the icon
    var count = shows.length + (shows.length === 1 ? " screening" : " screenings") + " to " + dayLabel(until).replace(/^\S+ /, "");
    var rows = (open ? shows : shows.slice(0, STRIP_ROWS)).map(function (s) {
      var v = state.venues[s.venue_id];
      var film = filmOf(s);
      var title = film ? film.title : s.title;
      var venue = v.short_name || v.name;
      var url = s.hand_entered ? (/^https?:\/\//i.test(s.source_url || "") ? s.source_url : null) : s.ticket_url || v.url;
      var when = s.date === state.now.date ? "Today" : s.date === addDays(state.now.date, 1) ? "Tomorrow" : dayLabel(s.date);
      return '<li class="season-row">' +
        '<span class="season-when">' + esc(when) + '<time datetime="' + esc(s.start) + '">' + esc(clock(s.minutes)) + "</time></span>" +
        '<span class="season-what"><button type="button" class="season-title" data-film="' + esc(filmKey(s)) + '" title="' + esc(s.title) + '">' + esc(title) + "</button>" +
          "<small>" + esc(venue) + "</small></span>" +
        (url ? '<a class="season-book" href="' + esc(url) + '" target="_blank" rel="noopener" aria-label="' +
          esc((s.hand_entered ? "Details for " : "Book ") + title + " at " + venue) + '">' + (s.hand_entered ? "Details" : "Book") + " ↗</a>" : "<span></span>") +
        "</li>";
    }).join("");
    return '<section class="season' + (holly ? " has-garland" : "") + '" style="--season:' + esc(c.accent) + '" aria-label="' + esc(heading) + '">' +
      (holly ? garlandSVG(c.id) : "") +
      '<h2 class="season-head"><button type="button"' + (chipIcon || holly ? ' class="has-icon"' : "") + ' data-collection="' + esc(c.id) + '" aria-pressed="' + on + '" title="' +
        esc(on ? "Showing only the " + c.name + " collection. Tap to show everything." : "Show only the " + c.name + " collection") + '">' +
        (holly ? HOLLY_SVG : chipIcon ? iconSVG(c.icons.chip) : "") + "<span>" + esc(heading) + "</span><small>" + esc(count) + "</small></button></h2>" +
      '<ol class="season-list">' + rows + "</ol>" +
      (open ? "" : '<button type="button" class="season-more" data-strip-more="' + esc(c.id) + '">All ' + shows.length + " screenings</button>") +
      "</section>";
  }

  function renderStrip() {
    els.season.innerHTML = activeCollections().map(stripHTML).join("");
  }

  // The active collection with a badge that a listing belongs to, if any.
  function badgeOf(s) {
    var cs = activeCollections();
    for (var i = 0; i < cs.length; i++) {
      if (cs[i].icons && ICONS[cs[i].icons.badge] && inCollection(s, cs[i])) return cs[i];
    }
    return null;
  }

  // A collection's badge, in its accent; the label is for screen readers.
  function badgeHTML(c, cls) {
    return '<span class="season-badge ' + (cls || "") + '" style="color:' + esc(c.accent) + '" title="' + esc(c.name) + '">' +
      iconSVG(c.icons.badge) + '<span class="visually-hidden"> (' + esc(c.name) + ")</span></span>";
  }

  function filterCount() { return Object.keys(state.langs).length + Object.keys(state.formats).length; }

  // ?lang=hi,ta&format=35mm, keeping only values the menu could have set.
  function readFilters(params) {
    (params.get("lang") || "").split(",").forEach(function (c) { if (/^[a-z]{2,3}$/.test(c)) state.langs[c] = true; });
    (params.get("format") || "").split(",").forEach(function (f) { if (FILTER_FORMATS.indexOf(f) >= 0) state.formats[f] = true; });
  }

  function filterLabel() {
    var names = FILTER_FORMATS.filter(function (f) { return state.formats[f]; });
    var langs = Object.keys(state.langs);
    if (SOUTH_ASIAN.every(function (c) { return state.langs[c]; })) {
      names.push("South Asian");
      langs = langs.filter(function (c) { return SOUTH_ASIAN.indexOf(c) < 0; });
    }
    return names.concat(langs.map(languageName).sort()).join(" · ");
  }

  // Formats, the South Asian group, then every language with upcoming
  // listings (plus any already ticked), each with its count.
  function renderFilters() {
    var upcoming = state.shows.filter(function (s) { return s.ms >= state.now.ms; });
    var byLang = {}, byFormat = {};
    upcoming.forEach(function (s) {
      var l = mainLanguage(s);
      if (l) byLang[l] = (byLang[l] || 0) + 1;
      if (s.format) byFormat[s.format] = (byFormat[s.format] || 0) + 1;
    });
    Object.keys(state.langs).forEach(function (c) { byLang[c] = byLang[c] || 0; });
    var box = function (kind, value, label, n, checked) {
      return '<label><input type="checkbox" data-kind="' + kind + '" value="' + esc(value) + '"' + (checked ? " checked" : "") + ">" +
        "<span>" + label + '</span><span class="menu-count">' + n + "</span></label>";
    };
    var south = SOUTH_ASIAN.reduce(function (n, c) { return n + (byLang[c] || 0); }, 0);
    var southNames = SOUTH_ASIAN.map(languageName).join(", ");
    var html = '<p class="menu-group">Format</p>' +
      FILTER_FORMATS.map(function (f) { return box("format", f, esc(f), byFormat[f] || 0, state.formats[f]); }).join("") +
      '<p class="menu-group">Language</p>' +
      box("group", "south_asian", "South Asian<small>" + esc(southNames) + "</small>", south, SOUTH_ASIAN.every(function (c) { return state.langs[c]; })) +
      Object.keys(byLang).sort(function (a, b) { return languageName(a).localeCompare(languageName(b)); }).map(function (c) {
        return box("lang", c, esc(languageName(c)), byLang[c], state.langs[c]);
      }).join("");
    els.filterList.innerHTML = html;
  }

  // --- search -------------------------------------------------------------------

  var SEARCH_MAX = 8;

  // Lower case without accents, so "amelie" finds "Amélie".
  function fold(text) {
    return String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }

  // Films with screenings still to come, any day, whose title, original
  // title or transliteration (the Latin title a venue lists beside the
  // original script) contains the query. Titles that start with it first,
  // then by next screening.
  function searchFilms(query) {
    var q = fold(query).trim();
    if (!q) return [];
    var found = {};
    state.shows.forEach(function (s) {
      if (s.ms < state.now.ms) return;
      var key = filmKey(s);
      if (found[key]) return; // shows are sorted, so the first is the next screening
      var film = filmOf(s);
      var names = [s.title, s.original_title, film && film.title, film && film.original_title].map(fold);
      var starts = names.some(function (n) { return n.indexOf(q) === 0; });
      if (!starts && !names.some(function (n) { return n.indexOf(q) >= 0; })) return;
      found[key] = { key: key, show: s, film: film, starts: starts };
    });
    return Object.keys(found).map(function (k) { return found[k]; })
      .sort(function (a, b) { return (b.starts - a.starts) || a.show.ms - b.show.ms; })
      .slice(0, SEARCH_MAX);
  }

  function renderSearch() {
    var query = els.filmSearch.value;
    var hits = searchFilms(query);
    var open = !!query.trim();
    els.searchResults.hidden = !open;
    els.filmSearch.setAttribute("aria-expanded", open ? "true" : "false");
    if (!open) { els.searchResults.innerHTML = ""; return; }
    if (!hits.length) {
      els.searchResults.innerHTML = '<p class="sr-none">No upcoming film matches “' + esc(query.trim()) + "”.</p>";
      return;
    }
    els.searchResults.innerHTML = hits.map(function (h) {
      var s = h.show, v = state.venues[s.venue_id];
      var title = h.film ? h.film.title : s.title;
      var original = h.film && h.film.original_title && fold(h.film.original_title) !== fold(title) ? h.film.original_title : null;
      var when = s.date === state.now.date ? "Today" : s.date === addDays(state.now.date, 1) ? "Tomorrow" : dayLabel(s.date);
      return '<button type="button" role="listitem" data-film="' + esc(h.key) + '"><span class="sr-title">' + esc(title) +
        (original ? ' <small lang="' + esc(h.film.original_language || "") + '">' + esc(original) + "</small>" : "") + "</span>" +
        '<span class="sr-sub">Next: ' + esc(when + " · " + clock(s.minutes) + " · " + (v.short_name || v.name)) + "</span></button>";
    }).join("");
  }

  function pickSearch(button) {
    els.filmSearch.value = "";
    renderSearch();
    openDetail(button.getAttribute("data-film"), els.filmSearch);
  }

  // --- prices -------------------------------------------------------------------

  function discountApplies(appliesTo, confidence) {
    var kinds = Array.isArray(appliesTo) ? appliesTo : [appliesTo || "rate_card"];
    return kinds.some(function (k) {
      return k === "all" || (k === "rate_card" && confidence === "estimated") || (k === "venue_stated" && confidence === "scraped");
    });
  }

  function priceFor(show) {
    var regular = show.regular_price;
    if (regular == null) return null;
    var best = 0;
    var by = null;
    state.memberships.forEach(function (m) {
      if (!state.selected[m.id]) return;
      (m.discounts || []).forEach(function (d) {
        if ((d.venues || []).indexOf(show.venue_id) < 0) return;
        if (!discountApplies(d.applies_to, show.price_confidence)) return;
        var off = d.amount_off != null ? Number(d.amount_off) : d.percent_off != null ? (regular * Number(d.percent_off)) / 100 : 0;
        if (off > best) { best = off; by = m.name; }
      });
    });
    var yours = Math.max(0, Math.round((regular - best) * 100) / 100);
    return { yours: yours, regular: regular, discounted: yours < regular, by: by, estimated: show.price_confidence === "estimated" };
  }

  // --- data -----------------------------------------------------------------------

  function isLinkOut(venue) { return !!venue && venue.listings === "link_out"; }

  function venueFor(id, show) {
    if (!state.venues[id]) {
      // In the data but not in venues.json: list it, but it has no map dot.
      state.venues[id] = {
        id: id, name: show ? show.venue_name : id, short_name: show ? show.venue_name : id,
        neighbourhood: show ? show.municipality : "", lat: null, lng: null, url: null,
      };
      state.venueOrder.push(id);
      if (window.console) console.warn("Kinolocator: venue " + id + " is missing from venues.json");
    }
    return state.venues[id];
  }

  // manual_listings.json entries in the shape of a showtimes.json showtime.
  // Validated by the Python side (kinolocator/manual_listings.py); anything
  // malformed that slips through is dropped by the start-time parse.
  function manualShows(manual) {
    var out = [];
    Object.keys(manual || {}).forEach(function (id) {
      if (id.charAt(0) === "_" || !Array.isArray(manual[id])) return;
      var venue = state.venues[id];
      if (isLinkOut(venue)) return; // never list times for a link-out venue
      manual[id].forEach(function (m) {
        if (!m || !m.title) return;
        var hasPrice = typeof m.price === "number";
        out.push({
          venue_id: id, venue_name: venue ? venue.name : id, municipality: "", title: m.title, start: m.start,
          ticket_url: null, regular_price: hasPrice ? m.price : null,
          // The price is as the venue states it on the source page.
          price_confidence: hasPrice ? "scraped" : null,
          hand_entered: true, source_url: m.source_url, added: m.added, note: m.note || null,
        });
      });
    });
    return out;
  }

  function ingest(showtimes, venues, memberships, manual) {
    (venues.venues || []).forEach(function (v) {
      state.venues[v.id] = v;
      state.venueOrder.push(v.id);
    });
    state.memberships = (memberships && memberships.memberships) || [];
    state.status = showtimes.venues || {};
    state.films = showtimes.films || {};
    state.generatedAt = showtimes.generated_at ? Date.parse(showtimes.generated_at) : null;
    // Past hand-entered listings drop out with everything else: the views
    // below only ever show what is still to start.
    state.shows = (showtimes.showtimes || []).concat(manualShows(manual)).map(function (s) {
      var w = parseWall(s.start);
      if (!w) return null;
      venueFor(s.venue_id, s);
      return Object.assign({}, s, w);
    }).filter(Boolean).sort(function (a, b) { return a.ms - b.ms || a.title.localeCompare(b.title); });
    var known = {};
    state.memberships.forEach(function (m) { known[m.id] = true; });
    storageGet().forEach(function (id) { if (known[id]) state.selected[id] = true; });
  }

  // The scrubber's range for a day's films (sorted by start), in minutes
  // after midnight: the first screening's hour to the hour after the last.
  function scrubRange(dayAll) {
    if (!dayAll.length) return EMPTY_RANGE;
    var start = Math.floor(dayAll[0].minutes / 60) * 60;
    var end = Math.min(24 * 60, Math.ceil(dayAll[dayAll.length - 1].minutes / 60) * 60);
    return { start: start, end: Math.max(end, start + 60) };
  }

  // What the page shows right now, for the day picked in the day row. Today
  // starts from now (or the scrubber); a later day starts from its first film.
  function view() {
    var today = state.now.date;
    var day = selectedDay();
    var isToday = day === today;
    var pool = state.shows.filter(passes);
    var dayAll = pool.filter(function (s) { return s.date === day; });
    var range = scrubRange(dayAll);
    var start = isToday ? state.now.minutes : 0;
    var from = state.scrub == null ? start : Math.max(start, state.scrub);
    var remaining = dayAll.filter(function (s) { return s.minutes >= from; });
    var byVenue = function (s) { return !state.venueFilter || s.venue_id === state.venueFilter; };
    var listed = remaining.filter(byVenue);

    var nextDate = null;
    pool.forEach(function (s) {
      if (s.date > day && byVenue(s) && (nextDate == null || s.date < nextDate)) nextDate = s.date;
    });
    var next = nextDate ? pool.filter(function (s) { return s.date === nextDate && byVenue(s); }) : [];

    var counts = {}, badges = {};
    remaining.forEach(function (s) {
      counts[s.venue_id] = (counts[s.venue_id] || 0) + 1;
      if (!badges[s.venue_id]) badges[s.venue_id] = badgeOf(s);
    });
    var nextFirst = {};
    pool.forEach(function (s) {
      if (s.date > day && !nextFirst[s.venue_id]) nextFirst[s.venue_id] = s;
    });

    return {
      today: today, day: day, isToday: isToday, start: start, from: from, range: range, dayAll: dayAll,
      remaining: remaining, listed: listed, nextDate: nextDate, next: next,
      // Carrying on into tomorrow is for a thin evening only, not for a picked day.
      carryOn: isToday && listed.length < CARRY_ON_BELOW, counts: counts, badges: badges, nextFirst: nextFirst,
    };
  }

  // Your price as you'd pay it at the till, for sorting only: the page still
  // shows each price as the venue lists it.
  function priceWithTax(show) {
    var p = priceFor(show);
    if (!p) return Infinity;
    var v = state.venues[show.venue_id];
    return v && v.prices_exclude_gst ? p.yours * (1 + GST_RATE) : p.yours;
  }

  // Straight-line distance in km from the viewer to a venue; Infinity when
  // either isn't known.
  function distanceTo(venue) {
    if (!state.here || !venue || venue.lat == null || venue.lng == null) return Infinity;
    var rad = Math.PI / 180;
    var dLat = (venue.lat - state.here.lat) * rad, dLng = (venue.lng - state.here.lng) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(state.here.lat * rad) * Math.cos(venue.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function kmLabel(km) {
    return km < 10 ? km.toFixed(1) + " km" : Math.round(km) + " km";
  }

  function sorted(list) {
    var out = list.slice();
    if (state.sort === "near" && state.here) {
      out.sort(function (a, b) {
        return distanceTo(state.venues[a.venue_id]) - distanceTo(state.venues[b.venue_id]) || a.ms - b.ms;
      });
    } else if (state.sort === "price") {
      out.sort(function (a, b) {
        return priceWithTax(a) - priceWithTax(b) || a.ms - b.ms;
      });
    }
    return out;
  }

  // --- rendering: listings ----------------------------------------------------------

  // --- films (TMDB) ------------------------------------------------------------

  // The TMDB details for a showtime, from showtimes.json's "films" table.
  function filmOf(s) {
    return s.tmdb_id != null ? state.films[String(s.tmdb_id)] || null : null;
  }

  // Which listings the detail view gathers: every screening of the same TMDB
  // film, or for an unmatched listing, that venue's screenings of that title.
  function filmKey(s) {
    return s.tmdb_id != null ? "tmdb:" + s.tmdb_id : "listing:" + s.venue_id + "|" + s.title;
  }

  // The detail key as it goes in ?film=: the TMDB id, or for an unmatched
  // listing its venue id and a slug of its title ("rio_theatre:the-room").
  function filmParam(key) {
    if (key.indexOf("tmdb:") === 0) return key.slice(5);
    var parts = key.slice("listing:".length).split("|");
    var slug = fold(parts.slice(1).join("|")).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return parts[0] + ":" + slug;
  }

  // The detail key a ?film= value names, if any listing still has it.
  function keyFromParam(value) {
    if (!value) return null;
    for (var i = 0; i < state.shows.length; i++) {
      var key = filmKey(state.shows[i]);
      if (filmParam(key) === value) return key;
    }
    return null;
  }

  // A poster at TMDB's small sizes; `width` is its CSS width in px. Lazy, so
  // only posters scrolled near the view are fetched.
  function posterHTML(film, width, cls) {
    if (!film || !film.poster_path) return "";
    var sizes = width > 100 ? ["w185", "w342"] : ["w92", "w154"];
    var src = function (size) { return TMDB_IMAGES + size + film.poster_path; };
    var w = width > 100 ? [185, 342] : [92, 154];
    return '<img class="' + cls + '" src="' + esc(src(sizes[0])) + '" srcset="' + esc(src(sizes[0])) + " " + w[0] + "w, " +
      esc(src(sizes[1])) + " " + w[1] + 'w" sizes="' + width + 'px" width="' + width + '" height="' + Math.round(width * 1.5) +
      '" loading="lazy" decoding="async" alt="">';
  }

  // The first sentence of TMDB's synopsis: a line that says what the film is,
  // so an unfamiliar title can catch the eye on the shelf.
  function hookOf(film) {
    var text = film && film.overview ? film.overview.replace(/\s+/g, " ").trim() : "";
    if (!text) return "";
    var end = /[.!?…]+["'”’)\]]*(?= +["“'‘(¿¡]?[A-Z0-9À-ÖØ-Þ])/g;
    var m, cut = text.length;
    while ((m = end.exec(text))) {
      var before = text.slice(0, m.index + 1);
      // Not after an abbreviation or an initial ("J. R. R. Tolkien", "Ernest P. Worrell").
      if (m[0][0] === "." && (ABBREVIATIONS.test(before) || /(?:^|[\s.(])[A-Z]\.$/.test(before))) continue;
      cut = m.index + m[0].length;
      break;
    }
    var hook = text.slice(0, cut);
    if (hook.length > HOOK_MAX) {
      hook = hook.slice(0, HOOK_MAX);
      hook = hook.slice(0, Math.max(hook.lastIndexOf(" "), HOOK_MAX * 0.6)).replace(/[\s,;:–—-]+$/, "") + "…";
    }
    return hook;
  }

  function runtimeLabel(minutes) {
    if (!minutes) return "";
    var h = Math.floor(minutes / 60), m = minutes % 60;
    return h ? h + " h" + (m ? " " + m + " min" : "") : m + " min";
  }

  // --- rendering: listings ----------------------------------------------------------

  // `compact` (the shelf) shortens subtitles to "EN subs"; the full words are
  // its tooltip and what a screen reader says.
  function tagsHTML(s, compact) {
    var tags = [];
    if (s.hand_entered) {
      var from = "Typed in by hand" + (s.added ? " on " + s.added : "") + " from " + hostOf(s.source_url) + ", not read from the venue's site by a scraper";
      tags.push('<span class="tag tag-manual" title="' + esc(from) + '">Hand-entered</span>');
    }
    if (s.format && !EVERYDAY_FORMATS[s.format]) tags.push('<span class="tag tag-format">' + esc(s.format) + "</span>");
    var lang = mainLanguage(s);
    if (lang && lang !== "en") tags.push('<span class="tag tag-lang">' + esc(languageName(lang)) + "</span>");
    if (s.subtitles && s.subtitles.length) {
      var full = s.subtitles.map(languageName).join(" · ") + " subtitles";
      tags.push(compact
        ? '<span class="tag tag-lang" title="' + esc(full) + '"><span aria-hidden="true">' +
          esc(s.subtitles.map(function (c) { return c.toUpperCase(); }).join(" · ")) + ' subs</span><span class="visually-hidden">' + esc(full) + "</span></span>"
        : '<span class="tag tag-lang">' + esc(full) + "</span>");
    }
    return tags.join("");
  }

  function priceHTML(s) {
    var v = state.venues[s.venue_id];
    var p = priceFor(s);
    if (!p) return '<span class="price-none">Price on the venue\'s site</span>';
    var est = p.estimated && p.yours > 0 ? ' <span class="est">est.</span>' : "";
    // venues.json flags venues whose listed prices exclude GST.
    var tax = v.prices_exclude_gst ? ' <span class="tax">+ GST</span>' : "";
    var price = '<span class="price">' + money(p.yours) + (p.yours > 0 ? tax : "") + est + "</span>";
    if (p.discounted) {
      price += '<span class="price-regular" title="' + esc("With " + p.by) + '">' + money(p.regular) + " regular" + (p.regular > 0 ? tax : "") + "</span>";
    }
    return price;
  }

  // A plain Google Maps directions link to the venue's street address.
  function directionsHTML(v) {
    if (!v || !v.address) return "";
    var url = "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(v.name + ", " + v.address + ", BC");
    return '<a class="directions" href="' + esc(url) + '" target="_blank" rel="noopener" aria-label="' + esc("Directions to " + v.name + " on Google Maps") + '">Directions ↗</a>';
  }

  function bookHTML(s) {
    var v = state.venues[s.venue_id];
    if (s.hand_entered) {
      return (s.note ? '<p class="show-note">' + esc(s.note) + "</p>" : "") +
        (/^https?:\/\//i.test(s.source_url || "")
          ? '<a class="book" href="' + esc(s.source_url) + '" target="_blank" rel="noopener">Details at ' + esc(hostOf(s.source_url)) + " ↗</a>"
          : "");
    }
    if (s.ticket_url) return '<a class="book" href="' + esc(s.ticket_url) + '" target="_blank" rel="noopener">Book at ' + esc(v.short_name || v.name) + " ↗</a>";
    if (v.url) return '<a class="book" href="' + esc(v.url) + '" target="_blank" rel="noopener">Book at ' + esc(v.short_name || v.name) + ' ↗ <small>no ticket link listed, opens the venue\'s site</small></a>';
    return "";
  }

  function showHTML(s) {
    var v = state.venues[s.venue_id];
    var t = clockParts(s.minutes);
    // The title is a button: it (or a click anywhere on the card) opens the film's details.
    var open = '<button type="button" class="show-open" data-film="' + esc(filmKey(s)) + '">';
    // The price shares the title's row, so it lines up with the title and the
    // rest of the card gets the full width.
    var price = '<div class="show-price">' + priceHTML(s) + "</div>";
    var title;
    var season = badgeOf(s);
    var badge = season ? "\u00a0" + badgeHTML(season) : ""; // inside the title's button, kept with its last word
    if (s.original_title && s.original_title !== s.title) {
      var lang = s.original_language && s.original_language !== "xx" ? ' lang="' + esc(s.original_language) + '"' : "";
      title = '<div class="show-head"><h3 class="show-title"' + lang + ">" + open + esc(s.original_title) + badge + "</button></h3>" + price + "</div>" +
        '<p class="show-latin">' + esc(s.title) + "</p>";
    } else {
      title = '<div class="show-head"><h3 class="show-title">' + open + esc(s.title) + badge + "</button></h3>" + price + "</div>";
    }
    var film = filmOf(s);
    var poster = posterHTML(film, POSTER_WIDTH, "show-poster");
    var hook = hookOf(film);

    return '<article class="show' + (poster ? " has-poster" : "") + '" data-venue="' + esc(s.venue_id) + '" data-film="' + esc(filmKey(s)) + '">' +
      '<div class="show-time"><time datetime="' + esc(s.start) + '">' + t.hm + "</time><small>" + t.ampm + "</small></div>" +
      poster +
      '<div class="show-main">' + title +
        (hook ? '<p class="show-hook">' + esc(hook) + "</p>" : "") +
        '<p class="show-venue"><button type="button" data-venue-pick="' + esc(s.venue_id) + '">' + esc(v.short_name || v.name) + "</button>" +
        (v.neighbourhood ? " · " + esc(v.neighbourhood) : "") +
        (state.sort === "near" && isFinite(distanceTo(v)) ? " · " + kmLabel(distanceTo(v)) : "") +
        (v.address ? " · " + directionsHTML(v) : "") + "</p>" +
        '<div class="tags">' + tagsHTML(s, true) + "</div>" + bookHTML(s) +
      "</div>" +
      "</article>";
  }

  // --- rendering: film detail ---------------------------------------------------------

  // Every upcoming screening behind a detail key, across all venues.
  function screeningsFor(key) {
    return state.shows.filter(function (s) { return filmKey(s) === key && s.ms >= state.now.ms; });
  }

  function dayHeading(date) {
    var today = state.now.date;
    var word = date === today ? (state.now.minutes < EVENING ? "Today" : "Tonight") : date === addDays(today, 1) ? "Tomorrow" : "";
    return (word ? word + " · " : "") + dayLabel(date);
  }

  function detailHTML(key) {
    var shows = screeningsFor(key);
    var any = shows[0] || state.shows.filter(function (s) { return filmKey(s) === key; })[0];
    if (!any) return null;
    var film = filmOf(any);
    var title = film ? film.title : any.title;
    var original = film && film.original_title && film.original_title.toLowerCase() !== film.title.toLowerCase() ? film.original_title : null;
    var lang = film && film.original_language && film.original_language !== "xx" ? ' lang="' + esc(film.original_language) + '"' : "";

    var meta = [];
    if (film) {
      if (film.year) meta.push(String(film.year));
      if (film.directors && film.directors.length) meta.push("Directed by " + film.directors.join(", "));
      if (film.runtime) meta.push(runtimeLabel(film.runtime));
    }
    // Venue titles that say more than the film's ("… (Presented in 70mm)").
    var listedAs = {};
    shows.forEach(function (s) { if (s.title !== title) listedAs[s.title] = true; });
    var listed = Object.keys(listedAs);

    var html = '<div class="detail-head">' + posterHTML(film, 120, "detail-poster") +
      "<div>" +
        (original ? '<p class="detail-original"' + lang + ">" + esc(original) + "</p>" : "") +
        '<h2 id="detail-title">' + esc(title) + "</h2>" +
        (meta.length ? '<p class="detail-meta">' + esc(meta.join(" · ")) + "</p>" : "") +
        (listed.length ? '<p class="detail-listed">Listed as ' + listed.map(function (t) { return "“" + esc(t) + "”"; }).join(", ") + "</p>" : "") +
      "</div></div>";
    if (film && film.overview) html += '<p class="detail-overview">' + esc(film.overview) + "</p>";

    html += '<h3 class="detail-section">' + (shows.length ? shows.length === 1 ? "1 screening" : shows.length + " screenings" : "No upcoming screenings") + "</h3>";
    var days = [];
    shows.forEach(function (s) {
      if (!days.length || days[days.length - 1].date !== s.date) days.push({ date: s.date, shows: [] });
      days[days.length - 1].shows.push(s);
    });
    html += days.map(function (d) {
      return '<section class="detail-day"><h4>' + esc(dayHeading(d.date)) + "</h4>" +
        d.shows.map(function (s) {
          var v = state.venues[s.venue_id];
          var t = clockParts(s.minutes);
          return '<div class="screening">' +
            '<div class="show-time"><time datetime="' + esc(s.start) + '">' + t.hm + "</time><small>" + t.ampm + "</small></div>" +
            '<div class="show-main"><p class="screening-venue">' + esc(v.short_name || v.name) +
              (v.neighbourhood ? ' <span>· ' + esc(v.neighbourhood) + "</span>" : "") + (s.screen ? ' <span>· ' + esc(s.screen) + "</span>" : "") + "</p>" +
              (v.address ? '<p class="screening-where">' + esc(v.address) + " · " + directionsHTML(v) + "</p>" : "") +
              '<div class="tags">' + tagsHTML(s) + "</div>" + bookHTML(s) + "</div>" +
            '<div class="show-price">' + priceHTML(s) + "</div>" +
            "</div>";
        }).join("") + "</section>";
    }).join("");
    html += '<p class="detail-source">' +
      '<button type="button" class="copy-link" data-copy-link>Copy link</button>' +
      '<span class="copy-status visually-hidden" role="status"></span>' +
      (film ? '<a href="https://www.themoviedb.org/movie/' + esc(film.id) + '" target="_blank" rel="noopener">Film details from TMDB ↗</a>' : "") +
      "</p>";
    return html;
  }

  function openDetail(key, opener) {
    var html = detailHTML(key);
    if (html == null) return;
    var changed = state.detail !== key;
    state.detail = key;
    if (changed) syncURL();
    els.detailBody.innerHTML = html;
    els.detailBody.scrollTop = 0;
    els.detail.returnFocus = opener || null;
    if (!els.detail.open) {
      if (els.detail.showModal) els.detail.showModal();
      else els.detail.setAttribute("open", "");
    }
  }

  // The link to the open film: this page's URL (which carries ?film=, see
  // syncURL), without the testing-only ?at=.
  function filmLink() {
    var url = new URL(window.location.href);
    url.searchParams.delete("at");
    return url.toString();
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      els.detail.appendChild(area); // inside the modal dialog, so it can take focus
      area.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { /* unsupported */ }
      area.remove();
      if (ok) resolve();
      else reject(new Error("copy failed"));
    });
  }

  // Phones get the native share sheet where there is one; everything else,
  // or a share sheet that fails, copies the link and says so for a moment.
  function shareFilm(button) {
    var link = filmLink();
    var status = button.parentNode.querySelector(".copy-status");
    var say = function (text) {
      button.textContent = text;
      status.textContent = text;
      clearTimeout(button.resetTimer);
      button.resetTimer = setTimeout(function () { button.textContent = "Copy link"; status.textContent = ""; }, 2000);
    };
    var copy = function () {
      copyText(link).then(function () { say("Link copied"); }, function () { say("Couldn't copy: use the address bar"); });
    };
    var phone = isPhone() || window.matchMedia("(pointer: coarse)").matches;
    if (phone && navigator.share) {
      var title = els.detailBody.querySelector("#detail-title");
      navigator.share({ title: title ? title.textContent + " · Kinolocator" : "Kinolocator", url: link }).catch(function (err) {
        if (err && err.name !== "AbortError") copy(); // AbortError: the viewer closed the sheet
      });
      return;
    }
    copy();
  }

  function closeDetail() {
    if (els.detail.open) {
      if (els.detail.close) els.detail.close();
      else els.detail.removeAttribute("open");
    }
  }

  function nextHeading(v) {
    return v.nextDate === addDays(v.today, 1) ? "Tomorrow" : dayLabel(v.nextDate);
  }

  function renderListings(v) {
    var html = "";
    var venueName = state.venueFilter ? (state.venues[state.venueFilter].short_name || state.venues[state.venueFilter].name) : null;

    if (v.listed.length) {
      html += sorted(v.listed).map(showHTML).join("");
    } else if (!v.isToday) {
      var at = venueName ? " at " + esc(venueName) : "";
      var on = esc(dayLabel(v.day));
      var anyThatDay = v.dayAll.some(function (s) { return !state.venueFilter || s.venue_id === state.venueFilter; });
      html += '<div class="done-state"><h2>' + (anyThatDay ? "Nothing later on " + on : "No films listed for " + on) + "</h2><p>" +
        (anyThatDay ? "Nothing" + at + " starts after " + clock(v.from) + " that day." : "No showtimes" + at + " are listed for " + on + " yet.") +
        (v.nextDate ? ' <button type="button" class="link-button" data-day-pick="' + esc(v.nextDate) + '">See ' + esc(dayLabel(v.nextDate)) + "</button>" : "") +
        "</p></div>";
    } else {
      var last = v.dayAll.filter(function (s) { return !state.venueFilter || s.venue_id === state.venueFilter; }).pop();
      var why;
      if (state.scrub != null && state.scrub > state.now.minutes) why = "Nothing " + (venueName ? "at " + esc(venueName) + " " : "") + "starts after " + clock(v.from) + " tonight.";
      else if (last) why = "The last film " + (venueName ? "at " + esc(venueName) + " " : "") + "tonight started at " + clock(last.minutes) + ".";
      else why = "There are no films " + (venueName ? "at " + esc(venueName) + " " : "") + "tonight.";
      html += '<div class="done-state"><h2>That\'s everything for tonight</h2><p>' + why +
        (v.nextDate ? " " + (v.nextDate === addDays(v.today, 1) ? "Tomorrow's" : esc(dayLabel(v.nextDate)) + "'s") + " first films are below." : "") + "</p></div>";
    }

    if (v.carryOn && v.next.length) {
      html += '<h2 class="section-head">' + esc(nextHeading(v)) + " <small>" + esc(dayLabel(v.nextDate)) + "</small></h2>";
      html += sorted(v.next).map(showHTML).join("");
    } else if (v.isToday && !v.listed.length && !v.next.length) {
      html += '<p class="empty">No upcoming films are listed yet.</p>';
    }
    html += rareHTML();
    els.listings.innerHTML = html;
  }

  // The next 35mm and 70mm screenings at any venue, on any day, whatever
  // the day, venue or filters picked above.
  function rareHTML() {
    // One row per film and format, at its next screening, with a count of the rest.
    var rare = [], byKey = {};
    state.shows.forEach(function (s) {
      if (s.ms < state.now.ms || FILTER_FORMATS.indexOf(s.format) < 0) return;
      var key = filmKey(s) + "|" + s.format;
      if (byKey[key]) { byKey[key].more++; return; }
      byKey[key] = { show: s, more: 0 };
      rare.push(byKey[key]);
    });
    rare = rare.slice(0, RARE_MAX);
    if (!rare.length) return "";
    return '<section class="rare" aria-labelledby="rare-head"><h2 class="section-head" id="rare-head">Rare formats coming up <small>35mm and 70mm</small></h2>' +
      '<ul class="rare-list">' + rare.map(function (r) {
        var s = r.show;
        var v = state.venues[s.venue_id];
        var film = filmOf(s);
        var when = (s.date === state.now.date ? "Today" : s.date === addDays(state.now.date, 1) ? "Tomorrow" : s.date < addDays(state.now.date, DAYS_AHEAD) ? dayShort(s.date) : dayLabel(s.date)) + " · " + clock(s.minutes);
        return '<li><button type="button" class="rare-row" data-film="' + esc(filmKey(s)) + '">' +
          '<span class="rare-when">' + esc(when) + "</span>" +
          '<span class="rare-title">' + esc(film ? film.title : s.title) + "<small>" + esc(v.short_name || v.name) + (r.more ? " · " + r.more + " more screening" + (r.more === 1 ? "" : "s") : "") + "</small></span>" +
          '<span class="tag tag-format">' + esc(s.format) + "</span></button></li>";
      }).join("") + "</ul></section>";
  }

  function renderHead(v) {
    var tonight = state.now.minutes < EVENING ? "Today" : "Tonight";
    var title = v.isToday ? tonight : v.day === addDays(v.today, 1) ? "Tomorrow" : dayLabel(v.day);
    els.shelfTitle.textContent = title;

    var n = v.listed.length;
    var films = n + (n === 1 ? " film" : " films");
    var venues = {};
    v.listed.forEach(function (s) { venues[s.venue_id] = true; });
    var parts = [];
    if (v.isToday) parts.push(n ? films + " still to start" : "Nothing left " + tonight.toLowerCase());
    else {
      if (title === "Tomorrow") parts.push(dayLabel(v.day));
      parts.push(n ? films + (state.scrub != null ? " from " + clock(v.from) : "") : "No films listed");
    }
    var nv = Object.keys(venues).length;
    if (n && !state.venueFilter) parts.push(nv + (nv === 1 ? " venue" : " venues"));
    var confirmed = oldestConfirmed();
    if (confirmed != null) parts.push("confirmed " + agoLabel(confirmed));
    els.shelfMeta.textContent = parts.join(" · ");
    els.rail.textContent = films + " " + (v.isToday ? tonight.toLowerCase() : v.day === addDays(v.today, 1) ? "tomorrow" : "on " + dayShort(v.day));
    els.legendLit.textContent = v.isToday ? "Films still to start" : "Films on " + dayShort(v.day);
    els.legendDone.textContent = v.isToday ? "Done for " + tonight.toLowerCase() : "No films that day";

    if (state.venueFilter) {
      var fv = state.venues[state.venueFilter];
      els.venueFilter.hidden = false;
      els.venueFilter.textContent = "Only " + (fv.short_name || fv.name);
      els.venueFilter.setAttribute("aria-label", "Showing only " + fv.name + ". Show all venues");
    } else {
      els.venueFilter.hidden = true;
    }

    var nf = filterCount();
    els.filterCount.textContent = nf ? String(nf) : "";
    els.filterClear.hidden = !nf;
    if (nf) {
      els.filterClear.textContent = "Only " + filterLabel();
      els.filterClear.setAttribute("aria-label", "Showing only " + filterLabel() + ". Clear filters");
    }

    var count = Object.keys(state.selected).length;
    els.membershipCount.textContent = count ? String(count) : "";
    fitSleigh();
  }

  // The day row: Today, Tomorrow, Thu 22 ... Each says how many films it has,
  // and a day with none says so but can still be picked.
  function renderDays(v) {
    els.days.innerHTML = dayChoices().map(function (date, i) {
      var n = state.shows.filter(function (s) { return s.date === date && (i > 0 || s.minutes >= state.now.minutes) && passes(s); }).length;
      var name = i === 0 ? "Today" : i === 1 ? "Tomorrow" : dayShort(date);
      var sub = n ? n + (n === 1 ? " film" : " films") + (i === 0 ? " left" : "") : i === 0 ? "None left" : "No films";
      var on = date === v.day;
      return '<button type="button" class="day' + (n ? "" : " is-empty") + '" data-day-pick="' + esc(date) + '" aria-pressed="' + on + '"' +
        ' aria-label="' + esc((i < 2 ? name + ", " : "") + dayLong(date) + ": " + sub) + '">' +
        '<span class="day-name">' + esc(name) + '</span><span class="day-sub">' + esc(sub) + "</span></button>";
    }).join("");
    var current = els.days.querySelector('[aria-pressed="true"]');
    if (current && els.days.scrollWidth > els.days.clientWidth) {
      var box = els.days.getBoundingClientRect(), b = current.getBoundingClientRect();
      if (b.left < box.left || b.right > box.right) els.days.scrollLeft += b.left - box.left - (box.width - b.width) / 2;
    }
  }

  function oldestConfirmed() {
    var oldest = null;
    Object.keys(state.status).forEach(function (id) {
      var st = state.status[id];
      if (st.stale || !st.last_confirmed_at) return;
      var t = Date.parse(st.last_confirmed_at);
      if (oldest == null || t < oldest) oldest = t;
    });
    return oldest != null ? oldest : state.generatedAt;
  }

  function staleWords(id) {
    var st = state.status[id];
    var v = state.venues[id];
    var name = v ? v.name : id;
    var why = st.failure === "no_showtimes" ? name + "'s site listed no films on our last check" : name + "'s site couldn't be read on our last check";
    var when = st.last_confirmed_at ? ", so these are the times we last confirmed " + whenLabel(Date.parse(st.last_confirmed_at)) : "";
    return why + when + ". Changes since then won't show here.";
  }

  function renderStatus() {
    var notices = "";
    var items = "";
    state.venueOrder.forEach(function (id) {
      var st = state.status[id];
      var v = state.venues[id];
      if (isLinkOut(v)) return; // nothing of theirs is shown, so nothing to confirm
      if (!st && v.listings === "hand_entered") {
        items += "<li>" + esc(v.name) + ": hand-entered listings</li>";
        return;
      }
      if (!st) {
        items += "<li>" + esc(v.name) + ": no recent check</li>";
        return;
      }
      if (st.stale) {
        notices += '<p class="notice"><strong>' + esc(v.name) + " may be out of date.</strong> " + esc(staleWords(id)) + "</p>";
        items += '<li class="is-stale">' + esc(v.name) + ": " + (st.last_confirmed_at ? "last confirmed " + esc(whenLabel(Date.parse(st.last_confirmed_at))) : "not confirmed yet") + " (out of date)</li>";
      } else if (st.status !== "ok") {
        notices += '<p class="notice"><strong>No listings from ' + esc(v.name) + ".</strong> Its site couldn't be read on our last check, and there are no earlier times to show.</p>";
        items += '<li class="is-stale">' + esc(v.name) + ": not confirmed</li>";
      } else {
        items += "<li>" + esc(v.name) + ": confirmed " + esc(whenLabel(Date.parse(st.last_confirmed_at))) + "</li>";
      }
    });
    els.notices.innerHTML = notices;
    els.venueStatus.innerHTML = items;
  }

  // --- rendering: scrubber ---------------------------------------------------------------

  function hourLabel(minutes) {
    var h = Math.round(minutes / 60);
    return (h % 12 || 12) + (h % 24 < 12 ? " AM" : " PM");
  }

  function renderScrubber(v) {
    var r = (state.range = v.range);
    var span = r.end - r.start;
    var at = function (minutes) { return Math.min(span, Math.max(0, minutes - r.start)); };
    // Only today has a past to grey out.
    var nowPos = v.isToday ? at(state.now.minutes) : 0;
    var pos = state.scrub == null ? nowPos : Math.max(nowPos, at(state.scrub));
    els.scrub.max = String(span);
    els.scrub.value = String(pos);
    els.scrubPast.style.width = (nowPos / span) * 100 + "%";
    var label;
    if (v.isToday) label = state.scrub == null || state.scrub <= state.now.minutes ? "Now · " + clock(state.now.minutes) : "From " + clock(v.from);
    else if (!v.dayAll.length) label = "No films this day";
    else label = "From " + clock(state.scrub == null ? v.dayAll[0].minutes : v.from);
    els.scrubLabel.textContent = label;
    els.scrub.setAttribute("aria-valuetext", label);
    els.scrub.disabled = !v.dayAll.length;

    var byMinute = {};
    v.dayAll.forEach(function (s) { byMinute[s.minutes] = (byMinute[s.minutes] || 0) + 1; });
    // For the holidays each mark is a small pine, the same height and place;
    // a mark already passed is a dim pine without its amber dot.
    var tree = decorName() === "holidays";
    els.scrubTicks.innerHTML = Object.keys(byMinute).map(function (m) {
      var x = (at(Number(m)) / span) * 100;
      var h = Math.min(18, 7 + byMinute[m] * 4);
      var past = m < v.from;
      return '<i class="' + (past ? "is-past" : "") + (tree ? " is-tree" : "") + '" style="left:' + x + "%;--h:" + h + 'px">' + (tree ? treeSVG(past) : "") + "</i>";
    }).join("");

    // Hour marks, thinned out so a long day (10 AM to midnight) still fits.
    var hours = span / 60;
    var step = hours <= 8 ? 1 : hours <= 14 ? 2 : 3;
    var marks = "";
    for (var m = r.start; m <= r.end; m += step * 60) {
      marks += '<span style="left:' + ((m - r.start) / span) * 100 + '%">' + hourLabel(m) + "</span>";
    }
    els.scrubScale.innerHTML = marks;
  }

  // --- rendering: map ------------------------------------------------------------------------

  function dotSize(n) {
    return n > 0 ? Math.min(30, 10 + 5 * Math.sqrt(n)) : 8;
  }

  function labelHTML(id, v) {
    var venue = state.venues[id];
    var n = v.counts[id] || 0;
    var sub;
    if (n) sub = n + (n === 1 ? " film" : " films") + (v.isToday ? " left" : "");
    else if (!v.remaining.length && v.nextFirst[id]) {
      var f = v.nextFirst[id];
      sub = (f.date === addDays(v.today, 1) ? "Tomorrow " : dayLabel(f.date) + " ") + clock(f.minutes);
    } else sub = "";
    return '<span class="vl-name">' + esc(venue.short_name || venue.name) + "</span>" + (sub ? '<span class="vl-sub">' + esc(sub) + "</span>" : "");
  }

  // Venue dots that would overlap at the current zoom (VIFF Centre and the
  // Cinematheque are a block apart) are merged into one dot labelled with
  // their area; zooming in separates them again. Merged groups are keyed by
  // their venue ids joined with "+".
  var MERGE_GAP = 8; // px of clear space wanted between two dots' edges
  var LINKOUT_DOT = 13; // px, a link-out venue's hollow ring

  function markerOf(id) { return markers[id] || linkOuts[id]; }

  function dotSizeOf(id, v) { return linkOuts[id] ? LINKOUT_DOT : dotSize(v.counts[id] || 0); }

  function areaName(ids) {
    var shared = function (f) {
      var values = ids.map(function (id) { return f(state.venues[id]) || ""; });
      return values.every(function (x) { return x && x === values[0]; }) ? values[0] : "";
    };
    return shared(function (venue) { return venue.neighbourhood; }) ||
      shared(function (venue) { return (venue.address || "").split(",").pop().trim(); });
  }

  // Single-link grouping: two venues join when their dots would touch.
  // Link-out venues take part, so a zoomed-out region shows one dot per
  // crowded area (Burnaby's two Cineplexes, downtown Vancouver) instead of
  // a pile of overlapping rings.
  function regroup(v) {
    var ids = Object.keys(markers).concat(Object.keys(linkOuts));
    var pt = {}, root = {};
    ids.forEach(function (id) { pt[id] = map.latLngToLayerPoint(markerOf(id).getLatLng()); root[id] = id; });
    var find = function (id) { while (root[id] !== id) id = root[id] = root[root[id]]; return id; };
    for (var i = 0; i < ids.length; i++) {
      for (var j = i + 1; j < ids.length; j++) {
        var a = ids[i], b = ids[j];
        var reach = (dotSizeOf(a, v) + dotSizeOf(b, v)) / 2 + MERGE_GAP;
        if (pt[a].distanceTo(pt[b]) < reach) root[find(a)] = find(b);
      }
    }
    var members = {};
    ids.forEach(function (id) { (members[find(id)] = members[find(id)] || []).push(id); });
    var keys = {};
    mergedInto = {};
    Object.keys(members).forEach(function (r) {
      var group = members[r];
      if (group.length < 2) return;
      var key = group.sort().join("+");
      keys[key] = true;
      group.forEach(function (id) { mergedInto[id] = key; });
      if (!groups[key]) groups[key] = groupMarker(group);
    });
    Object.keys(groups).forEach(function (key) {
      if (keys[key]) return;
      groups[key].remove();
      delete groups[key];
    });
  }

  function groupMarker(ids) {
    var lat = 0, lng = 0;
    ids.forEach(function (id) { lat += state.venues[id].lat / ids.length; lng += state.venues[id].lng / ids.length; });
    // A group of link-out venues only is hollow like them: nothing in it lights up.
    var hollow = ids.every(function (id) { return linkOuts[id]; });
    var marker = venueMarker([lat, lng], areaName(ids) || ids.length + " venues", "venue-group" + (hollow ? " is-linkout-group" : ""));
    var key = ids.join("+");
    var zoomIn = function () { separate(ids); };
    marker.on("click", zoomIn);
    marker.getTooltip().on("click", zoomIn);
    marker.on("mouseover", function () { setHot(key, true); });
    marker.on("mouseout", function () { setHot(null, true); });
    return marker;
  }

  // Zoom in just far enough for the group's dots to stand apart, even at
  // the largest dot size (30px).
  function separate(ids) {
    var latlngs = ids.map(function (id) { return markerOf(id).getLatLng(); });
    var pts = latlngs.map(function (ll) { return map.latLngToLayerPoint(ll); });
    var near = Infinity;
    pts.forEach(function (a, i) {
      pts.slice(i + 1).forEach(function (b) { near = Math.min(near, a.distanceTo(b)); });
    });
    var steps = Math.max(1, Math.ceil(Math.log2((dotSize(Infinity) + MERGE_GAP) / Math.max(near, 1))));
    fitMap(latlngs, Math.min(map.getZoom() + steps, map.getMaxZoom()));
  }

  function groupLabelHTML(ids, v) {
    var n = ids.reduce(function (sum, id) { return sum + (v.counts[id] || 0); }, 0);
    var area = areaName(ids);
    var sub = [];
    if (area) sub.push(ids.length + " venues");
    if (n) sub.push(n + (n === 1 ? " film" : " films") + (v.isToday ? " left" : ""));
    return '<span class="vl-name">' + esc(area || ids.length + " venues") + "</span>" +
      (sub.length ? '<span class="vl-sub">' + esc(sub.join(" · ")) + "</span>" : "");
  }

  function paintDot(m, ids, key, v, merged) {
    // A group of link-out venues only: its own short, dimmed label ("Surrey · 3 cinemas").
    if (ids.every(function (id) { return linkOuts[id]; })) { paintLinkOutGroup(m, ids); return; }
    var n = ids.reduce(function (sum, id) { return sum + (v.counts[id] || 0); }, 0);
    var hot = state.hotVenue === key || ids.indexOf(state.hotVenue) >= 0;
    var selected = ids.indexOf(state.venueFilter) >= 0;
    var el = m.getElement();
    var tip = m.getTooltip();
    if (el) {
      el.classList.toggle("is-lit", n > 0);
      el.classList.toggle("is-done", n === 0);
      el.classList.toggle("is-hot", hot);
      el.classList.toggle("is-selected", selected);
      el.classList.toggle("is-merged", merged);
      el.style.setProperty("--size", dotSize(n) + "px");
      // A collection's badge, for a cinema with one of its screenings still to come that day.
      var season = ids.map(function (id) { return v.badges[id]; }).filter(Boolean)[0] || null;
      var badgeEl = el.querySelector(".dot-badge");
      if (badgeEl) {
        badgeEl.hidden = !season;
        if (season && badgeEl.getAttribute("data-collection") !== season.id) {
          badgeEl.setAttribute("data-collection", season.id);
          badgeEl.style.color = season.accent;
          badgeEl.innerHTML = iconSVG(season.icons.badge);
        }
      }
      // Keep the label's plate clear of the dot, its glow ring and, for a
      // group, the outline around it.
      m.labelGap = dotSize(n) / 2 + (ids.length > 1 ? 10 : 6);
      var films = v.isToday ? (n ? n + (n === 1 ? " film" : " films") + " still to start" : "done for tonight")
        : n ? n + (n === 1 ? " film" : " films") + " on " + dayLong(v.day) : "no films on " + dayLong(v.day);
      if (season) films += ", in the " + season.name + " collection";
      if (ids.length === 1) {
        el.setAttribute("aria-label", state.venues[ids[0]].name + ": " + films);
        el.setAttribute("aria-pressed", selected ? "true" : "false");
      } else {
        var names = ids.map(function (id) { return state.venues[id].name; });
        el.setAttribute("aria-label", (areaName(ids) ? areaName(ids) + ", " : "") + names.slice(0, -1).join(", ") + " and " +
          names[names.length - 1] + ": " + films + ". Zoom in to separate them");
      }
    }
    tip.setContent(ids.length === 1 ? labelHTML(ids[0], v) : groupLabelHTML(ids, v));
    var tipEl = tip.getElement();
    if (tipEl) {
      tipEl.classList.toggle("is-done", n === 0);
      tipEl.classList.toggle("is-hot", hot);
      tipEl.classList.toggle("is-selected", selected);
      tipEl.classList.toggle("is-merged", merged);
    }
    m.setZIndexOffset(hot || selected ? 1000 : n * 10);
  }

  function paintLinkOutGroup(m, ids) {
    var area = areaName(ids);
    var label = (area ? area + " · " : "") + ids.length + " cinemas";
    m.labelGap = LINKOUT_DOT / 2 + 9;
    var el = m.getElement();
    if (el) {
      el.setAttribute("aria-label", label + " with times on their own sites: " +
        ids.map(function (id) { return state.venues[id].name; }).join(", ") + ". Zoom in to separate them");
    }
    m.getTooltip().setContent('<span class="vl-name">' + esc(label) + "</span>");
    var tipEl = m.getTooltip().getElement();
    if (tipEl) tipEl.classList.add("is-linkout");
    m.setZIndexOffset(-1000);
  }

  function renderMap(v) {
    if (!map) return;
    regroup(v);
    Object.keys(markers).forEach(function (id) { paintDot(markers[id], [id], id, v, !!mergedInto[id]); });
    Object.keys(linkOuts).forEach(function (id) {
      var el = linkOuts[id].getElement();
      var tipEl = linkOuts[id].getTooltip().getElement();
      if (el) {
        el.classList.toggle("is-merged", !!mergedInto[id]);
        el.setAttribute("role", "button");
        el.setAttribute("aria-label", linkOuts[id].ariaLabel);
      }
      if (tipEl) tipEl.classList.toggle("is-merged", !!mergedInto[id]);
      if (mergedInto[id]) linkOuts[id].closePopup();
    });
    Object.keys(groups).forEach(function (key) { paintDot(groups[key], key.split("+"), key, v, false); });
    untangleLabels();
  }

  // Labels of dots close together but not merged would print on top of each
  // other. Each label is placed in turn, lit venues first, then done ones,
  // then link-out cinemas: to the right of its dot, else the left, above or
  // below, wherever it stays on the map and covers no label placed before it. A done or link-out
  // label with nowhere clear is hidden (its dot stays); a lit one keeps the
  // right.
  var LABEL_SIDES = ["right", "left", "top", "bottom"];

  function setLabelSide(marker, side) {
    var tip = marker.getTooltip();
    var gap = marker.labelGap;
    var offset = side === "left" ? [-gap, 0] : side === "top" ? [0, -gap] : side === "bottom" ? [0, gap] : [gap, 0];
    if (tip.options.direction === side && tip.options.offset[0] === offset[0] && tip.options.offset[1] === offset[1]) return;
    tip.options.direction = side;
    tip.options.offset = offset;
    tip.update();
  }

  function untangleLabels() {
    if (!map) return;
    var unmerged = function (set) {
      return Object.keys(set).filter(function (id) { return !mergedInto[id]; }).map(function (id) { return set[id]; });
    };
    var cls = function (m, c) { return !!m.getElement() && m.getElement().classList.contains(c); };
    var all = unmerged(markers).concat(Object.keys(groups).map(function (key) { return groups[key]; }));
    var lit = all.filter(function (m) { return cls(m, "is-lit"); });
    var done = all.filter(function (m) { return !cls(m, "is-lit") && !cls(m, "is-linkout-group"); });
    var quiet = unmerged(linkOuts).concat(all.filter(function (m) { return cls(m, "is-linkout-group"); }));
    var box = function (m) {
      var el = m.getTooltip().getElement();
      return el ? el.getBoundingClientRect() : null;
    };
    var overlap = function (a, b) { return a && b && !(a.right < b.left || b.right < a.left || a.bottom < b.top || b.bottom < a.top); };
    var placed = [];
    var frame = els.map.getBoundingClientRect();
    var inside = function (b) { return b.left >= frame.left && b.right <= frame.right && b.top >= frame.top && b.bottom <= frame.bottom; };
    var clear = function (b) { return b && inside(b) && !placed.some(function (p) { return overlap(b, p); }); };
    var place = function (m, mayHide) {
      var el = m.getTooltip().getElement();
      if (!el) return;
      el.classList.remove("is-crowded");
      for (var i = 0; i < LABEL_SIDES.length; i++) {
        setLabelSide(m, LABEL_SIDES[i]);
        if (clear(box(m))) { placed.push(box(m)); return; }
      }
      setLabelSide(m, "right");
      if (mayHide) el.classList.add("is-crowded");
      else placed.push(box(m));
    };
    lit.forEach(function (m) { place(m, false); });
    done.forEach(function (m) { place(m, true); });
    quiet.forEach(function (m) { place(m, true); });
  }

  // A refused tile still arrives as a picture: Stadia answers a missing or
  // wrong authorisation with HTTP 401 and a "401 Error" image, which a plain
  // <img> shows as if it were the map, so Leaflet never reports an error.
  // Fetching each tile first exposes the status; anything but 2xx is a
  // failed tile.
  var CheckedTileLayer = window.L && L.TileLayer.extend({
    initialize: function (url, options) {
      L.TileLayer.prototype.initialize.call(this, url, options);
      this.on("tileunload tileabort", function (e) {
        if (e.tile._abort) e.tile._abort.abort();
      });
    },
    createTile: function (coords, done) {
      var tile = document.createElement("img");
      tile.alt = "";
      var abort = window.AbortController ? new AbortController() : null;
      tile._abort = abort;
      fetch(this.getTileUrl(coords), { credentials: "omit", signal: abort ? abort.signal : undefined })
        .then(function (r) {
          if (!r.ok) throw new Error("tile: HTTP " + r.status);
          return r.blob();
        })
        .then(function (blob) {
          var src = URL.createObjectURL(blob);
          tile.onload = function () { URL.revokeObjectURL(src); done(null, tile); };
          tile.onerror = function () { URL.revokeObjectURL(src); done(new Error("tile: not an image"), tile); };
          tile.src = src;
        })
        .catch(function (err) {
          if (err.name !== "AbortError") done(err, tile);
        });
      return tile;
    },
  });

  function mapNote(html) {
    els.mapNote.innerHTML = html;
    els.mapNote.hidden = !html;
  }

  function initMap() {
    if (!window.L) {
      mapNote("<strong>The map couldn't load.</strong> All of tonight's listings are still in the list.");
      return;
    }
    map = L.map(els.map, {
      zoomControl: true,
      minZoom: 9,
      // Half steps, so the opening view can fit the region snugly.
      zoomSnap: 0.5,
      // Generous: at the regional view a phone's map (which runs on under the
      // sheet) is taller than Metro Vancouver, and a viewport larger than
      // maxBounds gets centred on the bounds instead of on the venues.
      maxBounds: [[48.3, -124.3], [50.0, -121.5]],
      maxBoundsViscosity: 0.8,
    });
    map.zoomControl.setPosition("topright");

    // Stadia authorises the page by its domain (the Stadia property for
    // arya-sardesai.github.io, where the site is served at
    // https://arya-sardesai.github.io/KinoLocator/; localhost needs nothing),
    // so there is no key.
    var tiles = new CheckedTileLayer("https://tiles.stadiamaps.com/tiles/alidade_smooth_dark/{z}/{x}/{y}{r}.png", {
      maxZoom: 20,
      attribution: '&copy; <a href="https://stadiamaps.com/">Stadia Maps</a> &copy; <a href="https://openmaptiles.org/">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    });
    // Counted per batch of tiles Leaflet asks for, so tiles that start failing
    // after the first view (a lapsed authorisation, a quota) still raise the note.
    var everLoaded = false, ok = 0, bad = 0, noteShown = false;
    function tilesNote(show) {
      if (show === noteShown) return;
      noteShown = show;
      mapNote(show ? "<strong>The map tiles didn't load.</strong> Venue dots and all listings still work." : "");
    }
    tiles.on("loading", function () { ok = 0; bad = 0; });
    tiles.on("tileload", function () { ok++; everLoaded = true; tilesNote(false); });
    tiles.on("tileerror", function () { bad++; if (!ok && bad >= 4) tilesNote(true); });
    tiles.on("load", function () { if (!ok && bad) tilesNote(true); });
    tiles.addTo(map);
    setTimeout(function () { if (!everLoaded) tilesNote(true); }, 8000);

    var bounds = [];
    state.venueOrder.forEach(function (id) {
      var venue = state.venues[id];
      if (venue.lat == null || venue.lng == null) return;
      if (isLinkOut(venue)) {
        // Kept out of `markers`, so it never lights up or counts; it does
        // merge with nearby dots, and the opening view takes it in, so the
        // map opens on every cinema in the region.
        linkOuts[id] = linkOutMarker(venue);
        bounds.push([venue.lat, venue.lng]);
        return;
      }
      var marker = venueMarker([venue.lat, venue.lng], venue.name, "");
      marker.on("click", function () { toggleVenue(id); });
      marker.getTooltip().on("click", function () { toggleVenue(id); });
      marker.on("mouseover", function () { setHot(id, true); });
      marker.on("mouseout", function () { setHot(null, true); });
      markers[id] = marker;
      // A hand-entered venue with nothing coming up (the Norm, out at UBC)
      // shouldn't pull the opening view out to fit it.
      var upcoming = state.shows.some(function (s) { return s.venue_id === id && s.ms >= state.now.ms; });
      if (venue.listings !== "hand_entered" || upcoming) bounds.push([venue.lat, venue.lng]);
    });
    fitMap(bounds);
    map.on("zoomend", function () { renderMap(view()); });
    map.on("resize", drawLights);
  }

  function venueMarker(latlng, title, extraClass) {
    var marker = L.marker(latlng, {
      icon: L.divIcon({ className: "venue-marker " + extraClass, html: '<span class="dot"></span><span class="dot-badge" hidden></span>', iconSize: [32, 32], iconAnchor: [16, 16] }),
      keyboard: true,
      title: title,
      riseOnHover: true,
    });
    marker.labelGap = 12; // set from the dot's size in paintDot
    marker.bindTooltip("", { permanent: true, direction: "right", offset: [marker.labelGap, 0], opacity: 1, className: "venue-label", interactive: true });
    marker.addTo(map);
    // keyboard: true makes the dot focusable; Leaflet turns Enter into a click.
    if (marker.getElement()) marker.getElement().setAttribute("role", "button");
    return marker;
  }

  // --- seasonal snow ----------------------------------------------------------------
  //
  // While a collection with "snow": true is active, soft flakes fall over the
  // map only: a canvas in its own Leaflet pane, above the tiles (200) and
  // below the dots (markerPane, 600) and their labels (650), so it never
  // crosses a venue. pointer-events: none, so the map pans and clicks as
  // before. Anyone who prefers reduced motion gets no snow and no toggle;
  // everyone else gets a "Snow" toggle, remembered in localStorage. The loop
  // stops while the tab is hidden, and the canvas runs at 1 CSS px per pixel
  // (soft flakes don't need more), with fewer flakes on phones.

  var SNOW_KEY = "kinolocator.snow";
  var snow = { pane: null, canvas: null, ctx: null, sprite: null, flakes: [], raf: null, last: 0, control: null, button: null, w: 0, h: 0 };
  var reducedMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

  function snowCollection() {
    return state.now ? activeCollections().filter(function (c) { return c.snow; })[0] || null : null;
  }

  function snowWanted() {
    try { return window.localStorage.getItem(SNOW_KEY) !== "off"; } catch (e) { return true; }
  }

  function setSnowWanted(on) {
    try { window.localStorage.setItem(SNOW_KEY, on ? "on" : "off"); } catch (e) { /* storage blocked: the choice lasts this visit */ }
  }

  // Starts, stops, adds or removes the snow and its toggle to match the
  // season, the viewer's choice, their motion setting and the tab's visibility.
  function updateSnow() {
    if (!map) return;
    var allowed = !!snowCollection() && !(reducedMotion && reducedMotion.matches);
    if (allowed && !snow.control) addSnowControl();
    if (!allowed && snow.control) { snow.control.remove(); snow.control = null; snow.button = null; }
    var wanted = allowed && snowWanted();
    if (snow.button) {
      snow.button.setAttribute("aria-pressed", wanted ? "true" : "false");
      snow.button.title = wanted ? "Turn the snow off" : "Turn the snow on";
    }
    if (wanted && !document.hidden) startSnow();
    else stopSnow(!wanted);
  }

  function addSnowControl() {
    var SnowControl = L.Control.extend({
      options: { position: "topright" },
      onAdd: function () {
        var box = L.DomUtil.create("div", "leaflet-bar snow-toggle");
        var b = L.DomUtil.create("button", "", box);
        b.type = "button";
        b.innerHTML = iconSVG("snowflake", "snow-icon") + "<span>Snow</span>";
        L.DomEvent.disableClickPropagation(box);
        L.DomEvent.on(b, "click", function () {
          setSnowWanted(b.getAttribute("aria-pressed") !== "true");
          updateSnow();
        });
        snow.button = b;
        return box;
      },
    });
    snow.control = new SnowControl().addTo(map);
  }

  function startSnow() {
    if (!snow.canvas) {
      snow.pane = map.createPane("snow");
      snow.pane.style.zIndex = 250;
      snow.pane.style.pointerEvents = "none";
      snow.canvas = L.DomUtil.create("canvas", "snow", snow.pane);
      snow.canvas.setAttribute("aria-hidden", "true");
      snow.ctx = snow.canvas.getContext("2d");
      snow.sprite = snowSprite();
      // The pane moves with the map; the canvas is put back over the frame on
      // every step of a pan, so the snow stays put while the streets slide.
      map.on("move", placeSnow);
      map.on("resize", sizeSnow);
      sizeSnow();
    }
    snow.canvas.style.display = "";
    placeSnow();
    if (snow.raf == null) {
      snow.last = 0;
      snow.raf = window.requestAnimationFrame(snowFrame);
    }
  }

  function stopSnow(hide) {
    if (snow.raf != null) window.cancelAnimationFrame(snow.raf);
    snow.raf = null;
    if (hide && snow.canvas) {
      snow.ctx.clearRect(0, 0, snow.w, snow.h);
      snow.canvas.style.display = "none";
    }
  }

  function placeSnow() {
    if (snow.canvas) L.DomUtil.setPosition(snow.canvas, map.containerPointToLayerPoint([0, 0]));
  }

  // One soft round flake, a warm off-white beside the lights' cream wire,
  // drawn once and stamped at each flake's size.
  function snowSprite() {
    var c = document.createElement("canvas");
    c.width = c.height = 32;
    var g = c.getContext("2d");
    var grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
    grad.addColorStop(0, "rgba(245, 241, 232, 1)");
    grad.addColorStop(0.45, "rgba(245, 241, 232, 0.75)");
    grad.addColorStop(1, "rgba(245, 241, 232, 0)");
    g.fillStyle = grad;
    g.fillRect(0, 0, 32, 32);
    return c;
  }

  function newFlake(anywhere) {
    var r = 0.8 + Math.pow(Math.random(), 2) * 2.2; // mostly small, a few larger
    return {
      x: Math.random() * snow.w,
      y: anywhere ? Math.random() * snow.h : -r * 2,
      r: r,
      vy: 9 + r * 7 + Math.random() * 5, // px a second: larger flakes fall a little faster
      sway: 4 + Math.random() * 8,
      phase: Math.random() * Math.PI * 2,
      freq: 0.4 + Math.random() * 0.6,
      a: 0.3 + Math.random() * 0.45,
    };
  }

  function sizeSnow() {
    var size = map.getSize();
    snow.w = snow.canvas.width = size.x;
    snow.h = snow.canvas.height = size.y;
    snow.canvas.style.width = size.x + "px";
    snow.canvas.style.height = size.y + "px";
    var phone = isPhone();
    var n = Math.min(phone ? 45 : 120, Math.round((size.x * size.y) / (phone ? 9000 : 8000)));
    while (snow.flakes.length > n) snow.flakes.pop();
    while (snow.flakes.length < n) snow.flakes.push(newFlake(true));
    snow.flakes.forEach(function (f) { if (f.x > snow.w) f.x = Math.random() * snow.w; if (f.y > snow.h) f.y = Math.random() * snow.h; });
  }

  function snowFrame(now) {
    var dt = snow.last ? Math.min(0.05, (now - snow.last) / 1000) : 0;
    snow.last = now;
    var ctx = snow.ctx, w = snow.w, h = snow.h;
    ctx.clearRect(0, 0, w, h);
    for (var i = 0; i < snow.flakes.length; i++) {
      var f = snow.flakes[i];
      f.phase += f.freq * dt;
      f.y += f.vy * dt;
      f.x += (3 + Math.sin(f.phase) * f.sway) * dt; // a light breeze, with a sway
      if (f.y > h + 4) { snow.flakes[i] = f = newFlake(false); }
      if (f.x > w + 4) f.x -= w + 8;
      else if (f.x < -4) f.x += w + 8;
      var d = f.r * 4;
      ctx.globalAlpha = f.a;
      ctx.drawImage(snow.sprite, f.x - d / 2, f.y - d / 2, d, d);
    }
    ctx.globalAlpha = 1;
    snow.raf = window.requestAnimationFrame(snowFrame);
  }

  // --- seasonal decorations ---------------------------------------------------------
  //
  // collections.json "decorations" names a set of line-art pieces drawn while
  // that collection is active and never otherwise, so they come down by
  // themselves when its dates end (render() runs every minute). "holidays":
  // string lights along the top of the map, Santa and a snowman in the shelf
  // header, pine trees for the timeline's marks, a garland and holly on the
  // strip. All inline SVG in four colours, stroked at about 1.2 px; the
  // document carries data-decor="<name>" for the CSS. Decorative only:
  // aria-hidden, and never in the way of a pointer.

  var DECOR = { cream: "#efe6d2", pine: "#7fc79b", berry: "#e05a55", amber: "#e8a33d" };
  var lights = { el: null, key: "" };
  // Santa in a red sleigh with a green gift sack, reins reaching towards a
  // snowman in a top hat, red scarf and orange nose: 104 x 54 px, drawn 1:1.
  var SLEIGH_SVG = '<svg viewBox="0 0 104 54" width="104" height="54" focusable="false" fill="none" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">' +
    // the gift sack, behind the seat
    '<g stroke="' + DECOR.pine + '"><path d="M9 33C6.5 26 9.5 20 14.5 17.5 19.5 20 22.5 26 20 33M12.6 17.8l1.9 1.4 1.9-1.4"/><path d="M11 26.5q3.5 1.6 7 0" stroke-opacity=".6"/></g>' +
    // Santa: coat and arm, hat and bobble, face and beard
    '<path d="M27 33C27 26 30 22.5 35 22.5S43 26 43 33M40.5 26.5l7 2.5M30.6 12.6C31.5 7 36 4.5 40 5.5c2.5.8 3.6 3.1 3.4 5.5" stroke="' + DECOR.berry + '"/>' +
    '<g stroke="' + DECOR.cream + '"><circle cx="35" cy="15.5" r="4"/><path d="M31.3 16.8c.7 4.7 6.7 4.7 7.4 0M30.4 12.6h9.2"/></g>' +
    '<circle cx="43.4" cy="12.6" r="1.4" fill="' + DECOR.cream + '"/>' +
    // the reins, from Santa's hand towards the snowman
    '<path d="M47.5 29c12.5 4 24.5-1 41 5.5" stroke="' + DECOR.cream + '" stroke-opacity=".85"/>' +
    // the sleigh, its amber trim, and its runner curling up at the front
    '<path d="M5.5 31c-.5 0-.9.6-.7 1.3l2.6 9.2c.9 3.1 3.2 4.5 6.4 4.5H51c5.5 0 8.5-3.5 9-8.5.3-3-1.8-4.5-3.6-3.3-1.4 1-.8 3.2.9 3M5.5 31c2.5 1.5 4.5 2 6.5 2h36c4 0 7 1 8.4 1.2" stroke="' + DECOR.berry + '"/>' +
    '<path d="M10.5 38.5c9.5 3 22.5 3 39.5-1.5" stroke="' + DECOR.amber + '"/>' +
    '<path d="M15 46v4M45 46v4M6 50.5h50c5 0 8-2.5 8-5.9 0-2.1-2.4-2.4-2.8-.6" stroke="' + DECOR.cream + '"/>' +
    // the snowman: body, head, hat, stick arms; eyes and buttons; scarf; nose
    '<g stroke="' + DECOR.cream + '"><circle cx="92" cy="45.5" r="7"/><circle cx="92" cy="33.5" r="5"/><path d="M86 28.4h12M88.5 28.4v-6.9h7v6.9M85.4 42 80 37.6m1.6 1.3-.8-2.3M98.6 42l4.4-3.6"/></g>' +
    '<g fill="' + DECOR.cream + '"><circle cx="90.2" cy="32.6" r=".75"/><circle cx="93.8" cy="32.6" r=".75"/><circle cx="92" cy="43.2" r=".7"/><circle cx="92" cy="47" r=".7"/></g>' +
    '<path d="M87.4 38.4c2.6 1.4 6.6 1.4 9.2 0M95 39.3l1.4 4.7" stroke="' + DECOR.berry + '"/>' +
    '<path d="M92 34.4l3.6.9" stroke="' + DECOR.amber + '" stroke-width="1.3"/>' +
    "</svg>";
  var sleigh = null;

  // The strip's holly sprig, in place of its heading's icon: two pointed
  // leaves and three berries, 22 x 18 px.
  var HOLLY_SVG = '<svg class="decor-holly" viewBox="0 0 22 18" width="22" height="18" aria-hidden="true" focusable="false" fill="none" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M10.4 10.6Q9 9.4 8.5 6.7Q6.5 6.5 5.4 4.8Q2.7 5.7 1 5Q2.5 6.2 3 9Q5 9.1 6.1 10.8Q8.7 9.9 10.4 10.6ZM10.4 10.6 3.2 6.4M11.6 10.6Q13 9.4 13.5 6.7Q15.5 6.5 16.6 4.8Q19.3 5.7 21 5Q19.5 6.2 19 9Q17 9.1 15.9 10.8Q13.3 9.9 11.6 10.6ZM11.6 10.6 18.8 6.4" stroke="' + DECOR.pine + '"/>' +
    '<g fill="' + DECOR.berry + '"><circle cx="9.4" cy="12.3" r="1.5"/><circle cx="12.6" cy="12.3" r="1.5"/><circle cx="11" cy="14.9" r="1.5"/></g></svg>';

  // A garland along the strip's top edge: a thin green wire in shallow
  // scallops with a small red, then amber, dot at the bottom of each, tiled
  // as an SVG pattern so it runs the strip's full width at any size.
  function garlandSVG(id) {
    var pid = "decor-garland-" + id;
    return '<svg class="decor-garland" width="100%" height="10" aria-hidden="true" focusable="false"><defs>' +
      '<pattern id="' + pid + '" width="144" height="10" patternUnits="userSpaceOnUse">' +
      '<path d="M0 1.5Q36 9.5 72 1.5T144 1.5" fill="none" stroke="' + DECOR.pine + '" stroke-width="1.2"/>' +
      '<circle cx="36" cy="5.5" r="1.8" fill="' + DECOR.berry + '"/><circle cx="108" cy="5.5" r="1.8" fill="' + DECOR.amber + '"/></pattern></defs>' +
      '<rect width="100%" height="10" fill="url(#' + pid + ')"/></svg>';
  }

  // A pine for a timeline mark: drawn on a 12 x 16 grid and scaled to the
  // mark's height, its stroke kept at 1.2 px whatever the scale.
  function treeSVG(past) {
    return '<svg viewBox="0 0 12 16" preserveAspectRatio="xMidYMax meet" focusable="false">' +
      '<path d="M6 3.4 2.6 8h2L1.4 12.6h9.2L7.4 8h2zM6 12.6V15.6" fill="none" stroke="' + (past ? "currentColor" : DECOR.pine) + '" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>' +
      (past ? "" : '<circle cx="6" cy="1.9" r="1.5" fill="' + DECOR.amber + '"/>') + "</svg>";
  }


  function decorCollection() {
    return state.now ? activeCollections().filter(function (c) { return c.decorations; })[0] || null : null;
  }

  function decorName() {
    var c = decorCollection();
    return c ? c.decorations : null;
  }

  function updateDecor() {
    var name = decorName();
    if (name) document.documentElement.setAttribute("data-decor", name);
    else document.documentElement.removeAttribute("data-decor");
    updateLights(name === "holidays");
    updateSleigh(name === "holidays");
  }

  // Santa and the snowman sit in the shelf header, right of the day's title,
  // left of the collapse button. Hidden (but still laid out, so they can be
  // measured) whenever the title or the line under it would run into them:
  // checked after every header render and on resize.
  function updateSleigh(on) {
    if (!on) {
      if (sleigh) { sleigh.remove(); sleigh = null; }
      return;
    }
    if (!sleigh) {
      sleigh = document.createElement("div");
      sleigh.className = "decor-sleigh";
      sleigh.setAttribute("aria-hidden", "true");
      sleigh.innerHTML = SLEIGH_SVG;
      els.shelfHead.appendChild(sleigh);
    }
    fitSleigh();
  }

  function fitSleigh() {
    if (!sleigh) return;
    var box = sleigh.getBoundingClientRect();
    if (!box.width) return; // the shelf is collapsed
    var clash = [els.shelfTitle, els.shelfMeta].some(function (el) {
      var range = document.createRange();
      range.selectNodeContents(el);
      return Array.prototype.some.call(range.getClientRects(), function (r) {
        // The line box less a little leading above and below the letters.
        return r.width && r.right + 12 > box.left && r.left < box.right && r.bottom - 3 > box.top && r.top + 3 < box.bottom;
      });
    });
    sleigh.classList.toggle("is-cramped", clash);
  }

  // String lights: a cream wire in three shallow swoops across the top of the
  // map, from its left edge to just short of the controls in its top right
  // corner, with a small bulb in red, green or amber every so often, each in
  // a soft glow. In the map's container, over the tiles, snow and dots
  // (z-index 450) and under the controls (1000); redrawn when the map resizes.
  function updateLights(on) {
    if (!map) return;
    if (!on) {
      if (lights.el) { lights.el.remove(); lights.el = null; lights.key = ""; }
      return;
    }
    if (!lights.el) {
      lights.el = L.DomUtil.create("div", "decor-lights", map.getContainer());
      lights.el.setAttribute("aria-hidden", "true");
    }
    drawLights();
  }

  function drawLights() {
    if (!lights.el) return;
    var box = map.getContainer().getBoundingClientRect();
    var w = Math.round(box.width);
    // Stop short of any control in the top right corner that the wire would reach.
    var end = w - 12;
    Array.prototype.forEach.call(map.getContainer().querySelectorAll(".leaflet-top.leaflet-right .leaflet-control"), function (el) {
      var r = el.getBoundingClientRect();
      if (r.width && r.top - box.top < 36) end = Math.min(end, Math.round(r.left - box.left) - 10);
    });
    var key = w + ":" + end;
    if (key === lights.key) return;
    lights.key = key;
    var top = 3, sag = 19, swoops = 3, per = 4;
    var span = end / swoops;
    var colours = [DECOR.berry, DECOR.pine, DECOR.amber];
    var wire = "M0 " + top, bulbs = "", n = 0;
    for (var i = 0; i < swoops; i++) {
      var x0 = i * span, x1 = x0 + span, cx = x0 + span / 2, cy = top + sag * 2; // a quadratic's middle sits halfway to its control point
      wire += " Q" + cx.toFixed(1) + " " + cy + " " + x1.toFixed(1) + " " + top;
      for (var j = 0; j < per; j++) {
        var t = (j + 0.5) / per * 0.84 + 0.08;
        var x = (1 - t) * (1 - t) * x0 + 2 * (1 - t) * t * cx + t * t * x1;
        var y = (1 - t) * (1 - t) * top + 2 * (1 - t) * t * cy + t * t * top;
        // Hang square to the wire: the tangent's angle, from the derivative.
        var angle = Math.atan2(2 * (1 - t) * (cy - top) + 2 * t * (top - cy), 2 * (1 - t) * (cx - x0) + 2 * t * (x1 - cx)) * 180 / Math.PI;
        var c = colours[n % 3];
        bulbs += '<g class="bulb" style="--i:' + n + '" transform="translate(' + x.toFixed(1) + " " + y.toFixed(1) + ") rotate(" + angle.toFixed(1) + ')">' +
          '<circle class="bulb-glow" cy="5.6" r="9" fill="url(#decor-glow-' + n % 3 + ')"/>' +
          '<path d="M0 0v2.4" stroke="' + DECOR.cream + '" stroke-width="2.2"/>' +
          '<ellipse cy="5.6" rx="2.1" ry="3.1" fill="' + c + '"/></g>';
        n++;
      }
    }
    var glows = colours.map(function (c, k) {
      return '<radialGradient id="decor-glow-' + k + '"><stop offset="0" stop-color="' + c + '" stop-opacity=".7"/><stop offset="1" stop-color="' + c + '" stop-opacity="0"/></radialGradient>';
    }).join("");
    lights.el.innerHTML = '<svg width="' + w + '" height="' + (top + sag + 16) + '" focusable="false"><defs>' + glows + "</defs>" +
      '<path d="' + wire + '" fill="none" stroke="' + DECOR.cream + '" stroke-width="1.2" stroke-opacity=".8" stroke-linecap="round"/>' + bulbs + "</svg>";
  }

  // --- icons -----------------------------------------------------------------------
  // Line icons on a 16-unit grid, stroked at 1.6 like the shelf's chevrons.

  var ICONS = {
    star: '<path d="M8 2l1.62 4.38 4.66.18-3.66 2.89 1.26 4.49L8 11.35l-3.88 2.59 1.26-4.49-3.66-2.89 4.66-.18z"/>',
    snowflake: '<path d="M8 1.5v13M2.37 4.75l11.26 6.5M2.37 11.25l11.26-6.5M6.4 2.3 8 3.9l1.6-1.6M6.4 13.7 8 12.1l1.6 1.6M2.1 6.9l2.18-.58-.58-2.18M13.9 9.1l-2.18.58.58 2.18M2.1 9.1l2.18.58-.58 2.18M13.9 6.9l-2.18-.58.58-2.18"/>',
  };

  function iconSVG(name, cls) {
    return '<svg class="icon ' + (cls || "") + '" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + ICONS[name] + "</svg>";
  }

  // A venue whose times we don't carry: a hollow dot, its name on hover, and
  // on click a card that sends you to the venue's own showtimes page.
  function linkOutMarker(venue) {
    var host = hostOf(venue.showtimes_url);
    var marker = L.marker([venue.lat, venue.lng], {
      icon: L.divIcon({ className: "venue-marker is-linkout", html: '<span class="dot"></span>', iconSize: [24, 24], iconAnchor: [12, 12] }),
      keyboard: true,
      title: venue.name,
      zIndexOffset: -1000, // under the venues with listings
    });
    // A short, dimmed label that stays up, so the ring reads as a cinema
    // rather than one of the basemap's own landmark circles.
    marker.labelGap = LINKOUT_DOT / 2 + 5;
    marker.bindTooltip('<span class="vl-name">' + esc(venue.short_name || venue.name) + "</span>", {
      permanent: true, direction: "right", offset: [marker.labelGap, 0], opacity: 1, className: "venue-label is-linkout", interactive: true,
    });
    marker.getTooltip().on("click", function () { marker.openPopup(); });
    marker.bindPopup(
      '<p class="lo-name">' + esc(venue.name) + "</p>" +
      '<p class="lo-where">' + esc(venue.address) + " · " + directionsHTML(venue) + "</p>" +
      '<a class="lo-link" href="' + esc(venue.showtimes_url) + '" target="_blank" rel="noopener">Showtimes on ' + esc(host) + " ↗</a>",
      { className: "linkout-card", offset: [0, -4], maxWidth: 260 }
    );
    // Set on its element in renderMap: added before the map has a view, the
    // marker has no element yet.
    marker.ariaLabel = venue.name + ": showtimes on " + host;
    marker.addTo(map);
    return marker;
  }

  function fitMap(bounds, maxZoom) {
    if (!map) return;
    bounds = bounds || Object.keys(markers).map(function (id) { return markers[id].getLatLng(); });
    if (!bounds.length) { map.setView([49.25, -123.1], 11); return; }
    var phone = isPhone();
    var bottom = phone ? sheetHeight() + els.scrubber.offsetHeight + 24 : 60;
    map.fitBounds(bounds, {
      // Room on the left for a label flipped to the left of its dot.
      paddingTopLeft: [phone ? 80 : 110, phone ? 40 : 60],
      paddingBottomRight: [phone ? 110 : 170, bottom],
      maxZoom: maxZoom || 13,
    });
  }

  // --- interaction -------------------------------------------------------------------------------

  function render() {
    var v = view();
    updateSnow(); // the season can end while the page is open
    updateDecor();
    renderStrip();
    renderHead(v);
    renderDays(v);
    renderListings(v);
    renderScrubber(v);
    renderMap(v);
  }

  function setHot(id, fromMap) {
    if (state.hotVenue === id) return;
    state.hotVenue = id;
    renderMap(view());
    if (fromMap) {
      Array.prototype.forEach.call(els.listings.querySelectorAll(".show"), function (row) {
        row.classList.toggle("is-hot", id != null && id.split("+").indexOf(row.getAttribute("data-venue")) >= 0);
      });
    }
  }

  function toggleVenue(id) {
    state.venueFilter = state.venueFilter === id ? null : id;
    render();
    els.shelfBody.scrollTop = 0;
    if (isPhone() && sheetHeight() < snaps()[1]) setSheet(snaps()[1]);
    if (els.stage.classList.contains("is-collapsed")) setCollapsed(false);
  }

  function renderMemberships() {
    if (!state.memberships.length) {
      els.membershipList.innerHTML = '<p class="menu-hint">No memberships are set up.</p>';
      return;
    }
    els.membershipList.innerHTML = state.memberships.map(function (m) {
      var venues = {};
      (m.discounts || []).forEach(function (d) { (d.venues || []).forEach(function (id) { venues[id] = true; }); });
      var names = Object.keys(venues).map(function (id) { return state.venues[id] ? state.venues[id].short_name || state.venues[id].name : null; }).filter(Boolean);
      var note = names.length ? "Applies at " + names.join(", ") : "No venue with listings yet";
      return '<label><input type="checkbox" value="' + esc(m.id) + '"' + (state.selected[m.id] ? " checked" : "") + ">" +
        "<span>" + esc(m.name) + "<small>" + esc(note) + "</small></span></label>";
    }).join("");
  }

  function setCollapsed(collapsed) {
    els.stage.classList.toggle("is-collapsed", collapsed);
    els.shelfToggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
    els.shelfToggle.setAttribute("aria-label", collapsed ? "Show listings" : "Hide listings");
    setTimeout(function () { if (map) map.invalidateSize(); fitSleigh(); }, 260);
  }

  // Phone bottom sheet ---------------------------------------------------------------

  var phoneQuery = window.matchMedia("(max-width: 720px)");

  function isPhone() { return phoneQuery.matches; }

  function snaps() {
    var h = window.innerHeight;
    var top = els.stage.getBoundingClientRect().top;
    return [150, Math.round(h * 0.46), Math.round(h - top - 12)];
  }

  function sheetHeight() { return isPhone() ? els.shelf.getBoundingClientRect().height : 0; }

  function setSheet(h) {
    var s = snaps();
    h = Math.max(s[0], Math.min(s[2], h));
    document.documentElement.style.setProperty("--sheet-h", h + "px");
    document.body.classList.toggle("sheet-full", h >= s[2] - 4);
  }

  function initSheet() {
    var startY = null, startH = 0, moved = false;
    function down(e) {
      if (!isPhone()) return;
      if (e.target.closest && e.target.closest("button:not(.sheet-handle), a, input")) return;
      startY = e.clientY;
      startH = sheetHeight();
      moved = false;
      document.body.classList.add("sheet-dragging");
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    function move(e) {
      if (startY == null) return;
      var dy = startY - e.clientY;
      if (Math.abs(dy) > 4) moved = true;
      setSheet(startH + dy);
    }
    function up() {
      if (startY == null) return;
      startY = null;
      document.body.classList.remove("sheet-dragging");
      var h = sheetHeight();
      var s = snaps();
      var nearest = s.reduce(function (a, b) { return Math.abs(b - h) < Math.abs(a - h) ? b : a; });
      setSheet(nearest);
    }
    [els.sheetHandle, els.shelfHead].forEach(function (el) {
      el.addEventListener("pointerdown", down);
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
    });
    els.sheetHandle.addEventListener("click", function () {
      if (moved) return;
      var s = snaps();
      var h = sheetHeight();
      var i = s.findIndex(function (x) { return Math.abs(x - h) < 8; });
      setSheet(s[(i + 1) % s.length]);
    });
    if (isPhone()) setSheet(snaps()[1]);
  }

  function bind() {
    els.scrub.addEventListener("input", function () {
      var minutes = state.range.start + Number(els.scrub.value);
      var floor = selectedDay() === state.now.date ? state.now.minutes : state.range.start;
      state.scrub = minutes <= floor ? null : minutes;
      render();
    });

    var sortButtons = document.querySelectorAll("[data-sort]");
    function setSort(name) {
      state.sort = name;
      Array.prototype.forEach.call(sortButtons, function (o) {
        o.setAttribute("aria-pressed", o.getAttribute("data-sort") === name ? "true" : "false");
      });
      render();
    }
    function sortNote(text) {
      els.sortNote.textContent = text || "";
      els.sortNote.hidden = !text;
    }
    Array.prototype.forEach.call(sortButtons, function (b) {
      b.addEventListener("click", function () {
        var name = b.getAttribute("data-sort");
        sortNote("");
        if (name !== "near" || state.here) { setSort(name); return; }
        // Location is asked for only here, when "Near me" is tapped.
        if (!navigator.geolocation) { sortNote("This browser can't share your location, so the list stays as it was."); return; }
        b.setAttribute("aria-busy", "true");
        navigator.geolocation.getCurrentPosition(function (pos) {
          b.removeAttribute("aria-busy");
          state.here = { lat: pos.coords.latitude, lng: pos.coords.longitude };
          setSort("near");
        }, function (err) {
          b.removeAttribute("aria-busy");
          sortNote(err && err.code === 1
            ? "Location permission was denied, so the list keeps its current sort. Allow location for this site to sort by distance."
            : "Your location couldn't be found, so the list keeps its current sort.");
        }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 });
      });
    });

    els.venueFilter.addEventListener("click", function () { toggleVenue(state.venueFilter); });

    els.filmSearch.addEventListener("input", renderSearch);
    els.filmSearch.addEventListener("focus", renderSearch);
    els.filmSearch.addEventListener("keydown", function (e) {
      var first = els.searchResults.querySelector("button");
      if (e.key === "Enter" && first) { e.preventDefault(); pickSearch(first); }
      else if (e.key === "ArrowDown" && first) { e.preventDefault(); first.focus(); }
      else if (e.key === "Escape") { els.filmSearch.value = ""; renderSearch(); }
    });
    els.searchResults.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-film]");
      if (b) pickSearch(b);
    });
    els.searchResults.addEventListener("keydown", function (e) {
      var b = e.target.closest("button[data-film]");
      if (!b) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        var to = e.key === "ArrowDown" ? b.nextElementSibling : b.previousElementSibling;
        (to || (e.key === "ArrowUp" ? els.filmSearch : b)).focus();
      } else if (e.key === "Escape") {
        els.filmSearch.value = "";
        renderSearch();
        els.filmSearch.focus();
      }
    });

    els.days.addEventListener("click", function (e) {
      var b = e.target.closest("[data-day-pick]");
      if (b) pickDay(b.getAttribute("data-day-pick"));
    });

    els.listings.addEventListener("click", function (e) {
      var day = e.target.closest("[data-day-pick]");
      if (day) { pickDay(day.getAttribute("data-day-pick")); return; }
      var pick = e.target.closest("[data-venue-pick]");
      if (pick) { toggleVenue(pick.getAttribute("data-venue-pick")); return; }
      if (e.target.closest("a")) return; // book links go to the venue
      var rare = e.target.closest(".rare-row");
      if (rare) { openDetail(rare.getAttribute("data-film"), rare); return; }
      var row = e.target.closest(".show[data-film]");
      if (row) openDetail(row.getAttribute("data-film"), row.querySelector(".show-open"));
    });

    els.detail.addEventListener("click", function (e) {
      // A click on the backdrop lands on the <dialog> itself.
      if (e.target === els.detail || e.target.closest("[data-close]")) { closeDetail(); return; }
      var copy = e.target.closest("[data-copy-link]");
      if (copy) shareFilm(copy);
    });
    els.detail.addEventListener("close", function () {
      state.detail = null;
      syncURL();
      var back = els.detail.returnFocus;
      if (back && document.body.contains(back)) back.focus();
    });
    els.listings.addEventListener("mouseover", function (e) {
      var row = e.target.closest(".show");
      setHot(row ? row.getAttribute("data-venue") : null);
    });
    els.listings.addEventListener("mouseleave", function () { setHot(null); });
    els.listings.addEventListener("focusin", function (e) {
      var row = e.target.closest(".show");
      setHot(row ? row.getAttribute("data-venue") : null);
    });
    els.listings.addEventListener("focusout", function () { setHot(null); });

    els.membershipList.addEventListener("change", function (e) {
      if (!e.target.matches("input[type=checkbox]")) return;
      if (e.target.checked) state.selected[e.target.value] = true;
      else delete state.selected[e.target.value];
      storageSet(Object.keys(state.selected));
      render();
    });
    els.filterList.addEventListener("change", function (e) {
      var box = e.target;
      if (!box.matches("input[type=checkbox]")) return;
      var kind = box.getAttribute("data-kind");
      var set = kind === "format" ? state.formats : state.langs;
      (kind === "group" ? SOUTH_ASIAN : [box.value]).forEach(function (c) {
        if (box.checked) set[c] = true;
        else delete set[c];
      });
      state.scrub = null;
      syncURL();
      renderFilters();
      render();
    });
    // The chip and the strip's heading both toggle the collection.
    var toggleCollection = function (e) {
      var b = e.target.closest("[data-collection]");
      if (!b) return false;
      var id = b.getAttribute("data-collection");
      state.collection = state.collection === id ? null : id;
      state.scrub = null;
      syncURL();
      renderCollections();
      render();
      return true;
    };
    els.collections.addEventListener("click", function (e) {
      if (toggleCollection(e)) els.shelfBody.scrollTop = 0;
    });
    els.season.addEventListener("click", function (e) {
      if (toggleCollection(e)) return;
      var more = e.target.closest("[data-strip-more]");
      if (more) {
        state.stripOpen[more.getAttribute("data-strip-more")] = true;
        renderStrip();
        return;
      }
      var title = e.target.closest(".season-title");
      if (title) openDetail(title.getAttribute("data-film"), title);
    });
    els.filterClear.addEventListener("click", function () {
      state.langs = {};
      state.formats = {};
      syncURL();
      renderFilters();
      render();
    });
    var menus = [els.membershipMenu, els.filterMenu];
    document.addEventListener("click", function (e) {
      if (!els.searchResults.hidden && !e.target.closest(".search")) els.searchResults.hidden = true;
      menus.forEach(function (m) { if (m.open && !m.contains(e.target)) m.open = false; });
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") menus.forEach(function (m) { m.open = false; });
    });

    els.shelfToggle.addEventListener("click", function () {
      setCollapsed(!els.stage.classList.contains("is-collapsed"));
    });

    document.addEventListener("visibilitychange", updateSnow);
    if (reducedMotion) {
      if (reducedMotion.addEventListener) reducedMotion.addEventListener("change", updateSnow);
      else if (reducedMotion.addListener) reducedMotion.addListener(updateSnow);
    }

    var resizeTimer = null;
    window.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        if (isPhone()) setSheet(sheetHeight() || snaps()[1]);
        if (map) map.invalidateSize();
        fitSleigh();
      }, 150);
    });

    // Keep "still to start" honest while the page stays open.
    setInterval(function () {
      if (state.pinnedNow != null) return;
      var before = state.now.date;
      updateNow();
      if (state.now.date !== before) {
        state.scrub = null;
        // The picked day is today now, or has gone.
        if (state.day && state.day <= state.now.date) { state.day = null; syncURL(); }
      }
      render();
      if (state.detail) openDetail(state.detail, els.detail.returnFocus);
    }, 60000);
  }

  function fail(message) {
    els.shelfMeta.textContent = "";
    els.listings.innerHTML = '<div class="done-state"><h2>Listings didn\'t load</h2><p>' + esc(message) + "</p></div>";
    mapNote("<strong>Listings didn't load.</strong> Try reloading the page.");
  }

  function init() {
    ["stage", "map", "mapNote", "scrubber", "scrub", "scrubPast", "scrubTicks", "scrubLabel", "scrubScale", "shelf", "shelfBody",
      "shelfTitle", "shelfMeta", "shelfToggle", "sheetHandle", "venueFilter", "notices", "listings", "venueStatus",
      "membershipMenu", "membershipList", "membershipCount", "filterMenu", "filterList", "filterCount", "filterClear", "collections", "season", "filmSearch", "searchResults", "sortNote", "days", "legendLit", "legendDone", "detail", "detailBody"].forEach(function (k) {
      els[k] = $(k.replace(/[A-Z]/g, function (c) { return "-" + c.toLowerCase(); }));
    });
    els.rail = $("shelf-rail");
    els.shelfHead = document.querySelector(".shelf-head");

    var params = new URLSearchParams(window.location.search);
    var at = params.get("at");

    Promise.all([
      fetchJSON("showtimes.json"),
      fetchJSON("venues.json"),
      fetchJSON("memberships.json").catch(function () { return { memberships: [] }; }),
      fetchJSON("manual_listings.json").catch(function () { return {}; }),
      fetchJSON("collections.json").catch(function () { return { collections: [] }; }),
    ]).then(function (res) {
      ingest(res[0], res[1], res[2], res[3]);
      state.collections = (res[4] && res[4].collections) || [];
      if (at) {
        var w = parseWall(at.length === 16 ? at + ":00" : at);
        if (w) {
          var guessMs = Date.parse(w.date + "T00:00:00Z") + w.minutes * 60000;
          state.offset = pickOffset(guessMs);
          state.pinnedNow = guessMs - state.offset * 60000;
        }
      }
      if (state.offset == null) state.offset = pickOffset(Date.now());
      updateNow();
      state.day = validDay(params.get("date"));
      readFilters(params);
      state.collection = collectionById(params.get("collection")) ? params.get("collection") : null;
      renderCollections();
      renderMemberships();
      renderFilters();
      renderStatus();
      initSheet();
      initMap();
      bind();
      render();
      var shared = keyFromParam(params.get("film"));
      if (shared) openDetail(shared);
      else if (params.has("film")) syncURL(); // a film no longer listed: drop it from the URL
    }).catch(function (err) {
      if (window.console) console.error(err);
      fail("The listings file couldn't be fetched or read. Try reloading in a minute.");
    });
  }

  init();
})();
