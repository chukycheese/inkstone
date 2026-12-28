# LLM Wiki Schema

LLM Wiki는 지식베이스(KB)를 **계층**, **오퍼레이션**, **규율**의 세 축으로 관리한다.
이 문서는 그 "규율"을 정의한다 — 사람과 에이전트가 노트를 수집·정제·조회할 때
따르는 계층 구조, 마커 규칙, 폴더 규칙, 운영 가이드. (Karpathy의 LLM Wiki 컨셉 기준)

> 이 저장소의 `src/worker/routes/` 아래 구현(encode)과 이 문서의 규율(decode)은
> 한 방향으로만 흘러야 한다. 규율이 코드 검증 없이 추가되지 않도록, 코드 변경 시
> 이 문서를 함께 갱신한다.

## 1. 3계층

| 계층 | 위치 | 상태 | 설명 |
| --- | --- | --- | --- |
| raw | 02 Papers (및 활용 폴더)의 캡처 노트 | 수집 본문 그대로 | `Markdown Content:` 마커 뒤에 원문/전사본 저장 |
| wiki | 같은 노트의 `## Wiki` 섹션 | distil(정제) 완료 | `> status: distilled` 마커 + TL;DR/핵심 요점/태그/메모 |
| schema | `docs/llm-wiki-schema.md` (이 문서) | 수동 유지 | 계층·마커·폴더·오퍼레이션 규율 정의 |

- **한 노트 = 한 문서.** raw와 wiki를 별도 노트로 만들지 않는다. distill은 raw 노트의
  상단에 `## Wiki` 섹션을 **prepend**로 붙인다.
- 원본 가치가 높은 긴 문서는 raw만 두고 wiki 섹션으로 요약을 얹는 형태가 기본.

## 2. 마커 규칙

노트 본문에 상태를 기록한다 (Front Matter 아님 — Markdown이 소스 오브 트루스).

| 마커 | 의미 |
| --- | --- |
| `> status: distilled` | 아래(body의 시작 부분)에 `## Wiki` 정제 섹션이 있음 |
| `> status: answer` | query 오퍼레이션이 생성한 합성 답변 노트 |
| `> status: lint` | lint 오퍼레이션이 생성한 건강검진 보고서 |
| `> status: deprecated` | 폐기된 노트 — 지식이 다른 노트로 대체됨 (아래 폐기·대체 규율 참고) |
| `> superseded_by: [[노트명]]` | `status: deprecated` 노트의 대체 대상. 기존 `[[wikilink]]` 규칙을 따름 |
| `> edge: TYPE [[노트명]]` | 노트 간 인식 관계 선언 (아래 5방향 관계 엣지 참고). 한 줄에 하나 |
| `> trust: unverified` | 기본 신뢰 등급. 검증되지 않음 (마커가 없는 노트도 unverified로 간주) |
| `> trust: machine-confirmed` | 기계 검증 — 테스트·스크립트·크론 등 코드가 내용을 확인함 |
| `> trust: human-reviewed` | 사람이 직접 읽고 확인함 |
| `> verified_at: YYYY-MM-DD` | 선택. 마지막 검증 시각 (ISO 날짜 또는 `YYYY-MM-DDTHH:MM:SSZ`) |
| `Markdown Content:` | 캡처된 원문 본문의 시작 (capture가 삽입) |

- distill 후보 조건: `Markdown Content:` 존재 + `> status: distilled` 부재
  + 본문 400자 이상 + 검증되지 않은 broken 패턴이 아닐 것.
- 상태 마커가 "distilled"인데 `## Wiki` 섹션이 없는 노트는 lint가 걸러낸다.

### 신뢰·신선도 규율 (Issue #30)

- 신뢰 마커는 `> status:`와 같은 규율로 노트 본문 상단(`## Wiki` 블록 또는 선두 ~15줄)에 둔다.
  파서는 코드 블록 안이나 표·중첩 인용문에 등장한 예시 문자열을 마커로 인식하지 않는다.
- **등급 승급**: distill이 만든 요약은 LLM 결과물이므로 항상 `> trust: unverified`에서 시작한다.
  `machine-confirmed`/`human-reviewed` 승급은 사람(또는 검증 스크립트)이 마커를 직접 고쳐 기록한다.
- **신선도 규칙**: `verified_at`이 존재하고 노트의 마지막 수정일(`updated_at`)보다 이전 날이면
  **stale(오래된 검증)**로 분류한다. 비교는 날짜(UTC 일 단위) 단위이며, 같은 날 수정은 stale로
  과잉 탐지하지 않는다(보수적 기준 — `verified_at`은 일 단위 정밀도라 같은 날짜 안에서는 선후를
  알 수 없음). `verified_at`이 없거나 형식이 잘못된 노트는 stale로 보지 않는다.
- **refresh와의 관계**: refresh로 재정제하면 본문이 다시 쓰여 이전 검증이 무효가 되므로,
  `## Wiki` 블록은 `> trust: unverified`부터 다시 기록된다. 재검증 후 등급을 다시 올린다.
