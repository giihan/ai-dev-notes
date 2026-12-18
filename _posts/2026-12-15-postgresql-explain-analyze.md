---
layout: post
title: "PostgreSQL 인덱스 설계와 EXPLAIN ANALYZE 실행 계획 읽는 법: 복합 인덱스·커버링 인덱스 실전 튜닝"
date: 2026-12-15 07:30:00 +0900
description: "PostgreSQL 인덱스 전략의 핵심인 복합 인덱스 설계 원리와 EXPLAIN ANALYZE를 통한 쿼리 튜닝 실전 가이드"
published: true
english_url: "https://giihans.blogspot.com/2026/12/postgresql-index-design-composite.html"
---
> **📌 3줄 요약**
> 1. 인덱스는 단순히 '빠르게 검색하는 도구'가 아니라, B-Tree 구조 내에서 정렬된 데이터를 효율적으로 탐색하기 위한 정교한 아키텍처 설계입니다.
> 2. `EXPLAIN ANALYZE`는 데이터베이스가 실제 실행한 경로와 비용을 수치로 보여주며, 이를 읽지 못하면 인덱스 튜닝은 '운에 맡기는 도박'이 됩니다.
> 3. 복합 인덱스(Composite Index)의 순서 결정과 커버링 인덱스를 통한 데이터 블록 접근 최소화가 대규모 트래픽 환경에서 성능을 결정짓는 핵심입니다.

데이터베이스 성능 이슈는 대부분 '느린 쿼리'에서 시작됩니다.
애플리케이션에서 쿼리가 지연될 때 가장 먼저 확인해야 할 것은 인덱스 유무가 아니라, 인덱스가 쿼리의 필터링 방식과 정렬 방향을 제대로 지원하고 있는가입니다.

많은 개발자가 인덱스를 무작정 생성하면 빨라질 것이라 기대합니다.
하지만 잘못 설계된 인덱스는 오히려 `INSERT`, `UPDATE` 성능을 저하시키고, 쿼리 플래너가 잘못된 실행 계획을 선택하게 만드는 '독'이 될 수 있습니다.

## 인덱스 성능 지표 매트릭스

| 유형 | 적용 상황 | 장점 | 단점 및 제약 |
| --- | --- | --- | --- |
| **B-Tree** | 범위 검색, 등가 비교 | 범용적, 정렬된 결과 반환 | 인덱스 크기 비대화 가능성 |
| **복합(Composite)** | 다중 컬럼 필터링 | 단일 인덱스로 다중 조건 처리 | 컬럼 순서에 따른 효율성 급변 |
| **커버링(Covering)** | 조회 컬럼이 인덱스에 포함 | 테이블 데이터 페이지 접근 생략 | 인덱스 용량 증가 |
| **부분(Partial)** | 특정 값 분포가 편향된 경우 | 인덱스 크기 획기적 축소 | 조건절과 일치할 때만 사용 가능 |

---

## PostgreSQL 실행 계획의 본질: EXPLAIN ANALYZE 읽기

`EXPLAIN`은 실행 계획을 보여주고, `EXPLAIN ANALYZE`는 실제로 쿼리를 실행하여 실제 소요 시간과 수행 횟수를 측정합니다.
튜닝의 첫걸음은 실행 계획의 노드 순서를 이해하는 것입니다.

가장 먼저 확인해야 할 지표는 `Cost`와 `Actual Time`입니다.
`Cost`는 쿼리 플래너가 예상하는 비용이며, `Actual Time`은 실제 쿼리가 수행된 시간입니다.

> **💡 핵심 포인트:** 실행 계획의 핵심 노드**
> *   **Seq Scan:** 테이블 전체를 읽습니다. 데이터가 적을 땐 빠르지만, 대규모 데이터셋에서는 성능 저하의 주범입니다.
> *   **Index Scan:** 인덱스를 먼저 읽고, 실제 테이블 행을 가져오기 위해 데이터 페이지(Heap)에 접근합니다.
> *   **Index Only Scan:** 테이블 데이터 페이지에 접근하지 않고 인덱스 내부 데이터만으로 결과를 반환합니다. 가장 이상적인 형태입니다.

## 복합 인덱스(Composite Index) 설계의 원칙

복합 인덱스에서 가장 중요한 것은 '컬럼의 순서'입니다.
PostgreSQL의 B-Tree 인덱스는 왼쪽에서 오른쪽으로 정렬된 상태를 유지합니다.

첫 번째 컬럼이 인덱스 조건에 없으면, 인덱스를 타지 못할 가능성이 매우 높습니다.
예를 들어 `(A, B)` 순서로 인덱스를 생성했다면, `WHERE A = 1 AND B = 2`는 인덱스를 타지만, `WHERE B = 2`는 인덱스를 활용하지 못하는 경우가 많습니다.

### 실전: 복합 인덱스 설계 코드 예시

```sql
-- 사용자 테이블에서 이름과 생성일로 필터링하는 쿼리가 잦을 경우
CREATE INDEX idx_users_name_created_at ON users (name, created_at);

-- 쿼리 실행 계획 확인
EXPLAIN ANALYZE 
SELECT * FROM users 
WHERE name = 'Alice' AND created_at > '2026-01-01';
```

