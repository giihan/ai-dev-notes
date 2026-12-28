---
layout: post
title: "PostgreSQL 복합 인덱스 컬럼 순서와 EXPLAIN ANALYZE 읽기"
date: 2026-12-28 07:30:00 +0900
description: "복합 인덱스 컬럼 순서 결정 공식(ESR), HOT Update 쓰기 증폭 트레이드오프, EXPLAIN (ANALYZE, BUFFERS)와 JOIN 실행 계획 정밀 판독법"
image: "/assets/images/2026-12-28-postgresql-explain-analyze.jpg"
tags: ["PostgreSQL", "Database", "Index", "SQL", "Performance"]
published: true
english_url: "https://giihans.blogspot.com/2026/12/postgresql-multi-column-index-ordering.html"
---
* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.

> **📌 3줄 요약**
> 1. 복합 인덱스 컬럼 순서는 단순 카디널리티(중복도)가 아니라 **등호(`=`) ➔ 정렬(`ORDER BY`) ➔ 범위(`>`, `<`, `BETWEEN`)** 원칙으로 설계해야 정렬 비용과 필터 스캔을 동시에 제거합니다.
> 2. `EXPLAIN ANALYZE`만 보면 캐시 착시에 빠지기 쉬우므로 반드시 **`BUFFERS` 옵션과 `Rows Removed by Filter`, `Heap Fetches`**를 함께 읽어 실제 디스크·메모리 I/O를 검증해야 합니다.
> 3. 인덱스를 무심코 하나 더 추가하면 **HOT(Heap-Only Tuple) Update가 깨져 트랜잭션 지연과 쓰기 증폭**이 커지므로, `pg_stat_user_indexes`로 미사용·중복 인덱스를 정기적으로 정리해야 합니다.

<img src="{{ '/assets/images/2026-12-28-postgresql-explain-analyze-github-pages-5-cover.jpg' | relative_url }}" alt="PostgreSQL 인덱스 설계 실전: 복합 인덱스 컬럼 순서와 EXPLAIN ANALYZE 읽기 대표 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

API 응답 속도가 갑자기 느려졌을 때 개발자가 가장 먼저 떠올리는 처방은 "조회 조건에 인덱스 하나 더 걸기"입니다.
하지만 AI 에이전트 작업 로그, 콘텐츠 자동화 큐, 멀티테넌트 백엔드처럼 쓰기와 조회가 동시에 몰리는 데이터베이스에서는 인덱스 순서가 어긋난 순간 쿼리는 여전히 느리고, 트랜잭션 쓰기 지연만 커집니다.

실제로 2026년 9월 GeekNews에서 화제가 된 "인덱스 하나 더의 참을 수 없는 가벼움" 논의처럼, 실행 계획 검증 없이 늘어난 인덱스는 데이터베이스의 조용한 병목이 됩니다.
이 글에서는 **복합 인덱스 컬럼 순서를 결정하는 구조적 원리**, **`JOIN`·`ORDER BY`·트랜잭션 환경에서의 트레이드오프**, 그리고 **`EXPLAIN (ANALYZE, BUFFERS)`를 오독 없이 판독하는 실전 기준**을 단계별로 정리합니다.

---

## 한눈에 보는 복합 인덱스 컬럼 순서 결정 매트릭스

복합 인덱스(Multi-column B-Tree Index)는 선언한 컬럼 순서대로 사전식(Lexicographical) 정렬 트리를 만듭니다.
따라서 쿼리에 등장하는 조건의 종류(`=`, `IN`, 범위, `ORDER BY`, `GROUP BY`, `JOIN`)에 따라 최적의 선두 컬럼이 명확하게 갈립니다.

| 쿼리 조건 패턴 | 권장 컬럼 순서 | 핵심 작동 원리 | 주의할 트레이드오프 |
| --- | --- | --- | --- |
| **등호(`=`) + 범위(`>`, `<`)** | `(등호 컬럼, 범위 컬럼)` | 등호로 리프 노드 구간을 좁힌 뒤 범위 스캔 | 반대로 두면 범위 전체를 읽고 등호를 후필터링 |
| **등호(`=`) + `ORDER BY`** | `(등호 컬럼, 정렬 컬럼 DESC/ASC)` | 인덱스 정렬 순서 그대로 읽어 `Sort` 노드 제거 | 정렬 방향이 복합적으로 섞이면 방향 일치 필요 |
| **등호(`=`) + 범위 + `ORDER BY`** | `(등호, 정렬, 범위)` 또는 `(등호, 범위, 정렬)` | `LIMIT` 크기와 필터링 비율에 따라 선택 | `LIMIT`가 작으면 정렬 우선, 범위가 극도로 좁으면 범위 우선 |
| **다중 등호(`=`) 조건** | `(조회 빈도 높은 선두 등호, 나머지 등호)` | 여러 쿼리가 접두사(Leftmost Prefix)를 공유 | 단일 쿼리 기준 카디널리티 차이는 생각보다 작음 |
| **`JOIN` 키 + 필터 조건** | 조인 테이블에 `(조인 키, 필터/정렬 컬럼)` | `Nested Loop` 내부 조회 시 즉시 인덱스 탐색 | 대용량 조인에서는 `Hash Join`이 더 유리할 수 있음 |
| **소수 상태값 필터 (`status = 'PENDING'`)** | **부분 인덱스(`WHERE status = 'PENDING'`)** | 전체 행 대신 처리 대상 행만 트리에 저장 | 조건절이 인덱스 `WHERE`와 정확히 일치해야 사용 |

