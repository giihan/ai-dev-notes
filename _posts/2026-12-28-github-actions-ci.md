---
layout: post
title: "GitHub Actions CI 시간 절반으로 줄이는 캐싱·매트릭스·경로 필터 설정"
date: 2026-12-28 07:30:00 +0900
description: "캐싱, 매트릭스 샤딩, 경로 필터, 동시성 제어를 조합해 GitHub Actions CI 대기 시간과 러너 비용을 줄이는 실전 워크플로우 설계 가이드"
image: "/assets/images/2026-12-28-github-actions-ci.jpg"
tags: ["GitHub", "Actions", "CI/CD", "DevOps", "Automation", "Performance"]
published: true
english_url: "https://giihans.blogspot.com/2026/12/github-actions-ci-optimization-caching.html"
---
* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.

> **📌 3줄 요약**
> 1. 문서 오타 한 줄을 고친 Pull Request에도 전체 의존성 설치와 테스트가 매번 실행되면 CI 대기 시간과 러너 비용이 눈덩이처럼 불어납니다.
> 2. **경로 필터(`paths-filter`), lockfile 기반 캐싱, 테스트 매트릭스 샤딩, `concurrency` 중복 취소**를 순서대로 적용하면 워크플로우 실행 시간을 구조적으로 절반 이하로 줄일 수 있습니다.
> 3. 2026년 11월 `pull_request_target` 기본 차단 정책과 미끼 PR 비밀값 유출 사례를 반영해, 속도 최적화와 함께 안전한 PR·CD 분리 구조까지 바로 적용할 수 있는 YAML 템플릿을 정리합니다.

<img src="{{ '/assets/images/2026-12-28-github-actions-ci-github-pages-4-cover.jpg' | relative_url }}" alt="GitHub Actions CI 실행 시간 절반으로 줄이기: 캐싱·매트릭스·경로 필터 실전 설정 대표 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

README 문서의 오타 한 줄을 수정해 PR(Pull Request)을 올렸는데, 15분째 CI 체크가 끝나지 않아 머지가 막힌 경험이 있을 것입니다.
개발자가 코드를 고치는 시간보다 GitHub Actions 러너가 의존성을 다시 내려받고 테스트를 순차 실행하는 데 쓰는 시간이 더 길어지는 순간, CI는 생산성 도구가 아니라 팀의 병목으로 바뀝니다.

실제로 2026년 2월 개발자 커뮤니티(GeekNews)에서도 "GitHub Actions가 엔지니어링 팀을 서서히 죽이고 있다"는 비판적 논의가 주목받았습니다.
YAML 설정이 누적되면서 워크플로우는 느려지고, 테스트 재시도와 대기 시간으로 인해 개발자의 몰입 흐름이 끊긴다는 문제 제기였습니다.

이 글에서는 Docker 이미지 레이어 튜닝 대신 **GitHub Actions 워크플로우 자체의 실행 구조**에 집중합니다.
캐싱, 매트릭스 분산, 경로 필터, 동시성 제어라는 네 가지 축을 조합해 CI 실행 시간과 러너 소비 분수를 줄이는 실전 설계 방법을 단계별로 해부합니다.

---

## 한눈에 보는 GitHub Actions CI 최적화 매트릭스

워크플로우 속도를 개선할 때 가장 흔한 실패는 병목 원인을 측정하지 않은 채 캐시 옵션 하나만 켜는 것입니다.
네 가지 핵심 기법은 해결하는 병목 구간과 부작용이 서로 다르므로, 먼저 전체 지도를 비교해야 합니다.

| 최적화 기법 | 해결하는 병목 구간 | 주요 설정 키워드 | 기대 효과 (구조적 특성) | 주의해야 할 트레이드오프 |
| --- | --- | --- | --- | --- |
| **경로 필터 (Path Filtering)** | 문서·설정 등 무관한 파일 변경 시 불필요한 전체 실행 | `on.pull_request.paths`, `dorny/paths-filter` | 무관한 PR의 CI 실행 시간 **80~95% 스킵** | Branch Protection 필수 체크(Required Check) 영구 대기 위험 |
| **의존성·빌드 캐싱 (Caching)** | 매 실행마다 패키지 다운로드 및 재컴파일 반복 | `actions/cache@v4`, `setup-node` `cache` | 설치·빌드 단계 반복 시간 대폭 단축 | 캐시 용량 한도 초과 시 빈번한 삭제(Eviction) 및 압축 해제 지연 |
| **매트릭스 샤딩 (Matrix Sharding)** | 단일 러너에서 긴 테스트 스위트를 직렬 실행 | `strategy.matrix`, `fail-fast` | 벽시계 시간(Wall-clock Time)을 샤드 수에 비례해 단축 | 러너 부팅·체크아웃 오버헤드 중복으로 **총 과금 분수는 증가 가능** |
| **동시성 제어 (Concurrency)** | 같은 PR에 연속 푸시할 때 이전 커밋 빌드가 계속 점유 | `concurrency.group`, `cancel-in-progress: true` | 중복 러너 점유 제거 및 불필요한 비용 즉시 차단 | CD 배포 워크플로우에 적용 시 반쪽 배포·상태 꼬임 위험 |

