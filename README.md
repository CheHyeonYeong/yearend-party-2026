# 이력서방 연말 모임 진행판

7명 연말 모임용 실시간 진행판. 점수판, 자기소개 체크, 밸런스 게임, 미니 어워즈 투표, 퀴즈, 진행 순서.

- 화면: GitHub Pages (`index.html` 한 파일) — https://chehyeonyeong.github.io/yearend-party-2026/
- 서버: Cloudflare Worker + Durable Object(SQLite) (`worker/`), WebSocket으로 모두에게 바로 반영
- 입장: 닉네임. 진행자는 코헤.
- 배포: `cd worker && npx wrangler deploy`
- `apps-script/`는 처음에 쓰던 구글 시트 백엔드 (지금은 안 씀)
