---
layout: post
title: "Redis 캐시 스탬피드 분산 락·PER (Warriors vs Timberwolves)"
date: 2026-12-28 07:30:00 +0900
description: "인기 핫키 트래픽이 몰릴 때 DB 장애를 막는 Redis 분산 락과 확률적 조기 만료(PER)의 구조적 비교, 부하 계산 모델, 실전 실행 코드 가이드"
image: "/assets/images/2026-12-28-redis-per-warriors-vs-timberwolves.jpg"
tags: ["Redis", "Cache", "DistributedLock", "PER", "Backend", "Architecture"]
published: true
english_url: "https://giihans.blogspot.com/2026/12/redis-cache-stampede-prevention.html"
---
* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.

> **📌 3줄 요약**
> 1. 단일 인기 키가 만료되는 찰나에 수천 건의 동시 요청이 DB로 몰리는 캐시 스탬피드는 일반적인 TTL 지터만으로는 막을 수 없습니다.
> 2. **Redis 분산 락**은 중복 쿼리를 1건으로 통제하지만 대기 스레드와 지연 시간(p99)을 키우고, **확률적 조기 만료(PER)**는 락 대기 없이 만료 전 갱신을 유도합니다.
> 3. 트래픽 밀도와 데이터 정합성 요구에 따라 PER 단독, 분산 락 단독, 또는 Soft/Hard TTL 기반 하이브리드 패턴을 선택해야 실무 장애를 예방할 수 있습니다.

<img src="{{ '/assets/images/2026-12-28-redis-per-warriors-vs-timberwolves-github-pages-3-cover.jpg' | relative_url }}" alt="Redis 캐시 스탬피드 방지 패턴: 분산 락 vs 확률적 조기 만료(PER) 대표 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

캐시 히트율이 99.9%에 달하는 안정적인 서비스도 단 하나의 인기 키가 만료되는 순간 DB CPU 100% 장애로 무너질 수 있습니다.

예를 들어 **Warriors vs Timberwolves** 같은 빅매치 실시간 스코어보드나 검색 랭킹 API에서는 수만 명의 사용자가 완전히 동일한 Redis 캐시 키를 매초 조회합니다.

이 키의 TTL이 0이 되는 순간, 캐싱 계층은 보호막을 잃고 원본 데이터베이스(DB)로 똑같은 무거운 집계 쿼리가 한꺼번에 쏟아집니다.

기존에 널리 알려진 Cache-Aside 구조나 다수 키의 동시 만료를 흩어놓는 TTL 지터(Jitter) 전략은 개별 핫키(Hot Key) 집중 현상을 해결하지 못합니다.

이 글에서는 단일 핫키 스탬피드를 정면으로 방어하는 두 가지 핵심 아키텍처인 **Redis 분산 락(Distributed Lock)**과 **확률적 조기 만료(PER, Probabilistic Early Recomputation)**를 수식, 부하 계산 모델, 실행 가능한 코드로 해부합니다.

---

## 한눈에 보는 Redis 캐시 스탬피드 방지 전략 비교

실무에서 스탬피드(Cache Stampede, 또는 Dogpile Effect)를 다루는 전략은 크게 네 가지 층위로 나뉩니다.

도입 전 우리 서비스의 읽기 비중, 원본 DB 연산 시간, 그리고 미세한 구버전(Stale) 데이터 허용 여부를 먼저 대조해야 합니다.

| 비교 항목 | 단순 TTL 지터 (기준선) | Redis 분산 락 (`SET NX PX`) | 확률적 조기 만료 (PER / XFetch) | 하이브리드 (PER + Soft/Hard TTL + 락 폴백) |
| --- | --- | --- | --- | --- |
| **핵심 동작 원리** | 키마다 만료 시간에 난수 가산 | 1개 요청만 락 획득 후 DB 재계산 | 만료 임박 시 지수 분포 확률로 선제 갱신 | 평소 PER로 비동기 갱신, 콜드 미스만 락 제어 |
| **단일 핫키 만료 시 DB 유입** | 제어 불가 ($\lambda \times \Delta$ 건 폭증) | 이론상 1건 (락 타임아웃 시 증가) | 1~2건 (만료 전 백그라운드 분산) | 콜드 스타트 1건, 정상 구간 1건 내외 |
| **읽기 응답 지연 (p99)** | DB 과부하로 타임아웃 급증 | 락 대기(Sleep/Polling)로 지연 상승 | **매우 낮음** (기존 캐시 즉시 반환) | **매우 낮음** (콜드 스타트 구간만 예외) |
| **락 경합 및 데드락 위험** | 없음 | 있음 (GC 지연·네트워크 단절 주의) | **없음** (Lock-free 구조) | 최소화 (초기 미스 시에만 제한적 락 사용) |
| **추가 메모리/메타데이터** | 없음 | 락 전용 키 1개 (일시적) | 값 외에 `delta`, `logicalExpiry` 저장 | 값 외에 `delta`, `logicalExpiry` + 폴백 락 키 |
| **저트래픽 키 효율성** | 높음 | 높음 | 낮음 (만료 직전 요청 없으면 결국 미스) | 높음 (미스 발생 시 락 폴백이 방어) |
| **구현 및 운영 난이도** | 낮음 | 중간 (Lua 해제·타임아웃 튜닝 필요) | 중간 ($\beta$ 튜닝·비동기 워커 관리 필요) | 높음 (모니터링 지표 세분화 필수) |

> **💡 핵심 포인트**
> TTL 지터는 *서로 다른 키 10만 개*가 자정에 동시에 만료되는 현상을 분산하는 기술입니다. 반대로 *단 1개의 인기 키*에 초당 수천 건의 요청이 집중되는 스탬피드에는 분산 락이나 PER 같은 동시성 제어 전략이 반드시 필요합니다.