> **💡 핵심 포인트**
> 체감 대기 시간(Wall-clock Time)과 실제 과금 기준인 총 러너 소비 시간(Billable Minutes)은 다른 지표입니다.
> 경로 필터와 동시성 제어는 두 지표를 동시에 줄이지만, 매트릭스 샤딩은 대기 시간을 줄이는 대신 총 러너 소비 분수가 늘어날 수 있습니다.

---

## 왜 GitHub Actions CI는 저장소가 커질수록 느려지는가

GitHub 호스팅 러너(GitHub-hosted runner)는 매 Job이 시작될 때마다 깨끗한 가상 머신(VM) 환경에서 출발합니다.
로컬 개발 환경처럼 이전 빌드 산출물이나 `node_modules`, `.venv`가 디스크에 남아 있지 않기 때문에 모든 작업이 매번 콜드 스타트(Cold Start)를 겪습니다.

여기에 저장소가 성장하면서 세 가지 구조적 비효율이 겹쳐집니다.

- **단일 워크플로우 비대화:** 초기에 만든 `ci.yml` 하나에 린트, 타입 체크, 유닛 테스트, 통합 테스트, 문서 링크 검사까지 모두 직렬로 쌓입니다.
- **무차별 트리거 실행:** 마크다운 포스트나 블로그 에셋, 주석만 수정한 PR에서도 백엔드 테스트와 빌드 파이프라인이 통째로 돌아갑니다.
- **연속 푸시 적체:** 코드 리뷰를 반영하며 5분 간격으로 커밋 3개를 올리면, 이미 구버전이 된 커밋의 Job 2개가 러너 슬롯을 끝까지 붙잡고 있습니다.

### 1차 가설이 현장에서 깨지는 이유 (시행착오 분석)

많은 팀이 첫 번째 시도로 `actions/setup-node`의 **기본 캐시**만 켜거나, `on.pull_request.paths-ignore: ['**/*.md']`를 워크플로우 최상단에 추가합니다.
하지만 실제 프로덕션 저장소에서는 이 단순한 1차 해법이 두 가지 벽에 부딪힙니다.

첫째, 워크플로우 최상단에 `paths-ignore`를 걸면 **GitHub Branch Protection의 필수 상태 검사(Required Status Checks)가 영원히 `Expected — Waiting for status to be reported` 상태로 멈춥니다.**
워크플로우 자체가 아예 실행되지 않았기 때문에 GitHub 입장에서는 성공 신호를 받지 못한 것으로 판단하고 PR 머지 버튼을 잠가 버립니다.

둘째, 무작정 `node_modules` 디렉터리 전체를 `actions/cache`에 통째로 저장하면 오히려 설치보다 느려지는 역전 현상이 발생합니다.
수만 개의 작은 파일로 이루어진 `node_modules`를 압축하고 네트워크로 내려받아 해제하는 시간이, 패키지 매니저의 글로벌 스토어(`pnpm store`, `npm cache`, `uv cache`)를 캐싱해 하드링크로 복원하는 것보다 훨씬 길기 때문입니다.

---

## 실전 워크플로우 아키텍처와 바로 쓰는 YAML 설정

앞선 시행착오를 피하려면 **① 게이트키퍼(경로 필터) Job → ② 캐시 기반 병렬/매트릭스 테스트 Job → ③ 단일 집계(Aggregator) Job**으로 파이프라인을 재설계해야 합니다.
블로그·콘텐츠 자동화 파이프라인과 TypeScript/Python 기반 MCP(Model Context Protocol) 도구가 함께 들어 있는 모노레포를 기준으로, 복사해 바로 적용할 수 있는 핵심 설정 3가지를 정리합니다.

### 설정 1: 동시성 제어 + 안전한 경로 필터 게이트키퍼

최상단 `paths-ignore` 대신 `dorny/paths-filter`를 첫 번째 `changes` Job에 배치하면, 워크플로우는 항상 실행되되 변경된 영역의 Job만 조건부로 실행됩니다.
마지막에 `ci-gate` 집계 Job을 하나 두고 이 Job만 Branch Protection 필수 체크로 등록하면, 문서만 바뀐 PR도 20초 만에 초록색 통과 표시를 받고 즉시 머지할 수 있습니다.

