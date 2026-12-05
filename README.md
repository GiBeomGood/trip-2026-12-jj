# 전주 1박 2일 · 여행 동선 지도

2026.12.25(금) ~ 12.26(토) 전주 여행 동선을 카카오맵 위에 표시하는 모바일용 페이지.

- 사이트: https://gibeomgood.github.io/trip-2026-12-jj/
- 장소 번호: `<일차>-<순서>` (예: 1-3, 2-2)
- 장소마다 주소 복사 / 카카오맵 길찾기 버튼
- 구간(선) 또는 리스트의 이동 줄을 누르면 경로 강조 + 계획 시간과 검증 시간 비교
- 숙소와 숙소를 오가는 구간은 공개하지 않음

## 구조

| 경로 | 내용 |
|---|---|
| `index.html`, `css/`, `js/` | 정적 사이트 (빌드 없음, Node 불필요) |
| `data/trip.json` | 일정 원본 (장소·주소·좌표·소요시간) |
| `data/routes.json` | 경로선과 검증 시간 (스크립트로 생성) |
| `scripts/build_routes.py` | 경로 계산 (도보: OSM, 차량: 카카오모빌리티 미래 길찾기 + OSM) |
| `scripts/kakao_search.py` | 카카오 장소 검색으로 좌표 찾기 |
| `전주_1박_2일_여행_계획_공개본.xlsx` | 숙소 정보를 뺀 엑셀 계획 |

## 로컬에서 작업하기 (다른 컴퓨터 포함)

repo에 없는 파일 (gitignore):

- `rest_key` — 카카오 REST API 키 (한 줄)
- `private/lodging.json` — 숙소 좌표 `{"lat": ..., "lng": ...}`. 없으면 숙소 구간 검증만 건너뜀
- 원본 엑셀

```zsh
uv sync
uv run python scripts/build_routes.py     # trip.json 수정 후 경로 재생성
uv run python -m http.server 8000         # http://localhost:8000 미리보기
```

카카오 지도는 카카오 개발자 콘솔에 등록된 도메인(`https://gibeomgood.github.io`, `http://localhost:8000`)에서만 표시된다.