> **💡 핵심 포인트**
> "카디널리티(고유값 개수)가 높은 컬럼을 무조건 앞에 둔다"는 속설은 **모든 조건이 등호(`=`)이고 단일 쿼리만 고려할 때의 반쪽짜리 공식**입니다. 실전에서는 쿼리 재사용성(Leftmost Prefix)과 **등호 ➔ 정렬 ➔ 범위(ESR)** 규칙이 훨씬 큰 성능 차이를 만듭니다.

---

## 왜 복합 인덱스 순서와 '인덱스 하나 더'가 시스템을 가르는가

### B-Tree의 좌측 접두사(Leftmost Prefix)와 정렬 원리

PostgreSQL의 기본 인덱스인 B-Tree는 첫 번째 컬럼 값으로 전체 리프 노드를 정렬하고, 첫 번째 값이 같은 행들 안에서만 두 번째 컬럼을 정렬합니다.
책의 목차에서 `대단원(1차 정렬) ➔ 소단원(2차 정렬)`으로 정리된 구조와 같습니다.

만약 `(created_at, workspace_id)` 순서로 복합 인덱스를 만들었는데 `WHERE workspace_id = 42 AND created_at >= '2026-12-01'` 쿼리를 실행하면 어떻게 될까요?
엔진은 먼저 `created_at >= '2026-12-01'` 구간에 해당하는 **모든 워크스페이스의 인덱스 엔트리**를 훑은 뒤, 그중 `workspace_id = 42`가 아닌 항목을 일일이 버려야 합니다.

반대로 `(workspace_id, created_at)`으로 순서를 잡으면 `workspace_id = 42`가 모여 있는 좁은 리프 구간으로 바로 진입합니다.
그 안에서 이미 `created_at` 순으로 정렬되어 있으므로 필요한 시간 범위만 연속으로 읽고 즉시 멈출 수 있습니다.

### 트랜잭션과 HOT Update: 인덱스 추가의 숨은 비용

읽기 성능을 높이려고 컬럼 조합마다 인덱스를 늘리면, 데이터베이스는 **쓰기 증폭(Write Amplification)**이라는 대가를 치릅니다.
PostgreSQL은 MVCC(Multi-Version Concurrency Control) 아키텍처 특성상 `UPDATE`가 발생할 때 기존 튜플을 덮어쓰지 않고 새 버전의 튜플을 힙 페이지(기본 8KB)에 기록합니다.

이때 수정된 컬럼이 **어떤 인덱스에도 포함되어 있지 않고 같은 페이지에 여유 공간이 있다면**, PostgreSQL은 **HOT(Heap-Only Tuple) Update**를 수행합니다.
HOT Update가 작동하면 테이블 힙 안에서만 포인터를 연결하고 기존 인덱스는 전혀 건드리지 않으므로, 트랜잭션 속도가 빠르고 `VACUUM` 부담도 크게 줄어듭니다.

하지만 누군가 "조회 편의를 위해" 자주 갱신되는 `updated_at`이나 `retry_count` 컬럼을 복합 인덱스에 끼워 넣는 순간, 해당 컬럼이 바뀔 때마다 HOT Update가 불가능해집니다.
결과적으로 단 한 건의 `UPDATE` 트랜잭션이 테이블에 걸린 **모든 인덱스 엔트리를 새로 기록**해야 하며, WAL(Write-Ahead Log) 생성량과 체크포인트 I/O가 함께 증가합니다.

### 2026년 PostgreSQL 생태계에서 복합 인덱스가 더 중요해진 이유

PostgreSQL은 단순한 전통 RDBMS를 넘어 AI·실시간 서비스의 핵심 저장소로 빠르게 확장되고 있습니다.
2026년 1월 OpenAI는 8억 명의 ChatGPT 사용자를 지원하기 위한 PostgreSQL 확장 아키텍처를 공개했고, 2026년 11월에는 Databricks가 Lakebase와 Neon 환경에서 PostgreSQL 19 지원을 발표했습니다.

여기에 AWS Aurora PostgreSQL의 `pgvector 0.8.0` 벡터 검색 최적화(2026년 4월·9월), ParadeDB의 Top-K 쿼리 최대 100배 개선(2026년 3월), Firebase 스타일의 실시간 구독을 더하는 Kyber(2026년 12월)까지 더해졌습니다.
워크로드가 AI 벡터 검색과 실시간 API로 고도화될수록, 정형 메타데이터(`tenant_id`, `status`, `created_at`)를 빠르게 좁혀주는 **B-Tree 복합 인덱스 설계와 실행 계획 판독 능력**은 오히려 전체 지연시간을 결정하는 기초 체력이 됩니다.