{% raw %}
```yaml
name: CI Pipeline

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

# 동일 PR에 새 커밋이 푸시되면 이전 실행을 즉시 취소해 러너 낭비 차단
concurrency:
  group: ci-${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}

permissions:
  contents: read

jobs:
  # 1단계: 변경 경로 감지 (약 15~20초 소요)
  changes:
    runs-on: ubuntu-latest
    outputs:
      app: ${{ steps.filter.outputs.app }}
      mcp: ${{ steps.filter.outputs.mcp }}
      docs: ${{ steps.filter.outputs.docs }}
    steps:
      - uses: actions/checkout@v4
      - uses: dorny/paths-filter@v3
        id: filter
        with:
          filters: |
            app:
              - 'apps/**'
              - 'packages/**'
              - 'package.json'
              - 'pnpm-lock.yaml'
              - '.github/workflows/ci.yml'
            mcp:
              - 'mcp-servers/**'
              - 'pyproject.toml'
              - 'uv.lock'
            docs:
              - 'posts/**'
              - 'docs/**'
              - '**/*.md'
```
{% endraw %}

위 설정에서 주목할 지점은 `cancel-in-progress` 조건식입니다.
PR 브랜치에서는 새 커밋이 올라올 때 이전 실행을 과감히 취소하지만, `main` 브랜치 푸시에서는 취소를 막아 메인 라인의 이력 검증과 후속 CD 트리거가 중간에 끊기지 않도록 보호합니다.

---

### 설정 2: 글로벌 스토어 캐싱 + 테스트 매트릭스 샤딩

의존성 캐싱의 핵심은 최종 설치 폴더(`node_modules`)가 아니라 **패키지 매니저의 다운로드 스토어와 빌드 증분 캐시**를 `hashFiles` 키로 묶는 것입니다.
테스트 스위트가 4~5분을 넘기기 시작하면 `strategy.matrix.shard`를 사용해 단일 테스트 러너를 여러 대로 쪼개 병렬 실행합니다.

{% raw %}
```yaml
  # 2단계: 앱 린트·타입체크 (가벼운 검사 분리)
  app-static-check:
    needs: changes
    if: needs.changes.outputs.app == 'true'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: 'pnpm'
      - name: Install dependencies (frozen lockfile)
        run: pnpm install --frozen-lockfile
      - name: Lint and Typecheck
        run: pnpm run lint && pnpm run typecheck

  # 3단계: 무거운 테스트를 3개 샤드로 분산 실행
  app-test:
    needs: changes
    if: needs.changes.outputs.app == 'true'
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3]
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: 'pnpm'

      # 빌드·테스트 증분 캐시 (.turbo / .vitest 등)
      - name: Restore test & build cache
        uses: actions/cache@v4
        with:
          path: |
            .turbo
            .cache/vitest
          key: ${{ runner.os }}-build-${{ hashFiles('**/pnpm-lock.yaml') }}-${{ github.sha }}
          restore-keys: |
            ${{ runner.os }}-build-${{ hashFiles('**/pnpm-lock.yaml') }}-

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Run sharded tests (${{ matrix.shard }}/3)
        run: pnpm exec vitest run --shard=${{ matrix.shard }}/3

  # 4단계: Branch Protection에 등록할 단일 필수 게이트
  ci-gate:
    needs: [changes, app-static-check, app-test]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - name: Verify required jobs succeeded or skipped
        run: |
          for result in "${{ needs.app-static-check.result }}" "${{ needs.app-test.result }}"; do
            if [[ "$result" != "success" && "$result" != "skipped" ]]; then
              echo "CI failed: job result is $result"
              exit 1
            fi
          done
          echo "All applicable CI checks passed."
```
{% endraw %}

`strategy.fail-fast: false` 옵션을 명시한 이유는 디버깅 효율 때문입니다.
기본값인 `true`를 두면 1번 샤드에서 테스트 하나가 깨졌을 때 2번과 3번 샤드가 즉시 중단되어, 개발자가 나머지 실패 케이스를 한 번에 확인하지 못하고 PR을 여러 번 다시 밀어 넣는 악순환이 생깁니다.

> **💡 핵심 포인트**
> `ci-gate` Job에 `if: always()`를 걸고 `needs.<job>.result`가 `success` 또는 `skipped`인지 검증하는 패턴은 모노레포 CI의 표준 해법입니다.
> 이렇게 하면 Branch Protection에는 `ci-gate` 하나만 등록해 두고, 하위 Job은 자유롭게 추가하거나 경로 필터로 스킵할 수 있습니다.