---

## 원리와 배경: Warriors vs Timberwolves 급 트래픽에서 캐시 장애가 터지는 구조

단일 인기 키가 왜 시스템 전체 장애로 번지는지 이해하려면 **요청 도착률($\lambda$)**과 **원본 재계산 시간($\Delta$)**의 곱을 살펴봐야 합니다.

평소 Redis 캐시가 살아 있을 때 응답 시간은 1~2ms에 불과합니다.

하지만 TTL이 만료되어 캐시 미스(Cache Miss)가 발생하는 순간, 애플리케이션 서버는 DB에서 데이터를 다시 읽어와 Redis에 `SET`할 때까지 $\Delta$초 동안 빈 캐시 상태를 노출합니다.

이 짧은 $\Delta$ 구간 동안 유입되는 모든 요청은 동시에 `Cache Miss` 판정을 받습니다.

그 결과 원본 DB로 직행하는 중복 쿼리 수 $N$은 다음 공식으로 근사할 수 있습니다.

$$N \approx \lambda \times \Delta$$

구체적인 수치 시나리오로 계산해 보겠습니다.

**Warriors vs Timberwolves** 경기 4쿼터 종료 1분 전, 실시간 박스스코어와 승률 예측을 반환하는 단일 캐시 키 `nba:warriors-vs-timberwolves:live`에 초당 2,000건($\lambda = 2,000\text{ RPS}$)의 요청이 몰린다고 가정합니다.

원본 DB에서 선수별 스탯을 조인하고 집계하는 데 평균 250ms($\Delta = 0.25\text{s}$)가 걸린다면, 키가 만료된 직후 단 0.25초 만에 일어나는 일은 명확합니다.

$$2,000\text{ RPS} \times 0.25\text{s} = 500\text{건의 동일한 무거운 쿼리 동시 실행}$$

대부분의 프로덕션 DB 커넥션 풀은 인스턴스당 20~50개 수준으로 제한되어 있습니다.

500건의 쿼리가 동시에 밀려들면 커넥션 풀이 즉시 고갈되고, DB CPU 점유율이 치솟으면서 원래 250ms였던 $\Delta$가 2초, 5초로 늘어나는 **양의 피드백 루프(Positive Feedback Loop)**가 형성됩니다.

$\Delta$가 2초로 늘어나면 이제는 $2,000 \times 2 = 4,000$건의 요청이 대기열에 쌓이면서 API 서버의 스레드 풀까지 함께 멈추는 연쇄 장애로 이어집니다.

- **1단계 (만료 순간):** 단일 인기 키 TTL 만료, 첫 번째 요청이 DB 쿼리 시작.
- **2단계 (중복 유입):** 쿼리 완료 전 $\Delta$ 구간 동안 수백 개의 후속 요청이 모두 캐시 미스 판정.
- **3단계 (연쇄 지연):** DB 커넥션 풀 포화로 $\Delta$가 급격히 증가하고, 모든 요청이 타임아웃에 진입.
- **4단계 (장애 전파):** 해당 핫키와 무관한 결제·로그인 같은 핵심 API까지 DB 커넥션을 얻지 못해 동반 장애 발생.

---

## 시행착오와 심층 비교: Redis 분산 락 vs 확률적 조기 만료(PER)

스탬피드 문제를 처음 마주한 엔지니어는 대부분 가장 직관적인 1차 가설을 세웁니다.

"캐시가 비었을 때 Redis에 락을 걸고, 락을 잡은 요청 1개만 DB를 조회하게 만들면 끝나지 않을까?"

이 1차 가설은 저트래픽 테스트 환경에서는 완벽하게 작동하지만, 초당 수천 건의 인기 요청이 쏟아지는 실제 부하 모델에서는 새로운 병목을 드러냅니다.

### 1차 가설의 한계: 분산 락이 만드는 대기 병목과 안전성 이슈

Redis 공식 문서에서 권장하는 단일 인스턴스 분산 락 패턴은 `SET resource_name my_random_value NX PX 30000` 명령으로 락을 점유하고, Lua 스크립트로 본인 토큰을 검증한 뒤 해제하는 방식입니다.

이 방식은 DB로 향하는 중복 쿼리를 막아주는 데는 탁월하지만, **락을 얻지 못한 나머지 499개의 요청을 어떻게 처리할 것인가**라는 난제를 남깁니다.

- **폴링 대기(Sleep & Retry)의 비용:** 실패한 요청들이 50ms마다 재시도하면, 250ms 동안 499개 요청이 Redis에 수천 번의 불필요한 `GET`과 `SET NX` 명령을 날립니다.
- **스레드·커넥션 고갈:** 요청을 블로킹 상태로 붙잡아 두면 WAS(Tomcat 등)의 워커 스레드나 Node.js 이벤트 루프 대기 큐가 순식간에 포화됩니다.
- **락 만료(Lock Expiry)와 펜싱 문제:** 분산 시스템 연구자 마틴 클레프만(Martin Kleppmann)이 지적했듯, 락을 잡은 클라이언트가 긴 GC Pause나 네트워크 지연으로 멈춰 있는 동안 락 TTL이 만료되면 두 번째 클라이언트가 락을 획득해 동시 쓰기(Race Condition)가 발생합니다.

> **💡 핵심 포인트**
> 캐시 재생성용 분산 락은 엄격한 금융 트랜잭션 잠금이 아니라 DB 부하를 줄이는 **효율성(Efficiency) 최적화 도구**입니다. 따라서 락 획득 실패 시 무한정 대기하기보다 짧은 백오프 제한과 구버전(Stale) 폴백을 반드시 설계해야 합니다.

