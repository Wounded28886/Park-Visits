"""HTTP endpoints backing the Park Visits dashboard card.

Three jobs, all of which have to happen server-side:

* **Place Details** — Google's reviews/photos sit on a pricier SKU than the
  bulk Nearby Search, so they're fetched per-park on demand and cached.
* **Photo proxying** — a Google photo URL needs the API key. Putting that in
  an ``<img src>`` would hand the key to every browser that loads the page,
  so the bytes are fetched here and relayed.
* **Our own photos** — uploaded and served from disk.

The two image endpoints run with ``requires_auth = False`` because an
``<img>`` tag cannot send an Authorization header. They are instead reached
through Home Assistant's signed-path mechanism (``auth/sign_path``), which
mints a short-lived HMAC-signed URL: the card requests one, drops it in the
``src``, and HA rejects any unsigned request before it reaches the handler.
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

import aiohttp
from aiohttp import web

from homeassistant.components.http import HomeAssistantView
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .const import (
    ALLOWED_PHOTO_TYPES,
    CONF_API_KEY,
    DETAILS_CACHE_HOURS,
    DOMAIN,
    GOOGLE_PHOTO_MAX_WIDTH,
    IMMICH_THUMB_SIZES,
    MAX_GOOGLE_PHOTOS,
    MAX_UPLOAD_BYTES,
    PHOTO_DIR_NAME,
    PLACES_API_DETAILS_FIELD_MASK,
    PLACES_API_DETAILS_URL,
    PLACES_API_PHOTO_URL,
    URL_IMMICH_TAGS,
    URL_IMMICH_THUMB,
    URL_PARK_SEARCH,
    URL_REMOVED_PARKS,
)
from .geocoding import (
    GeocodeAuthFailed,
    GeocodeConnectionError,
    async_search_places,
)
from .immich import ImmichError

_LOGGER = logging.getLogger(__name__)

# place_id values are opaque Google strings; constrain them anyway since they
# are interpolated into URLs and used as directory names.
_PLACE_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{1,255}$")
_FILENAME_RE = re.compile(r"^[a-f0-9]{32}\.(jpg|png|webp|gif)$")
# Immich ids are UUIDs; kept loose enough to survive a format change, tight
# enough that nothing here can be bent into a path or a query string.
_IMMICH_ID_RE = re.compile(r"^[A-Za-z0-9\-]{1,64}$")
_VISIT_ID_RE = re.compile(r"^[a-f0-9]{6,32}$")


def visit_payload(review: Any) -> dict[str, Any]:
    """One visit as the cards read it."""
    return {
        "id": review.id,
        "visit_date": review.visit_date or None,
        "overall_rating": review.overall_rating,
        "person_ratings": dict(review.person_ratings),
        "playground_rating": review.playground_rating,
        "scenery_rating": review.scenery_rating,
        "wildlife_rating": review.wildlife_rating,
        "facilities_rating": review.facilities_rating,
        "parking_rating": review.parking_rating,
        "liked": review.liked,
        "disliked": review.disliked,
        "note": review.note,
        "photos": list(review.photos),
    }


def photo_dir(hass: HomeAssistant, place_id: str) -> str:
    """Absolute path to a park's own-photo directory."""
    return hass.config.path(PHOTO_DIR_NAME, place_id)


def is_safe_photo_target(place_id: str, filename: str) -> bool:
    """Whether these came from us and can't escape the photo directory."""
    return bool(_PLACE_ID_RE.match(place_id) and _FILENAME_RE.match(filename))


async def async_delete_photo_files(
    hass: HomeAssistant, place_id: str, filenames: list[str]
) -> int:
    """Delete photo files from disk, returning how many were removed.

    Missing files are not an error — the point is that they end up gone.
    """
    if not _PLACE_ID_RE.match(place_id):
        return 0
    directory = photo_dir(hass, place_id)

    def _delete() -> int:
        removed = 0
        for filename in filenames:
            if not _FILENAME_RE.match(filename):
                continue
            path = os.path.join(directory, filename)
            if not os.path.realpath(path).startswith(os.path.realpath(directory) + os.sep):
                continue
            try:
                os.remove(path)
                removed += 1
            except FileNotFoundError:
                pass
            except OSError as err:
                _LOGGER.warning("Could not delete photo %s: %s", path, err)
        # Tidy up the park's folder once it holds nothing.
        try:
            if os.path.isdir(directory) and not os.listdir(directory):
                os.rmdir(directory)
        except OSError:
            pass
        return removed

    return await hass.async_add_executor_job(_delete)