---

### 설정 3: 보안 사고를 막는 PR 검증과 CD 배포 분리 구조

CI 속도를 높이는 과정에서 자주 간과되는 영역이 바로 **트리거 권한 분리**입니다.
2026년 9월 보도된 바와 같이 GitHub Actions는 2026년 11월부터 보안 취약점 악용 우려가 큰 `pull_request_target` 트리거를 기본 차단하는 방향으로 정책을 강화했습니다.

이어 2026년 11월에는 6만여 개 저장소에 미끼 PR을 보내 1,806곳 이상에서 CI를 실행시키고, 이를 통해 깃허브 계정 4,837개 탈취 및 CI 비밀값(Secrets)을 유출한 대규모 공급망 공격 사례도 보고되었습니다.
외부 포크(Fork) PR에서 실행되는 CI 코드에 프로덕션 배포 키나 토큰이 노출되지 않도록, **PR 검증(CI)은 `pull_request` + 최소 권한(`contents: read`)으로 격리하고, 실제 배포(CD)는 머지 이후 별도 워크플로우로 분리**해야 합니다.

{% raw %}
```yaml
name: CD Deploy (Main Only)

on:
  workflow_run:
    workflows: ["CI Pipeline"]
    types: [completed]
    branches: [main]

# CD 배포는 절대 중간 취소하지 않음
concurrency:
  group: cd-production-deploy
  cancel-in-progress: false

permissions:
  contents: read
  pages: write
  id-token: write

jobs:
  deploy:
    if: ${{ github.event.workflow_run.conclusion == 'success' }}
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.workflow_run.head_sha }}
      - name: Run deployment step
        run: echo "Deploying verified commit ${{ github.event.workflow_run.head_sha }}"
```
{% endraw %}

이처럼 `workflow_run` 또는 `main` 브랜치 푸시 기반의 보호된 `environment: production`으로 CD를 분리하면, 외부 PR은 시크릿에 접근할 수 없으면서도 메인 머지 직후 자동 배포 흐름을 깔끔하게 유지할 수 있습니다.

---

## 정량적 시뮬레이션 비교 (Before vs After) 및 솔직한 트레이드오프

최적화 효과를 감으로 추측하지 않으려면, 저장소의 평균 PR 패턴을 놓고 산술적으로 계산해 보는 것이 가장 정확합니다.
아래 표는 **① 러너 부팅·체크아웃 0.5분, ② 의존성 설치(미캐시) 2.5분 / (캐시 히트) 0.5분, ③ 린트·타입체크 1.5분, ④ 테스트 직렬 실행 6.0분**이 걸리는 표준 웹·자동화 모노레포를 가정해 계산한 시뮬레이션 결과입니다.

| 시나리오 / 지표 | 최적화 전 (단일 직렬 CI) | 최적화 후 (필터 + 캐시 + 3샤드) | 변화량 (계산 기준) |
| --- | --- | --- | --- |
| **코드 변경 PR 체감 대기 시간 (Wall-clock)** | 10.5분 (`0.5+2.5+1.5+6.0`) | **약 3.5분** (`필터 0.3 + 병렬 최대 3.0 + 게이트 0.2`) | **약 66.7% 단축** |
| **문서·블로그 글만 수정한 PR 대기 시간** | 10.5분 (전체 불필요 실행) | **약 0.5분** (`필터 0.3 + 게이트 0.2`) | **약 95.2% 단축** |
| **코드 변경 PR 1회당 총 러너 소비 분수** | 10.5분 | **약 12.0분** (`필터 0.3 + 린트 2.5 + 샤드 3×3.0 + 게이트 0.2`) | **+14.3% 증가** (병렬 오버헤드) |
| **월 100회 PR 기준 총 소비 분수** (코드 60회 + 문서 40회, 연속 푸시 취소 20% 가정) | 1,050분 | **약 600분 수준** (`코드 48회×12 + 문서 40회×0.5`) | **약 42.9% 절감** |

위 계산 표가 보여주는 핵심 사실은 명확합니다.
**매트릭스 샤딩만 단독으로 넣으면 코드 PR 1건당 과금 분수는 오히려 약 14% 늘어납니다.**
각 샤드 러너마다 VM 부팅, `actions/checkout`, 의존성 복원 과정이 중복 실행되기 때문입니다.

그럼에도 전체 월간 소비 분수가 40% 이상 줄어드는 이유는 **경로 필터로 문서·비관련 PR을 걸러내고, `concurrency`로 연속 푸시 낭비를 잘라냈기 때문**입니다.
즉, 세 기법은 따로 쓰는 옵션이 아니라 서로의 단점을 상쇄하는 하나의 세트로 설계해야 합니다.

