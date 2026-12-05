/**
 * Park Visits Table Card
 *
 * A spreadsheet-style table of every park tracked by the Park Visits
 * integration. Click a column header to sort by it; click again to reverse.
 * Click a park's name to open its detail panel: Google's rating, photos and
 * reviews, plus our own review and a form to write or update it (a visit
 * date, one rating per configured person plus playground/scenery/wildlife/
 * facilities/parking, what we liked, what we didn't, notes and photos).
 *
 * "Who rates a park" is configured once in the integration's setup/options
 * (a plain comma-separated list of names, e.g. "Kids, Mum, Dad" or "Alice,
 * Bob, Grandma") — this card reads that list at runtime from the
 * park_count-role sensor (see _configuredPeople()) rather than having any
 * fixed set of people baked in.
 *
 * Install: copy this file to config/www/park-visits-table-card.js, then add
 * it as a dashboard resource (Settings > Dashboards > Resources):
 *   URL: /local/park-visits-table-card.js
 *   Resource type: JavaScript module
 * Use in a dashboard with:
 *   type: custom:park-visits-table-card
 *   title: Top parks
 *   source: park_visits
 *   default_sort: rank        # any column key below
 *   default_direction: asc    # asc | desc
 *   show_filter: true
 *   show_add_park: true      # "Add a park" button beside the filter
 *   only_visited: false       # true = only rows with a visit date
 *   hide_visited: false       # true = drop rows that have one (still-to-visit list)
 *   show_progress: false      # true = "X / Y visited" bar above the table
 *   show_status_strip: true   # false = hide the "Last visited / Next up" strip
 *   columns:                  # optional; omit for the default set below
 *     - rank
 *     - name
 *     - rating
 *     - categories
 *     - distance
 *     - our_overall_rating
 *     - people                # expands to one column per configured person
 *     - our_playground_rating
 *     - our_scenery_rating
 *     - our_wildlife_rating
 *     - our_facilities_rating
 *     - our_parking_rating
 *     - our_visit_date
 *     - review
 */

