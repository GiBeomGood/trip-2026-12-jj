# 전주 1박 2일 · 여행 동선 지도

여행 동선을 카카오맵 위에 표시하는 모바일용 정적 페이지. 다른 여행에도 `docs/data/trip.json`만 바꿔서 템플릿으로 쓸 수 있음.

- 사이트: https://gibeomgood.github.io/trip-2026-12-jj/
- 장소 번호: `<일차>-<순서>` (예: 1-3, 2-2)
- 장소마다 주소 복사, 현재 위치 → 장소 길찾기 (휴대폰에서 차로 가는 장소는 티맵, 그 외 카카오맵)
- 구간(선) 또는 리스트의 이동 줄을 누르면 경로 강조 + 계획 시간과 검증 시간 비교
- 숙소와 숙소를 오가는 구간은 공개하지 않음

## 구조

```
docs/                  GitHub Pages로 배포되는 사이트 (빌드 없음, Node 불필요)
  index.html, js/
  css/latte.css        Catppuccin Latte 팔레트 (색상 단일 정의, JS도 여기서 읽음)
  css/style.css        레이아웃·컴포넌트 스타일
  data/trip.json       일정 원본: 날짜, 장소, 주소, 좌표, 소요시간
  data/routes.json     경로선과 검증 시간 (스크립트로 생성)
plan/itinerary.xlsx    숙소 정보를 뺀 엑셀 계획
scripts/
  build_routes.py      경로 계산 (도보: OSM, 차량: 카카오모빌리티 미래 길찾기)
  kakao_search.py      카카오 장소 검색으로 좌표 찾기
  stamp_assets.py      index.html의 CSS/JS 주소에 버전(?v=해시) 붙이기 (폰 캐시 회피)
private/               (gitignore) 로컬 전용
  rest_key             카카오 REST API 키
  js_key               카카오 JavaScript 키 (사이트에는 index.html에 직접 들어감)
  lodging.json         숙소 좌표 {"lat": ..., "lng": ...}. 없으면 숙소 구간은 건너뜀
  itinerary.xlsx       원본 엑셀
  sanitize_xlsx.py     원본 → plan/itinerary.xlsx 공개본 생성
```

다른 컴퓨터에서는 `private/` 폴더만 따로 옮기면 됨.

## 작업 흐름

```zsh
uv sync
uv run python scripts/kakao_search.py "장소 이름"     # 좌표 찾기 → trip.json에 입력
uv run python scripts/build_routes.py                 # 경로·검증 시간 재생성
uv run python scripts/build_routes.py --apply         # 이동 시간을 검증값(10분 올림)으로 갱신 후 재생성
uv run python private/sanitize_xlsx.py                # 엑셀 공개본 갱신
uv run python scripts/stamp_assets.py                 # CSS/JS 수정 후 커밋 전에 실행
uv run python -m http.server 8000 -d docs             # http://localhost:8000 미리보기
```

## trip.json 요약

- `days[]`: `day`(일차 번호), `date`(YYYY-MM-DD), `start`(HH:MM), `items[]`, 선택 `extraLegs[]`
- `items[]`의 `type`
  - `stop`: 지도에 번호로 표시되는 장소 (`id`, `name`, `address`, `lat`, `lng`, `duration`, 선택 `kakaoId`, `note`, `cost`, `optional`)
  - `lodging`: 숙소. 위치 없이 시간만 표시, 인접 구간은 비공개
  - `move`: 이동 (`mode`: `walk`|`car`, `minutes`; `null`이면 앞 일정에 포함된 이동)
- 일차 탭, 날짜·요일 표시, 일차별 색상(Catppuccin Latte)은 자동 생성

카카오 지도는 카카오 개발자 콘솔에 등록된 도메인에서만 표시됨.