### 솔직한 단점과 도입하지 말아야 할 상황

모든 저장소에 이 구조를 그대로 복사하는 것은 과잉 설계(Over-engineering)입니다.
아래 세 가지 조건에 해당한다면 매트릭스 샤딩이나 복잡한 경로 필터를 도입하지 않는 편이 유리합니다.

1. **전체 CI 실행 시간이 이미 2분 미만인 소규모 저장소:** `changes` Job과 `ci-gate` Job을 띄우는 부팅 시간만 합쳐도 30~40초가 추가되므로, 차라리 단일 Job에 **기본 캐시**만 켜는 것이 빠릅니다.
2. **테스트 개수가 적고 초기 셋업(DB 마이그레이션·컨테이너 기동) 비중이 80%인 경우:** 테스트 본체보다 환경 준비가 길다면 샤드를 3개로 쪼개도 시간은 거의 줄지 않고 러너 비용만 3배로 뜁니다.
3. **macOS·Windows 러너를 쓰는 고단가 워크플로우:** GitHub Actions는 운영체제별로 러너 과금 배수가 다르게 책정되므로(최신 요율과 무료 제공 분수는 GitHub 공식 Billing 문서 확인 필요), 고배수 OS 러너에서는 무분별한 매트릭스 분할이 비용 폭탄으로 직결됩니다.

> **💡 핵심 포인트**
> GitHub Actions나 **GitHub Pages**는 2026년 8월에도 일시적 가용성 저하가 보고된 바 있듯, 외부 호스팅 인프라 특유의 대기열 지연이 발생할 수 있습니다.
> 따라서 로컬에서도 `pnpm test`나 `pre-push` 훅으로 핵심 검증을 먼저 통과시킨 뒤 PR을 올리는 습관이 CI 비용과 장애 내성을 모두 높입니다.

---

## 상황별·유형별 실전 적용 가이드

저장소의 성격에 따라 가장 먼저 건드려야 할 최적화 레버가 다릅니다.
현업에서 자주 마주치는 네 가지 시나리오별로 우선순위와 설정 포인트를 정리합니다.

### 1. GitHub Pages 블로그 및 콘텐츠 자동화 저장소

마크다운 포스트 발행, 이미지 최적화, 배포 스크립트가 함께 있는 저장소는 **커밋의 70~80%가 콘텐츠(문서) 수정**인 경우가 많습니다.
이 환경에서는 매트릭스 샤딩보다 **경로 필터 + 정적 사이트 빌드 캐시**가 압도적으로 효과적입니다.

- **경로 분리 기준:** `posts/**` 변경 시에는 마크다운 문법·프론트매터 검증과 링크 체커만 실행하고, `scripts/**`나 테마 코드가 바뀔 때만 전체 유닛 테스트를 돌립니다.
- **캐시 대상:** Node 패키지 스토어와 함께 정적 사이트 생성기(Jekyll, Hugo, Astro, Next.js 등)의 증분 빌드 캐시 디렉터리를 캐싱하면 페이지 수가 수백 개로 늘어나도 빌드 시간이 일정하게 유지됩니다.

### 2. Node.js + Python 혼합 모노레포 (MCP 서버·AI 에이전트 도구)

프론트엔드/자동화 스크립트는 TypeScript로, AI 파이프라인이나 MCP 서버는 Python으로 운영하는 모노레포는 두 런타임의 의존성 설치가 한 Job에 섞일 때 가장 느려집니다.

- **언어별 Job 완전 분리:** `changes` 필터에서 `ts-packages`와 `py-mcp` 출력값을 따로 뽑아, Python MCP 서버만 수정했을 때 `pnpm install`이 아예 실행되지 않도록 격리합니다.
- **Python 캐싱 팁:** `pip` 대신 `uv`를 사용 중이라면 `astral-sh/setup-uv`의 `enable-cache: true`와 `cache-dependency-glob: "**/uv.lock"` 옵션을 조합해 가상환경 복원 시간을 크게 단축할 수 있습니다.

### 3. PR 트래픽이 많은 팀 협업·오픈소스 저장소

하루 수십 건의 PR이 쏟아지고 외부 기여자도 참여하는 저장소에서는 **러너 동시성 한도와 보안 격리**가 최우선 과제입니다.

- **동시성 그룹 세분화:** PR 번호 단위로 `concurrency`를 묶어 `cancel-in-progress: true`를 적용하면, 리뷰 수정 커밋이 연달아 올라와도 팀 전체의 동시 실행 러너 슬롯이 고갈되지 않습니다.
- **포크 PR 보안 방어:** 외부 기여자의 PR에는 `pull_request` 이벤트만 허용하고, 시크릿이 필요한 통합 테스트나 프리뷰 배포는 메인테이너가 수동 승인(Environment Protection Rules)을 거치거나 머지 후 실행되도록 설계합니다.