def _entry_data(hass: HomeAssistant) -> dict[str, Any] | None:
    """Runtime data for the (single) config entry, if the integration is loaded."""
    for value in hass.data.get(DOMAIN, {}).values():
        if isinstance(value, dict) and "coordinator" in value:
            return value
    return None


def _api_key(hass: HomeAssistant) -> str | None:
    data = _entry_data(hass)
    return data["coordinator"].entry.options.get(CONF_API_KEY) if data else None


@dataclass
class _CachedDetails:
    """One park's Place Details, plus the raw photo names the proxy needs."""

    fetched_at: datetime
    payload: dict[str, Any]
    photo_names: list[str] = field(default_factory=list)


class DetailsCache:
    """Shared between the details endpoint and the photo proxy.

    The proxy serves photos by index so the card never sees Google's photo
    resource names; this is where that index is resolved.
    """

    def __init__(self) -> None:
        self._entries: dict[str, _CachedDetails] = {}

    def get_fresh(self, place_id: str) -> _CachedDetails | None:
        entry = self._entries.get(place_id)
        if not entry:
            return None
        if datetime.now(timezone.utc) - entry.fetched_at >= timedelta(hours=DETAILS_CACHE_HOURS):
            return None
        return entry

    def put(self, place_id: str, payload: dict[str, Any], photo_names: list[str]) -> None:
        self._entries[place_id] = _CachedDetails(
            fetched_at=datetime.now(timezone.utc), payload=payload, photo_names=photo_names
        )

    def photo_names(self, place_id: str) -> list[str]:
        entry = self._entries.get(place_id)
        return entry.photo_names if entry else []