### 대안의 등장: 확률적 조기 만료(PER, XFetch)의 수학적 원리

분산 락의 대기 비용과 경합을 근본적으로 없애기 위해 VLDB 2015 논문(*Optimal Probabilistic Cache Stampede Prevention*, Vattani 외)에서 제안된 알고리즘이 바로 **확률적 조기 만료(PER, 일명 XFetch)**입니다.

PER의 발상은 단순하면서도 강력합니다.

"키가 완전히 만료될 때까지 기다리지 말고, 만료 시점이 가까워질수록 확률적으로 **딱 한 명의 조기 도착 요청**이 미리 캐시를 갱신하게 만들자."

각 요청이 캐시를 읽을 때, 다음 부등식이 참이면 캐시가 아직 살아 있더라도 선제적 재계산을 트리거합니다.

$$\text{currentTime} - \Delta \cdot \beta \cdot \ln(\text{rand}(0, 1)) \ge \text{expiry}$$

수식의 각 변수가 수행하는 역할은 다음과 같습니다.

- **currentTime**: 현재 타임스탬프(초 또는 밀리초).
- **expiry**: 캐시 데이터의 논리적 만료 시각(물리적 Redis TTL보다 짧게 설정).
- **`delta` ($\Delta$)**: 직전에 DB에서 이 데이터를 계산하는 데 걸렸던 실제 소요 시간. 쿼리가 무거울수록($\Delta$가 클수록) 더 일찍 갱신을 시작합니다.
- **`beta` ($\beta$)**: 조기 갱신 민감도를 조절하는 튜닝 상수(기본값 `1.0`). 값을 높이면 더 일찍, 더 공격적으로 갱신합니다.
- **-ln(rand(0, 1))**: $(0, 1]$ 구간 균등 난수에 음의 자연로그를 취한 값입니다. 항상 0 이상의 양수이며 평균이 1인 지수 분포를 따릅니다.

만료까지 남은 시간(`expiry - currentTime`)이 아직 50초 남았다면, $-\ln(\text{rand})$가 극단적으로 큰 값이 나올 확률이 거의 0이므로 재계산이 일어나지 않습니다.

반면 남은 시간이 $\Delta$(예: 250ms) 근처로 좁혀지면 초당 수천 건 들어오는 요청 중 누군가 한 명이 부등식을 통과할 확률이 급격히 올라갑니다.

가장 중요한 점은 **그 한 명이 백그라운드나 비동기로 데이터를 갱신하는 동안에도 캐시는 여전히 살아 있으므로, 나머지 1,999명의 사용자는 1ms 만에 캐시 히트 응답을 받는다**는 사실입니다.

---

### 정량적 부하 모델 비교 (Before vs After 계산표)

실제 운영 환경의 차이를 가늠하기 위해 동일한 트래픽 조건을 가정한 이론적·수치적 부하 계산 모델을 비교해 보겠습니다.

**계산 가정:** 단일 핫키 도착률 $\lambda = 2,000\text{ RPS}$, 원본 DB 집계 시간 $\Delta = 250\text{ms}$, 논리적 TTL $= 60\text{s}$, DB 커넥션 풀 상한 $= 50$, 분산 락 재시도 간격 $= 50\text{ms}$.

| 측정 지표 (이론 계산 모델) | 무방비 Cache-Aside (Before) | Redis 분산 락 (50ms 폴링) | PER ($\beta = 1.0$, 비동기 갱신) | 하이브리드 (PER + Soft/Hard TTL + 락) |
| --- | --- | --- | --- | --- |
| **만료 1회당 DB 동시 쿼리** | ~500건 (풀 50 초과 → 폭주) | **1건** (락 정상 작동 시) | **1~2건** (만료 전 분산 처리) | **1건** (콜드 스타트 포함 제어) |
| **일반 사용자 읽기 지연 (p99)** | 타임아웃 (수 초 이상) | +150~250ms (락 대기 구간) | **변화 없음** (기존 캐시 반환) | **변화 없음** (콜드 미스 1회 제외) |
| **갱신 구간 Redis 추가 왕복** | 0회 | 약 1,500~2,500회 (폴링 트래픽) | 0~1회 (기존 `HGETALL`에 포함) | 최소 (정상 구간 폴링 0회) |
| **WAS 워커 스레드 점유 증가** | 극심 (연쇄 블로킹) | 높음 (대기 요청 수백 건 유지) | **없음** (즉시 응답 후 비동기 갱신) | **없음** (정상 구간 즉시 반환) |
| **콜드 스타트(초기 빈 캐시) 방어** | 불가 | **가능** (1건만 DB 진입) | **불가** (초기 값 부재 시 스탬피드) | **가능** (락 폴백으로 완벽 방어) |

### 솔직한 트레이드오프: 어떤 상황에서 도입하지 말아야 할까?

PER이 만능처럼 보이지만 명확한 구조적 약점이 존재합니다.

첫째, **콜드 스타트(Cold Start)를 막지 못합니다.** Redis가 방금 재시작되었거나 캐시가 완전히 비어 있는 상태에서는 읽어올 `delta`와 `expiry` 메타데이터 자체가 없으므로 첫 폭주 요청이 그대로 DB로 통과합니다.

둘째, **저빈도 키에서는 효과가 사라집니다.** 만료 직전 윈도우(약 $\Delta \sim 3\Delta$ 구간)에 요청이 한 건도 들어오지 않으면 조기 갱신 트리거가 발동하지 않아 결국 일반 캐시 미스가 발생합니다.