### 4. CI 이후 CD 배포까지 연결된 프로덕션 파이프라인

CI 통과 직후 스테이징·프로덕션으로 자동 배포(CD)가 이어지는 환경에서는 **아티팩트 재사용**이 핵심입니다.

- **이중 빌드 제거:** CI 단계에서 검증을 마친 빌드 산출물(`dist/`, 번들 파일)을 `actions/upload-artifact@v4`로 올리고, CD 단계에서 `actions/download-artifact@v4`로 받아 바로 배포하면 똑같은 빌드를 두 번 수행하는 낭비를 없앨 수 있습니다.
- **타임아웃 방어선:** 모든 Job에 `timeout-minutes: 15`처럼 명시적 상한을 걸어 두어야, 네트워크 행(Hang)이나 무한 루프 테스트가 GitHub 기본 제한 시간(최대 6시간)까지 러너를 점유하며 비용을 태우는 사고를 막습니다.

---

## 현장에서 가장 많이 하는 실수 & 안티패턴 4가지

설정을 적용한 뒤에도 예상만큼 빨라지지 않거나 오히려 장애가 생기는 원인은 대부분 아래 네 가지 안티패턴으로 압축됩니다.

### 1. 캐시 키에 `github.sha`만 넣고 `restore-keys`를 누락한 경우

- **증상:** 매 커밋마다 캐시 미스(Cache Miss)가 발생해 캐시를 저장하는 시간만 추가로 소요되고 복원 효과는 0%가 됩니다.
- **해결:** 정확한 일치 키(`key`)는 lockfile 해시(`hashFiles('**/pnpm-lock.yaml')`)를 기반으로 만들고, 빌드 증분 캐시처럼 커밋마다 달라지는 키를 쓸 때는 반드시 직전 캐시를 물려받는 `restore-keys` 접두사를 함께 지정해야 합니다.

### 2. 기본 캐시 저장소 용량 초과로 인한 조용한 삭제(Eviction)

- **증상:** 어제까지 잘 되던 캐시 히트가 갑자기 며칠째 전부 미스로 떨어집니다.
- **원인:** GitHub Actions 저장소당 **기본 캐시** 용량 한도(통상 10GB 기준, 최신 정책은 공식 문서 확인 필요)를 넘기면 오래된 캐시부터 자동 삭제됩니다. 특히 매트릭스 샤드마다 거대한 캐시를 각자 별도 키로 생성하면 하루 만에 용량이 가득 찹니다.
- **해결:** 불필요한 로그·임시 파일을 캐시 경로에서 제외하고, PR이 닫힐 때 해당 브랜치 전용 캐시를 정리하는 cleanup 워크플로우를 함께 운영합니다.

### 3. `paths-ignore`와 Branch Protection 필수 체크의 충돌

- **증상:** `docs/guide.md`만 고쳤는데 PR 하단의 체크 목록이 노란색 `Expected` 상태로 멈춰 머지 버튼이 비활성화됩니다.
- **원인:** 워크플로우 레벨의 `paths` / `paths-ignore`는 실행 자체를 생략하므로 GitHub API에 완료 상태(Conclusion)를 보고하지 않습니다.
- **해결:** 앞서 제시한 설정 1·2처럼 워크플로우 트리거에는 경로 제한을 두지 말고, 내부 `dorny/paths-filter` Job과 마지막 `ci-gate` (`if: always()`) 조합으로 대체합니다.

### 4. `pull_request_target`에 체크아웃 PR 코드를 그대로 실행하는 보안 안티패턴

- **증상:** 외부 PR에서 댓글을 달거나 라벨을 붙이려고 `pull_request_target`을 켠 뒤 `actions/checkout`의 `ref: ${{ github.event.pull_request.head.sha }}`를 호출해 테스트를 실행합니다.
- **위험:** 공격자가 PR 코드 안에 환경변수 탈취 스크립트를 심어 보내면, 베이스 저장소의 쓰기 권한 토큰과 CI 시크릿이 그대로 유출됩니다. 2026년 11월 발생한 대규모 미끼 PR 비밀값 탈취 사건과 GitHub의 `pull_request_target` 기본 차단 조치가 바로 이 패턴을 겨냥한 것입니다.
- **해결:** `pull_request_target` 안에서는 절대 신뢰할 수 없는 PR 코드를 체크아웃해 실행(`npm install`, `pytest`, 빌드 스크립트 등)하지 마십시오. 코드 실행이 필요한 모든 검증은 반드시 `pull_request` 이벤트로 분리해야 합니다.

