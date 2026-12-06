"""Build route geometries and travel-time checks for the trip map.

Reads ``docs/data/trip.json`` (and optionally ``private/lodging.json``), queries
routing services, and writes ``docs/data/routes.json`` containing only public legs
(legs touching the lodging are excluded). A full report, including hidden legs, is
printed to stdout only.

Routing sources:
- Walking: FOSSGIS OSRM foot profile (routing.openstreetmap.de). Kakao offers no
  public walking-directions API.
- Driving: Kakao Mobility future-directions API at the planned departure time
  (traffic-pattern estimate), plus the public OSRM server as a traffic-free baseline.

With ``--apply``, each move's planned minutes are replaced by the routed estimate
rounded up to 10 minutes (Kakao for driving, OSM for walking), and the schedule is
recomputed until departure times stop changing.

Usage:
    uv run python scripts/build_routes.py [--apply]
"""

import argparse
import json
import math
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
TRIP_PATH = ROOT / "docs" / "data" / "trip.json"
ROUTES_PATH = ROOT / "docs" / "data" / "routes.json"
PRIVATE_DIR = ROOT / "private"
LODGING_PATH = PRIVATE_DIR / "lodging.json"
REST_KEY_PATH = PRIVATE_DIR / "rest_key"

USER_AGENT = "trip-map-builder/1.0"
OSRM_FOOT = "https://routing.openstreetmap.de/routed-foot/route/v1/foot"
OSRM_CAR = "https://router.project-osrm.org/route/v1/driving"
ROUND_TO = 10
MAX_APPLY_PASSES = 5

LatLng = tuple[float, float]

_memo: dict[str, dict[str, Any]] = {}  # per-run memo; nothing is written to disk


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
    # The JSON object whose "minutes" field holds this leg's planned time.
    minutes_owner: dict[str, Any] | None = field(default=None, repr=False)

    @property
    def key(self) -> str:
        # Day-qualified, matching routeKey() in app.js, so a pair repeated on two days stays distinct.
        return f"{self.day}:{self.src.key}>{self.dst.key}{':extra' if self.extra else ''}"

    @property
    def hidden(self) -> bool:
        return self.src.hidden or self.dst.hidden


@dataclass
class Estimate:
    distance_m: float
    minutes: float
    path: list[LatLng]
    osm_minutes: float | None = None  # traffic-free baseline for driving legs


# --------------------------------------------------------------------------- HTTP


def fetch_json(url: str, headers: dict[str, str] | None = None) -> dict[str, Any]:
    """GET a JSON document (memoized for the duration of this run)."""
    if url not in _memo:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})})
        with urllib.request.urlopen(req, timeout=30) as resp:
            _memo[url] = json.load(resp)
    return _memo[url]


def osrm_route(base: str, a: LatLng, b: LatLng) -> tuple[float, float, list[LatLng]]:
    """Return (distance_m, duration_s, [(lat, lng), ...]) from an OSRM server."""
    url = f"{base}/{a[1]},{a[0]};{b[1]},{b[0]}?overview=full&geometries=geojson"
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


def estimate(leg: Leg, rest_key: str) -> Estimate:
    a, b = (leg.src.lat, leg.src.lng), (leg.dst.lat, leg.dst.lng)
    if leg.mode == "walk":
        dist, dur, path = osrm_route(OSRM_FOOT, a, b)
        return Estimate(dist, dur / 60, simplify(path, 3))
    _, o_dur, _ = osrm_route(OSRM_CAR, a, b)
    dist, dur, path = kakao_future_route(a, b, leg.depart, rest_key)
    return Estimate(dist, dur / 60, simplify(path, 12), osm_minutes=o_dur / 60)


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
        clock = datetime.fromisoformat(f"{day['date']}T{day['start']}")
        points: dict[str, Point] = {}
        prev: Point | None = None
        moves: list[dict[str, Any]] = []
        depart = clock
        lodging_count = 0

        for item in day["items"]:
            kind = item["type"]
            if kind == "move":
                moves.append(item)
                clock += timedelta(minutes=item["minutes"] or 0)
                continue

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
                timed = [m for m in moves if m["minutes"] is not None]
                legs.append(
                    Leg(
                        day["day"], prev, pt,
                        mode=moves[0]["mode"] if moves else "walk",
                        excel_minutes=sum(m["minutes"] for m in timed) if timed else None,
                        depart=depart,
                        in_activity=not timed,
                        minutes_owner=timed[0] if len(timed) == 1 else None,
                    )
                )
            clock += timedelta(minutes=item.get("duration") or 0)
            prev, depart, moves = pt, clock, []

        for extra in day.get("extraLegs", []):
            src, dst = points[extra["from"]], points[extra["to"]]
            base = next(l for l in legs if l.src.key == src.key and l.day == day["day"])
            legs.append(
                Leg(
                    day["day"], src, dst, extra["mode"], extra["minutes"], base.depart,
                    in_activity=False, label=extra.get("label"), extra=True,
                    minutes_owner=extra,
                )
            )
    return legs