---

## 시행착오(Trial & Error): 실패한 1차 가설과 SQL 재현 검증

콘텐츠 자동화 파이프라인이나 MCP 툴 실행 이력을 저장하는 `automation_jobs` 테이블을 가정해 보겠습니다.
실무에서 가장 흔히 호출되는 API 쿼리는 **"특정 워크스페이스의 대기 중(`PENDING`) 또는 실패(`FAILED`) 작업을 최신 생성순으로 20건 조회"**하는 패턴입니다.

### 실패했던 1차 가설: 고유값이 많은 `created_at`을 선두에 배치

처음 설계할 때 흔히 저지르는 실수는 카디널리티만 보고 판단하는 것입니다.
`status`는 값이 4개뿐이고 `workspace_id`도 수백 개에 불과한 반면, `created_at`은 거의 모든 행이 고유하므로 `(created_at DESC, workspace_id, status)`가 가장 효율적일 것이라는 1차 가설을 세우기 쉽습니다.

하지만 아래 재현 스크립트를 로컬 PostgreSQL에 직접 실행해 비교해 보면, 왜 이 가설이 깨지는지 실행 계획의 버퍼 수치로 즉시 드러납니다.

```sql
-- 1. 재현용 테이블 및 50만 건 테스트 데이터 생성
CREATE TABLE automation_jobs (
  job_id        BIGSERIAL PRIMARY KEY,
  workspace_id  INT NOT NULL,
  status        TEXT NOT NULL,
  agent_name    TEXT NOT NULL,
  payload_bytes INT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL
);

INSERT INTO automation_jobs (workspace_id, status, agent_name, payload_bytes, created_at)
SELECT
  (random() * 199 + 1)::INT,
  (ARRAY['DONE', 'DONE', 'DONE', 'RUNNING', 'FAILED', 'PENDING'])[floor(random() * 6 + 1)::INT],
  (ARRAY['writer', 'reviewer', 'publisher', 'mcp-sync'])[floor(random() * 4 + 1)::INT],
  (random() * 8192)::INT,
  NOW() - (random() * INTERVAL '90 days')
FROM generate_series(1, 500000);

ANALYZE automation_jobs;

-- 2. [실패한 1차 가설] 카디널리티가 높은 created_at 선두 인덱스
CREATE INDEX idx_jobs_bad
  ON automation_jobs (created_at DESC, workspace_id, status);

-- 3. [교정된 ESR 설계] 등호(workspace_id, status) -> 정렬(created_at DESC)
CREATE INDEX idx_jobs_esr
  ON automation_jobs (workspace_id, status, created_at DESC);
```

이제 동일한 API 목록 조회 쿼리를 `EXPLAIN (ANALYZE, BUFFERS)`로 검증합니다.
반드시 `ANALYZE`와 함께 `BUFFERS`를 켜야 실제 메모리 히트(`shared hit`)와 디스크 읽기(`shared read`) 페이지 수를 확인할 수 있습니다.

```sql
-- API 목록 조회 쿼리 실행 계획 검증
EXPLAIN (ANALYZE, BUFFERS)
SELECT job_id, agent_name, created_at
FROM automation_jobs
WHERE workspace_id = 42
  AND status = 'FAILED'
  AND created_at >= NOW() - INTERVAL '30 days'
ORDER BY created_at DESC
LIMIT 20;
```

### 왜 1차 가설은 무너지고 ESR 인덱스는 빨라지는가

`idx_jobs_bad`만 존재하는 상태에서는 두 가지 비효율이 동시에 발생합니다.
플래너가 `created_at` 범위(최근 30일, 약 16만 건 이상)를 스캔하면서 `workspace_id = 42`와 `status = 'FAILED'`에 해당하지 않는 수많은 행을 인덱스 내부 또는 힙에서 걸러내야 합니다.

반면 `idx_jobs_esr (workspace_id, status, created_at DESC)`를 사용하면 실행 계획은 완전히 달라집니다.
플래너는 `(42, 'FAILED')` 지점으로 정확히 점프한 뒤, 이미 `created_at DESC`로 정렬된 리프 노드에서 **위에서부터 딱 20건만 읽고 `Limit` 노드에서 탐색을 종료**합니다.

> **💡 핵심 포인트**
> 쿼리에 `ORDER BY ... LIMIT N`이 붙어 있다면, 실행 계획에 **`Sort` 노드가 사라졌는지**가 1차 판정 기준입니다. 등호 조건 뒤에 정렬 컬럼을 이어 붙인 복합 인덱스는 정렬 연산 자체를 제거해 메모리(`work_mem`) 압박과 지연시간을 동시에 줄입니다.

---

## EXPLAIN (ANALYZE, BUFFERS) 핵심 지표 해독표

실행 계획 출력에서 총 실행 시간(`Execution Time`) 숫자 하나만 보고 끝내면 장애를 놓칩니다.
같은 쿼리라도 OS 페이지 캐시나 PostgreSQL `shared_buffers`에 데이터가 올라와 있으면 일시적으로 빠르게 보일 수 있기 때문입니다.