셋째, **강한 일관성(Strong Consistency)이 필요한 도메인에는 부적합합니다.** Soft TTL과 백그라운드 갱신을 결합한 PER 구조에서는 갱신이 진행 중인 250ms 동안 일부 사용자가 직전 스냅샷(Stale 데이터)을 볼 수 있습니다.

반대로 다음과 같은 환경이라면 분산 락이나 PER을 굳이 도입해 코드 복잡도를 높이지 않는 편이 낫습니다.

- **초당 요청 수(RPS)가 50 미만이고 DB 조회가 10ms 이내인 일반 CRUD API:** $\lambda \times \Delta < 1$이므로 스탬피드가 물리적으로 성립하지 않습니다.
- **실시간 결제 잔액·좌석 선점·재고 차감 로직:** 캐시 스탬피드 방지가 아니라 DB 트랜잭션 격리 수준이나 낙관적/비관적 락으로 풀어야 할 영역입니다.

---

## 복사해 바로 실행하는 핵심 구현 코드 3종

이론을 실제 백엔드 코드로 옮길 때는 **원자성(Atomicity)**과 **예외 안전성**이 핵심입니다.

TypeScript(`ioredis` 기반) 환경에서 바로 실행하고 검증할 수 있는 세 가지 실전 패턴을 단계별로 구현합니다.

### 코드 1. 안전한 Redis 분산 락 (소유권 검증 Lua 스크립트 + 백오프)

분산 락 구현에서 가장 흔한 버그는 단순히 `redis.del(lockKey)`를 호출해 다른 워커가 새로 잡은 락을 지워버리는 사고입니다.

Redis 공식 문서의 권장 패턴대로 고유 토큰(`randomUUID`)을 저장하고, 해제 시 Lua 스크립트로 토큰 일치 여부를 원자적으로 검증해야 합니다.

```typescript
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');

// 본인 소유 락만 원자적으로 해제하는 Lua 스크립트
const UNLOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

interface LockOptions {
  cacheTtlSec: number;
  lockTtlMs: number;
  maxRetries: number;
  baseBackoffMs: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function getWithDistributedLock<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: LockOptions = {
    cacheTtlSec: 60,
    lockTtlMs: 5000,
    maxRetries: 8,
    baseBackoffMs: 40,
  }
): Promise<T> {
  const lockKey = `lock:${key}`;

  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    // 1. 캐시 조회
    const cached = await redis.get(key);
    if (cached !== null) {
      return JSON.parse(cached) as T;
    }

    // 2. 락 획득 시도 (SET NX PX)
    const token = randomUUID();
    const acquired = await redis.set(lockKey, token, 'PX', opts.lockTtlMs, 'NX');

    if (acquired === 'OK') {
      try {
        // Double-checked locking: 대기 중 다른 워커가 채웠을 가능성 확인
        const rechecked = await redis.get(key);
        if (rechecked !== null) {
          return JSON.parse(rechecked) as T;
        }

        const freshData = await fetcher();
        await redis.set(key, JSON.stringify(freshData), 'EX', opts.cacheTtlSec);
        return freshData;
      } finally {
        await redis.eval(UNLOCK_LUA, 1, lockKey, token);
      }
    }

    // 3. 락 획득 실패 시 지터(Jitter)를 섞어 백오프 대기
    const jitter = Math.floor(Math.random() * opts.baseBackoffMs);
    await sleep(opts.baseBackoffMs + jitter);
  }

  // 최대 재시도 초과 시 타임아웃 대신 보호된 직접 조회 또는 서킷 브레이커 호출
  throw new Error(`Cache lock wait timeout for key: ${key}`);
}
```

> **💡 핵심 포인트**
> `finally` 블록에서 `EVAL`로 소유권 토큰을 확인해 해제하고, 재시도 대기 시간에 `Math.random()` 기반의 지터를 섞어야 대기하던 수백 개 요청이 정확히 같은 밀리초에 깨어나 Redis를 재타격하는 2차 스파이크를 막을 수 있습니다.

---

### 코드 2. 확률적 조기 만료(PER / XFetch) 구현 (Soft/Hard TTL 분리)

PER을 실무에 안전하게 적용하려면 Redis Hash 구조에 `value`, `deltaMs`, `logicalExpiry` 세 필드를 함께 저장해야 합니다.

이때 Redis의 **물리적 만료(Hard TTL)**는 논리적 만료(Soft TTL)보다 넉넉하게(예: 2배 또는 최소 `+30초`) 설정해 두어야, 조기 갱신이 진행되는 동안에도 다른 요청들이 안전하게 캐시 값을 읽어갈 수 있습니다.

