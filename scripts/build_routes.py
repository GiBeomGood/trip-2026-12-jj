"""Build route geometries and travel-time comparisons for the trip map.

Reads ``data/trip.json`` (and optionally ``private/lodging.json``), queries routing
services once, and writes ``data/routes.json`` containing only public legs (legs
touching the lodging are excluded). A full comparison report, including hidden
legs, is printed to stdout only.

Routing sources:
- Walking: FOSSGIS OSRM foot profile (routing.openstreetmap.de).
- Driving: Kakao Mobility future-directions API at the planned departure time,
  plus the public OSRM demo server as the traffic-free baseline the plan used.

Usage:
    uv run python scripts/build_routes.py
"""

import hashlib
import json
import math
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
TRIP_PATH = ROOT / "data" / "trip.json"
ROUTES_PATH = ROOT / "data" / "routes.json"
LODGING_PATH = ROOT / "private" / "lodging.json"
REST_KEY_PATH = ROOT / "rest_key"
CACHE_DIR = ROOT / ".cache"

TRIP_DATES = {1: "2026-12-25", 2: "2026-12-26"}
USER_AGENT = "trip-map-builder/1.0"

LatLng = tuple[float, float]


@dataclass
class Point:
    """A located item on the itinerary."""

    key: str
    name: str
    lat: float
    lng: float
    hidden: bool
    optional: bool


@dataclass
class Leg:
    """A path between two consecutive located points."""

    day: int
    src: Point
    dst: Point
    mode: str
    excel_minutes: int | None
    depart: datetime
    in_activity: bool
    label: str | None = None
    extra: bool = False

    @property
    def key(self) -> str:
        return f"{self.src.key}>{self.dst.key}"

    @property
    def hidden(self) -> bool:
        return self.src.hidden or self.dst.hidden


# --------------------------------------------------------------------------- HTTP


def fetch_json(url: str, headers: dict[str, str] | None = None) -> dict[str, Any]:
    """GET a JSON document, caching the response on disk by URL."""
    CACHE_DIR.mkdir(exist_ok=True)
    cache = CACHE_DIR / (hashlib.sha1(url.encode()).hexdigest() + ".json")
    if cache.exists():
        return json.loads(cache.read_text())
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.load(resp)
    cache.write_text(json.dumps(data))
    return data


def osrm_route(profile_url: str, a: LatLng, b: LatLng) -> tuple[float, float, list[LatLng]]:
    """Return (distance_m, duration_s, [(lat, lng), ...]) from an OSRM server."""
    url = (
        f"{profile_url}/{a[1]},{a[0]};{b[1]},{b[0]}"
        "?overview=full&geometries=geojson"
    )
    route = fetch_json(url)["routes"][0]
    coords = [(lat, lng) for lng, lat in route["geometry"]["coordinates"]]
    return route["distance"], route["duration"], coords


def kakao_future_route(
    a: LatLng, b: LatLng, depart: datetime, rest_key: str
) -> tuple[float, float, list[LatLng]]:
    """Return (distance_m, duration_s, path) from Kakao Mobility future directions."""
    url = (
        "https://apis-navi.kakaomobility.com/v1/future/directions"
        f"?origin={a[1]},{a[0]}&destination={b[1]},{b[0]}"
        f"&departure_time={depart:%Y%m%d%H%M}&priority=RECOMMEND"
    )
    route = fetch_json(url, {"Authorization": f"KakaoAK {rest_key}"})["routes"][0]
    if route["result_code"] != 0:
        raise RuntimeError(f"Kakao routing failed: {route['result_msg']}")
    coords: list[LatLng] = []
    for section in route["sections"]:
        for road in section["roads"]:
            v = road["vertexes"]
            coords.extend((v[i + 1], v[i]) for i in range(0, len(v), 2))
    summary = route["summary"]
    return summary["distance"], summary["duration"], coords


# ----------------------------------------------------------------------- geometry


def _perp_dist_m(p: LatLng, a: LatLng, b: LatLng) -> float:
    """Approximate perpendicular distance in meters from p to segment ab."""
    k = math.cos(math.radians(a[0]))
    ax, ay = a[1] * k, a[0]
    bx, by = b[1] * k, b[0]
    px, py = p[1] * k, p[0]
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        d = math.hypot(px - ax, py - ay)
    else:
        t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
        d = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
    return d * 111_320


def simplify(coords: list[LatLng], tol_m: float) -> list[LatLng]:
    """Douglas-Peucker simplification (iterative)."""
    if len(coords) < 3:
        return coords
    keep = [False] * len(coords)
    keep[0] = keep[-1] = True
    stack = [(0, len(coords) - 1)]
    while stack:
        s, e = stack.pop()
        best, idx = 0.0, -1
        for i in range(s + 1, e):
            d = _perp_dist_m(coords[i], coords[s], coords[e])
            if d > best:
                best, idx = d, i
        if best > tol_m:
            keep[idx] = True
            stack.extend([(s, idx), (idx, e)])
    return [c for c, k in zip(coords, keep) if k]


# ------------------------------------------------------------------------ itinerary