| 실행 계획 항목 | 의미하는 바 | 주의해야 할 위험 신호 | 우선 점검 액션 |
| --- | --- | --- | --- |
| **`Index Cond` vs `Filter`** | 인덱스 트리로 바로 좁힌 조건 vs 꺼낸 뒤 버린 조건 | `Filter`와 `Rows Removed by Filter`가 수천~수만 이상 | 복합 인덱스 컬럼 순서에 `Filter` 컬럼 편입 |
| **Buffers: shared hit / read** | 메모리 캐시 히트 / 디스크 읽기(8KB 페이지 단위) | `LIMIT 20` 쿼리인데 `hit + read`가 수천 페이지 초과 | 불필요한 힙 접근 여부·선두 컬럼 선택도 점검 |
| **`actual rows` vs `rows` (예상)** | 실제 반환 행 수 vs 옵티마이저 추정 행 수 | 10배 이상 큰 괴리가 반복 발생 | `ANALYZE`, `CREATE STATISTICS`(다변량 통계) 적용 |
| **Heap Fetches** | Index Only Scan 중 테이블 힙을 다시 확인한 횟수 | `Index Only Scan`인데 `Heap Fetches`가 매우 높음 | `VACUUM` 주기 조정(Visibility Map 갱신 부족) |
| **Sort Method** | 정렬 처리 방식(`top-N heapsort`, `quicksort`, `external merge Disk`) | `external merge Disk` 출력(디스크 임시 파일 사용) | 복합 인덱스 정렬 반영 또는 `work_mem` 검토 |
| **Loops** | 해당 노드가 반복 실행된 횟수 | `Nested Loop` 하위 노드의 `Loops`가 수만 회 이상 | 실제 비용은 `actual time × loops`이므로 조인 전략 점검 |

---

## JOIN 실행 계획과 복합 인덱스의 트레이드오프

실제 서비스 API는 단일 테이블 조회보다 `workspaces`와 `automation_jobs`, 또는 `users`와 `orders`를 묶는 `JOIN` 쿼리가 훨씬 많습니다.
PostgreSQL 옵티마이저는 테이블 크기, 통계, 인덱스 유무에 따라 세 가지 조인 알고리즘 중 하나를 선택합니다.

| JOIN 전략 | 작동 방식 | 유리한 상황 | 필요한 인덱스 설계 및 한계 |
| --- | --- | --- | --- |
| **Nested Loop Join** | 외부(Outer) 행마다 내부(Inner) 테이블을 반복 조회 | 외부 결과 행 수가 적고(`LIMIT` 등) 내부에 정밀 인덱스가 있을 때 | 내부 테이블에 `(join_key, filter_col)` 복합 인덱스 필수. 외부 행이 많아지면 기하급수적 지연 |
| **Hash Join** | 작은 테이블을 메모리에 해시 테이블로 올린 뒤 큰 테이블을 한 번 훑으며 매칭 | 대량 배치·분석 쿼리, 등호(`=`) 조인 | 인덱스 없이도 빠르지만 `work_mem` 초과 시 `Batches > 1`로 디스크 스필(Spill) 발생 |
| **Merge Join** | 양쪽 입력을 조인 키로 정렬한 뒤 순차 병합 | 양쪽 데이터가 이미 인덱스로 정렬돼 있거나 대용량 범위 조인 | 정렬 비용이 크면 불리. 조인 키 기준 B-Tree 정렬이 맞으면 메모리 효율 우수 |

아래 예제는 멀티테넌트 API에서 `workspaces`와 `automation_jobs`를 `JOIN`하면서 정렬·페이지네이션을 수행할 때, `Nested Loop`가 불필요한 정렬 없이 끝나도록 만드는 패턴입니다.

```sql
-- JOIN + 필터 + ORDER BY 쿼리 최적화 예시
-- 1. 내부(Inner) 테이블에 조인 키 + 상태 + 정렬 컬럼 복합 인덱스 생성
CREATE INDEX idx_jobs_ws_status_created
  ON automation_jobs (workspace_id, status, created_at DESC);

-- 2. 활성 플랜 워크스페이스의 최근 실패 작업 조회
EXPLAIN (ANALYZE, BUFFERS)
SELECT w.name, j.job_id, j.agent_name, j.created_at
FROM workspaces w
JOIN automation_jobs j
  ON j.workspace_id = w.workspace_id
WHERE w.plan_tier = 'PRO'
  AND j.status = 'FAILED'
ORDER BY j.created_at DESC
LIMIT 30;
```

### 솔직한 단점: 복합 인덱스를 도입하지 말아야 할 상황

복합 인덱스는 만능이 아니며, 다음 네 가지 상황에서는 오히려 시스템 전체 처리량을 떨어뜨립니다.