- lint가 이 규율을 집계한다: 등급별 노트 수(마커 없는 노트는 unverified, lint 보고서 자체는 제외)와
  오래된 검증 노트 목록(`verified_at < updated_at`, 최대 15건 샘플 + 전체 건수).

### 폐기·대체 규율 (Issue #31)

- 노트의 지식이 다른 노트로 대체되면 원본을 **삭제하거나 덮어쓰지 않고** 마커만 바꿔 이력을 보존한다:
  본문 선두(`## Wiki` 블록 또는 선두 ~15줄)에 `> status: deprecated`를 추가하고,
  `> superseded_by: [[대체 노트명]]`으로 대체 대상을 기록한다. `> status: distilled` 등 기존 마커와
  함께 남겨도 되며(deprecated 판정은 별도), 본문과 대체 이력은 그대로 둔다.
- `superseded_by`의 대상은 위키링크(`[[노트명]]`)로만 해석된다. `[[대상|별명]]`은 `|` 앞의 대상을,
  `[[대상#개요]]`는 `#` 앞의 노트명을 사용한다(기존 위키링크 해석 규칙과 동일). 대괄호 없는 값은
  대상으로 인정하지 않는다. 값에 위키링크가 여러 개면 첫 번째를 대상으로 삼는다.
- **재-distill 제외**: `status: deprecated` 노트는 distill(수동·크론·refresh 모두) 후보에서 제외된다.
  폐기 노트의 본문은 절대 재작성되지 않는다.
- **조회 안내**: MCP `read_note`/`get_note_context`는 deprecated 노트를 읽으면
  `deprecated: true`와 `superseded_by` 필드를 함께 돌려줘, AI 에이전트가 폐기된 지식을 현행으로
  오인하지 않게 한다(현행 노트 응답에는 이 필드가 아예 없다).
- lint가 이 규율을 점검한다(SQL/경량 파싱, LLM 미사용): deprecated 전체 건수, **깨진 대체 대상**
  (대상 제목의 노트가 존재하지 않음), **자기 자신 대체**(A → A), **순환 대체 체인**(A → B → A),
  **다단계 대체 체인**(A → B → C, 최종 현행 노트 힌트 포함). 대상 매칭은 위키링크와 동일하게
  대소문자·공백을 무시한다.

### 5방향 관계 엣지 (Issue #32)

- 노트가 다른 노트와 맺는 인식(epistemic) 관계를 본문 선두(`## Wiki` 블록 또는 선두 ~15줄)에
  `> edge: TYPE [[대상 노트]]` 한 줄씩 선언한다. TYPE은 다음 다섯 가지 중 하나다:
  - `CORROBORATES` — 같은 주장을 독립적으로 뒷받침한다
  - `COMPLEMENTS` — 부족한 부분을 서로 채운다
  - `EXTENDS` — 대상의 아이디어를 확장·심화한다
  - `CONTRADICTS` — 대상과 모순되는 주장을 한다
  - `SUPERSEDES` — 대상을 대체한다 (폐기·대체 규율과 짝을 이룬다)
- 해석 규칙은 `superseded_by`와 동일하다: `[[대상|별명]]`은 `|` 앞, `[[대상#개요]]`는 `#` 앞의
  노트명을 대상으로 삼고, 대괄호 없는 값은 엣지가 되지 않는다. 한 줄에 하나의 엣지.
- TYPE은 대소문자를 구분하지 않는다(`extends` → `EXTENDS`). 다섯 가지 외의 타입은 신뢰 등급의
  미지 값과 마찬가지로 **버린다** — 파서가 이해하지 못하는 선언이 관계를 과장하지 않는다.
- 중복 엣지(같은 타입 + 같은 정규화 대상)는 한 번만 집계한다. `> superseded_by: [[X]]`가 있으면
  명시적 `edge: SUPERSEDES [[X]]`가 없을 때 한해 SUPERSEDES 엣지로도 집계된다(역방향은 아님 —
  `edge:`만 써도 `superseded_by` 필드는 생기지 않는다).
- **조회**: MCP `get_note_context`는 노트에 선언된 엣지를 `epistemic_edges`(없으면 필드 생략)로,
  나가는 링크가 엣지 대상과 일치하면 해당 링크에 `relation` 필드를 붙여 돌려준다.
  `explore_note_graph`도 각 엣지에 `relation`을 덧붙인다. 둘 다 기존 응답에 필드가 추가될 뿐,
  기존 소비자에게는 영향이 없다.
- lint가 엣지를 점검한다(SQL/경량 파싱, LLM 미사용): 엣지 총건수와 **깨진 엣지 대상**
  (대상 제목의 노트가 존재하지 않음) 목록.

## 3. 폴더 규칙