def _shape_details(raw: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """Reduce Google's response to what the card renders, plus photo names."""
    reviews = []
    for review in (raw.get("reviews") or [])[:5]:
        author = review.get("authorAttribution") or {}
        text_block = review.get("originalText") or review.get("text") or {}
        reviews.append(
            {
                "author": author.get("displayName", "Anonymous"),
                "author_photo": author.get("photoUri"),
                "rating": review.get("rating"),
                "text": text_block.get("text", ""),
                "relative_time": review.get("relativePublishTimeDescription", ""),
            }
        )

    photo_names = [
        p["name"] for p in (raw.get("photos") or [])[:MAX_GOOGLE_PHOTOS] if p.get("name")
    ]

    payload = {
        "place_id": raw.get("id"),
        "name": (raw.get("displayName") or {}).get("text", ""),
        "address": raw.get("formattedAddress", ""),
        "rating": raw.get("rating"),
        "rating_count": raw.get("userRatingCount", 0),
        "google_maps_uri": raw.get("googleMapsUri"),
        "website": raw.get("websiteUri"),
        "phone": raw.get("nationalPhoneNumber"),
        "summary": (raw.get("editorialSummary") or {}).get("text", ""),
        "opening_hours": (raw.get("currentOpeningHours") or {}).get("weekdayDescriptions") or [],
        "reviews": reviews,
        "photo_count": len(photo_names),
    }
    return payload, photo_names


class ParkDetailsView(HomeAssistantView):
    """Fetch (and cache) Google Place Details for one park."""

    url = "/api/park_visits/details/{place_id}"
    name = "api:park_visits:details"
    requires_auth = True

    def __init__(self, hass: HomeAssistant, cache: DetailsCache) -> None:
        self.hass = hass
        self._cache = cache

    def _our_photos(self, place_id: str) -> list[str]:
        """Filenames of our own photos.

        Always read live rather than cached with the Google payload: a photo
        uploaded a minute ago must show up immediately, not in 24 hours.
        """
        data = _entry_data(self.hass)
        if not data:
            return []
        return data["reviews"].all_photos(place_id)

    def _our_visits(self, place_id: str) -> list[dict[str, Any]]:
        """Every visit to this park, newest first, read live like the photos."""
        data = _entry_data(self.hass)
        if not data:
            return []
        return [visit_payload(r) for r in data["reviews"].visits(place_id)]

    async def _immich_payload(self, place_id: str) -> dict[str, Any]:
        """This park's Immich tag and the photos carrying it.

        Also read live, and never cached with the Google half — tagging a
        photo in Immich should show up here on the next open, not tomorrow.
        An Immich outage degrades to an error message rather than failing
        the whole details request, since Google's data is still useful.
        """
        empty = {"configured": False, "tag_id": None, "tag_name": "", "assets": [], "error": None}
        data = _entry_data(self.hass)
        if not data:
            return empty

        client = data.get("immich")
        mapping = data["tags"].get(place_id) if data.get("tags") else None
        payload = {
            **empty,
            "configured": bool(client and client.configured),
            "tag_id": (mapping or {}).get("tag_id"),
            "tag_name": (mapping or {}).get("tag_name", ""),
        }
        if payload["configured"] and payload["tag_id"]:
            try:
                assets = await client.async_assets_for_tag(payload["tag_id"])
                payload["assets"] = [
                    {"id": a.id, "file_name": a.file_name, "taken_at": a.taken_at}
                    for a in assets
                ]
            except ImmichError as err:
                _LOGGER.warning("Immich lookup failed for %s: %s", place_id, err)
                payload["error"] = str(err)
        return payload

    async def get(self, request: web.Request, place_id: str) -> web.Response:
        if not _PLACE_ID_RE.match(place_id):
            return self.json_message("Invalid place_id", 400)

        cached = self._cache.get_fresh(place_id)
        if cached:
            return self.json(
                {
                    **cached.payload,
                    "cached": True,
                    "our_photos": self._our_photos(place_id),
                    "our_visits": self._our_visits(place_id),
                    "immich": await self._immich_payload(place_id),
                }
            )

        api_key = _api_key(self.hass)
        if not api_key:
            return self.json_message("Park Visits is not configured", 503)

        session = async_get_clientsession(self.hass)
        try:
            async with session.get(
                PLACES_API_DETAILS_URL.format(place_id=place_id),
                headers={
                    "X-Goog-Api-Key": api_key,
                    "X-Goog-FieldMask": PLACES_API_DETAILS_FIELD_MASK,
                },
                timeout=aiohttp.ClientTimeout(total=20),
            ) as response:
                if response.status != 200:
                    text = await response.text()
                    _LOGGER.warning(
                        "Place Details failed for %s: %s %s",
                        place_id,
                        response.status,
                        text[:200],
                    )
                    return self.json_message(f"Google returned {response.status}", 502)
                raw = await response.json()
        except aiohttp.ClientError as err:
            _LOGGER.warning("Place Details request error for %s: %s", place_id, err)
            return self.json_message("Could not reach Google", 502)

        payload, photo_names = _shape_details(raw)
        self._cache.put(place_id, payload, photo_names)

        # A manually added park arrives with no Google rating, because the
        # search that found it deliberately didn't pay for one. This response
        # has it, so hand it to the coordinator — the rating then shows in
        # the table and the park sorts into its proper place, at no extra
        # API cost. A no-op for every park that came from the ranked search.
        entry_data = _entry_data(self.hass)
        if entry_data:
            await entry_data["coordinator"].async_note_google_rating(
                place_id, payload.get("rating"), payload.get("rating_count") or 0
            )

        return self.json(
            {
                **payload,
                "cached": False,
                "our_photos": self._our_photos(place_id),
                "our_visits": self._our_visits(place_id),
                "immich": await self._immich_payload(place_id),
            }
        )


class GooglePhotoView(HomeAssistantView):
    """Relay a Google Places photo so the API key stays on the server."""

    url = "/api/park_visits/google_photo/{place_id}/{index}"
    name = "api:park_visits:google_photo"
    requires_auth = False  # signed path — see module docstring

    def __init__(self, hass: HomeAssistant, cache: DetailsCache) -> None:
        self.hass = hass
        self._cache = cache

    async def get(
        self, request: web.Request, place_id: str, index: str
    ) -> web.StreamResponse:
        if not _PLACE_ID_RE.match(place_id) or not index.isdigit():
            return web.Response(status=400, text="Invalid request")

        names = self._cache.photo_names(place_id)
        idx = int(index)
        if idx >= len(names):
            # Details expired or were never fetched — the card should reopen
            # the park, which repopulates the cache.
            return web.Response(status=404, text="Unknown photo")

        api_key = _api_key(self.hass)
        if not api_key:
            return web.Response(status=503, text="Not configured")

        session = async_get_clientsession(self.hass)
        try:
            async with session.get(
                PLACES_API_PHOTO_URL.format(photo_name=names[idx]),
                params={"maxWidthPx": str(GOOGLE_PHOTO_MAX_WIDTH), "key": api_key},
                timeout=aiohttp.ClientTimeout(total=20),
            ) as response:
                if response.status != 200:
                    return web.Response(status=502, text="Photo unavailable")
                body = await response.read()
                content_type = response.headers.get("Content-Type", "image/jpeg")
        except aiohttp.ClientError:
            return web.Response(status=502, text="Photo unavailable")

        return web.Response(
            body=body,
            content_type=content_type.split(";")[0].strip(),
            headers={"Cache-Control": "private, max-age=86400"},
        )


class OurPhotoView(HomeAssistantView):
    """Serve a photo we uploaded ourselves."""

    url = "/api/park_visits/photo/{place_id}/{filename}"
    name = "api:park_visits:photo"
    requires_auth = False  # signed path

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(
        self, request: web.Request, place_id: str, filename: str
    ) -> web.StreamResponse:
        if not _PLACE_ID_RE.match(place_id) or not _FILENAME_RE.match(filename):
            return web.Response(status=400, text="Invalid request")

        directory = photo_dir(self.hass, place_id)
        path = os.path.join(directory, filename)
        # The regexes already exclude traversal sequences; confirm the resolved
        # path really sits inside the park's directory before opening it.
        if not os.path.realpath(path).startswith(os.path.realpath(directory) + os.sep):
            return web.Response(status=400, text="Invalid request")
        if not await self.hass.async_add_executor_job(os.path.isfile, path):
            return web.Response(status=404, text="Not found")
        return web.FileResponse(path, headers={"Cache-Control": "private, max-age=86400"})


class UploadPhotoView(HomeAssistantView):
    """Accept one of our own photos for a park."""

    url = "/api/park_visits/upload/{place_id}"
    name = "api:park_visits:upload"
    requires_auth = True

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def post(self, request: web.Request, place_id: str) -> web.Response:
        if not _PLACE_ID_RE.match(place_id):
            return self.json_message("Invalid place_id", 400)
        # Which visit the photo belongs to. Optional: without one it joins
        # the latest visit.
        visit_id = request.query.get("visit_id") or None
        if visit_id and not _VISIT_ID_RE.match(visit_id):
            return self.json_message("Invalid visit_id", 400)

        data = _entry_data(self.hass)
        if not data:
            return self.json_message("Park Visits is not configured", 503)

        try:
            reader = await request.multipart()
            part = await reader.next()
            while part is not None and part.name != "photo":
                part = await reader.next()
        except Exception:  # noqa: BLE001 — malformed multipart from a client
            return self.json_message("Malformed upload", 400)
        if part is None:
            return self.json_message("No photo field in upload", 400)

        content_type = (part.headers.get("Content-Type") or "").split(";")[0].strip()
        extension = ALLOWED_PHOTO_TYPES.get(content_type)
        if not extension:
            return self.json_message(f"Unsupported image type '{content_type}'", 400)

        # Read with a hard cap rather than trusting Content-Length, which the
        # client controls.
        chunks: list[bytes] = []
        size = 0
        while True:
            chunk = await part.read_chunk()
            if not chunk:
                break
            size += len(chunk)
            if size > MAX_UPLOAD_BYTES:
                return self.json_message("Photo too large", 413)
            chunks.append(chunk)
        if not size:
            return self.json_message("Empty upload", 400)

        filename = f"{uuid.uuid4().hex}{extension}"
        directory = photo_dir(self.hass, place_id)

        def _write() -> None:
            os.makedirs(directory, exist_ok=True)
            with open(os.path.join(directory, filename), "wb") as handle:
                handle.write(b"".join(chunks))

        await self.hass.async_add_executor_job(_write)

        coordinator = data["coordinator"]
        park_name = ""
        if coordinator.data:
            park_name = next(
                (p.name for p in coordinator.data if p.place_id == place_id), ""
            )
        review = await data["reviews"].async_add_photo(
            place_id, filename, park_name=park_name, visit_id=visit_id
        )
        await coordinator.async_refresh_reviews()

        return self.json({"filename": filename, "visit_id": review.id})


class ParkSearchView(HomeAssistantView):
    """Find a place by name, so a park can be added to the list by hand.

    One Google Text Search per query, on the cheap field mask — the results
    carry no rating, which is why this costs a fraction of the ranked search
    and why a park added here shows no rating until it is first opened.
    """

    url = URL_PARK_SEARCH
    name = "api:park_visits:search"
    requires_auth = True

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request) -> web.Response:
        query = (request.query.get("q") or "").strip()
        if len(query) < 3:
            # Short queries match half of Google and cost the same as a good
            # one, so they're refused rather than sent.
            return self.json({"results": [], "error": "Type at least 3 characters"})

        data = _entry_data(self.hass)
        if not data:
            return self.json_message("Park Visits is not configured", 503)
        api_key = _api_key(self.hass)
        if not api_key:
            return self.json_message("No Google API key configured", 503)

        try:
            candidates = await async_search_places(self.hass, api_key, query)
        except GeocodeAuthFailed:
            return self.json({"results": [], "error": "Google rejected the API key"})
        except GeocodeConnectionError as err:
            _LOGGER.warning("Park search failed for %r: %s", query, err)
            return self.json({"results": [], "error": "Couldn't reach Google"})

        coordinator = data["coordinator"]
        tracked = {p.place_id for p in (coordinator.data or [])}
        return self.json(
            {
                "results": [
                    {
                        "place_id": c.place_id,
                        "name": c.name,
                        "address": c.address,
                        "categories": c.categories,
                        # So the card can show "already in your list" rather
                        # than offering to add it twice.
                        "tracked": c.place_id in tracked,
                    }
                    for c in candidates
                ]
            }
        )