- **쓰기 비율이 압도적인 로그·이벤트 적재 테이블:** 초당 수천 건의 `INSERT`가 몰리는 테이블에 3~4개짜리 복합 인덱스를 여러 개 걸면, 인덱스 페이지 분할(Page Split)과 WAL 폭증으로 쓰기 병목이 먼저 터집니다.
- **소규모 테이블(수백~수천 행 이하):** 테이블 전체가 몇 개의 8KB 페이지 안에 들어가는 크기라면, PostgreSQL 옵티마이저는 인덱스를 타는 랜덤 I/O보다 `Seq Scan`을 선택하는 편이 더 빠릅니다.
- **빈번하게 `UPDATE`되는 상태·카운터 컬럼 포함:** 앞서 설명한 HOT Update가 막혀 테이블 블로트(Bloat)와 Autovacuum 부하가 누적됩니다.
- **매우 긴 텍스트(`TEXT`, 대용량 `JSONB`) 컬럼의 직접 포함:** B-Tree 인덱스 엔트리 크기가 커지면 트리 깊이(Height)가 깊어지고, `shared_buffers` 메모리 효율이 급격히 떨어집니다.

---

## 상황별 실전 설계 가이드 4가지

### ① 콘텐츠 자동화·AI 에이전트 작업 큐 API (부분 인덱스 + `FOR UPDATE SKIP LOCKED`)

블로그 자동 발행 파이프라인이나 백그라운드 워커가 PostgreSQL을 작업 큐로 사용할 때는 전체 행 중 95% 이상이 이미 완료(`DONE`) 상태입니다.
이때 전체 테이블을 덮는 거대한 복합 인덱스 대신 **부분 인덱스(Partial Index)**를 쓰면 인덱스 크기를 수십 분의 일로 줄이고, `DONE`으로 바뀐 행은 인덱스에서 빠져 유지 비용도 최소화됩니다.

```sql
-- 대기 중인 작업만 담는 초경량 부분 복합 인덱스
CREATE INDEX idx_jobs_pending_queue
  ON automation_jobs (priority DESC, created_at ASC)
  WHERE status = 'PENDING';

-- 워커가 동시성 충돌 없이 다음 작업 1건을 가져가는 트랜잭션 쿼리
BEGIN;
SELECT job_id, agent_name
FROM automation_jobs
WHERE status = 'PENDING'
ORDER BY priority DESC, created_at ASC
FOR UPDATE SKIP LOCKED
LIMIT 1;
-- (작업 상태 갱신 후)
COMMIT;
```

부분 인덱스의 핵심 조건은 쿼리의 `WHERE` 절에 `status = 'PENDING'`이 **정확히 명시**되어야 플래너가 해당 인덱스를 선택한다는 점입니다.
워커 조회 쿼리와 인덱스 `WHERE` 조건을 코드 상수로 동기화해 두면 실수를 막을 수 있습니다.

### ② 멀티테넌트 SaaS 목록 API (`OFFSET` 제거와 Keyset 페이지네이션)

목록 조회 API에서 `ORDER BY created_at DESC LIMIT 20 OFFSET 10000`을 쓰면, 복합 인덱스가 있더라도 앞선 10,000건을 매번 읽고 버려야 합니다.
페이지 번호가 깊어질수록 `Buffers: shared hit`가 선형으로 증가하고 응답 시간이 무너집니다.

대신 마지막으로 본 커서 값 `(last_created_at, last_job_id)`을 넘기는 **Keyset(커서 기반) 페이지네이션**과 `(workspace_id, created_at DESC, job_id DESC)` 복합 인덱스를 결합합니다.
이렇게 하면 1페이지든 500페이지든 동일한 수의 리프 페이지(보통 3~5 페이지 이내)만 읽고 일정한 지연시간을 유지합니다.

### ③ MCP 툴 호출·LLM 로그 대시보드의 `GROUP BY` 및 커버링 인덱스(`INCLUDE`)

운영 대시보드에서 최근 7일간의 에이전트별 호출 횟수나 토큰 사용량을 집계할 때, 테이블 힙까지 계속 접근하면 랜덤 I/O 비용이 커집니다.
이때 검색 조건에 쓰이지 않는 집계 대상 컬럼을 키 뒤에 붙이는 대신 PostgreSQL의 **`INCLUDE` 절(커버링 인덱스)**로 분리할 수 있습니다.

```sql
-- 검색·그룹 키는 B-Tree 브랜치에, 집계 컬럼은 리프 노드에만 저장
CREATE INDEX idx_llm_logs_rollup
  ON llm_call_logs (workspace_id, created_at, agent_name)
  INCLUDE (prompt_tokens, completion_tokens);
```

`INCLUDE`에 들어간 컬럼은 내부 브랜치 노드를 차지하지 않아 인덱스 크기를 절약하면서도, 조건이 맞을 때 **Index Only Scan**을 유도해 힙 접근을 최소화합니다.
단, 테이블에 `UPDATE`/`DELETE`가 잦아 Visibility Map이 자주 깨진다면 Autovacuum 튜닝을 병행해야 `Heap Fetches`가 낮게 유지됩니다.

### ④ `pgvector` 하이브리드 검색·실시간 구독 환경의 메타데이터 필터링