def round_up(minutes: float) -> int:
    return max(ROUND_TO, math.ceil(minutes / ROUND_TO) * ROUND_TO)


def apply_estimates(trip: dict[str, Any], lodging: LatLng | None, rest_key: str) -> list[str]:
    """Set planned minutes to rounded estimates until the schedule is stable."""
    changes: dict[str, list[Any]] = {}  # leg key -> [label, first old minutes, latest minutes]
    for _ in range(MAX_APPLY_PASSES):
        changed = False
        for leg in collect_legs(trip, lodging):
            if leg.minutes_owner is None or (leg.hidden and lodging is None):
                continue
            new = round_up(estimate(leg, rest_key).minutes)
            old = leg.minutes_owner["minutes"]
            if new != old:
                leg.minutes_owner["minutes"] = new
                changed = True
                label = f"D{leg.day} {leg.src.name} → {leg.dst.name}"
                changes.setdefault(leg.key, [label, old, new])[2] = new
        if not changed:
            break
    else:
        raise RuntimeError("schedule did not converge")
    return [f"  {label}: {first} → {new}분" for label, first, new in changes.values()]


# ----------------------------------------------------------------------------- main


def build(apply: bool) -> None:
    trip = json.loads(TRIP_PATH.read_text(encoding="utf-8"))
    lodging_raw = json.loads(LODGING_PATH.read_text(encoding="utf-8")) if LODGING_PATH.exists() else None
    lodging = (lodging_raw["lat"], lodging_raw["lng"]) if lodging_raw else None
    rest_key = REST_KEY_PATH.read_text(encoding="utf-8").strip()

    if apply:
        changes = apply_estimates(trip, lodging, rest_key)
        TRIP_PATH.write_text(json.dumps(trip, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print("planned minutes updated:" if changes else "planned minutes unchanged")
        print("\n".join(changes))
        print()

    public: list[dict[str, Any]] = []
    report: list[str] = []
    for leg in collect_legs(trip, lodging):
        if leg.hidden and lodging is None:
            continue
        est = estimate(leg, rest_key)
        entry: dict[str, Any] = {
            "day": leg.day,
            "from": leg.src.key,
            "to": leg.dst.key,
            "mode": leg.mode,
            "inActivity": leg.in_activity,
            "optional": leg.src.optional or leg.dst.optional,
            "extra": leg.extra,
            "distanceM": round(est.distance_m),
        }
        if leg.label:
            entry["label"] = leg.label
        if leg.mode == "walk":
            entry["osmMinutes"] = round(est.minutes, 1)
            summary = f"OSM 도보 {est.minutes:5.1f}분"
        else:
            entry.update(
                kakaoMinutes=round(est.minutes, 1),
                osmMinutes=round(est.osm_minutes or 0, 1),
                kakaoDepart=f"{leg.depart:%H:%M}",
            )
            summary = (
                f"카카오({leg.depart:%m/%d %H:%M} 출발) {est.minutes:5.1f}분 | "
                f"OSM {est.osm_minutes:5.1f}분"
            )
        entry["path"] = [[round(lat, 5), round(lng, 5)] for lat, lng in est.path]

        planned = "  -" if leg.excel_minutes is None else f"{leg.excel_minutes:3d}"
        tag = "[숨김]" if leg.hidden else ("[활동중]" if leg.in_activity else "")
        report.append(
            f"D{leg.day} {leg.src.name} → {leg.dst.name} {tag}\n"
            f"    계획 {planned}분 | {summary} | {est.distance_m / 1000:.1f}km"
        )
        if not leg.hidden:
            public.append(entry)

    ROUTES_PATH.write_text(json.dumps({"legs": public}, ensure_ascii=False), encoding="utf-8")
    print("\n".join(report))
    print(f"\nwrote {ROUTES_PATH.relative_to(ROOT)} ({len(public)} public legs, "
          f"{ROUTES_PATH.stat().st_size / 1024:.1f} KiB)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--apply", action="store_true",
                        help="replace planned minutes with rounded routed estimates")
    build(parser.parse_args().apply)