---

## 자주 묻는 질문 (FAQ)

**Q1. `actions/setup-node`의 내장 `cache` 옵션과 `actions/cache@v4`를 동시에 써도 되나요?**
목적이 다르면 함께 쓰는 것이 좋습니다. `setup-node`의 `cache: 'pnpm'`(또는 `npm`, `yarn`)은 패키지 다운로드 스토어를 자동 캐싱해 주고, `actions/cache@v4`는 Turborepo(`.turbo`), Next.js(`.next/cache`), Vitest 캐시처럼 프레임워크별 빌드·테스트 산출물을 추가로 캐싱할 때 사용합니다. 같은 디렉터리를 두 액션이 중복 캐싱하지만 않게 경로를 분리하면 충돌 없이 동작합니다.

**Q2. 매트릭스 샤드는 몇 개로 나누는 것이 가장 효율적인가요?**
단일 러너에서 순수 테스트 실행 시간이 **3분 미만이라면 샤딩하지 않는 것**이 유리합니다. 테스트 본체만 6분 이상 걸릴 때 2~3개 샤드로 시작해, 각 샤드의 실행 시간이 부팅·설치 오버헤드(약 1분)의 최소 2배 이상을 유지하도록 맞추는 것이 비용 대비 속도 효율이 가장 높습니다.

**Q3. `dorny/paths-filter` 대신 `git diff` 명령어로 직접 경로를 필터링해도 되나요?**
가능하며, 외부 서드파티 액션 의존성을 줄이고 싶은 보안 민감 조직에서는 `git diff --name-only origin/${{ github.base_ref }}...HEAD`를 직접 쓰는 경우도 많습니다. 다만 이 방식을 쓰려면 `actions/checkout@v4`에서 `fetch-depth: 0`(또는 충분한 커밋 히스토리)이 필요하므로, 대형 저장소에서는 shallow clone 비용과 유지보수 편의성을 비교해 선택하는 것이 좋습니다.

**Q4. `concurrency` 설정에서 `cancel-in-progress: true`를 `main` 브랜치에도 켜면 어떤 문제가 생기나요?**
`main` 브랜치에 짧은 간격으로 두 개의 PR이 연속 머지될 때, 첫 번째 커밋의 배포(CD)나 데이터베이스 마이그레이션 작업이 도중에 강제 종료될 수 있습니다. 인프라 상태가 반쯤 변경된 채 멈추면 복구가 까다로우므로, `cancel-in-progress`는 반드시 PR 브랜치에서만 `true`로 동작하도록 조건식을 걸어야 합니다.

**Q5. 캐시가 정상적으로 히트(Hit)되고 있는지 어떻게 확인하나요?**
GitHub Actions 실행 로그에서 `Restore cache` 또는 `Post Cache` 단계를 펼치면 `Cache restored from key: ...` 문구와 복원된 아카이브 용량, 소요 초가 표시됩니다. 만약 `Cache not found for input keys`가 반복된다면 브랜치 격리 규칙(기본 브랜치와 다른 PR 브랜치 간에는 캐시가 공유되지 않음)을 확인해 `main` 브랜치에서 기준 캐시가 한 번 이상 생성되었는지 점검해야 합니다.

**Q6. 테스트 파일마다 실행 시간이 달라서 3번 샤드만 유독 늦게 끝납니다. 해결 방법이 있나요?**
파일 개수 기준의 단순 분할은 무거운 통합 테스트 파일이 한 샤드에 몰릴 때 꼬리 지연(Tail Latency)을 만듭니다. Playwright의 `--shard`나 Vitest 샤딩을 쓸 때 통합 테스트와 유닛 테스트를 별도 Job으로 먼저 분리하고, 필요하다면 이전 실행의 테스트별 소요 시간(JUnit XML 리포트 등)을 기준으로 분배하는 밸런싱 도구를 도입하면 샤드 간 편차를 크게 줄일 수 있습니다.

---

## 저장해 두고 쓰는 GitHub Actions CI 최적화 체크리스트

새 저장소에 CI를 구축하거나 기존 워크플로우를 리팩터링할 때 아래 8개 항목을 순서대로 점검하십시오.