RAG 시스템이나 AI 지식 베이스에서 AWS Aurora PostgreSQL의 `pgvector 0.8.0` 같은 벡터 인덱스를 운영할 때, 순수 벡터 유사도만 검색하는 경우는 드뭅니다.
대부분 "특정 사용자(`tenant_id`)가 접근 가능한 공개 문서(`visibility = 'PUBLIC'`) 중에서 가장 유사한 10건"처럼 구조화 메타데이터 필터와 Top-K 검색을 함께 수행합니다.

이 경우 메타데이터 필터링 선택도가 매우 높다면(예: 전체의 1% 미만만 해당), 벡터 인덱스 스캔만으로 후필터링(Post-filtering)할 때 목표 개수(`LIMIT K`)를 채우지 못하거나 과도한 그래프 탐색이 발생합니다.
메타데이터 테이블에 `(tenant_id, visibility)` 복합 인덱스를 명확히 설계하고, `EXPLAIN (ANALYZE, BUFFERS)`로 **사전 필터링(Pre-filtering)과 반복 스캔(Iterative Scan) 중 옵티마이저가 어떤 경로를 타는지** 반드시 확인해야 합니다.

---

## 현장에서 가장 많이 하는 실수와 안티패턴 4가지

### 1. 범위 조건(`created_at`, `price`)을 등호 조건 앞에 두는 실수

날짜 범위 조회가 모든 쿼리에 들어가니 습관적으로 `(created_at, tenant_id)` 순서로 인덱스를 거는 경우가 많습니다.
하지만 범위 조건이 선두에 서는 순간, 그 뒤에 오는 모든 컬럼은 **탐색 범위를 좁히는 용도(Access Predicate)가 아니라 걸러내는 용도(Filter Predicate)**로 전락합니다.

`EXPLAIN (ANALYZE, BUFFERS)`에서 `Index Cond: (created_at >= ...)` 아래에 `Filter: (tenant_id = ...)`가 보인다면 컬럼 순서가 뒤집힌 신호입니다.
등호 조건을 앞으로 빼고 범위 조건을 뒤로 보내는 것만으로 불필요한 페이지 읽기를 극적으로 줄일 수 있습니다.

### 2. `EXPLAIN ANALYZE`만 실행하고 `BUFFERS`와 통계 왜곡을 놓치는 실수

개발 환경이나 직전에 한 번 돌린 쿼리를 다시 실행하면 데이터가 메모리에 올라와 `Execution Time: 1.8ms`처럼 착시가 생깁니다.
이 수치만 믿고 배포했다가 운영 환경에서 캐시가 비어 있는 순간 수 초대 타임아웃으로 이어지는 장애가 빈번합니다.

항상 `EXPLAIN (ANALYZE, BUFFERS)`를 습관화하고, 실행 시간보다 **`Buffers: shared hit + shared read` 총 페이지 수**를 기준으로 튜닝 전후를 비교해야 합니다.
또한 다중 컬럼 간 강한 상관관계(예: `country = 'KR'`이면서 `currency = 'KRW'`) 때문에 옵티마이저가 예상 행 수를 턱없이 작게 잡는다면 `CREATE STATISTICS`로 확장 통계를 생성해야 합니다.

### 3. 중복·미사용 인덱스를 방치해 트랜잭션과 저장 공간을 갉아먹는 실수

이미 `(workspace_id, status, created_at)` 복합 인덱스가 있는데, 다른 개발자가 별도로 `(workspace_id)` 단일 인덱스나 `(workspace_id, status)` 인덱스를 추가해 두는 패턴입니다.
B-Tree의 좌측 접두사 원리상 `(workspace_id)`와 `(workspace_id, status)` 조회는 기존 3컬럼 복합 인덱스로 대부분 커버되므로, 앞선 두 인덱스는 쓰기 부하와 디스크만 낭비하는 중복 자산이 됩니다.

아래 진단 쿼리를 정기적으로 실행해 스캔 횟수가 0이거나 접두사가 완전히 겹치는 인덱스를 점검하고, 운영 삭제 시에는 락을 막기 위해 `DROP INDEX CONCURRENTLY`를 사용하세요.

```sql
-- 미사용 및 대용량 인덱스 점검 쿼리 (통계 초기화 시점 확인 필수)
SELECT
  schemaname,
  relname AS table_name,
  indexrelname AS index_name,
  idx_scan,
  pg_size_pretty(pg_relation_size(indexrelid)) AS index_size
FROM pg_stat_user_indexes
JOIN pg_index USING (indexrelid)
WHERE indisunique = FALSE
  AND idx_scan < 50
ORDER BY pg_relation_size(indexrelid) DESC
LIMIT 20;
```

> **💡 핵심 포인트**
> `pg_stat_user_indexes`의 `idx_scan`은 통계가 리셋된 이후 누적값이며, 월말 정산 배치처럼 드물게 실행되는 쿼리용 인덱스는 숫자가 낮을 수 있습니다. 삭제 전 최소 1~2개 배치 주기 동안 관찰하고, 복제본(Read Replica)의 사용 이력도 별도로 확인해야 안전합니다.

### 4. 인덱스 컬럼 가공과 암묵적 타입 변환으로 인덱스를 무력화하는 실수