```typescript
import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');

interface PerOptions {
  softTtlSec: number;   // 논리적 만료 시간 (예: 60초)
  hardTtlSec: number;   // Redis 물리적 만료 시간 (예: 180초)
  beta: number;         // 조기 갱신 민감도 (기본 1.0)
}

function shouldRecomputeEarly(
  nowMs: number,
  logicalExpiryMs: number,
  deltaMs: number,
  beta: number
): boolean {
  // Math.random()이 0이 되어 -Infinity가 나는 극단값 방지
  const rand = Math.max(Math.random(), Number.EPSILON);
  const earlyWindowMs = -deltaMs * beta * Math.log(rand);
  return nowMs + earlyWindowMs >= logicalExpiryMs;
}

export async function getWithPER<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: PerOptions = { softTtlSec: 60, hardTtlSec: 180, beta: 1.0 }
): Promise<T> {
  const nowMs = Date.now();
  const raw = await redis.hgetall(key);

  const hasCachedValue = raw && typeof raw.value === 'string';
  const deltaMs = hasCachedValue ? Number(raw.deltaMs) : 0;
  const logicalExpiryMs = hasCachedValue ? Number(raw.logicalExpiryMs) : 0;

  // 1. 정상 캐시 히트이며 조기 갱신 조건에 해당하지 않으면 즉시 반환
  if (
    hasCachedValue &&
    !shouldRecomputeEarly(nowMs, logicalExpiryMs, deltaMs, opts.beta)
  ) {
    return JSON.parse(raw.value) as T;
  }

  // 2. 기존 값이 살아 있는 상태에서 조기 갱신에 당첨된 경우:
  // 사용자에게는 기존 값을 즉시 반환하고 비동기 백그라운드로 갱신 (Non-blocking)
  if (hasCachedValue) {
    void refreshPerCache(key, fetcher, opts).catch((err) => {
      console.error(`[PER background refresh failed] key=${key}`, err);
    });
    return JSON.parse(raw.value) as T;
  }

  // 3. 캐시가 완전히 비어 있는 콜드 미스인 경우: 동기 갱신
  return refreshPerCache(key, fetcher, opts);
}

async function refreshPerCache<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: PerOptions
): Promise<T> {
  const startMs = Date.now();
  const freshData = await fetcher();
  const elapsedMs = Math.max(Date.now() - startMs, 1);
  const nextLogicalExpiryMs = Date.now() + opts.softTtlSec * 1000;

  const pipeline = redis.pipeline();
  pipeline.hset(key, {
    value: JSON.stringify(freshData),
    deltaMs: String(elapsedMs),
    logicalExpiryMs: String(nextLogicalExpiryMs),
  });
  pipeline.expire(key, opts.hardTtlSec);
  await pipeline.exec();

  return freshData;
}
```

위 코드에서 주목할 지점은 `Math.max(Math.random(), Number.EPSILON)` 방어 로직과 `redis.pipeline()`을 이용한 `HSET` + `EXPIRE` 일괄 처리입니다.

`HSET`과 `EXPIRE`를 분리해 호출하면 중간에 프로세스가 종료될 때 TTL 없는 영구 고아 키(Memory Leak)가 남을 위험이 커지므로, 파이프라인이나 Lua 스크립트로 묶는 것이 안전합니다.

---

### 코드 3. 프로덕션 하이브리드 패턴 (PER + Singleflight + 분산 락 폴백)

앞서 짚었듯 PER 단독 구현에는 두 가지 빈틈이 있습니다.

첫째는 **콜드 스타트 시 동시 미스**, 둘째는 **백그라운드 갱신 도중 극단적 트래픽으로 2~3개 요청이 연달아 PER 조건에 당첨되는 중복 갱신**입니다.

이를 완벽히 봉합하는 패턴이 바로 **프로세스 내 Singleflight(인플라이트 Promise 병합) + PER + 짧은 갱신 락(Refresh Guard)**을 결합한 하이브리드 설계입니다.

```typescript
const inFlightRequests = new Map<string, Promise<unknown>>();

export async function getWithHybridCache<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: PerOptions = { softTtlSec: 60, hardTtlSec: 180, beta: 1.0 }
): Promise<T> {
  const nowMs = Date.now();
  const raw = await redis.hgetall(key);
  const hasCachedValue = raw && typeof raw.value === 'string';

  if (hasCachedValue) {
    const deltaMs = Number(raw.deltaMs);
    const logicalExpiryMs = Number(raw.logicalExpiryMs);

    if (shouldRecomputeEarly(nowMs, logicalExpiryMs, deltaMs, opts.beta)) {
      // 클러스터 전체에서 1개 인스턴스만 백그라운드 갱신하도록 짧은 락 가드
      const refreshLockKey = `refresh_lock:${key}`;
      const lockTtlMs = Math.max(deltaMs * 3, 2000);
      const acquired = await redis.set(refreshLockKey, '1', 'PX', lockTtlMs, 'NX');

      if (acquired === 'OK') {
        void refreshPerCache(key, fetcher, opts)
          .catch((err) => console.error(`[Hybrid refresh error] ${key}`, err))
          .finally(() => redis.del(refreshLockKey));
      }
    }

    return JSON.parse(raw.value) as T;
  }

  // 콜드 미스 시: 동일 Node.js 프로세스 내 중복 요청을 Singleflight로 1차 병합
  const existing = inFlightRequests.get(key) as Promise<T> | undefined;
  if (existing) {
    return existing;
  }

  // 프로세스 간 경합은 코드 1의 분산 락으로 2차 방어
  const promise = getWithDistributedLock(
    `cold:${key}`,
    () => refreshPerCache(key, fetcher, opts)
  ).finally(() => {
    inFlightRequests.delete(key);
  });

  inFlightRequests.set(key, promise);
  return promise;
}
```

이 하이브리드 구조는 평상시에는 PER의 **무대기(Lock-free) 성능**을 그대로 누리면서, 서비스 배포 직후나 Redis 장애 복구 직후 발생하는 콜드 스타트 구간만 **Singleflight + 분산 락**으로 방어합니다.

---

## 상황별·유형별 실전 적용 가이드

모든 서비스에 하이브리드 패턴을 일괄 적용하는 것은 과잉 설계입니다.

아래 네 가지 대표적인 실무 시나리오에 맞춰 가장 비용 대비 효과가 높은 패턴을 선택하세요.

### 시나리오 1. 실시간 스포츠 중계·인기 피드 (초고빈도 핫키)