class RemovedParksView(HomeAssistantView):
    """Parks removed from the list, so they can be put back.

    Reads straight from the coordinator: nothing here touches Google, and
    restoring costs nothing either — a removed park is still in the fetched
    list, just filtered out of the displayed one.
    """

    url = URL_REMOVED_PARKS
    name = "api:park_visits:removed"
    requires_auth = True

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request) -> web.Response:
        data = _entry_data(self.hass)
        if not data:
            return self.json_message("Park Visits is not configured", 503)
        return self.json({"parks": data["coordinator"].removed_parks()})


class ImmichTagsView(HomeAssistantView):
    """The tags defined on the Immich server, for the tag picker."""

    url = URL_IMMICH_TAGS
    name = "api:park_visits:immich_tags"
    requires_auth = True

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request) -> web.Response:
        data = _entry_data(self.hass)
        if not data:
            return self.json_message("Park Visits is not configured", 503)

        client = data.get("immich")
        if not client or not client.configured:
            return self.json({"configured": False, "tags": []})

        try:
            tags = await client.async_list_tags()
        except ImmichError as err:
            _LOGGER.warning("Could not list Immich tags: %s", err)
            return self.json({"configured": True, "tags": [], "error": str(err)})

        return self.json(
            {
                "configured": True,
                "tags": [{"id": tag.id, "name": tag.name} for tag in tags],
            }
        )