`WHERE DATE(created_at) = '2026-12-28'`처럼 인덱스 컬럼을 함수로 감싸거나, `VARCHAR` 컬럼에 숫자 리터럴을 비교하면 PostgreSQL은 일반 B-Tree 인덱스를 사용하지 못합니다.
실행 계획에 `Index Scan` 대신 뜬금없는 `Seq Scan`이 나타난다면 쿼리 좌변의 함수 호출과 타입 캐스팅을 가장 먼저 의심해야 합니다.

날짜 필터는 반드시 `created_at >= '2026-12-28 00:00:00+09' AND created_at < '2026-12-29 00:00:00+09'` 형태의 반열린 구간(SARGable 쿼리)으로 작성해야 합니다.
불가피하게 소문자 변환(`LOWER(email)`) 같은 가공이 필요하다면 동일한 표현식으로 **표현식 인덱스(Expression Index)**를 명시적으로 생성해야 합니다.

---

## 자주 묻는 질문 (FAQ)

**Q1. 복합 인덱스에 컬럼을 최대 몇 개까지 넣는 것이 적당한가요?**

PostgreSQL 문법상 최대 32개 컬럼까지 가능하지만, 실무에서는 보통 **2~4개 이내**로 유지하는 것이 권장됩니다. 컬럼이 늘어날수록 인덱스 엔트리 크기가 커져 버퍼 캐시 효율이 떨어지고, 수정 시 HOT Update가 깨질 확률이 급격히 높아지기 때문입니다. 조회용으로만 추가로 꺼낼 컬럼이라면 키에 넣지 말고 `INCLUDE` 절을 검토하세요.

**Q2. `IN (...)` 조건은 복합 인덱스에서 등호(`=`)로 보나요, 범위 조건으로 보나요?**

PostgreSQL에서 `IN (a, b, c)`은 내부적으로 `= ANY (ARRAY[...])`로 변환되어 여러 번의 인덱스 탐색을 수행하는 방식으로 처리됩니다. 목록 원소가 2~5개 수준으로 적다면 등호에 가깝게 동작하지만, 뒤따르는 `ORDER BY` 정렬 제거에는 제약이 생길 수 있으므로 `EXPLAIN (ANALYZE, BUFFERS)`로 `Sort` 노드가 생기는지 반드시 확인해야 합니다.

**Q3. `ORDER BY a ASC, b DESC`처럼 정렬 방향이 섞여 있어도 복합 인덱스로 정렬을 없앨 수 있나요?**

네, 가능합니다. 인덱스 생성 시 `CREATE INDEX idx_name ON tbl (a ASC, b DESC);`처럼 쿼리의 정렬 방향 조합을 정확히 맞추면 됩니다. PostgreSQL B-Tree는 정방향과 완전 역방향(`a DESC, b ASC`) 스캔을 모두 지원하지만, 한쪽만 뒤집힌 조합(`a ASC, b ASC`)으로는 정렬을 생략할 수 없습니다.

**Q4. 운영 중인 프로덕션 테이블에 복합 인덱스를 추가할 때 서비스가 멈추지 않게 하려면 어떻게 해야 하나요?**

일반 `CREATE INDEX`는 테이블에 쓰기 락(`SHARE` 락)을 걸어 `INSERT`/`UPDATE`/`DELETE` 트랜잭션을 차단합니다. 무중단 환경에서는 반드시 **CREATE INDEX CONCURRENTLY**를 사용해야 하며, 생성 도중 실패해 `INVALID` 상태의 인덱스가 남지 않았는지 `pg_index.indisvalid`로 사후 검증해야 합니다.

**Q5. `Index Scan`보다 `Bitmap Index Scan`이 떴는데 나쁜 실행 계획인가요?**

아닙니다. 조회 결과 행 수가 수백~수천 건 이상으로 테이블의 상당 부분을 차지할 때, PostgreSQL은 랜덤 디스크 I/O를 줄이기 위해 `Bitmap Index Scan`으로 페이지 위치를 먼저 비트맵에 모은 뒤 `Bitmap Heap Scan`으로 물리적 순서대로 읽습니다. 오히려 중간 규모 범위 조회에서는 일반 `Index Scan`보다 훨씬 빠를 수 있으므로, `Buffers` 수와 `Lossy` 메모리 초과 여부(`work_mem` 부족)만 점검하면 됩니다.

**Q6. 단일 인덱스 2개를 걸어두면 PostgreSQL이 알아서 합쳐주니 복합 인덱스가 필요 없지 않나요?**

PostgreSQL은 `BitmapAnd` 연산으로 두 단일 인덱스를 조합할 수 있지만, 두 트리를 각각 탐색하고 비트맵을 교집합 처리하는 추가 CPU·메모리 비용이 듭니다. 특히 `ORDER BY ... LIMIT` 쿼리에서는 `BitmapAnd`만으로 정렬을 생략할 수 없으므로, 빈번한 핵심 API 쿼리에는 전용 복합 인덱스가 훨씬 유리합니다.

---

## 실전 배포 전 체크리스트