**Warriors vs Timberwolves** 경기 실시간 스코어, 이커머스 타임세일 메인 배너, 인기 검색어 순위처럼 소수의 키에 초당 수천~수만 건의 읽기 요청이 쏠리는 환경입니다.

- **권장 패턴:** **하이브리드 (PER + Soft/Hard TTL + 짧은 Refresh Guard)**.
- **핵심 설정:** `softTtlSec`를 10~30초, `hardTtlSec`를 120초 이상으로 두고 $\beta = 1.0 \sim 1.2$로 시작합니다. 갱신 실패 시에도 Hard TTL 동안 기존 스냅샷이 유지되므로 DB 장애가 사용자 화면 오류로 직결되지 않습니다.

### 시나리오 2. 정산·재고 요약 등 구버전 허용 불가 API

수백 밀리초라도 만료된 데이터를 보여주면 비즈니스 클레임이 발생하는 정합성 민감 API입니다.

- **권장 패턴:** **Redis 분산 락 (`SET NX PX` + Lua 해제) + 엄격한 만료 정책**.
- **핵심 설정:** Soft TTL 기반 Stale 반환을 금지하고, `lockTtlMs`를 DB 쿼리 p99 타임아웃의 2배 이상으로 설정합니다. 락 획득 실패 대기가 길어지면 DB를 보호하기 위해 503(Retry-After) 또는 명확한 에러 응답으로 빠르게 실패(Fail-Fast)시킵니다.

### 시나리오 3. 로컬 LLM·MCP 도구·콘텐츠 자동화 파이프라인 캐싱

개발자 블로그 자동화, 로컬 LLM 추론, 또는 MCP(Model Context Protocol) 외부 도구 호출 결과를 캐싱하는 워크플로우에서는 일반 DB와 전혀 다른 병목이 나타납니다.

원본 생성 시간 $\Delta$가 250ms가 아니라 **3초에서 15초 이상**으로 극도로 길고, 중복 실행 1회당 API 토큰 비용이나 GPU VRAM 점유가 치명적입니다.

- **권장 패턴:** **Singleflight + 분산 락 + Stale-While-Revalidate(백그라운드 워밍)**.
- **핵심 설정:** $\Delta$가 수 초 단위일 때 PER만 쓰면 $\beta$에 의해 TTL의 절반 시점에 너무 이른 재호출이 발생해 LLM 토큰 비용이 낭비될 수 있습니다. 차라리 분산 락으로 중복 LLM 호출을 1회로 엄격히 차단하고, 크론이나 이벤트 트리거로 인기 프롬프트 결과를 사전 워밍(Cache Warming)하는 편이 비용 효율적입니다.

### 시나리오 4. 수백만 개의 롱테일 키 (키당 요청 빈도 낮음)

사용자별 마이페이지 설정이나 개인화 프로필처럼 키 개수는 많지만 개별 키의 요청 간격이 수 분 이상인 구조입니다.

- **권장 패턴:** **단순 Cache-Aside + 프로세스 내 Singleflight**.
- **핵심 설정:** 개별 키에 스탬피드가 발생할 확률 자체가 낮으므로, PER 메타데이터를 Hash로 저장해 Redis 메모리를 2배 가까이 늘릴 필요가 없습니다. 같은 인스턴스로 들어오는 따닥(중복 클릭) 요청만 인메모리 `Map` 기반 Singleflight로 병합하면 충분합니다.

---

## 현장에서 가장 많이 하는 실수 & 안티패턴 4가지

설계 의도는 훌륭하지만 실제 프로덕션 코드 배포 과정에서 반복적으로 장애를 유발하는 네 가지 안티패턴입니다.

특히 최근 GeekNews에 소개된 **「Claude로 실제 코드를 배포하며 얻은 실전 노트」(2025-06-09)**에서도 짚듯, AI 코딩 에이전트로 인프라·동시성 코드를 빠르게 생성해 배포할 때는 정상 경로(Happy Path)만 통과하는 코드가 나오기 쉬우므로 아래 네 가지 엣지 케이스를 엔지니어가 직접 감사해야 합니다.

### 1. 소유권 확인 없는 `DEL lock:key` 호출

`try { ... } finally { await redis.del(lockKey); }` 코드는 가장 위험한 안티패턴입니다.

워커 A가 락(TTL 3초)을 잡았지만 DB 지연으로 4초 만에 쿼리를 끝냈다면, 이미 3초 시점에 락이 만료되어 워커 B가 새 락을 획득한 상태입니다.

이때 워커 A가 `finally`에서 `DEL`을 실행하면 **워커 B의 정상적인 락을 지워버려** 워커 C, D가 동시에 DB로 진입하는 2차 스탬피드가 터집니다. 반드시 고유 토큰과 Lua 스크립트로 원자적 검증 후 삭제해야 합니다.

### 2. 락 TTL을 DB 쿼리 타임아웃보다 짧게 설정

DB 드라이버의 쿼리 타임아웃은 10초인데 Redis 분산 락의 `PX`를 3,000ms(3초)로 설정하는 실수입니다.

DB가 일시적으로 느려져 5초 걸리는 순간, 3초마다 새로운 워커가 락을 뚫고 들어와 DB에 중복 쿼리를 계속 추가합니다.

**원칙:** `lockTtlMs >= DB 쿼리 타임아웃 + 네트워크 여유(1~2초)`를 지키거나, 장시간 작업에는 Watchdog(락 만료 자동 연장) 메커니즘을 붙여야 합니다.

### 3. PER에서 물리적 TTL과 논리적 TTL을 동일하게 설정

PER을 구현하면서 `softTtlSec = 60`으로 두고 Redis 키의 `EXPIRE`도 똑같이 `60`으로 설정하면, 조기 갱신에 실패하거나 갱신이 200ms 지연되는 순간 키가 Redis에서 물리적으로 증발합니다.