function escapeHtml(value) {
  // `!= null` (not `??`) deliberately — nullish coalescing is ES2020 and
  // throws a hard SyntaxError on the old WebKit embedded in things like
  // Samsung Family Hub fridge displays, which kills the whole script before
  // customElements.define() ever runs. Same reasoning at every other `??`
  // site in this file and in park-visits-gallery-card.js.
  return String(value != null ? value : "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

// "YYYY-MM-DD" -> locale date string, without the UTC-shift-by-a-day trap
// that `new Date("YYYY-MM-DD")` alone falls into near midnight.
function formatLocalDate(dateStr) {
  if (!dateStr) return "—";
  const d = new Date(`${dateStr}T00:00:00`);
  return Number.isNaN(d.getTime()) ? dateStr : d.toLocaleDateString();
}

// Today as "YYYY-MM-DD" in the browser's local timezone (not UTC, which
// `new Date().toISOString()` alone would use and could be a day off).
function todayLocalDate() {
  const d = new Date();
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

// A fresh id for a visit about to be written. The card picks it, rather
// than the server, so photos can be uploaded to the new visit straight after
// the review is saved. Matches the service schema: lowercase hex.
function newVisitId() {
  let id = "";
  for (let i = 0; i < 12; i++) id += Math.floor(Math.random() * 16).toString(16);
  return id;
}

// The latest visit as the entity attributes describe it — all there is to
// show when the details endpoint (which lists every visit) couldn't load.
function visitFromAttributes(a) {
  return {
    id: null,
    visit_date: a.our_visit_date,
    overall_rating: a.our_overall_rating,
    person_ratings: a.our_person_ratings || {},
    playground_rating: a.our_playground_rating,
    scenery_rating: a.our_scenery_rating,
    wildlife_rating: a.our_wildlife_rating,
    facilities_rating: a.our_facilities_rating,
    parking_rating: a.our_parking_rating,
    liked: a.our_liked,
    disliked: a.our_disliked,
    note: a.our_note,
    photos: [],
  };
}

function ratingColumn(key, label) {
  return {
    key,
    label,
    numeric: true,
    value: (s) => s.attributes[key],
    display: (s) => (s.attributes[key] != null ? `${s.attributes[key]}/10` : "—"),
  };
}

// Mirrors util.slugify_person() in the backend — must stay in lockstep so a
// name typed into the integration's options resolves to the same id the
// backend stores ratings under.
function slugifyPerson(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// A column for one configured person's rating, pulled from the
// our_person_ratings map on each park entity.
function personColumn(id, name) {
  return {
    key: `person_${id}`,
    label: name,
    numeric: true,
    value: (s) => (s.attributes.our_person_ratings || {})[id],
    display: (s) => {
      const v = (s.attributes.our_person_ratings || {})[id];
      return v != null ? `${v}/10` : "—";
    },
  };
}

// Each column knows how to pull a display string and a sortable value.
// Keeping those separate is what lets "4.9 (273)" sort by 4.9 rather than
// alphabetically, and lets blanks sort last regardless of direction. A card
// shows whichever subset its `columns` config lists (DEFAULT_COLUMN_KEYS if
// omitted) — see _columns() below.
const ALL_COLUMNS = [
  {
    key: "rank",
    label: "#",
    numeric: true,
    value: (s) => s.attributes.rank,
    display: (s) => (s.attributes.rank != null ? s.attributes.rank : "—"),
  },
  {
    key: "name",
    label: "Park",
    value: (s) => (s.attributes.friendly_name || s.entity_id).toLowerCase(),
    display: (s) =>
      `<a href="#" class="pv-name" data-entity="${escapeHtml(
        s.entity_id
      )}">${escapeHtml(s.attributes.friendly_name || s.entity_id)}</a>`,
  },
  {
    key: "rating",
    label: "Google Rating",
    numeric: true,
    value: (s) => s.attributes.rating,
    display: (s) =>
      s.attributes.rating != null
        ? `${Number(s.attributes.rating).toFixed(1)} <span class="muted">(${
            s.attributes.rating_count || 0
          })</span>`
        : "—",
  },
  {
    key: "categories",
    label: "Categories",
    value: (s) => (s.attributes.categories || []).join(", ").toLowerCase(),
    display: (s) =>
      (s.attributes.categories || [])
        .map((c) => `<span class="chip">${escapeHtml(c)}</span>`)
        .join("") || "—",
  },
  {
    key: "distance",
    label: "Distance",
    numeric: true,
    // Distance is the entity state for geo_location, not an attribute.
    value: (s) => parseFloat(s.state),
    display: (s) =>
      Number.isNaN(parseFloat(s.state)) ? "—" : `${parseFloat(s.state).toFixed(1)} km`,
  },
  {
    key: "our_visit_date",
    label: "Visited",
    value: (s) => s.attributes.our_visit_date || null,
    // The latest visit; a park we've been back to says how many times.
    display: (s) =>
      formatLocalDate(s.attributes.our_visit_date) +
      (s.attributes.our_visit_count > 1
        ? ` <span class="muted">· ${s.attributes.our_visit_count} visits</span>`
        : ""),
  },
  {
    key: "our_overall_rating",
    label: "Overall Rating",
    numeric: true,
    value: (s) => s.attributes.our_overall_rating,
    display: (s) => {
      const bits = [];
      if (s.attributes.our_overall_rating != null)
        bits.push(`${s.attributes.our_overall_rating}/10`);
      if (s.attributes.our_photo_count)
        bits.push(`<span class="muted">📷${s.attributes.our_photo_count}</span>`);
      return bits.join(" ") || "—";
    },
  },
  ratingColumn("our_playground_rating", "Playground"),
  ratingColumn("our_scenery_rating", "Scenery"),
  ratingColumn("our_wildlife_rating", "Wildlife"),
  ratingColumn("our_facilities_rating", "Facilities"),
  ratingColumn("our_parking_rating", "Parking"),
  {
    key: "review",
    label: "",
    sortable: false,
    display: (s) =>
      `<button class="pv-rowbtn" data-entity="${escapeHtml(s.entity_id)}">${
        s.attributes.our_visit_date != null ? "Add visit" : "Review"
      }</button>`,
  },
];

const DEFAULT_COLUMN_KEYS = [
  "rank",
  "name",
  "rating",
  "categories",
  "distance",
  "our_overall_rating",
  "review",
];

class ParkVisitsTableCard extends HTMLElement {
  constructor() {
    super();
    this._sortKey = "rank";
    this._sortDir = "asc";
    this._filter = "";
    this._signature = null;
    this._openEntity = null;
    this._details = null;
    this._detailsError = null;
    this._formOpen = false;
    // Which visit the form edits; null means a new visit.
    this._formVisitId = null;
    this._busy = false;
    this._photoItems = [];
    this._lightboxIndex = null;
    this._progressSignature = null;
    // Immich's tag list barely changes, so it's fetched once per card and
    // reused by every park popup rather than on each open.
    this._immichTags = null;
    // Signed full-size URLs, keyed by the path they were signed from.
    // _photoItems is rebuilt on every render, so this can't live on the
    // items themselves — and it doubles as a cache when paging back.
    this._fullUrls = {};
    // Resolved once hass (and with it the configured people list) is
    // available — see _resolveColumns(). Empty/unresolved until then, which
    // only matters for the first paint frame in practice.
    this._people = [];
    this._peopleSignature = "";
    this._columns = [];
  }

  setConfig(config) {
    this.config = {
      title: "Parks",
      source: "park_visits",
      default_sort: "rank",
      default_direction: "asc",
      show_filter: true,
      show_add_park: true,
      only_visited: false,
      hide_visited: false,
      show_progress: false,
      show_status_strip: true,
      // Turn off to hide the "Add photos" upload field — useful once a park's
      // pictures come from an Immich tag and don't need copying into HA.
      show_upload: true,
      ...config,
    };
    this._columnKeys =
      Array.isArray(this.config.columns) && this.config.columns.length
        ? this.config.columns
        : DEFAULT_COLUMN_KEYS;
    this._columns = this._resolveColumns(this._people);
    if (
      this._columnKeys.includes(this.config.default_sort) ||
      ALL_COLUMNS.some((c) => c.key === this.config.default_sort)
    ) {
      this._sortKey = this.config.default_sort;
    }
    this._sortDir = this.config.default_direction === "desc" ? "desc" : "asc";
    this._built = false;
    this._signature = null;
    if (this.isConnected) this._build();
  }

  /* ------------------------------------------------------------- columns */

  /**
   * The configured people list, read from the park_count-role sensor's
   * `people` attribute rather than hardcoded — see const.CONF_PEOPLE and
   * sensor.ParkCountSensor on the backend. Deduplicated by slug the same
   * way the backend dedupes when the option is saved, so a stale/unsaved
   * duplicate can't produce two columns for one person.
   */
  _configuredPeople() {
    const sensor = this._sensorByRole("park_count");
    const names = (sensor && sensor.attributes.people) || [];
    const seen = new Set();
    const people = [];
    for (const name of names) {
      const id = slugifyPerson(name);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      people.push({ id, name });
    }
    return people;
  }

  /** Expands the configured `columns` keys into column defs, splicing in one column per person wherever "people" appears. */
  _resolveColumns(people) {
    return (this._columnKeys || DEFAULT_COLUMN_KEYS).flatMap((key) => {
      if (key === "people") {
        return people.map((p) => personColumn(p.id, p.name));
      }
      const col = ALL_COLUMNS.find((c) => c.key === key);
      return col ? [col] : [];
    });
  }

  /** Rebuilds just the header row — used at first build and whenever the resolved people list changes. */
  _renderHeader() {
    const row = this.querySelector("thead tr");
    if (!row) return;
    row.innerHTML = this._columns
      .map((c) =>
        c.sortable === false
          ? `<th class="pv-nosort"></th>`
          : `<th data-key="${c.key}" title="Sort by ${escapeHtml(
              c.label
            )}"><span class="pv-th">${escapeHtml(
              c.label
            )}<span class="pv-arrow"></span></span></th>`
      )
      .join("");
    row.querySelectorAll("th[data-key]").forEach((th) => {
      th.addEventListener("click", () => this._onHeaderClick(th.dataset.key));
    });
  }

  connectedCallback() {
    // If HA assigned .hass before this class was registered, the value sits
    // as an own property and would shadow the setter forever.
    this._upgradeProperty("hass");
    this._build();
  }

  _upgradeProperty(prop) {
    if (Object.prototype.hasOwnProperty.call(this, prop)) {
      const value = this[prop];
      delete this[prop];
      this[prop] = value;
    }
  }

  set hass(hass) {
    this._hass = hass;
    // A throw in here used to leave the card as an empty shell — header and
    // nothing else — with the reason visible only in a console the device
    // may not have. Whatever goes wrong now says so on the card itself.
    try {
      const people = this._configuredPeople();
      const peopleSignature = people.map((p) => p.id).join(",");
      if (peopleSignature !== this._peopleSignature) {
        this._peopleSignature = peopleSignature;
        this._people = people;
        this._columns = this._resolveColumns(people);
        this._renderHeader();
        this._signature = null; // column set changed — force a row rebuild too
      }
      this._renderRows();
      this._renderStatusStrip();
      this._renderProgress();
      if (this._openEntity) this._maybeRerenderDialog();
    } catch (err) {
      this._showFailure(err);
    }
  }

  /** Surface a render failure in the card, once. */
  _showFailure(err) {
    // hass is pushed on every state change, so without this guard a
    // persistent failure would stack up hundreds of identical messages.
    if (this._failed) return;
    this._failed = true;
    if (window.console && console.error) {
      console.error("park-visits-table-card render failed:", err);
    }
    const content = this.querySelector(".card-content");
    if (!content) return;
    const box = document.createElement("div");
    box.className = "pv-warn pv-fail";
    const message = err && err.message ? err.message : String(err);
    const frame = err && err.stack ? String(err.stack).split("\n")[1] || "" : "";
    box.textContent = "Park Visits card error: " + message + (frame ? "  " + frame.trim() : "");
    content.insertBefore(box, content.firstChild);
  }

  /* -------------------------------------------------------------- progress */

  _renderProgress() {
    if (!this.config || !this.config.show_progress || !this._hass) return;
    const el = this.querySelector(".pv-progress");
    if (!el) return;

    // Always computed from every tracked park, regardless of an
    // `only_visited` filter on this card's own rows — the point of the bar
    // is overall progress, not "progress among what happens to be visible".
    const all = Object.values(this._hass.states).filter(
      (s) => s.attributes.source === this.config.source
    );
    const total = all.length;
    const visited = all.filter((s) => !!s.attributes.our_visit_date).length;
    const signature = `${visited}/${total}`;
    if (signature === this._progressSignature) return;
    this._progressSignature = signature;

    const percent = total ? Math.round((visited / total) * 100) : 0;
    el.innerHTML = `
      <div class="pv-progress-label">${visited} / ${total} visited</div>
      <div class="pv-progress-bar">
        <div class="pv-progress-fill" style="width:${percent}%"></div>
        <div class="pv-progress-pct">${percent}%</div>
      </div>`;
  }

  /* -------------------------------------------------- last visited / next */

  /**
   * Find one of our summary sensors by its role attribute.
   *
   * Entity ids get suffixed when there are name clashes and users rename
   * them, so matching on a marker attribute is more durable than hardcoding
   * sensor.next_park.
   */
  _sensorByRole(role) {
    if (!this._hass) return null;
    return (
      Object.values(this._hass.states).find(
        (s) => s.attributes && s.attributes.park_visits_role === role
      ) || null
    );
  }

  _renderStatusStrip() {
    const strip = this.querySelector(".pv-status-strip");
    if (!strip || !this._hass) return;

    const next = this._sensorByRole("next_park");
    const last = this._sensorByRole("last_visited");
    // Nothing to show if the integration predates these sensors.
    if (!next && !last) {
      strip.innerHTML = "";
      return;
    }

    const signature = JSON.stringify([
      next && [next.state, next.attributes.place_id, next.attributes.distance_km],
      last && [last.state, last.attributes.place_id, last.attributes.visit_date],
      this._pickerOpen,
    ]);
    if (signature === this._stripSignature) return;
    this._stripSignature = signature;

    const hasNext = next && next.attributes.place_id;
    const hasLast = last && last.attributes.place_id;

    const lastBody = hasLast
      ? `<div class="pv-strip-name">${escapeHtml(last.state)}</div>
         <div class="pv-strip-sub">${
           last.attributes.our_overall_rating != null
             ? `We rated it ${escapeHtml(last.attributes.our_overall_rating)}/10`
             : "Not rated"
         }${
          last.attributes.visit_date
            ? ` · ${escapeHtml(formatLocalDate(last.attributes.visit_date))}`
            : ""
        }</div>`
      : `<div class="pv-strip-empty">No visits recorded yet — review a park to log one.</div>`;

    const nextBody = hasNext
      ? `<div class="pv-strip-name">${escapeHtml(next.state)}</div>
         <div class="pv-strip-sub">${
           next.attributes.rating != null
             ? `★ ${Number(next.attributes.rating).toFixed(1)}`
             : "No Google rating"
         }${
          next.attributes.distance_km != null
            ? ` · ${Number(next.attributes.distance_km).toFixed(1)} km away`
            : ""
        }</div>`
      : `<div class="pv-strip-empty">Nothing planned yet.</div>`;

    strip.innerHTML = `
      <div class="pv-strip">
        <div class="pv-strip-box">
          <div class="pv-strip-label">🕘 Last visited</div>
          ${lastBody}
          ${
            hasLast
              ? `<div class="pv-strip-actions">
                   <button class="pv-strip-btn pv-open-last" data-place="${escapeHtml(
                     last.attributes.place_id
                   )}">View</button>
                 </div>`
              : ""
          }
        </div>
        <div class="pv-strip-box pv-strip-next">
          <div class="pv-strip-label">📍 Next up</div>
          ${nextBody}
          <div class="pv-strip-actions">
            <button class="pv-strip-btn pv-pick-next">${
              hasNext ? "Change" : "Choose a park"
            }</button>
            ${
              hasNext
                ? `<button class="pv-strip-btn pv-open-next" data-place="${escapeHtml(
                    next.attributes.place_id
                  )}">View</button>
                   <button class="pv-strip-btn pv-clear-next">Clear</button>`
                : ""
            }
          </div>
          ${this._pickerOpen ? this._pickerHtml() : ""}
        </div>
      </div>`;

    this._wireStatusStrip(strip);
  }

  _pickerHtml() {
    const parks = Object.values(this._hass.states)
      .filter((s) => s.attributes.source === this.config.source)
      .sort((a, b) => (a.attributes.rank || 0) - (b.attributes.rank || 0));
    return `
      <div class="pv-picker">
        <select class="pv-picker-select">
          <option value="">— pick a park —</option>
          ${parks
            .map(
              (s) =>
                `<option value="${escapeHtml(s.attributes.place_id)}">#${
                  s.attributes.rank
                } ${escapeHtml(s.attributes.friendly_name)} (${
                  Number.isNaN(parseFloat(s.state))
                    ? "?"
                    : parseFloat(s.state).toFixed(0)
                } km)</option>`
            )
            .join("")}
        </select>
        <span class="pv-picker-status"></span>
      </div>`;
  }

  _wireStatusStrip(strip) {
    const openPark = (placeId) => {
      const match = Object.values(this._hass.states).find(
        (s) => s.attributes.source === this.config.source && s.attributes.place_id === placeId
      );
      if (match) this._openPark(match.entity_id);
    };

    const last = strip.querySelector(".pv-open-last");
    if (last) last.addEventListener("click", () => openPark(last.dataset.place));
    const nextView = strip.querySelector(".pv-open-next");
    if (nextView) nextView.addEventListener("click", () => openPark(nextView.dataset.place));

    const pick = strip.querySelector(".pv-pick-next");
    if (pick) {
      pick.addEventListener("click", () => {
        this._pickerOpen = !this._pickerOpen;
        this._stripSignature = null;
        this._renderStatusStrip();
      });
    }

    const clear = strip.querySelector(".pv-clear-next");
    if (clear) {
      clear.addEventListener("click", async () => {
        await this._hass.callService("park_visits", "clear_next_park", {});
        this._stripSignature = null;
      });
    }

    const select = strip.querySelector(".pv-picker-select");
    if (select) {
      select.addEventListener("change", async () => {
        if (!select.value) return;
        const status = strip.querySelector(".pv-picker-status");
        status.textContent = "Saving…";
        try {
          await this._hass.callService("park_visits", "set_next_park", {
            place_id: select.value,
          });
          this._pickerOpen = false;
          this._stripSignature = null;
          this._renderStatusStrip();
        } catch (err) {
          status.textContent = `Couldn't set: ${err && err.message ? err.message : err}`;
        }
      });
    }
  }

  /**
   * Everything the open dialog actually displays.
   *
   * Home Assistant assigns .hass on *every* state change anywhere in the
   * system — dozens of times a minute on a busy instance — and the dialog is
   * rendered by replacing innerHTML. Redrawing on each of those pushes reset
   * the scroll position and destroyed anything typed into the review form,
   * so a redraw now only happens when one of these values has changed.
   */
  _dialogSignature() {
    const state = this._hass && this._hass.states[this._openEntity];
    if (!state) return "missing";
    const a = state.attributes;
    return [
      state.last_updated,
      a.friendly_name,
      JSON.stringify(a.our_person_ratings || {}),
      a.our_playground_rating,
      a.our_scenery_rating,
      a.our_wildlife_rating,
      a.our_facilities_rating,
      a.our_parking_rating,
      a.our_overall_rating,
      a.our_liked,
      a.our_disliked,
      a.our_note,
      a.our_photo_count,
      a.our_visit_date,
      this._details ? "details" : "nodetails",
      this._detailsError ? "err" : "ok",
      (this._googlePhotoUrls || []).length,
      (this._ourPhotoUrls || []).length,
      (this._immichPhotoUrls || []).length,
      this._details && this._details.immich ? this._details.immich.tag_id : "-",
      this._formOpen ? `form:${this._formVisitId || "new"}` : "noform",
      JSON.stringify((this._details && this._details.our_visits) || []),
      this._pendingReview ? JSON.stringify(this._pendingReview) : "-",
      // So the "Set as next visit" button reflects the current selection.
      this._isNextPark(a.place_id) ? "next" : "notnext",
    ].join("|");
  }

  /**
   * Entity attributes, with a just-saved (or just-deleted) review overlaid.
   *
   * Saving is a service call; the updated entity state arrives moments later
   * on the next hass push. Rendering straight from the entity in that gap
   * would flash "We haven't reviewed this park yet" at someone who has just
   * written a review, so the submitted values stand in until the real state
   * catches up.
   */
  _effectiveAttributes(state) {
    const a = state.attributes;
    const pending = this._pendingReview;
    if (!pending || pending.placeId !== a.place_id) return a;

    // visit_date is the one field every submission always sets, so it's the
    // most reliable "has the real state caught up yet" anchor now that no
    // single rating is privileged/required.
    const caughtUp = pending.cleared
      ? a.our_visit_date == null
      : a.our_visit_date === pending.visitDate;
    if (caughtUp) {
      this._pendingReview = null;
      return a;
    }

    return pending.cleared
      ? {
          ...a,
          our_person_ratings: {},
          our_playground_rating: null,
          our_scenery_rating: null,
          our_wildlife_rating: null,
          our_facilities_rating: null,
          our_parking_rating: null,
          our_overall_rating: null,
          our_liked: "",
          our_disliked: "",
          our_note: "",
          our_visit_date: null,
          our_photo_count: 0,
        }
      : { ...a, ...pending.values };
  }

  _isNextPark(placeId) {
    const next = this._sensorByRole("next_park");
    return !!(placeId && next && next.attributes.place_id === placeId);
  }

  _maybeRerenderDialog() {
    // Never redraw underneath someone who is mid-review: even a "relevant"
    // change isn't worth discarding half-written text.
    if (this._formOpen) return;
    if (this._dialogSignature() === this._renderedSignature) return;
    this._renderDialog();
  }

  /* ---------------------------------------------------------------- build */

  _build() {
    if (this._built || !this.config) return;
    this._built = true;

    this.innerHTML = `
      <ha-card header="${escapeHtml(this.config.title)}">
        <div class="card-content">
          ${this.config.show_status_strip ? `<div class="pv-status-strip"></div>` : ""}
          ${this.config.show_progress ? `<div class="pv-progress"></div>` : ""}
          <div class="pv-toolbar">
            ${
              this.config.show_filter
                ? `<input class="pv-filter" type="search" placeholder="Filter parks…" />`
                : ""
            }
            ${
              this.config.show_add_park
                ? `<button class="pv-btn pv-secondary pv-add-park">+ Add a park</button>`
                : ""
            }
          </div>
          <div class="pv-scroll">
            <table class="pv-table">
              <thead><tr></tr></thead>
              <tbody></tbody>
            </table>
          </div>
          <div class="pv-count"></div>
        </div>
      </ha-card>
      <div class="pv-dialog-root"></div>
      <div class="pv-add-root"></div>
      ${STYLES}
    `;

    this._renderHeader();
    const addEl = this.querySelector(".pv-add-park");
    if (addEl) addEl.addEventListener("click", () => this._openAddPark());
    const filterEl = this.querySelector(".pv-filter");
    if (filterEl) {
      filterEl.addEventListener("input", (e) => {
        this._filter = e.target.value.trim().toLowerCase();
        this._signature = null;
        this._renderRows();
      });
    }
    // Delegated so they survive every tbody rebuild.
    this.querySelector("tbody").addEventListener("click", (ev) => {
      const button = ev.target.closest(".pv-rowbtn");
      if (button) {
        ev.preventDefault();
        this._openPark(button.dataset.entity, { straightToForm: true });
        return;
      }
      const link = ev.target.closest(".pv-name");
      if (!link) return;
      ev.preventDefault();
      this._openPark(link.dataset.entity);
    });

    this._renderRows();
    this._renderStatusStrip();
    this._renderProgress();
  }

  /* --------------------------------------------------------------- table */

  _onHeaderClick(key) {
    if (!key) return;
    if (this._sortKey === key) {
      this._sortDir = this._sortDir === "asc" ? "desc" : "asc";
    } else {
      this._sortKey = key;
      this._sortDir = "asc";
    }
    this._signature = null;
    this._renderRows();
  }

  _rows() {
    if (!this._hass) return [];
    // Guard `attributes`: this runs over every state in the instance, and one
    // malformed entry would otherwise throw and empty the whole table.
    let rows = Object.values(this._hass.states).filter(
      (s) => s && s.attributes && s.attributes.source === this.config.source
    );
    if (this.config.only_visited) {
      rows = rows.filter((s) => !!s.attributes.our_visit_date);
    }
    // The inverse, for a "still to visit" list: once a park has a review it
    // belongs on the Visited view, so it drops off this one. A park has been
    // visited exactly when its review carries a visit date.
    if (this.config.hide_visited) {
      rows = rows.filter((s) => !s.attributes.our_visit_date);
    }
    if (this._filter) {
      rows = rows.filter((s) => {
        const hay = `${s.attributes.friendly_name || ""} ${(
          s.attributes.categories || []
        ).join(" ")} ${s.attributes.address || ""}`.toLowerCase();
        return hay.includes(this._filter);
      });
    }
    // Person columns only exist in the resolved this._columns, not the
    // static ALL_COLUMNS — search there first, falling back to ALL_COLUMNS
    // for a default_sort key that isn't in the currently visible columns.
    const col =
      this._columns.find((c) => c.key === this._sortKey) ||
      ALL_COLUMNS.find((c) => c.key === this._sortKey) ||
      this._columns[0] ||
      ALL_COLUMNS[0];
    const dir = this._sortDir === "desc" ? -1 : 1;
    return rows.sort((a, b) => {
      const va = col.value(a);
      const vb = col.value(b);
      // Missing values always sink to the bottom, in both directions —
      // otherwise reversing the sort fills the top with blank rows.
      const aMissing = va == null || (typeof va === "number" && Number.isNaN(va));
      const bMissing = vb == null || (typeof vb === "number" && Number.isNaN(vb));
      if (aMissing && bMissing) return 0;
      if (aMissing) return 1;
      if (bMissing) return -1;
      if (va < vb) return -1 * dir;
      if (va > vb) return 1 * dir;
      return 0;
    });
  }

  _renderRows() {
    if (!this._built || !this._hass) return;
    const rows = this._rows();

    // Redrawing 100 rows on every state push is wasteful; skip when nothing
    // that affects this table has changed.
    const signature = `${this._sortKey}|${this._sortDir}|${this._filter}|${rows.length}|${rows
      .map((s) => `${s.entity_id}:${s.last_updated}`)
      .join(",")}`;
    if (signature === this._signature) return;
    this._signature = signature;

    // An empty table used to render as blank space, which is impossible to
    // tell apart from the card having failed. Say which it is, and give the
    // numbers needed to work out why nothing matched.
    if (!rows.length) {
      const states = Object.values(this._hass.states);
      const matching = states.filter(
        (s) => s.attributes && s.attributes.source === this.config.source
      ).length;
      let why;
      if (this._filter) {
        why = `No parks match "${escapeHtml(this._filter)}".`;
      } else if (this.config.only_visited && this.config.hide_visited) {
        // They're opposites, so together they can never match anything —
        // say so rather than blaming the data.
        why =
          "This card has both only_visited and hide_visited set, which can " +
          "never match a park. Remove one of them.";
      } else if (matching && this.config.only_visited) {
        why = `None of the ${matching} tracked parks have been visited yet.`;
      } else if (matching && this.config.hide_visited) {
        // Worth celebrating rather than reporting as an empty table.
        why = `Every one of the ${matching} tracked parks has been visited.`;
      } else if (matching) {
        why = `${matching} parks are tracked but none could be listed.`;
      } else {
        why =
          `No entities with source "${escapeHtml(this.config.source)}" ` +
          `(searched ${states.length} states). Is the Park Visits integration loaded?`;
      }
      this.querySelector("tbody").innerHTML =
        `<tr><td class="pv-empty" colspan="${this._columns.length}">${why}</td></tr>`;
    } else {
      this.querySelector("tbody").innerHTML = rows
        .map(
          (s) =>
            `<tr>${this._columns
              .map((c) => `<td class="${c.numeric ? "num" : ""}">${c.display(s)}</td>`)
              .join("")}</tr>`
        )
        .join("");
    }

    this.querySelectorAll("th").forEach((th) => {
      const arrow = th.querySelector(".pv-arrow");
      if (arrow) {
        arrow.textContent =
          th.dataset.key === this._sortKey ? (this._sortDir === "asc" ? "▲" : "▼") : "";
      }
    });

    const countEl = this.querySelector(".pv-count");
    if (countEl) {
      const col =
        this._columns.find((c) => c.key === this._sortKey) ||
        ALL_COLUMNS.find((c) => c.key === this._sortKey);
      countEl.textContent = `${rows.length} park${rows.length === 1 ? "" : "s"} — sorted by ${
        col ? col.label : this._sortKey
      } (${this._sortDir === "asc" ? "ascending" : "descending"})`;
    }
  }

  /* ------------------------------------------------------------ add park */

  /**
   * Add a park the ranked search never returns — one outside the radius, or
   * with too few Google ratings to qualify.
   *
   * Search is on demand rather than as-you-type: every keystroke would be a
   * billable Google Text Search, so this only queries when asked.
   */
  _openAddPark() {
    this._addOpen = true;
    this._addResults = null;
    this._addError = "";
    this._addBusy = false;
    this._renderAddDialog();
    this._loadRemoved();
  }

  /** Removed parks, so they can be put back. Costs nothing — no Google. */
  async _loadRemoved() {
    try {
      const res = await this._hass.callApi("GET", "park_visits/removed");
      this._removed = res.parks || [];
    } catch (err) {
      this._removed = [];
    }
    if (this._addOpen) this._renderAddDialog();
  }

  async _restorePark(placeId) {
    this._addBusy = true;
    this._renderAddDialog();
    try {
      await this._hass.callService("park_visits", "restore_park", {
        place_id: placeId,
      });
      this._removed = (this._removed || []).filter((p) => p.place_id !== placeId);
    } catch (err) {
      this._addError = `Couldn't restore: ${err && err.message ? err.message : err}`;
    } finally {
      this._addBusy = false;
      this._renderAddDialog();
    }
  }

  _closeAddPark() {
    this._addOpen = false;
    const root = this.querySelector(".pv-add-root");
    if (root) root.innerHTML = "";
  }

  async _searchParks(query) {
    this._addBusy = true;
    this._addError = "";
    this._renderAddDialog();
    try {
      const res = await this._hass.callApi(
        "GET",
        `park_visits/search?q=${encodeURIComponent(query)}`
      );
      this._addResults = res.results || [];
      this._addError = res.error || "";
    } catch (err) {
      this._addResults = [];
      this._addError = `Search failed: ${err && err.message ? err.message : err}`;
    } finally {
      this._addBusy = false;
      this._renderAddDialog();
    }
  }

  async _addPark(placeId, name) {
    this._addBusy = true;
    this._renderAddDialog();
    try {
      await this._hass.callService("park_visits", "add_park", { place_id: placeId });
      this._closeAddPark();
    } catch (err) {
      this._addError = `Couldn't add ${name}: ${err && err.message ? err.message : err}`;
      this._addBusy = false;
      this._renderAddDialog();
    }
  }

  /**
   * The "Removed parks" section of the add dialog.
   *
   * Restoring is instant and free: a removed park is still in the fetched
   * list, just filtered out of the displayed one, so putting it back never
   * costs a Google call.
   */
  _removedHtml() {
    const removed = this._removed || [];
    if (!removed.length) return "";
    return `
      <h3 class="pv-removed-head">Removed parks (${removed.length})</h3>
      <div class="pv-add-results">
        ${removed
          .map(
            (p) => `
          <div class="pv-add-result">
            <div>
              <strong>${escapeHtml(p.name || "Unnamed park")}</strong>
              <div class="muted">Removed ${escapeHtml(formatLocalDate((p.hidden_at || "").slice(0, 10)))}</div>
            </div>
            <button class="pv-btn pv-secondary pv-restore"
                    data-place-id="${escapeHtml(p.place_id)}">Restore</button>
          </div>`
          )
          .join("")}
      </div>`;
  }

  _renderAddDialog() {
    let root = this.querySelector(".pv-add-root");
    if (!root) return;
    if (!this._addOpen) {
      root.innerHTML = "";
      return;
    }

    const results = this._addResults;
    let body;
    if (this._addBusy && results == null) {
      body = `<div class="muted">Searching…</div>`;
    } else if (results == null) {
      body = `<div class="muted">Search for a park by name or address. Google's
        results appear here, and the one you pick is kept through every
        refresh.</div>`;
    } else if (!results.length) {
      body = `<div class="muted">No matches.</div>`;
    } else {
      body = `<div class="pv-add-results">${results
        .map(
          (r, i) => `
          <div class="pv-add-result">
            <div>
              <strong>${escapeHtml(r.name)}</strong>
              <div class="muted">${escapeHtml(r.address || "")}</div>
              ${
                r.categories && r.categories.length
                  ? `<div class="categories">${r.categories
                      .slice(0, 3)
                      .map((c) => `<span class="chip">${escapeHtml(c)}</span>`)
                      .join("")}</div>`
                  : ""
              }
            </div>
            ${
              r.tracked
                ? `<span class="muted">Already tracked</span>`
                : `<button class="pv-btn pv-add-pick" data-index="${i}">Add</button>`
            }
          </div>`
        )
        .join("")}</div>`;
    }

    root.innerHTML = `
      <div class="pv-backdrop pv-add-backdrop">
        <div class="pv-dialog" role="dialog" aria-modal="true">
          <div class="pv-dialog-head">
            <h2>Add a park</h2>
            <button class="pv-close pv-add-close" title="Close">✕</button>
          </div>
          <div class="pv-dialog-body">
            <div class="pv-add-search">
              <input class="pv-add-input" type="search" placeholder="Park name or address…"
                     value="${escapeHtml(this._addQuery || "")}">
              <button class="pv-btn pv-add-go" ${this._addBusy ? "disabled" : ""}>Search</button>
            </div>
            ${this._addError ? `<div class="pv-warn">${escapeHtml(this._addError)}</div>` : ""}
            ${body}
            ${this._removedHtml()}
          </div>
        </div>
      </div>`;

    const input = root.querySelector(".pv-add-input");
    const go = () => {
      const q = input.value.trim();
      this._addQuery = q;
      if (q.length >= 3) this._searchParks(q);
    };
    input.addEventListener("input", () => {
      this._addQuery = input.value;
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        go();
      }
    });
    root.querySelector(".pv-add-go").addEventListener("click", go);
    root.querySelector(".pv-add-close").addEventListener("click", () => this._closeAddPark());
    root.querySelector(".pv-add-backdrop").addEventListener("click", (ev) => {
      if (ev.target.classList.contains("pv-add-backdrop")) this._closeAddPark();
    });
    root.querySelectorAll(".pv-restore").forEach((button) => {
      button.addEventListener("click", () => this._restorePark(button.dataset.placeId));
    });
    root.querySelectorAll(".pv-add-pick").forEach((button) => {
      button.addEventListener("click", () => {
        const pick = (this._addResults || [])[parseInt(button.dataset.index, 10)];
        if (pick) this._addPark(pick.place_id, pick.name);
      });
    });
    // Focus lands on the box so the keyboard opens straight away on a tablet.
    if (!this._addBusy) input.focus();
  }

  /* -------------------------------------------------------------- dialog */

  async _openPark(entityId, { straightToForm = false } = {}) {
    this._openEntity = entityId;
    this._details = null;
    this._detailsError = null;
    // The form is a separate popup that takes the place of the detail view,
    // rather than a panel appended under Google's reviews.
    this._formOpen = straightToForm;
    this._formVisitId = null;
    this._photoItems = [];
    this._lightboxIndex = null;
    this._renderDialog();

    const state = this._hass.states[entityId];
    const placeId = state && state.attributes.place_id;
    if (!placeId) {
      this._detailsError = "This park has no place_id, so Google details can't be loaded.";
      this._renderDialog();
      return;
    }

    try {
      this._details = await this._hass.callApi("GET", `park_visits/details/${placeId}`);
    } catch (err) {
      // Details are a bonus — our own review still renders without them.
      this._detailsError =
        "Couldn't load Google details for this park. Our own review is still shown below.";
    }
    await Promise.all([this._loadPhotoUrls(placeId), this._loadImmichTags()]);
    this._renderDialog();
  }

  async _loadImmichTags() {
    // Only worth asking once, and only when a server is actually configured.
    if (this._immichTags) return;
    const immich = this._details && this._details.immich;
    if (!immich || !immich.configured) return;
    try {
      const result = await this._hass.callApi("GET", "park_visits/immich/tags");
      this._immichTags = (result && result.tags) || [];
    } catch (err) {
      // Not fatal: the popup still shows everything else, minus the picker.
      this._immichTags = null;
    }
  }

  /** Ask HA to sign one media path (an <img> can't send an auth header). */
  async _sign(path) {
    try {
      const res = await this._hass.callWS({
        type: "auth/sign_path",
        path,
        expires: 3600,
      });
      return res.path;
    } catch (err) {
      return null;
    }
  }

  /**
   * Sign many paths at once.
   *
   * Each signature is a WebSocket round-trip, so signing a tagged park's
   * photos one after another would take seconds over a remote connection —
   * a park with 135 photos would stall the popup entirely. Fired together,
   * the whole set costs about as much as one.
   */
  async _signAll(paths) {
    return Promise.all(paths.map((p) => this._sign(p)));
  }

  async _loadPhotoUrls(placeId) {
    const count = (this._details && this._details.photo_count) || 0;
    const googlePaths = Array.from(
      { length: count },
      (_, i) => `/api/park_visits/google_photo/${placeId}/${i}`
    );
    // Filenames come from the details endpoint, which reads them live from
    // the review store (so a just-uploaded photo appears immediately).
    const filenames = (this._details && this._details.our_photos) || [];
    // Photos carrying this park's Immich tag. Same signing dance: the bytes
    // are relayed by the integration so the Immich key stays server-side.
    // Only the small size is signed here — the lightbox fetches the full
    // preview for the one photo actually being looked at.
    const assets = (this._details && this._details.immich && this._details.immich.assets) || [];

    const [googleUrls, ourUrls, immichUrls] = await Promise.all([
      this._signAll(googlePaths),
      this._signAll(filenames.map((f) => `/api/park_visits/photo/${placeId}/${f}`)),
      this._signAll(
        assets.map((a) => `/api/park_visits/immich/thumb/thumbnail/${a.id}`)
      ),
    ]);

    this._googlePhotoUrls = googleUrls.filter(Boolean);
    this._ourPhotoUrls = filenames
      .map((filename, i) => ({ filename, url: ourUrls[i] }))
      .filter((p) => p.url);
    this._immichPhotoUrls = assets
      .map((asset, i) => ({
        url: immichUrls[i],
        fullPath: `/api/park_visits/immich/thumb/preview/${asset.id}`,
      }))
      .filter((p) => p.url);
  }

  _closeDialog() {
    this._openEntity = null;
    this._details = null;
    this._googlePhotoUrls = [];
    this._ourPhotoUrls = [];
    this._immichPhotoUrls = [];
    this._fullUrls = {};
    this._formOpen = false;
    this._formVisitId = null;
    this._renderedSignature = null;
    this._pendingReview = null;
    this._photoItems = [];
    this._lightboxIndex = null;
    this.querySelector(".pv-dialog-root").innerHTML = "";
  }

  _openLightbox(index) {
    this._lightboxIndex = index;
    this._renderDialog();
    // Grid tiles are the small Immich size; the full preview is fetched only
    // for the photo actually being looked at. Show the tile immediately and
    // swap in the bigger version when its signed URL lands.
    const item = (this._photoItems || [])[index];
    if (item && item.fullPath && !this._fullUrls[item.fullPath]) {
      this._sign(item.fullPath).then((url) => {
        if (!url) return;
        this._fullUrls[item.fullPath] = url;
        if (this._lightboxIndex === index) this._renderDialog();
      });
    }
  }

  _closeLightbox() {
    this._lightboxIndex = null;
    this._renderDialog();
  }

  _lightboxHtml() {
    const items = this._photoItems || [];
    const item = this._lightboxIndex != null ? items[this._lightboxIndex] : null;
    if (!item) return "";
    const many = items.length > 1;
    return `
      <div class="pv-lb-backdrop">
        <div class="pv-lb-dialog" role="dialog" aria-modal="true">
          <button class="pv-lb-close" title="Close">✕</button>
          <img class="pv-lb-full" src="${escapeHtml(item.fullUrl || item.url)}" alt="">
          <div class="pv-lb-nav">
            ${many ? `<button class="pv-lb-prev">‹ Previous</button>` : ""}
            <span class="muted">${escapeHtml(item.source)}${
      many ? ` · ${this._lightboxIndex + 1} of ${items.length}` : ""
    }</span>
            ${many ? `<button class="pv-lb-next">Next ›</button>` : ""}
          </div>
        </div>
      </div>`;
  }

  _renderDialog() {
    const root = this.querySelector(".pv-dialog-root");
    if (!root) return;
    if (!this._openEntity) {
      root.innerHTML = "";
      this._renderedSignature = null;
      return;
    }
    const state = this._hass.states[this._openEntity];
    if (!state) {
      root.innerHTML = "";
      this._renderedSignature = null;
      return;
    }
    // The backdrop is the scroll container; a redraw would otherwise jump the
    // reader back to the top of a long park page.
    const previousBackdrop = root.querySelector(".pv-backdrop");
    const previousScroll = previousBackdrop ? previousBackdrop.scrollTop : 0;
    const a = this._effectiveAttributes(state);
    const d = this._details;

    // Combined so a click can open one lightbox that pages through every
    // photo shown on this park — our uploads first, then Google's, matching
    // the order they appear in the page below.
    const immich = (d && d.immich) || {};
    const tagName = immich.tag_name || "";
    // Every visit to this park, newest first. The details endpoint has them
    // all; without it, the latest visit from the entity is all there is.
    const visitsLive = !!(d && Array.isArray(d.our_visits));
    const visits = visitsLive
      ? d.our_visits
      : a.our_visit_date != null
      ? [visitFromAttributes(a)]
      : [];
    const photoDate = {};
    visits.forEach((v) =>
      (v.photos || []).forEach((f) => {
        photoDate[f] = v.visit_date;
      })
    );
    this._photoItems = [
      ...(this._ourPhotoUrls || []).map((p) => ({
        url: p.url,
        source: photoDate[p.filename]
          ? `Our photo · ${formatLocalDate(photoDate[p.filename])}`
          : "Our photo",
      })),
      ...(this._immichPhotoUrls || []).map((p) => ({
        url: p.url,
        fullPath: p.fullPath,
        fullUrl: this._fullUrls[p.fullPath],
        source: tagName ? `Immich · ${tagName}` : "Immich photo",
      })),
      ...(this._googlePhotoUrls || []).map((u) => ({ url: u, source: "Google photo" })),
    ];
    const ourCount = (this._ourPhotoUrls || []).length;
    const immichCount = (this._immichPhotoUrls || []).length;
    // Lightbox index of each of our photos, so a visit's own strip opens
    // the right one.
    const ourPhotoIndex = {};
    (this._ourPhotoUrls || []).forEach((p, i) => {
      ourPhotoIndex[p.filename] = i;
    });
    const immichPhotos = (this._immichPhotoUrls || [])
      .map(
        (p, i) =>
          `<img class="pv-photo pv-photo-click" data-index="${
            ourCount + i
          }" src="${escapeHtml(p.url)}" loading="lazy" alt="">`
      )
      .join("");
    const googlePhotos = (this._googlePhotoUrls || [])
      .map(
        (u, i) =>
          `<img class="pv-photo pv-photo-click" data-index="${
            ourCount + immichCount + i
          }" src="${escapeHtml(u)}" loading="lazy" alt="">`
      )
      .join("");

    const googleReviews = d && d.reviews && d.reviews.length
      ? d.reviews
          .map(
            (r) => `
            <div class="pv-review">
              <div class="pv-review-head">
                <strong>${escapeHtml(r.author)}</strong>
                <span class="muted">${r.rating != null ? "★ " + r.rating : ""} ${escapeHtml(
              r.relative_time || ""
            )}</span>
              </div>
              <div class="pv-review-text">${escapeHtml(r.text || "")}</div>
            </div>`
          )
          .join("")
      : `<div class="muted">${
          d ? "Google has no written reviews for this park." : "Loading…"
        }</div>`;

    const hasOurReview = visits.some((v) => v.visit_date);
    const ratingLine = (label, value) =>
      value != null ? `<div><strong>${label}:</strong> ${escapeHtml(value)}/10</div>` : "";
    const visitHtml = (v) => {
      const personRatings = v.person_ratings || {};
      const photos = (v.photos || [])
        .filter((f) => ourPhotoIndex[f] != null)
        .map(
          (f) =>
            `<img class="pv-photo pv-photo-click" data-index="${
              ourPhotoIndex[f]
            }" src="${escapeHtml(
              this._ourPhotoUrls[ourPhotoIndex[f]].url
            )}" loading="lazy" alt="">`
        )
        .join("");
      // Editing needs the visit's id, which only the details endpoint has.
      const edit =
        visitsLive && v.id
          ? `<button class="pv-linkbtn pv-edit-visit" data-visit-id="${escapeHtml(v.id)}">${
              v.visit_date ? "Edit" : "Write review"
            }</button>`
          : "";
      return `
        <div class="pv-visit">
          <div class="pv-visit-head">
            <strong>${
              v.visit_date
                ? `Visited ${escapeHtml(formatLocalDate(v.visit_date))}`
                : "Photos waiting for a review"
            }</strong>
            ${edit}
          </div>
          <div class="pv-ourreview">
            ${ratingLine("Overall Rating", v.overall_rating)}
            ${this._people.map((p) => ratingLine(p.name, personRatings[p.id])).join("")}
            ${ratingLine("Playground", v.playground_rating)}
            ${ratingLine("Scenery", v.scenery_rating)}
            ${ratingLine("Wildlife", v.wildlife_rating)}
            ${ratingLine("Facilities", v.facilities_rating)}
            ${ratingLine("Parking", v.parking_rating)}
            ${v.liked ? `<div><strong>Liked:</strong> ${escapeHtml(v.liked)}</div>` : ""}
            ${
              v.disliked
                ? `<div><strong>Didn't like:</strong> ${escapeHtml(v.disliked)}</div>`
                : ""
            }
            ${v.note ? `<div><strong>Notes:</strong> ${escapeHtml(v.note)}</div>` : ""}
          </div>
          ${photos ? `<div class="pv-photos">${photos}</div>` : ""}
        </div>`;
    };
    const datedCount = visits.filter((v) => v.visit_date).length;
    const ourReview = visits.length
      ? visits.map(visitHtml).join("")
      : `<div class="muted">We haven't reviewed this park yet.</div>`;
    const ourHeading =
      datedCount > 1 ? `Our visits (${datedCount})` : datedCount ? "Our visit" : "Our review";

    // The visit the form is editing, or null for a new one.
    const formVisit = this._formVisitId
      ? visits.find((v) => v.id === this._formVisitId) || null
      : null;
    const formTitle = formVisit
      ? formVisit.visit_date
        ? "Edit visit"
        : "Write review"
      : hasOurReview
      ? "Add a visit"
      : "Write review";

    const title = escapeHtml(a.friendly_name || state.entity_id);
    const body = this._formOpen
      ? this._formHtml(formVisit)
      : `
            <div class="pv-meta">
              ${
                a.rating != null
                  ? `<span class="pv-big">★ ${Number(a.rating).toFixed(1)}</span>
                     <span class="muted">(${a.rating_count || 0} Google reviews)</span>`
                  : `<span class="muted">No Google rating</span>`
              }
              <span class="muted"> · ${escapeHtml(
                Number.isNaN(parseFloat(state.state))
                  ? ""
                  : parseFloat(state.state).toFixed(1) + " km away"
              )}</span>
            </div>
            <div class="categories">${(a.categories || [])
              .map((c) => `<span class="chip">${escapeHtml(c)}</span>`)
              .join("")}</div>
            <div class="pv-address">${escapeHtml(a.address || "")}</div>
            ${d && d.summary ? `<p class="pv-summary">${escapeHtml(d.summary)}</p>` : ""}
            ${
              this._detailsError
                ? `<div class="pv-warn">${escapeHtml(this._detailsError)}</div>`
                : ""
            }
            <div class="pv-links">
              ${
                a.google_maps_uri
                  ? `<a href="${escapeHtml(
                      a.google_maps_uri
                    )}" target="_blank" rel="noopener">Google Maps ↗</a>`
                  : ""
              }
              ${
                d && d.website
                  ? `<a href="${escapeHtml(
                      d.website
                    )}" target="_blank" rel="noopener">Website ↗</a>`
                  : ""
              }
              ${d && d.phone ? `<span class="muted">${escapeHtml(d.phone)}</span>` : ""}
            </div>

            <div class="pv-actions">
              <button class="pv-btn pv-write">${
                hasOurReview ? "Add another visit" : "Write a review"
              }</button>
              <button class="pv-btn pv-secondary pv-set-next">${
                this._isNextPark(a.place_id) ? "✓ Next up" : "Set as next visit"
              }</button>
              <button class="pv-btn pv-secondary pv-remove-park">Remove from list</button>
            </div>
            ${
              a.manually_added
                ? `<div class="muted pv-manual-note">Added by hand — kept through every refresh.</div>`
                : ""
            }

            <h3>${ourHeading}</h3>
            ${ourReview}

            ${this._immichSectionHtml(immich, immichPhotos)}

            ${
              googlePhotos
                ? `<h3>Photos from Google</h3><div class="pv-photos">${googlePhotos}</div>`
                : ""
            }

            <h3>Reviews from Google</h3>
            ${googleReviews}`;

    root.innerHTML = `
      <div class="pv-backdrop">
        <div class="pv-dialog" role="dialog" aria-modal="true">
          <div class="pv-dialog-head">
            <h2>${this._formOpen ? `${formTitle} — ${title}` : title}</h2>
            <button class="pv-close" title="Close">✕</button>
          </div>
          <div class="pv-dialog-body">${body}</div>
        </div>
      </div>
      ${this._lightboxHtml()}
    `;

    const backdrop = root.querySelector(".pv-backdrop");
    if (backdrop && previousScroll) backdrop.scrollTop = previousScroll;
    this._renderedSignature = this._dialogSignature();

    // A signed photo URL can still fail (Google details fell out of the
    // server-side cache, or one of our files went missing). Drop dead
    // thumbnails rather than leaving grey boxes — but keep any that carry a
    // delete button, otherwise a missing file would leave an entry in the
    // review that can never be cleared.
    root.querySelectorAll(".pv-photo").forEach((img) => {
      img.addEventListener("error", () => {
        const wrapper = img.closest(".pv-photo-wrap");
        if (wrapper && wrapper.querySelector(".pv-photo-del")) {
          img.remove();
          wrapper.classList.add("pv-photo-broken");
          wrapper.setAttribute("title", "This photo file is missing");
          return;
        }
        (wrapper || img).remove();
        root.querySelectorAll(".pv-photos").forEach((strip) => {
          if (!strip.querySelector(".pv-photo, .pv-photo-broken")) strip.remove();
        });
      });
    });

    root.querySelector(".pv-close").addEventListener("click", () => this._closeDialog());
    root.querySelector(".pv-backdrop").addEventListener("click", (ev) => {
      if (ev.target.classList.contains("pv-backdrop")) this._closeDialog();
    });

    root.querySelectorAll(".pv-photo-click").forEach((img) => {
      img.addEventListener("click", () =>
        this._openLightbox(parseInt(img.dataset.index, 10))
      );
    });
    const lbClose = root.querySelector(".pv-lb-close");
    if (lbClose) lbClose.addEventListener("click", () => this._closeLightbox());
    const lbBackdrop = root.querySelector(".pv-lb-backdrop");
    if (lbBackdrop) {
      lbBackdrop.addEventListener("click", (ev) => {
        if (ev.target.classList.contains("pv-lb-backdrop")) this._closeLightbox();
      });
    }
    const lbPrev = root.querySelector(".pv-lb-prev");
    if (lbPrev)
      lbPrev.addEventListener("click", () => {
        const items = this._photoItems || [];
        this._openLightbox((this._lightboxIndex - 1 + items.length) % items.length);
      });
    const lbNext = root.querySelector(".pv-lb-next");
    if (lbNext)
      lbNext.addEventListener("click", () => {
        const items = this._photoItems || [];
        this._openLightbox((this._lightboxIndex + 1) % items.length);
      });

    const write = root.querySelector(".pv-write");
    if (write) {
      write.addEventListener("click", () => {
        this._formOpen = true;
        this._formVisitId = null;
        this._renderDialog();
      });
    }
    root.querySelectorAll(".pv-edit-visit").forEach((button) => {
      button.addEventListener("click", () => {
        this._formOpen = true;
        this._formVisitId = button.dataset.visitId;
        this._renderDialog();
      });
    });

    const setNext = root.querySelector(".pv-set-next");
    if (setNext) {
      setNext.addEventListener("click", async () => {
        const alreadyNext = this._isNextPark(a.place_id);
        setNext.disabled = true;
        try {
          await this._hass.callService(
            "park_visits",
            alreadyNext ? "clear_next_park" : "set_next_park",
            alreadyNext ? {} : { place_id: a.place_id }
          );
          this._stripSignature = null;
          this._renderedSignature = null;
          this._renderDialog();
        } catch (err) {
          setNext.disabled = false;
        }
      });
    }

    const removePark = root.querySelector(".pv-remove-park");
    if (removePark) {
      removePark.addEventListener("click", async () => {
        if (this._busy) return;
        if (
          !window.confirm(
            `Remove ${a.friendly_name} from the list?\n\n` +
              "It stays gone through refreshes, and you can put it back from " +
              "Add a park → Removed parks.\n\n" +
              "Our review, photos and Immich tag are kept either way."
          )
        ) {
          return;
        }
        this._busy = true;
        removePark.disabled = true;
        try {
          await this._hass.callService("park_visits", "remove_park", {
            place_id: a.place_id,
          });
          this._closeDialog();
        } catch (err) {
          removePark.disabled = false;
        } finally {
          this._busy = false;
        }
      });
    }

    this._wireTagPicker(root, a.place_id);

    const form = root.querySelector(".pv-form");
    if (form) this._wireForm(form, a, formVisit);
  }

  /**
   * "Photos from Immich" — the tag picker plus whatever it matched.
   *
   * Nothing renders at all unless an Immich server is configured, so a
   * setup that doesn't use one sees no trace of the feature.
   */
  _immichSectionHtml(immich, immichPhotos) {
    if (!immich || !immich.configured) return "";

    const tags = this._immichTags;
    const current = immich.tag_id || "";
    let picker;
    if (tags && tags.length) {
      const options = [
        `<option value=""${current ? "" : " selected"}>— no tag —</option>`,
        ...tags.map(
          (t) =>
            `<option value="${escapeHtml(t.id)}"${
              t.id === current ? " selected" : ""
            }>${escapeHtml(t.name)}</option>`
        ),
      ].join("");
      picker = `<select class="pv-tag-select">${options}</select>`;
    } else if (tags) {
      picker = `<span class="muted">Immich has no tags yet — create one there first.</span>`;
    } else {
      // Tag list unavailable (Immich unreachable): still name the tag we
      // have on file, just without the ability to change it.
      picker = `<span class="muted">${
        immich.tag_name
          ? `Tagged ${escapeHtml(immich.tag_name)} (Immich is unreachable)`
          : "Couldn't load tags from Immich."
      }</span>`;
    }

    let photos;
    if (immich.error) {
      photos = `<div class="pv-warn">${escapeHtml(immich.error)}</div>`;
    } else if (immichPhotos) {
      photos = `<div class="pv-photos">${immichPhotos}</div>`;
    } else if (current) {
      photos = `<div class="muted">No photos carry this tag yet.</div>`;
    } else {
      photos = `<div class="muted">Pick the Immich tag you use for this park and its photos will show up here.</div>`;
    }

    return `
      <h3>Photos from Immich</h3>
      <div class="pv-tagrow">
        <label>Tag</label>
        ${picker}
        <span class="pv-tag-status muted"></span>
      </div>
      ${photos}`;
  }

  _wireTagPicker(root, placeId) {
    const select = root.querySelector(".pv-tag-select");
    if (!select) return;
    const status = root.querySelector(".pv-tag-status");

    select.addEventListener("change", async () => {
      if (this._busy) return;
      const tagId = select.value;
      this._busy = true;
      select.disabled = true;
      status.textContent = "Saving…";
      try {
        if (tagId) {
          await this._hass.callService("park_visits", "set_park_tag", {
            place_id: placeId,
            tag_id: tagId,
          });
        } else {
          await this._hass.callService("park_visits", "clear_park_tag", {
            place_id: placeId,
          });
        }
        // Re-read so the matched photos below reflect the new tag.
        await this._reloadDetails(placeId);
        this._renderedSignature = null;
        this._renderDialog();
      } catch (err) {
        status.textContent = `Couldn't save: ${err && err.message ? err.message : err}`;
        select.disabled = false;
      } finally {
        this._busy = false;
      }
    });
  }

  /**
   * The review form for one visit — ``visit`` when editing one, null when
   * adding a new visit (which starts blank, dated today).
   */
  _formHtml(visit) {
    const v = visit || {};
    // Existing photos get their own delete buttons; removing one is immediate
    // and separate from saving the text fields. Only this visit's photos.
    const visitPhotos = new Set(v.photos || []);
    const existing = (this._ourPhotoUrls || [])
      .filter((p) => visitPhotos.has(p.filename))
      .map(
        (p) => `
        <div class="pv-photo-wrap">
          <img class="pv-photo" src="${escapeHtml(p.url)}" loading="lazy" alt="">
          <button type="button" class="pv-photo-del" data-filename="${escapeHtml(
            p.filename
          )}" title="Delete this photo">✕</button>
        </div>`
      )
      .join("");

    // Nothing is required here any more — visit date (below) is the only
    // thing that makes a review count as a visit at all, so every rating,
    // person or aspect, is opt-in per review.
    const ratingField = (name, label, value) => `
      <div class="pv-rating-field">
        <label>${label}</label>
        <input type="number" name="${name}" min="0" max="10" step="0.5"
               value="${escapeHtml(value != null ? value : "")}">
      </div>`;
    const personRatings = v.person_ratings || {};
    const personRatingField = (id, label) => `
      <div class="pv-rating-field">
        <label>${label}</label>
        <input type="number" class="pv-person-rating-input" data-person-id="${escapeHtml(id)}"
               min="0" max="10" step="0.5"
               value="${escapeHtml(personRatings[id] != null ? personRatings[id] : "")}">
      </div>`;

    return `
      <form class="pv-form">
        <label>Visit date</label>
        <input type="date" name="visit_date"
               value="${escapeHtml(v.visit_date || todayLocalDate())}" required>

        <label class="pv-form-section">Ratings (out of 10)</label>
        <div class="pv-rating-grid">
          ${this._people.map((p) => personRatingField(p.id, p.name)).join("")}
          ${ratingField("playground_rating", "Playground", v.playground_rating)}
          ${ratingField("scenery_rating", "Scenery", v.scenery_rating)}
          ${ratingField("wildlife_rating", "Wildlife", v.wildlife_rating)}
          ${ratingField("facilities_rating", "Facilities", v.facilities_rating)}
          ${ratingField("parking_rating", "Parking", v.parking_rating)}
        </div>

        <label>What we liked</label>
        <textarea name="liked" rows="3">${escapeHtml(v.liked || "")}</textarea>
        <label>What we didn't like</label>
        <textarea name="disliked" rows="3">${escapeHtml(v.disliked || "")}</textarea>
        <label>Other notes</label>
        <textarea name="note" rows="3">${escapeHtml(v.note || "")}</textarea>
        ${existing ? `<label>Photos</label><div class="pv-photos">${existing}</div>` : ""}
        ${
          this.config.show_upload
            ? `<label>Add photos</label>
        <input type="file" name="photo" accept="image/*" multiple>`
            : ""
        }
        <div class="pv-form-actions">
          <button type="submit" class="pv-btn">Save review</button>
          <button type="button" class="pv-btn pv-secondary pv-cancel">Cancel</button>
          ${
            visit
              ? `<button type="button" class="pv-btn pv-danger pv-delete">Delete this visit</button>`
              : ""
          }
          <span class="pv-status"></span>
        </div>
      </form>`;
  }

  _wireForm(form, attrs, visit) {
    const status = form.querySelector(".pv-status");
    const placeId = attrs.place_id;
    // Editing writes back to the same visit; a new visit gets its id here so
    // the photos below can be uploaded to it.
    const visitId = (visit && visit.id) || newVisitId();

    form.querySelector(".pv-cancel").addEventListener("click", () => {
      this._formOpen = false;
      this._renderDialog();
    });

    const deleteButton = form.querySelector(".pv-delete");
    if (deleteButton) {
      deleteButton.addEventListener("click", async () => {
        if (this._busy) return;
        // Deleting also removes the photo files from disk, so make that plain
        // before doing it.
        const photoCount = ((visit && visit.photos) || []).length;
        const what =
          visit && visit.visit_date
            ? `our visit on ${formatLocalDate(visit.visit_date)}`
            : "this visit";
        const warning = photoCount
          ? `Delete ${what} and its ${photoCount} uploaded photo${
              photoCount === 1 ? "" : "s"
            }? This can't be undone.`
          : `Delete ${what}? This can't be undone.`;
        if (!window.confirm(warning)) return;

        this._busy = true;
        status.textContent = "Deleting…";
        status.className = "pv-status";
        try {
          await this._hass.callService("park_visits", "delete_review", {
            place_id: placeId,
            visit_id: visitId,
          });
          this._formOpen = false;
          this._formVisitId = null;
          await this._reloadDetails(placeId);
          this._pendingFromDetails(placeId);
          this._renderDialog();
        } catch (err) {
          status.textContent = `Couldn't delete: ${err && err.message ? err.message : err}`;
          status.classList.add("err");
        } finally {
          this._busy = false;
        }
      });
    }

    form.querySelectorAll(".pv-photo-del").forEach((button) => {
      button.addEventListener("click", async () => {
        if (this._busy) return;
        if (!window.confirm("Delete this photo? This can't be undone.")) return;
        this._busy = true;
        status.textContent = "Deleting photo…";
        status.className = "pv-status";
        try {
          await this._hass.callService("park_visits", "delete_photo", {
            place_id: placeId,
            filename: button.dataset.filename,
          });
          await this._reloadDetails(placeId);
          this._renderDialog();
        } catch (err) {
          status.textContent = `Couldn't delete photo: ${
            err && err.message ? err.message : err
          }`;
          status.classList.add("err");
        } finally {
          this._busy = false;
        }
      });
    });

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (this._busy) return;
      this._busy = true;
      status.textContent = "Saving…";
      status.className = "pv-status";

      // Optional rating inputs: an empty box means "not rated", not "0".
      const optionalRating = (input) => (input.value === "" ? undefined : parseFloat(input.value));

      const personRatings = {};
      form.querySelectorAll(".pv-person-rating-input").forEach((input) => {
        const value = optionalRating(input);
        if (value != null) personRatings[input.dataset.personId] = value;
      });

      const submitted = {
        visit_date: form.visit_date.value,
        person_ratings: personRatings,
        playground_rating: optionalRating(form.playground_rating),
        scenery_rating: optionalRating(form.scenery_rating),
        wildlife_rating: optionalRating(form.wildlife_rating),
        facilities_rating: optionalRating(form.facilities_rating),
        parking_rating: optionalRating(form.parking_rating),
        liked: form.liked.value,
        disliked: form.disliked.value,
        note: form.note.value,
      };
      // Voluptuous Optional fields are happiest simply absent rather than
      // explicitly null, and it keeps the service call data uncluttered.
      Object.keys(submitted).forEach((k) => submitted[k] === undefined && delete submitted[k]);

      // Mirrors the backend's Review.overall_rating property so the
      // optimistic overlay below shows the right number immediately,
      // instead of waiting for the entity state to catch up.
      const overallValues = Object.values(personRatings);
      const overallRating = overallValues.length
        ? Math.round((overallValues.reduce((a, b) => a + b, 0) / overallValues.length) * 100) / 100
        : null;

      try {
        await this._hass.callService("park_visits", "rate_park", {
          place_id: placeId,
          visit_id: visitId,
          ...submitted,
        });
        // Until the details reload below says otherwise, assume this visit
        // is the latest if its date is at least as recent as the latest one.
        if (!attrs.our_visit_date || submitted.visit_date >= attrs.our_visit_date) {
          this._pendingReview = {
            placeId,
            visitDate: submitted.visit_date,
            values: {
              our_person_ratings: personRatings,
              our_playground_rating:
                submitted.playground_rating != null ? submitted.playground_rating : null,
              our_scenery_rating:
                submitted.scenery_rating != null ? submitted.scenery_rating : null,
              our_wildlife_rating:
                submitted.wildlife_rating != null ? submitted.wildlife_rating : null,
              our_facilities_rating:
                submitted.facilities_rating != null ? submitted.facilities_rating : null,
              our_parking_rating:
                submitted.parking_rating != null ? submitted.parking_rating : null,
              our_overall_rating: overallRating,
              our_liked: submitted.liked,
              our_disliked: submitted.disliked,
              our_note: submitted.note,
              our_visit_date: submitted.visit_date,
            },
          };
        }

        // form.photo is absent entirely when show_upload is off.
        const files = form.photo && form.photo.files ? Array.from(form.photo.files) : [];
        const failedUploads = [];
        for (let i = 0; i < files.length; i++) {
          status.textContent =
            files.length > 1
              ? `Uploading photo ${i + 1} of ${files.length}…`
              : "Uploading photo…";
          try {
            await this._uploadPhoto(placeId, files[i], visitId);
          } catch (err) {
            failedUploads.push(files[i].name);
          }
        }
        if (failedUploads.length) {
          // The review itself (and any photos before the failure) are
          // already saved — leave the form open with a clear status rather
          // than routing through the generic "Couldn't save" catch below,
          // which would wrongly imply nothing was saved.
          const err = new Error(
            `Review saved, but ${failedUploads.length} photo${
              failedUploads.length === 1 ? "" : "s"
            } failed to upload: ${failedUploads.join(", ")}`
          );
          err.reviewAlreadySaved = true;
          throw err;
        }

        status.textContent = "Saved ✓";
        status.classList.add("ok");
        this._formOpen = false;
        this._formVisitId = null;
        await this._reloadDetails(placeId);
        this._pendingFromDetails(placeId);
        this._renderDialog();
      } catch (err) {
        const message = err && err.message ? err.message : err;
        status.textContent = err && err.reviewAlreadySaved ? message : `Couldn't save: ${message}`;
        status.classList.add("err");
      } finally {
        this._busy = false;
      }
    });
  }

  async _reloadDetails(placeId) {
    // Re-read details to pick up the current photo list. The Google half of
    // the response comes from the 24h server-side cache, so this costs no
    // API quota.
    try {
      this._details = await this._hass.callApi("GET", `park_visits/details/${placeId}`);
      await this._loadPhotoUrls(placeId);
    } catch (err) {
      /* keep whatever we already had */
    }
  }

  /**
   * Point the optimistic overlay at whatever the freshly reloaded details
   * say is now the latest visit (or at "no review" once none are left).
   *
   * Editing an older visit, deleting the latest, or moving a visit's date
   * all change which visit the entity reports, and the entity only catches
   * up on the next state push.
   */
  _pendingFromDetails(placeId) {
    const visits = this._details && this._details.our_visits;
    if (!Array.isArray(visits)) return;
    const latest = visits.find((v) => v.visit_date);
    if (!latest) {
      this._pendingReview = { placeId, cleared: true };
      return;
    }
    const orNull = (value) => (value != null ? value : null);
    this._pendingReview = {
      placeId,
      visitDate: latest.visit_date,
      values: {
        our_person_ratings: latest.person_ratings || {},
        our_playground_rating: orNull(latest.playground_rating),
        our_scenery_rating: orNull(latest.scenery_rating),
        our_wildlife_rating: orNull(latest.wildlife_rating),
        our_facilities_rating: orNull(latest.facilities_rating),
        our_parking_rating: orNull(latest.parking_rating),
        our_overall_rating: orNull(latest.overall_rating),
        our_liked: latest.liked || "",
        our_disliked: latest.disliked || "",
        our_note: latest.note || "",
        our_visit_date: latest.visit_date,
      },
    };
  }

  async _uploadPhoto(placeId, file, visitId) {
    // Multipart, so this goes out as a raw fetch rather than callApi (which
    // is JSON-only). The auth token comes from the hass object.
    const body = new FormData();
    body.append("photo", file, file.name);
    const query = visitId ? `?visit_id=${encodeURIComponent(visitId)}` : "";
    const response = await fetch(`/api/park_visits/upload/${placeId}${query}`, {
      method: "POST",
      body,
      headers: { Authorization: `Bearer ${this._hass.auth.data.access_token}` },
    });
    if (!response.ok) {
      let detail = `${response.status}`;
      try {
        const payload = await response.json();
        if (payload && payload.message) detail = payload.message;
      } catch (e) {
        /* non-JSON error body */
      }
      throw new Error(detail);
    }
    return response.json();
  }

  getCardSize() {
    return 12;
  }
}