- [ ] **병목 구간 측정:** 최근 10회 실행 로그에서 체크아웃, 설치, 빌드, 테스트 각 단계의 소요 시간을 기록했는가?
- [ ] **동시성 제어 적용:** PR 워크플로우에 `concurrency`와 `cancel-in-progress`(단, `main` 제외)를 설정했는가?
- [ ] **경로 필터 안전 설계:** 최상단 `paths-ignore` 대신 내부 경로 필터 Job + `ci-gate`(`if: always()`) 구조를 적용했는가?
- [ ] **스토어 단위 캐싱:** `node_modules` 통캐싱 대신 패키지 매니저 스토어(`pnpm`/`npm`/`uv`)와 증분 빌드 캐시를 분리했는가?
- [ ] **샤딩 손익 계산:** 테스트 본체 시간이 오버헤드(부팅+설치)의 2배 이상일 때만 `strategy.matrix` 샤딩을 도입했는가?
- [ ] **타임아웃 상한선:** 모든 Job에 `timeout-minutes`를 명시해 행(Hang) 상태의 러너 과금을 차단했는가?
- [ ] **PR·CD 권한 격리:** 외부 PR 검증은 `pull_request` + `contents: read`로 제한하고, `pull_request_target`에서 PR 코드를 실행하지 않는가?
- [ ] **캐시 정리 루틴:** PR 종료 시 브랜치 전용 캐시를 정리해 저장소 캐시 용량 초과(Eviction)를 예방하고 있는가?

CI 파이프라인 최적화는 단순히 3분을 아끼는 작업이 아닙니다.
PR 피드백 루프가 10분에서 3분으로 줄어들면 개발자는 컨텍스트 스위칭 없이 코드를 리뷰하고 수정할 수 있으며, 팀 전체의 배포 빈도와 코드 품질이 함께 올라갑니다.
오늘 당장 저장소의 `.github/workflows` 폴더를 열어 가장 오래 걸리는 Job 하나부터 `concurrency`와 경로 필터를 적용해 보시기 바랍니다.

---

## 참고 자료 및 공식 문서

1. **GitHub Docs — Caching dependencies to speed up workflows:** [https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/caching-dependencies-to-speed-up-workflows](https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/caching-dependencies-to-speed-up-workflows)
2. **GitHub Docs — Control the concurrency of workflows and jobs:** [https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/control-the-concurrency-of-workflows-and-jobs](https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/control-the-concurrency-of-workflows-and-jobs)
3. **GitHub Docs — Security hardening for GitHub Actions:** [https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions)
4. **GitHub Docs — About billing for GitHub Actions:** https://docs.github.com/en/billing/managing-billing-for-products/managing-billing-for-github-actions/about-billing-for-github-actions
5. **quasa.io (2026-09-21):** GitHub Actions, 11월 `pull_request_target` 기본 차단 정책 변경 보도
6. **하이테크정보 (2026-11-12):** 깃허브 계정 4,837개 탈취 및 6만 저장소 미끼 PR(1,806곳 이상 실행) CI 비밀값 유출 사건 보도
7. **GeekNews (2026-02-07 / 2026-08-07):** GitHub Actions 엔지니어링 유지보수 피로도 논의 및 GitHub Actions·Pages 가용성 저하 리포트

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《프로 Git》** — 스콧 샤콘, 벤 스트라우브

<img src="{{ '/assets/images/2026-12-28-github-actions-ci-github-pages-4-item-1.jpg' | relative_url }}" alt="프로 Git 책 표지 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:340px;width:100%;height:auto;border-radius:12px;" />

▲ **《프로 Git》** / 출처: yes24.com

GitHub Actions의 경로 필터(`git diff` 기반 변경 감지), `pull_request`와 `head_sha`의 참조 구조, shallow clone(`fetch-depth`), 브랜치 보호 규칙은 모두 Git의 내부 객체 모델과 브랜치 전략 위에서 동작합니다.
**《프로 Git》**은 단순한 명령어 암기를 넘어 Git이 커밋 그래프, 트리 객체, 참조(Ref), 훅(Hook)을 어떻게 다루는지 근본 원리부터 차근차근 설명하는 표준 레퍼런스입니다.

특히 CI 워크플로우에서 커밋 범위 계산이 꼬이거나 머지 커밋 기준 경로 필터가 예상과 다르게 작동할 때, **《프로 Git》**에서 다루는 브랜치·리베이스·내부 구조 지식을 갖추고 있으면 시행착오 없이 원인을 진단할 수 있습니다.
CI/CD 자동화를 안정적으로 운영하려는 백엔드·플랫폼·자동화 엔지니어에게 한 번쯤 정독을 권하는 기본서입니다.

👉 <a href="https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=ghpages&pageKey=%ED%94%84%EB%A1%9C+Git+%EC%B1%85" target="_blank" rel="sponsored nofollow noopener noreferrer"><strong>《프로 Git》</strong> 쿠팡에서 책 정보 보기</a>

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