키가 증발하면 그 즉시 콜드 미스 상태가 되어 스탬피드가 그대로 발생합니다. 물리적 TTL(Hard TTL)은 논리적 TTL보다 충분히 길게(예: 2~3배, 또는 최소 $\Delta \times 20$ 이상) 유지해야 Stale 폴백 안전망이 작동합니다.

### 4. 백오프와 상한선 없는 무한 스핀 락(Spin-Lock)

락 획득에 실패했을 때 `while (true)` 루프로 5ms마다 Redis를 두드리는 코드입니다.

DB를 보호하려다 오히려 단일 스레드 기반인 Redis의 CPU를 100%로 만들어 **전체 서비스의 캐시와 세션 저장소를 통째로 마비**시킵니다.

재시도 횟수 상한(`maxRetries`), 지수 백오프 + 지터, 그리고 최악의 경우 빠른 실패(Circuit Breaker)를 반드시 조합해야 합니다.

> **💡 핵심 포인트**
> AI 코딩 도구가 만들어 준 Redis 락 코드는 대부분 1번(`DEL` 직접 호출)과 4번(지터 없는 고정 대기) 패턴을 그대로 포함합니다. 프로덕션 배포 전 Lua 스크립트 원자성과 `maxRetries` 상한 여부를 코드 리뷰 필수 항목으로 고정하세요.

---

## 자주 묻는 질문 (FAQ)

**Q1. Warriors vs Timberwolves 같은 대형 스포츠 이벤트에서 핫키 스탬피드를 막으려면 분산 락과 PER 중 무엇을 먼저 도입해야 하나요?**

읽기 트래픽이 압도적이고 1~2초 이내의 스냅샷 지연을 허용할 수 있다면 **PER(Soft/Hard TTL 분리)**을 우선 도입하는 것이 응답 지연(p99)과 Redis CPU 부하 측면에서 훨씬 유리합니다. 다만 이벤트 시작 직전 캐시가 비어 있는 콜드 스타트 구간을 막기 위해 사전 캐시 워밍(Warming)이나 짧은 분산 락 폴백을 함께 붙여두어야 완벽합니다.

**Q2. PER 공식에서 튜닝 계수 $\beta$(베타) 값은 실무에서 얼마로 시작하는 것이 안전한가요?**

VLDB 2015 원논문에서 이론적 최적 기준점으로 제시하는 값은 **$\beta = 1.0$**입니다. 만료 직전 DB 부하가 예상보다 튀거나 트래픽 변동성이 크다면 `1.2 ~ 1.5`로 조금 높여 더 일찍 갱신하게 만들고, 반대로 외부 API 호출 비용이 비싸 조기 갱신 빈도를 줄여야 한다면 `0.5 ~ 0.8` 사이로 낮춰가며 캐시 갱신 횟수 메트릭을 관찰하는 것이 정석입니다.

**Q3. Redis가 단일 노드 장애(Failover)를 겪을 때 분산 락 기반 스탬피드 방지는 안전한가요?**

Redis Master-Replica 비동기 복제 구조에서는 Master에 `SET NX`로 락을 잡은 직후 복제가 완료되기 전에 Master가 다운되면, 새 Master로 승격된 Replica에 락 정보가 없어 다른 요청이 락을 중복 획득할 수 있습니다. 하지만 캐시 스탬피드 방지는 결제 중복 방지가 아니라 DB 부하 완화 목적이므로, Failover 시 일시적으로 쿼리가 1~2건 중복 실행되는 수준은 실무에서 충분히 감내 가능하며 과도한 Redlock 다중 클러스터 구축보다 단순 단일 락 + 서킷 브레이커가 운영상 유리합니다.

**Q4. 프로세스 내부 Singleflight(로컬 뮤텍스)만으로 분산 락을 대체할 수 없나요?**

애플리케이션 서버(Pod)가 2~4대 수준으로 적다면 로컬 Singleflight만으로도 DB 동시 쿼리를 최대 2~4건으로 억제할 수 있어 매우 훌륭한 1차 방어선이 됩니다. 하지만 오토스케일링으로 서버가 50~100대까지 늘어나는 대규모 환경에서는 각 서버가 1건씩만 보내도 DB에 100건의 무거운 쿼리가 동시에 꽂히므로, 이때는 Redis 분산 락이나 PER 같은 클러스터 전역 제어가 반드시 필요합니다.

**Q5. LLM API나 MCP 도구 응답처럼 생성 시간($\Delta$)이 5초 이상 걸리는 캐시에도 PER이 잘 작동하나요?**

작동은 하지만 주의가 필요합니다. 예를 들어 TTL이 60초인데 $\Delta = 10$초라면 $\beta = 1.0$ 기준 만료 10~30초 전부터 조기 갱신이 빈번하게 트리거되어 LLM API 호출 비용이 크게 늘어납니다. 따라서 $\Delta$가 매우 긴 워크로드에서는 PER을 쓰더라도 TTL을 충분히 길게(예: 10분~1시간) 잡고, 반드시 Refresh Guard 락을 함께 걸어 중복 LLM 호출을 1회로 제한해야 합니다.

**Q6. 물리적 TTL(Hard TTL)과 논리적 TTL(Soft TTL)의 격차는 어느 정도로 잡아야 하나요?**