const STYLES = `
<style>
  .pv-strip { display: flex; gap: 10px; margin-bottom: 12px; flex-wrap: wrap; }
  .pv-strip-box {
    flex: 1 1 240px; padding: 10px 12px; border-radius: 10px;
    background: var(--secondary-background-color, #222);
    border: 1px solid var(--divider-color, #333);
  }
  .pv-strip-next { border-color: var(--primary-color, #03a9f4); }
  .pv-strip-label {
    font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em;
    opacity: 0.7; margin-bottom: 4px;
  }
  .pv-strip-name { font-size: 16px; font-weight: 600; }
  .pv-strip-sub { font-size: 12px; opacity: 0.75; margin-top: 2px; }
  .pv-strip-empty { font-size: 13px; opacity: 0.6; }
  .pv-strip-actions { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
  .pv-strip-btn {
    padding: 3px 10px; border-radius: 6px; cursor: pointer; font: inherit; font-size: 12px;
    border: 1px solid var(--divider-color, #444);
    background: transparent; color: var(--primary-text-color, #eee);
  }
  .pv-strip-btn:hover {
    border-color: var(--primary-color, #03a9f4); color: var(--primary-color, #03a9f4);
  }
  .pv-picker { margin-top: 8px; display: flex; gap: 8px; align-items: center; }
  .pv-picker-select {
    flex: 1; padding: 5px; border-radius: 6px; font: inherit;
    border: 1px solid var(--divider-color, #333);
    background: var(--primary-background-color, #111); color: var(--primary-text-color, #eee);
  }
  .pv-picker-status { font-size: 12px; opacity: 0.75; }
  .pv-scroll { overflow-x: auto; }
  .pv-table { width: 100%; border-collapse: collapse; font-size: 14px; }
  .pv-table th, .pv-table td {
    text-align: left; padding: 8px 10px;
    border-bottom: 1px solid var(--divider-color, #333); vertical-align: top;
  }
  .pv-table th {
    cursor: pointer; user-select: none; white-space: nowrap;
    position: sticky; top: 0; z-index: 1;
    background: var(--card-background-color, #1c1c1c);
  }
  .pv-table th:hover { color: var(--primary-color, #03a9f4); }
  .pv-th { display: inline-flex; align-items: center; gap: 4px; }
  .pv-arrow { font-size: 10px; opacity: 0.9; width: 8px; display: inline-block; }
  .pv-table tbody tr:hover { background: var(--secondary-background-color, #222); }
  .pv-table td.num { text-align: right; white-space: nowrap; }
  .pv-name { color: var(--primary-color, #03a9f4); text-decoration: none; cursor: pointer; }
  .pv-name:hover { text-decoration: underline; }
  .muted { opacity: 0.6; }
  .chip {
    display: inline-block; background: var(--secondary-background-color, #2a2a2a);
    border-radius: 12px; padding: 1px 8px; margin: 1px 4px 1px 0;
    font-size: 12px; white-space: nowrap;
  }
  .pv-toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
  .pv-toolbar .pv-filter { margin-bottom: 0; flex: 1 1 auto; }
  .pv-add-park { flex: 0 0 auto; white-space: nowrap; }
  .pv-manual-note { margin-top: 6px; font-size: 12px; }
  .pv-add-search { display: flex; gap: 8px; margin-bottom: 12px; }
  .pv-add-search .pv-add-input {
    flex: 1 1 auto; padding: 8px; font: inherit; border-radius: 6px;
    border: 1px solid var(--divider-color, #333);
    background: var(--primary-background-color, #111); color: var(--primary-text-color, #eee);
  }
  .pv-add-results { display: flex; flex-direction: column; }
  .pv-add-result {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 10px 0; border-bottom: 1px solid var(--divider-color, #2a2a2a);
  }
  .pv-add-result:last-child { border-bottom: none; }
  .pv-removed-head { margin-top: 20px; }
  .pv-filter {
    width: 100%; box-sizing: border-box; margin-bottom: 8px; padding: 6px 8px;
    border-radius: 6px; border: 1px solid var(--divider-color, #333);
    background: var(--primary-background-color, #111);
    color: var(--primary-text-color, #eee); font: inherit;
  }
  .pv-count { margin-top: 8px; font-size: 12px; opacity: 0.7; }

  .pv-progress { margin-bottom: 12px; }
  .pv-progress-label { font-size: 13px; opacity: 0.8; margin-bottom: 4px; }
  .pv-progress-bar {
    position: relative; height: 22px; border-radius: 11px; overflow: hidden;
    background: var(--secondary-background-color, #2a2a2a);
    border: 1px solid var(--divider-color, #333);
  }
  .pv-progress-fill {
    position: absolute; top: 0; left: 0; bottom: 0;
    background: var(--primary-color, #03a9f4);
    transition: width 0.3s ease;
  }
  .pv-progress-pct {
    position: absolute; inset: 0; display: flex; align-items: center; justify-content: flex-end;
    padding-right: 8px; font-size: 12px; font-weight: 600; color: var(--primary-text-color, #eee);
    text-shadow: 0 0 3px rgba(0,0,0,0.6);
  }

  .pv-backdrop {
    position: fixed; inset: 0; background: rgba(0,0,0,0.6);
    display: flex; align-items: flex-start; justify-content: center;
    z-index: 9999; padding: 24px 12px; overflow-y: auto;
  }
  .pv-dialog {
    background: var(--card-background-color, #1c1c1c);
    color: var(--primary-text-color, #eee);
    border-radius: var(--ha-card-border-radius, 12px);
    max-width: 680px; width: 100%; box-shadow: 0 8px 32px rgba(0,0,0,0.5);
  }
  .pv-dialog-head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 12px 16px; border-bottom: 1px solid var(--divider-color, #333);
    position: sticky; top: 0; background: inherit; border-radius: inherit;
  }
  .pv-dialog-head h2 { margin: 0; font-size: 18px; }
  .pv-close {
    background: none; border: none; color: inherit; font-size: 18px;
    cursor: pointer; opacity: 0.7;
  }
  .pv-close:hover { opacity: 1; }
  .pv-dialog-body { padding: 16px; }
  .pv-dialog-body h3 {
    margin: 18px 0 8px; font-size: 14px; text-transform: uppercase;
    letter-spacing: 0.04em; opacity: 0.7;
  }
  .pv-big { font-size: 20px; font-weight: 600; }
  .pv-address { font-size: 13px; opacity: 0.8; margin-top: 4px; }
  .pv-summary { font-size: 14px; margin: 8px 0 0; }
  .pv-links { display: flex; gap: 14px; margin-top: 8px; font-size: 13px; flex-wrap: wrap; }
  .pv-links a { color: var(--primary-color, #03a9f4); }
  .pv-warn {
    margin-top: 10px; padding: 8px 10px; border-radius: 6px; font-size: 13px;
    background: var(--secondary-background-color, #2a2a2a);
  }
  .pv-fail {
    margin: 0 0 10px; color: var(--error-color, #f44336);
    border: 1px solid var(--error-color, #f44336);
  }
  .pv-empty {
    padding: 16px 8px; text-align: center; font-size: 13px;
    color: var(--secondary-text-color, #9e9e9e);
  }
  .pv-tagrow {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px;
  }
  .pv-tagrow label { font-size: 13px; color: var(--secondary-text-color, #9e9e9e); }
  .pv-tag-select {
    padding: 6px; font: inherit; border-radius: 6px;
    border: 1px solid var(--divider-color, #333);
    background: var(--primary-background-color, #111); color: var(--primary-text-color, #eee);
  }
  .pv-tag-status { font-size: 12px; }
  .pv-photos { display: flex; gap: 8px; overflow-x: auto; padding-bottom: 4px; }
  .pv-photo {
    height: 130px; border-radius: 8px; object-fit: cover; flex: 0 0 auto;
    background: var(--secondary-background-color, #2a2a2a);
  }
  .pv-photo-click { cursor: pointer; }
  .pv-photo-click:hover { filter: brightness(1.08); }
  .pv-review { padding: 8px 0; border-bottom: 1px solid var(--divider-color, #2a2a2a); }
  .pv-review:last-child { border-bottom: none; }
  .pv-review-head { display: flex; gap: 8px; justify-content: space-between; font-size: 13px; }
  .pv-review-text { font-size: 14px; margin-top: 4px; white-space: pre-wrap; }
  .pv-ourreview { font-size: 14px; display: flex; flex-direction: column; gap: 4px; }
  .pv-when { font-size: 12px; }
  .pv-visit { padding: 10px 0; border-bottom: 1px solid var(--divider-color, #2a2a2a); }
  .pv-visit:last-child { border-bottom: none; }
  .pv-visit .pv-photos { margin-top: 8px; }
  .pv-visit-head {
    display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
    margin-bottom: 4px; font-size: 14px;
  }
  .pv-linkbtn {
    background: none; border: none; padding: 2px 4px; cursor: pointer; font: inherit;
    font-size: 13px; color: var(--primary-color, #03a9f4);
  }
  .pv-linkbtn:hover { text-decoration: underline; }
  .pv-actions { margin-top: 16px; }
  .pv-btn {
    padding: 8px 16px; border: none; border-radius: 6px; cursor: pointer; font: inherit;
    background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff);
  }
  .pv-form { display: flex; flex-direction: column; gap: 6px; margin-top: 14px; }
  .pv-form label { font-size: 12px; opacity: 0.75; }
  .pv-form label.pv-form-section {
    margin-top: 8px; font-size: 12px; font-weight: 600; text-transform: uppercase;
    letter-spacing: 0.04em; opacity: 0.7 !important;
  }
  .pv-form input[type=number], .pv-form input[type=date], .pv-form textarea,
  .pv-form input[type=file] {
    width: 100%; box-sizing: border-box; padding: 6px; font: inherit;
    border-radius: 6px; border: 1px solid var(--divider-color, #333);
    background: var(--primary-background-color, #111); color: var(--primary-text-color, #eee);
  }
  .pv-rating-grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 8px; margin-bottom: 4px;
  }
  .pv-rating-field label {
    display: block; font-size: 12px; opacity: 0.75; margin-bottom: 2px;
  }
  .pv-rating-field input { width: 100%; box-sizing: border-box; }
  .pv-form-actions {
    display: flex; align-items: center; gap: 10px; margin-top: 10px; flex-wrap: wrap;
  }
  .pv-status { font-size: 13px; }
  .pv-status.ok { color: var(--success-color, #4caf50); }
  .pv-status.err { color: var(--error-color, #f44336); }
  .pv-secondary {
    background: var(--secondary-background-color, #2a2a2a);
    color: var(--primary-text-color, #eee);
  }
  .pv-danger { background: var(--error-color, #f44336); margin-left: auto; }
  /* Matches .pv-btn (the "Write a review" button) so the two entry points
     into the review form look like the same action. */
  .pv-rowbtn {
    padding: 5px 14px; border: none; border-radius: 6px;
    background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff);
    cursor: pointer; font: inherit; font-size: 13px; white-space: nowrap;
  }
  .pv-rowbtn:hover { filter: brightness(1.1); }
  .pv-nosort { cursor: default; }
  .pv-photo-wrap { position: relative; flex: 0 0 auto; }
  .pv-photo-del {
    position: absolute; top: 4px; right: 4px; width: 22px; height: 22px;
    border: none; border-radius: 50%; cursor: pointer; line-height: 1;
    background: rgba(0,0,0,0.65); color: #fff; font-size: 12px;
  }
  .pv-photo-del:hover { background: var(--error-color, #f44336); }
  .pv-photo-broken {
    width: 130px; height: 130px; border-radius: 8px;
    background: var(--secondary-background-color, #2a2a2a);
    border: 1px dashed var(--divider-color, #444);
  }
  .pv-photo-broken::after {
    content: "missing"; display: flex; align-items: center; justify-content: center;
    height: 100%; font-size: 12px; opacity: 0.6;
  }
  .pv-lb-backdrop {
    position: fixed; inset: 0; background: rgba(0,0,0,0.8);
    display: flex; align-items: center; justify-content: center;
    z-index: 10000; padding: 24px 12px;
  }
  .pv-lb-dialog {
    position: relative; max-width: 900px; width: 100%;
    background: var(--card-background-color, #1c1c1c);
    border-radius: var(--ha-card-border-radius, 12px);
    box-shadow: 0 8px 32px rgba(0,0,0,0.6); overflow: hidden;
  }
  .pv-lb-full { width: 100%; max-height: 78vh; object-fit: contain; background: #000; display: block; }
  .pv-lb-close {
    position: absolute; top: 8px; right: 8px; width: 30px; height: 30px;
    border: none; border-radius: 50%; cursor: pointer; line-height: 1;
    background: rgba(0,0,0,0.65); color: #fff; font-size: 15px;
  }
  .pv-lb-close:hover { background: var(--error-color, #f44336); }
  .pv-lb-nav {
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px; padding: 12px 16px;
  }
  .pv-lb-nav button {
    padding: 6px 14px; border: 1px solid var(--divider-color, #333); border-radius: 6px;
    background: var(--secondary-background-color, #2a2a2a);
    color: var(--primary-text-color, #eee); cursor: pointer; font: inherit;
  }
  .pv-lb-nav button:hover { border-color: var(--primary-color, #03a9f4); }
</style>`;

// Defining a name twice throws, which aborts the rest of this module.
// A card can legitimately arrive more than once — served from the
// integration and also registered as a Lovelace resource, say — so let
// the second arrival quietly stand down instead of erroring.
if (!customElements.get("park-visits-table-card")) {
  customElements.define("park-visits-table-card", ParkVisitsTableCard);
}
window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "park-visits-table-card")) {
  window.customCards.push({
    type: "park-visits-table-card",
    name: "Park Visits Table",
    description: "Sortable park table with detail panel, Google reviews and our own review form.",
  });
}
