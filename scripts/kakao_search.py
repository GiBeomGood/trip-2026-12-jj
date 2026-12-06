"""Search Kakao Local API by keyword and print top candidates (dev helper)."""

import json
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def rest_key() -> str:
    return (ROOT / "private" / "rest_key").read_text(encoding="utf-8").strip()


def search(query: str, size: int = 3) -> list[dict]:
    url = "https://dapi.kakao.com/v2/local/search/keyword.json?" + urllib.parse.urlencode(
        {"query": query, "size": size}
    )
    req = urllib.request.Request(url, headers={"Authorization": f"KakaoAK {rest_key()}"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.load(resp)["documents"]


if __name__ == "__main__":
    for q in sys.argv[1:]:
        print(f"## {q}")
        for d in search(q):
            print(
                f"  {d['place_name']} | {d['road_address_name'] or d['address_name']} | "
                f"{d['y']},{d['x']} | {d['category_name']} | {d['place_url']}"
            )