class ImmichThumbView(HomeAssistantView):
    """Relays an Immich thumbnail so the API key stays server-side.

    Same reasoning as GooglePhotoView: an <img> can't send an API key, and
    we wouldn't want it to. Reached via a signed path (requires_auth off).
    """

    url = URL_IMMICH_THUMB
    name = "api:park_visits:immich_thumb"
    requires_auth = False

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request, size: str, asset_id: str) -> web.Response:
        if not _IMMICH_ID_RE.match(asset_id):
            return web.Response(status=400, text="Invalid asset id")
        if size not in IMMICH_THUMB_SIZES:
            return web.Response(status=400, text="Invalid size")

        data = _entry_data(self.hass)
        client = data.get("immich") if data else None
        if not client or not client.configured:
            return web.Response(status=503, text="Immich is not configured")

        try:
            body, content_type = await client.async_thumbnail(asset_id, size)
        except ImmichError as err:
            _LOGGER.warning("Immich thumbnail %s failed: %s", asset_id, err)
            return web.Response(status=502, text="Could not load photo")

        return web.Response(
            body=body,
            content_type=content_type,
            # Immich asset ids are immutable, so the bytes behind one never
            # change; cache hard to keep the gallery from re-fetching them.
            headers={"Cache-Control": "private, max-age=86400"},
        )