| 폴더 | 용도 |
| --- | --- |
| 00 Inbox | 새 캡처 기본 위치 |
| 01 Concepts | 개념/원칙/기준 문서 (Index 포함) |
| 02 Papers | 논문·아티클 원문 캡처 (raw) |
| 04 Projects | 프로젝트 진행·문답 노트 |
| 05 Resources | 재사용 자원/링크 모음 |
| 09 Archive | 완료·보관 |
| 99 Logs | lint 보고서 (데일리 건강검진 기록) |

- 캡처 기본 폴더는 00 Inbox. distill이 대상 폴더를 지정하지 않으면 전체에서 후보를 뽑는다.
- 위키링크 `[[노트 제목]]`은 제목 기준으로 자동 연결된다. 문서는 스스로를
  Index(`01 Concepts`의 Index 노트)에서 찾을 수 있게 연결돼야 한다.

## 4. 오퍼레이션

### ingest — 수집
- `POST /api/capture` `{title, url, content, folderId}`: URL 기반 서버 페치
  (r.jina.ai → arXiv는 HTML/ar5iv 폴백), 오디오 whisper 전사, PDF 처리.
- Inbox 백필 크론: 하루 1회, `00 Inbox`에 남은 URL-only 캡처를 최대 5건까지
  r.jina.ai로 전문 보강한다. 같은 URL 캡처가 이미 있으면 1개만 남기고 나머지는
  휴지통으로 보낸다 (D1 읽기만으로 중복 정리 후 필요한 건만 페치).
- `POST /api/distill` `{note_id?, limit?, folder_id?, dry_run?}`: raw → wiki 정제.
  매시간 크론이 일일 3건 이내로 자동 실행(뉴런 예산), 수동 호출은 무제한.

### query — 조회·합성
- `POST /api/query` `{question, limit?, save?, folder_id?}`: 위키를 검색하고
  (FTS/LIKE + AI 시맨틱 RRF 융합) 그 자료에만 근거해 한국어 답변을 합성한다.
- **인용 규칙**: 모든 주장에 `[[노트 제목]]` 위키링크가 붙는다. 답변에 없는 사실을
  지어내지 않는다 — 자료에 없으면 "없다"고 말한다.
- `save: true`면 답변을 `> status: answer` 노트로 저장한다.

### lint — 건강검진
- `POST /api/lint` `{dry_run?, save?, folder_id?}`: 미처리 raw 캡처, broken 본문,
  고아 노트(위키링크 없음), 미해결 위키링크, 신뢰 등급·오래된 검증(stale) 노트, 폐기·대체 체인
  (deprecated/깨진 superseded_by/순환·다단계 체인), 깨진 엣지 대상(`> edge:` 선언의 대상 노트 부재)
  을 SQL/경량 파싱으로 집계한다 (LLM 미사용).
- 매시간 크론이 일일 1회 보고서 노트(`> status: lint`)를 `99 Logs`에 생성한다.
  `save: true`로 저장할 때도 같으며, `folder_id`를 지정하면 그 폴더를 우선한다.
  `99 Logs` 폴더가 없으면 자동으로 만들고, 이미 있으면 재사용한다.
- 발견 시 조치: broken → 재캡처, 고아 → Index/관련 문서와 연결, 미처리 → distill.

## 5. 인덱스 및 로그

- **루트 인덱스 (~500토큰, Issue #32)**: MCP `get_wiki_index` 툴이 위키 전체를 요약한
  약 500토큰(2000자 상한)짜리 마크다운 인덱스를 돌려준다. 에이전트는 넓은 탐색 전에 이것부터
  읽고(Progressive Disclosure), 필요한 노트만 깊게 읽는다. 구성: 총 노트 수, 신뢰 등급 분포,
  폴더별 노트 수(빈 폴더는 별도 표기, `99 Logs`는 `N (lint)`로 압축), 링크 수 기준 허브 노트,
  최근 정리(distilled)·검증(verified) 노트. SQL 집계 + 선두 700자 헤드 파싱만으로 만들며
  **LLM 호출은 0회**다. 2000자를 넘으면 마지막 줄 경계에서 잘리고 `truncated: true`가 붙는다.
- **Index 노트**(01 Concepts): 착륙 페이지. 배포·티켓 갱신 시 `갱신일`·`## Tickets`
  등을 수동으로 갱신한다 (자동화 대신 사람 확인을 거친다).
- **뉴런 예산**: Workers AI 무료 10k Neurons/일. distill(1일 3건)·임베딩(캡처 시)
  은 캡이 있어 안전하다. query는 사용자 발화 시에만 실행된다.

## 6. 에이전트 작업 시 체크리스트

1. 기존 노트를 먼저 검색한다 — 중복 캡처 금지.
2. 캡처 후에는 distill로 `## Wiki` 섹션을 만든다.
3. 위키링크를 항상 사용한다 — 평문 제목 대신 `[[제목]]`.
4. lint 보고서가 나오면 고아/브로큰을 정리하고, 정리한 뒤에는 보고서를 닫는다.
5. 이 문서(schema)를 변경하면 코드(인코더)와 동기화 여부를 확인한다.