위 쿼리에서 `name`은 등가 비교(`=`)를 사용하고, `created_at`은 범위 비교(`>`)를 사용합니다.
이 경우 `(name, created_at)` 순서가 최적입니다.
만약 `name` 대신 `created_at`을 앞에 두면, `name` 조건에 의한 필터링 효율이 급격히 떨어집니다.

---

## 커버링 인덱스를 통한 성능 최적화

커버링 인덱스는 쿼리에서 필요한 모든 컬럼을 인덱스에 포함시키는 방식입니다.
`SELECT` 절의 컬럼이 인덱스에 모두 포함되어 있으면, 데이터 페이지(Heap)를 읽지 않는 `Index Only Scan`이 발생합니다.

이는 I/O를 획기적으로 줄여주는 가장 강력한 튜닝 기법입니다.
특히 대규모 테이블에서 특정 컬럼만을 빈번하게 조회할 때 효과적입니다.

### 커버링 인덱스 적용 코드

```sql
-- 기존 인덱스
CREATE INDEX idx_orders_user_id ON orders(user_id);

-- 커버링 인덱스로 변경 (조회 쿼리: SELECT amount FROM orders WHERE user_id = 10)
CREATE INDEX idx_orders_user_id_amount ON orders(user_id, amount);

-- 결과: Index Only Scan 발생 (I/O 비용 대폭 감소)
```

---

## 흔한 실수와 안티패턴

1. **불필요한 인덱스 과다 생성:** 모든 컬럼에 인덱스를 걸면 `INSERT` 속도가 처참하게 느려집니다. 인덱스는 읽기 성능과 쓰기 성능 사이의 트레이드오프입니다.
2. **함수 사용:** `WHERE UPPER(email) = 'TEST@EMAIL.COM'` 처럼 컬럼에 함수를 씌우면 일반 인덱스는 타지 않습니다. 이 경우 함수 기반 인덱스(`CREATE INDEX ... ON users (UPPER(email))`)를 고려해야 합니다.
3. **데이터 타입 불일치:** 인덱스 컬럼은 `VARCHAR`인데 비교값은 `INTEGER`를 넣으면 타입 캐스팅이 발생하며 인덱스를 타지 않을 수 있습니다.
4. **OR 조건의 남용:** `WHERE A = 1 OR B = 2`는 인덱스를 활용하기 어렵습니다. `UNION`이나 `UNION ALL`로 쿼리를 쪼개는 것이 나을 때가 많습니다.

## FAQ: 실전 튜닝 고민 해결

**Q1. 인덱스를 얼마나 만들어야 하나요?**
A: 정해진 개수는 없습니다. 다만, 쓰기 작업이 빈번한 테이블이라면 인덱스를 3~5개 이내로 유지하는 것을 권장합니다.

**Q2. 인덱스가 있는데도 Seq Scan이 발생합니다.**
A: 데이터 분포가 고르지 않거나, 통계 정보가 최신화되지 않았을 가능성이 큽니다. `ANALYZE` 명령어를 수행해 통계 정보를 갱신해 보세요.

**Q3. 복합 인덱스에서 순서 기준은 무엇인가요?**
A: 가장 카디널리티(데이터의 고유값 개수)가 높은 컬럼을 앞에 두는 것이 일반적이지만, 등가 비교(`=`)를 사용하는 컬럼을 가장 앞에 두는 것이 우선입니다.

**Q4. Index Only Scan이 안 일어납니다.**
A: 테이블의 `Visibility Map`이 최신 상태가 아니면 데이터 페이지 접근이 발생합니다. `VACUUM`을 수행하여 가시성 맵을 정리해야 합니다.

**Q5. 부분 인덱스(Partial Index)는 언제 쓰나요?**
A: `active = true`인 데이터만 조회하는 경우가 90%라면, `CREATE INDEX ... WHERE active = true`를 사용하여 인덱스 크기를 작게 유지할 수 있습니다.

---

## 튜닝 체크리스트

- [ ] `EXPLAIN ANALYZE` 결과에서 `Seq Scan`이 발생하는 핵심 쿼리를 찾았는가?
- [ ] 쿼리의 `WHERE` 절 조건 순서와 인덱스 컬럼 순서가 일치하는가?
- [ ] `SELECT` 절에 포함된 컬럼이 인덱스에 포함되어 `Index Only Scan`이 발생하는가?
- [ ] 인덱스 컬럼에 함수나 타입 변환이 적용되어 있지는 않은가?
- [ ] 최근 `ANALYZE`를 실행하여 쿼리 플래너에게 최신 통계 정보를 제공했는가?

### 📚 함께 읽으면 좋은 추천 개발서
① **《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** — 알렉스 쉬

**참고 출처:**
1. [PostgreSQL 공식 문서: Indexes](https://www.postgresql.org/docs/current/indexes.html)
2. [PostgreSQL EXPLAIN 문서](https://www.postgresql.org/docs/current/using-explain.html)
3. [Use The Index, Luke! (SQL 인덱스 표준 가이드)](https://use-the-index-luke.com/)