인덱스를 새로 추가하거나 슬로우 쿼리를 튜닝해 PR을 올리기 전, 아래 6가지를 점검하면 대부분의 프로덕션 장애를 예방할 수 있습니다.

- [ ] **ESR 순서 검증:** 복합 인덱스 선두에 등호(`=`), 그다음 정렬(`ORDER BY`), 마지막에 범위(`>`, `<`, `BETWEEN`) 컬럼이 배치되었는가?
- [ ] **버퍼 기준 측정:** `EXPLAIN (ANALYZE, BUFFERS)` 실행 결과에서 `shared hit + shared read` 총량과 `Rows Removed by Filter`가 의미 있게 줄었는가?
- [ ] **정렬·조인 검증:** `LIMIT` 목록 쿼리에서 불필요한 `Sort (external merge Disk)`나 과도한 `Nested Loop` 반복이 사라졌는가?
- [ ] **HOT Update 영향 점검:** 초당 수정 빈도가 높은 컬럼을 불필요하게 인덱스 키에 포함해 쓰기 증폭을 유발하지 않는가?
- [ ] **중복 인덱스 정리:** 새 복합 인덱스의 좌측 접두사와 겹치는 기존 단일·복합 인덱스를 함께 정리할 계획이 있는가?
- [ ] **무중단 DDL 적용:** 운영 배포 스크립트에 `CREATE INDEX CONCURRENTLY`와 `DROP INDEX CONCURRENTLY`가 적용되었는가?

복합 인덱스 설계는 "쿼리 하나를 10배 빠르게 만드는 요령"이 아니라 **읽기 지연시간과 쓰기 트랜잭션 처리량 사이의 균형을 설계하는 작업**입니다.
인덱스를 추가하고 싶은 유혹이 들 때마다 `EXPLAIN (ANALYZE, BUFFERS)`로 실제 페이지 읽기와 필터 제거율을 먼저 확인하는 습관만 들여도, 불필요한 인덱스 없이 예측 가능한 데이터베이스 성능을 유지할 수 있습니다.

---

## 참고 출처

- [PostgreSQL 공식 문서 — Multicolumn Indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)
- [PostgreSQL 공식 문서 — Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
- [PostgreSQL 공식 문서 — Heap-Only Tuples (HOT)](https://www.postgresql.org/docs/current/storage-hot.html)
- [PostgreSQL 공식 문서 — Index-Only Scans and Covering Indexes](https://www.postgresql.org/docs/current/indexes-index-only-scans.html)
- OpenAI — *8억 명의 ChatGPT 사용자를 지원하기 위한 PostgreSQL 확장* (2026-01-22)
- Amazon Web Services — *Amazon Aurora PostgreSQL에서 pgvector 0.8.0을 통한 벡터 검색 성능 및 관련성 향상* (2026-04-14) 및 *프로덕션 환경 운영 가이드* (2026-09-10)
- GeekNews — *인덱스 하나 더의 참을 수 없는 가벼움* (2026-09-29)
- Databricks — *Lakebase와 Neon에서 PostgreSQL 19 지원 발표* (2026-11-19)

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《데이터 중심 애플리케이션 설계》** — 마틴 클레프만 (Martin Kleppmann)

<img src="{{ '/assets/images/2026-12-28-postgresql-explain-analyze-github-pages-5-item-1.jpg' | relative_url }}" alt="데이터 중심 애플리케이션 설계 책 표지 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:340px;width:100%;height:auto;border-radius:12px;" />

▲ **《데이터 중심 애플리케이션 설계》** / 출처: yes24.com

복합 인덱스의 B-Tree 구조가 왜 쓰기 증폭을 만들고, MVCC 트랜잭션과 스냅샷 격리가 데이터베이스 엔진 내부에서 어떻게 맞물려 돌아가는지 근본 원리부터 이해하고 싶다면 **《데이터 중심 애플리케이션 설계》**가 가장 탄탄한 기준점이 됩니다.

단순히 SQL 문법이나 튜닝 팁을 외우는 단계를 넘어, 스토리지 엔진(B-Tree vs LSM-Tree), 페이지 분할, WAL, 복제와 트랜잭션 동시성 제어까지 한 흐름으로 연결해 설명합니다. PostgreSQL의 `EXPLAIN (ANALYZE, BUFFERS)` 수치를 볼 때 "왜 디스크 페이지 읽기와 HOT Update가 시스템 전체 처리량을 좌우하는지"를 아키텍처 관점에서 깊이 체득하고자 하는 백엔드·AI 엔지니어에게 **《데이터 중심 애플리케이션 설계》**를 권합니다.

👉 <a href="https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=ghpages&pageKey=%EB%8D%B0%EC%9D%B4%ED%84%B0+%EC%A4%91%EC%8B%AC+%EC%95%A0%ED%94%8C%EB%A6%AC%EC%BC%80%EC%9D%B4%EC%85%98+%EC%84%A4%EA%B3%84+%EC%B1%85" target="_blank" rel="sponsored nofollow noopener noreferrer"><strong>《데이터 중심 애플리케이션 설계》</strong> 쿠팡에서 책 정보 보기</a>

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