def collect_legs(trip: dict[str, Any], lodging: LatLng | None) -> list[Leg]:
    """Walk each day's items and produce legs between consecutive located points."""
    legs: list[Leg] = []
    for day in trip["days"]:
        date = TRIP_DATES[day["day"]]
        clock = datetime.fromisoformat(f"{date}T{day['start']}")
        points: dict[str, Point] = {}
        prev: Point | None = None
        pending_minutes: int | None = None
        pending_mode = "walk"
        saw_move = False
        depart = clock
        lodging_count = 0

        for item in day["items"]:
            kind = item["type"]
            if kind in ("stop", "lodging"):
                if kind == "stop":
                    pt = Point(
                        item["id"], item["name"], item["lat"], item["lng"],
                        hidden=False, optional=bool(item.get("optional")),
                    )
                else:
                    lodging_count += 1
                    pt = Point(
                        f"lodging-d{day['day']}-{lodging_count}", "숙소",
                        *(lodging or (math.nan, math.nan)), hidden=True, optional=False,
                    )
                points[pt.key] = pt
                if prev is not None:
                    legs.append(
                        Leg(
                            day["day"], prev, pt, pending_mode,
                            pending_minutes if saw_move else None,
                            depart, in_activity=not saw_move or pending_minutes is None,
                        )
                    )
                clock += timedelta(minutes=item.get("duration") or 0)
                prev, depart = pt, clock
                pending_minutes, pending_mode, saw_move = None, "walk", False
            elif kind == "move":
                saw_move = True
                pending_mode = item["mode"]
                if item["minutes"] is not None:
                    pending_minutes = (pending_minutes or 0) + item["minutes"]
                clock += timedelta(minutes=item["minutes"] or 0)
            elif kind == "activity":
                clock += timedelta(minutes=item.get("duration") or 0)
                depart = clock

        for extra in day.get("extraLegs", []):
            src, dst = points[extra["from"]], points[extra["to"]]
            base = next(l for l in legs if l.src.key == src.key and l.day == day["day"])
            legs.append(
                Leg(
                    day["day"], src, dst, extra["mode"], extra["minutes"], base.depart,
                    in_activity=False, label=extra.get("label"), extra=True,
                )
            )
    return legs


# ----------------------------------------------------------------------------- main


def build() -> None:
    trip = json.loads(TRIP_PATH.read_text())
    lodging_raw = json.loads(LODGING_PATH.read_text()) if LODGING_PATH.exists() else None
    lodging = (lodging_raw["lat"], lodging_raw["lng"]) if lodging_raw else None
    rest_key = REST_KEY_PATH.read_text().strip()

    public: dict[str, Any] = {}
    report: list[str] = []
    for leg in collect_legs(trip, lodging):
        if leg.hidden and lodging is None:
            continue
        a, b = (leg.src.lat, leg.src.lng), (leg.dst.lat, leg.dst.lng)
        entry: dict[str, Any] = {
            "day": leg.day,
            "from": leg.src.key,
            "to": leg.dst.key,
            "mode": leg.mode,
            "excelMinutes": leg.excel_minutes,
            "inActivity": leg.in_activity,
            "optional": leg.src.optional or leg.dst.optional,
            "extra": leg.extra,
        }
        if leg.label:
            entry["label"] = leg.label

        if leg.mode == "walk":
            dist, dur, path = osrm_route(
                "https://routing.openstreetmap.de/routed-foot/route/v1/foot", a, b
            )
            entry.update(distanceM=round(dist), osmMinutes=round(dur / 60, 1))
            path = simplify(path, 3)
            summary = f"OSM 도보 {dur / 60:5.1f}분"
        else:
            o_dist, o_dur, _ = osrm_route(
                "https://router.project-osrm.org/route/v1/driving", a, b
            )
            k_dist, k_dur, path = kakao_future_route(a, b, leg.depart, rest_key)
            entry.update(
                distanceM=round(k_dist),
                osmMinutes=round(o_dur / 60, 1),
                kakaoMinutes=round(k_dur / 60, 1),
                kakaoDepart=f"{leg.depart:%H:%M}",
            )
            path = simplify(path, 12)
            summary = (
                f"OSM {o_dur / 60:5.1f}분 ({o_dist / 1000:.1f}km) | "
                f"카카오({leg.depart:%m/%d %H:%M} 출발) {k_dur / 60:5.1f}분 ({k_dist / 1000:.1f}km)"
            )
        entry["path"] = [[round(lat, 5), round(lng, 5)] for lat, lng in path]

        excel = "  -" if leg.excel_minutes is None else f"{leg.excel_minutes:3d}"
        tag = "[숨김]" if leg.hidden else ("[활동중]" if leg.in_activity else "")
        report.append(
            f"D{leg.day} {leg.src.name} → {leg.dst.name} {tag}\n"
            f"    엑셀 {excel}분 | {summary} | 경로점 {len(path)}"
        )
        if not leg.hidden:
            public[leg.key + (":extra" if leg.extra else "")] = entry

    ROUTES_PATH.write_text(json.dumps({"legs": list(public.values())}, ensure_ascii=False))
    print("\n".join(report))
    print(f"\nwrote {ROUTES_PATH.relative_to(ROOT)} ({len(public)} public legs, "
          f"{ROUTES_PATH.stat().st_size / 1024:.1f} KiB)")


if __name__ == "__main__":
    build()