일반적으로 **Hard TTL = Soft TTL × 2 ~ 3배** 또는 **최소 `Soft TTL + (DB 타임아웃 × 5)`** 이상을 권장합니다. 특히 원본 DB가 일시 장애를 겪을 때 에러를 뿜는 대신 마지막 정상 스냅샷을 조금 더 오래 서빙(Stale-if-Error)하려는 목적이라면 Hard TTL을 수십 분 단위로 넉넉히 두고, Redis 메모리 정책(`maxmemory-policy allkeys-lru`)과 함께 메모리 사용량을 관리하는 전략이 효과적입니다.

---

## 프로덕션 배포 전 실전 체크리스트

Redis 캐시 스탬피드 방지 코드를 배포하기 전에 아래 항목을 순서대로 점검하세요.

- [ ] **핫키 식별 및 수식 검증:** 상위 1% 인기 키의 초당 요청 수($\lambda$)와 원본 재계산 시간($\Delta$)을 곱해 $\lambda \times \Delta \ge 5$ 이상인 엔드포인트를 추려냈는가?
- [ ] **락 해제 원자성 보장:** 분산 락 해제 시 단순 `DEL` 대신 고유 토큰을 비교하는 Lua 스크립트(`EVAL`)를 적용했는가?
- [ ] **타임아웃 계층 정합성:** `Redis 락 TTL > DB 쿼리 타임아웃` 순서를 지키고, 락 대기 루프에 `maxRetries`와 지터 백오프를 넣었는가?
- [ ] **Soft/Hard TTL 분리:** PER 적용 시 Redis 물리적 만료 시간을 논리적 만료 시간보다 충분히 길게 설정하고 파이프라인으로 원자적 갱신하는가?
- [ ] **콜드 스타트 방어:** 캐시가 완전히 비어 있는 배포 직후나 Flush 상황에서 Singleflight 또는 분산 락 폴백이 작동하도록 검증했는가?
- [ ] **관측 지표(Observability) 확보:** `cache_hit`, `cache_early_refresh`, `cache_lock_wait_ms`, `cache_lock_timeout` 네 가지 메트릭을 대시보드에 분리 기록하고 있는가?

---

## 마무리: 완벽한 캐시보다 예측 가능한 실패를 설계하기

캐시 스탬피드 대응에서 가장 위험한 태도는 "평소 히트율이 99%니까 괜찮다"는 안도감입니다.

실제 장애는 평소 99%의 정상 구간이 아니라, 단 0.1%의 만료 찰나에 모든 트래픽이 한 점으로 모이는 임계점에서 발생합니다.

분산 락은 DB를 지키는 단단한 방패이지만 대기 지연이라는 대가를 치르고, PER은 사용자 경험을 지키는 우아한 Lock-free 기법이지만 콜드 스타트와 튜닝이라는 숙제를 남깁니다.

트래픽 패턴을 수식으로 계산해 보고, 분산 락과 PER의 장점을 조합해 우리 서비스가 감당할 수 있는 실패 반경을 명확히 통제해 두시기 바랍니다.

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《데이터 중심 애플리케이션 설계》** — 마틴 클레프만

<img src="{{ '/assets/images/2026-12-28-redis-per-warriors-vs-timberwolves-github-pages-3-item-1.jpg' | relative_url }}" alt="데이터 중심 애플리케이션 설계 책 표지 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:340px;width:100%;height:auto;border-radius:12px;" />

▲ **《데이터 중심 애플리케이션 설계》** / 출처: yes24.com

이 글에서 다룬 분산 락의 한계, GC Pause와 네트워크 지연으로 인한 잠금 만료(Fencing Token), 그리고 대규모 읽기 트래픽에서 캐시 일관성과 가용성을 어떻게 저울질해야 하는지 가장 깊이 있게 해부한 필독서입니다.

단순한 Redis 명령어 사용법을 넘어, **《데이터 중심 애플리케이션 설계》** 8~9장의 분산 시스템 장애 모델과 합의(Consensus) 파트를 읽고 나면 왜 캐시 재생성 락을 '엄격한 정합성 도구'가 아닌 '효율성 도구'로 구분해야 하는지 아키텍처 관점에서 명확히 이해할 수 있습니다.

실무에서 캐시 스탬피드, 분산 트랜잭션, 복제 지연으로 인한 기묘한 동시성 버그를 뿌리부터 해결하고 싶은 백엔드·인프라 엔지니어에게 **《데이터 중심 애플리케이션 설계》**를 강력히 권합니다.

👉 <a href="https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=ghpages&pageKey=%EB%8D%B0%EC%9D%B4%ED%84%B0+%EC%A4%91%EC%8B%AC+%EC%95%A0%ED%94%8C%EB%A6%AC%EC%BC%80%EC%9D%B4%EC%85%98+%EC%84%A4%EA%B3%84+%EC%B1%85" target="_blank" rel="sponsored nofollow noopener noreferrer"><strong>《데이터 중심 애플리케이션 설계》</strong> 쿠팡에서 책 정보 보기</a>

---

## 참고 출처

1. Redis 공식 문서 — [Distributed Locks with Redis](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)
2. Redis 공식 문서 — [SET Command Reference (NX, PX, EX)](https://redis.io/docs/latest/commands/set/)
3. A. Vattani, F. Chierichetti, K. Lowenstein (VLDB 2015) — [Optimal Probabilistic Cache Stampede Prevention](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf)
4. Martin Kleppmann — [How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
5. GeekNews (2025-06-09) — [Claude로 실제 코드를 배포하며 얻은 실전 노트](https://news.google.com/rss/articles/CBMiS0FVX3lxTE1TV0kwUjQ3b2ZvVlJPcWlTaVdrbFNwVzFSV1lodkN1d093bkVpYmxVRXE3S0ExXzlEN0ZTdi0yRFJfdjFlT1ZXaUxVWQ?oc=5)

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