class GalleryView(HomeAssistantView):
    """Every review that has photos, for the gallery card."""

    url = "/api/park_visits/gallery"
    name = "api:park_visits:gallery"
    requires_auth = True

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass

    async def get(self, request: web.Request) -> web.Response:
        data = _entry_data(self.hass)
        if not data:
            return self.json_message("Park Visits is not configured", 503)

        # Prefer the live park name; fall back to the one saved with the
        # review, which is all we have once a park leaves the tracked list.
        live_names = {}
        coordinator = data["coordinator"]
        if coordinator.data:
            live_names = {p.place_id: p.name for p in coordinator.data}

        reviews = data["reviews"].all_reviews()
        park_tags = data["tags"].all_tags() if data.get("tags") else {}
        immich_assets = await self._async_immich_assets(data, park_tags)

        # A park earns a place in the gallery if it has pictures from either
        # source: an Immich-tagged park with no review still has photos worth
        # showing, and clicking one should still name the park.
        # Each visit carries its own photos, so the card can date every
        # uploaded photo with the day it was taken on and show that visit's
        # review beside it, rather than the latest one.
        all_visits = data["reviews"].all_visits()
        items = []
        for place_id in dict.fromkeys([*reviews, *park_tags]):
            review = reviews.get(place_id)
            visits = all_visits.get(place_id, [])
            photos = [name for visit in visits for name in visit.photos]
            assets = immich_assets.get(place_id, [])
            if not photos and not assets:
                continue
            saved_name = review.park_name if review else ""
            items.append(
                {
                    "place_id": place_id,
                    "name": live_names.get(place_id) or saved_name or "Unknown park",
                    # The latest visit, kept flat for older cards.
                    "overall_rating": review.overall_rating if review else None,
                    "person_ratings": dict(review.person_ratings) if review else {},
                    "liked": review.liked if review else "",
                    "disliked": review.disliked if review else "",
                    "note": review.note if review else "",
                    "visit_date": (review.visit_date or None) if review else None,
                    "photos": photos,
                    "visits": [visit_payload(v) for v in visits],
                    # [{"id", "taken_at"}], so Immich photos can be dated too.
                    "immich_assets": assets,
                    # Named so the gallery can offer a filter by tag as well
                    # as by park; empty for parks with no Immich link.
                    "immich_tag": (park_tags.get(place_id) or {}).get("tag_name", ""),
                    "still_tracked": place_id in live_names,
                }
            )
        items.sort(key=lambda i: i["visit_date"] or "", reverse=True)
        return self.json({"parks": items})

    async def _async_immich_assets(
        self, data: dict[str, Any], park_tags: dict[str, dict[str, str]]
    ) -> dict[str, list[dict[str, Any]]]:
        """Assets per park, fetched in parallel (one Immich call per tag).

        A failing tag yields no photos rather than sinking the gallery — the
        uploaded ones are still worth rendering.
        """
        client = data.get("immich")
        if not client or not client.configured or not park_tags:
            return {}

        place_ids = list(park_tags)

        async def _for(place_id: str) -> list[dict[str, Any]]:
            try:
                assets = await client.async_assets_for_tag(park_tags[place_id]["tag_id"])
            except ImmichError as err:
                _LOGGER.warning("Gallery: Immich lookup failed for %s: %s", place_id, err)
                return []
            return [{"id": asset.id, "taken_at": asset.taken_at} for asset in assets]

        results = await asyncio.gather(*(_for(place_id) for place_id in place_ids))
        return dict(zip(place_ids, results))


def async_register_views(hass: HomeAssistant) -> None:
    """Register all Park Visits HTTP endpoints (once per HA run)."""
    cache = DetailsCache()
    hass.http.register_view(ParkDetailsView(hass, cache))
    hass.http.register_view(GooglePhotoView(hass, cache))
    hass.http.register_view(OurPhotoView(hass))
    hass.http.register_view(UploadPhotoView(hass))
    hass.http.register_view(GalleryView(hass))
    hass.http.register_view(ParkSearchView(hass))
    hass.http.register_view(RemovedParksView(hass))
    hass.http.register_view(ImmichTagsView(hass))
    hass.http.register_view(ImmichThumbView(hass))
