---
layout: post
title: "Playwright ProcessSingleton 오류 해결과 크롬 프로필 격리 설계"
date: 2026-12-28 07:30:00 +0900
description: "Playwright 자동화 작업이 같은 Chrome userDataDir에 동시 접근할 때 발생하는 ProcessSingleton 오류의 원인과 3가지 실전 격리 아키텍처"
image: "/assets/images/2026-12-28-playwright-processsingleton.jpg"
tags: ["Playwright", "Chromium", "Automation", "NodeJS", "Architecture"]
published: true
english_url: "https://giihans.blogspot.com/2026/12/playwright-processsingleton-error.html"
---
* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.

> **📌 3줄 요약**
> 1. Chromium은 프로필 내부 SQLite·LevelDB 손상을 막기 위해 `ProcessSingleton` 락으로 동일 `userDataDir`의 동시 프로세스 실행을 원천 차단합니다.
> 2. `SingletonLock` 파일을 임의로 삭제하는 방식은 쿠키 DB 손상과 좀비 프로세스 경합을 유발하므로 프로덕션 자동화에서 사용하면 안 됩니다.
> 3. 동시 실행 목적에 따라 **`storageState` 컨텍스트 분리**, **원자적 파일 락 기반 직렬화**, **CDP 원격 디버깅 포트 공유** 중 하나를 선택해 구조를 분리해야 합니다.

<img src="{{ '/assets/images/2026-12-28-playwright-processsingleton-github-pages-9-cover.jpg' | relative_url }}" alt="Playwright ProcessSingleton 오류 해결: 한 크롬 프로필을 두 자동화 작업이 동시에 쓸 때 대표 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

블로그 자동 발행 스케줄러와 로컬 LLM 기반 MCP 브라우저 에이전트가 같은 시각에 실행되면, 평소 문제없던 Playwright 스크립트가 갑자기 종료됩니다.
에러 로그에는 `Target page, context or browser has been closed`라는 모호한 문구만 남거나, Chromium 표준 에러 스트림에 `ProcessSingleton` 관련 경고가 찍힙니다.

```text
[Chromium stderr — 다른 호스트/컨테이너 또는 잔여 락 충돌 시]
ERROR:process_singleton_posix.cc: The profile appears to be in use by another Chromium process (48210) on another computer (worker-01).
Chromium has locked the profile so that it doesn't get corrupted.
Failed to create ProcessSingleton for your profile directory. Aborting now to avoid profile corruption.

[Playwright 예외 — 같은 호스트에서 이미 프로필이 열려 있을 때]
Opening in existing browser session.
Error: browserType.launchPersistentContext: Target page, context or browser has been closed
```

단순히 로그인 세션을 재사용하려고 두 작업에 동일한 `userDataDir` 경로를 넘겼을 뿐인데, 왜 두 번째 프로세스는 시작조차 하지 못하고 죽을까요.
이 글에서는 Chromium 내부의 `ProcessSingleton` 동작 원리를 해부하고, 멀티 워커 자동화 환경에서 충돌 없이 세션을 다루는 세 가지 프로덕션 아키텍처를 코드와 함께 정리합니다.

---

## 한눈에 보는 `ProcessSingleton`과 Playwright 동시성 매트릭스

문제 해결에 앞서 Chromium이 프로필 디렉터리를 잠그는 방식과 Playwright 실행 모드별 동시성 특성을 먼저 정리합니다.
어떤 지점에서 충돌이 발생하는지 표로 확인하면 해결 전략을 빠르게 좁힐 수 있습니다.

| 구분 | 메커니즘 / 실행 모드 | 동일 프로필 동시 접근 | 세션·쿠키 영속성 | 주된 충돌·실패 증상 |
| --- | --- | --- | --- | --- |
| **Chromium POSIX 락** | `SingletonLock`, `SingletonCookie`, `SingletonSocket` | 불가 (1 프로세스 독점) | 디스크 직접 기록 | 기존 세션으로 명령 전달 후 즉시 종료 또는 `Abort` |
| **Chromium Windows 락** | `Chrome_MessageWindow` 및 Named Pipe·Mutex | 불가 (1 프로세스 독점) | 디스크 직접 기록 | 기존 프로세스로 인자 전달 후 자식 프로세스 종료 |
| **Playwright 영구 컨텍스트** | `chromium.launchPersistentContext(dir)` | 불가 (동일 `dir` 충돌) | 쿠키·스토리지·캐시·확장 전체 유지 | `Target page, context or browser has been closed` |
| **Playwright 격리 컨텍스트** | `browser.newContext({ storageState })` | 가능 (워커별 독립 실행) | 지정 파일로 쿠키·`localStorage` 복원 | 2FA·확장 프로그램 상태는 별도 처리 필요 |
| **Playwright CDP 연결** | `chromium.connectOverCDP(endpoint)` | 가능 (단일 브라우저에 멀티 클라이언트) | 실행 중인 호스트 브라우저 프로필 공유 | 탭 누수·전역 쿠키 간섭·종료 권한 관리 필요 |

> **💡 핵심 포인트**
> `launchPersistentContext` 충돌은 Playwright의 버그가 아닙니다. Chromium 엔진이 단일 프로필 디렉터리의 데이터 무결성을 지키기 위해 의도적으로 설계한 **단일 소유권(Single-Owner) 제약**이 그대로 드러난 현상입니다.

---

## 왜 Chromium은 한 프로필에 두 프로세스를 허용하지 않는가

### 프로필 내부 스토리지 엔진의 단일 쓰기 가정

Chrome과 Chromium의 `userDataDir` 내부에는 브라우저 상태를 구성하는 핵심 파일이 모여 있습니다.
대표적으로 `Cookies`, `History`, `Login Data`, `Web Data`는 **SQLite 데이터베이스**로 저장되며, `Local Storage`, `Session Storage`, `IndexedDB`는 **LevelDB** 기반으로 관리됩니다.

Chromium 아키텍처는 이 파일들을 하나의 메인 브라우저 프로세스(Browser Process)가 독점적으로 읽고 쓴다는 전제하에 설계되어 있습니다.
만약 두 개의 독립된 Chromium 프로세스가 같은 `userDataDir`에 동시에 쓰기 작업을 수행하면, SQLite 락 경합이나 LevelDB 매니페스트 손상이 발생해 로그인 세션이 통째로 초기화될 수 있습니다.

### 같은 호스트 vs 컨테이너 환경에서 에러 메시지가 다른 이유

Linux와 macOS 환경에서 Chromium이 시작되면 `userDataDir` 루트에 세 개의 특수 파일(`SingletonLock`, `SingletonCookie`, `SingletonSocket`)을 생성합니다.
특히 `SingletonLock`은 일반 텍스트 파일이 아니라 대상 경로에 **<호스트명>-<PID>** 문자열을 심볼릭 링크 타깃으로 기록하는 방식입니다.

두 번째 자동화 프로세스가 같은 `userDataDir`로 실행될 때, Chromium은 이 심볼릭 링크를 읽고 두 갈래로 분기합니다.

- **같은 호스트에서 첫 번째 프로세스가 살아 있는 경우:** 두 번째 Chromium은 `SingletonSocket`(유닉스 도메인 소켓)으로 실행 인자를 기존 브라우저에 전달한 뒤, `Opening in existing browser session.`을 출력하고 **정상 종료 코드(0)로 즉시 종료**합니다. Playwright는 자신이 띄운 자식 프로세스의 디버깅 파이프가 닫힌 것을 감지하고 `Target page, context or browser has been closed` 에러를 던집니다.
- **호스트명이 다르거나 컨테이너가 재시작된 경우:** Docker 컨테이너처럼 실행마다 호스트명이 바뀌는 환경에서는 기존 `SingletonLock`의 호스트명과 현재 호스트명이 일치하지 않습니다. 이때 Chromium은 다른 머신이 NFS 등으로 프로필을 사용 중이라고 판단해 `Failed to create ProcessSingleton` 오류를 내고 즉시 중단합니다.

> **💡 핵심 포인트**
> Playwright 로그에 `ProcessSingleton` 단어가 보이지 않고 `Target page, context or browser has been closed`만 뜬다면, **같은 머신에서 이미 해당 `userDataDir`을 잡고 있는 크롬 창이나 백그라운드 프로세스**가 열려 있을 가능성이 매우 높습니다.

---

## 실패하기 쉬운 1차 가설과 해결 아키텍처 심층 비교

### 왜 임시방편(시행착오)은 프로덕션에서 깨지는가

자동화 파이프라인에서 이 오류를 처음 마주하면 흔히 두 가지 1차 가설로 접근합니다.
두 방식 모두 단기 테스트에서는 통과하는 것처럼 보이지만, 운영 환경의 동시 실행 구간에서 구조적 장애를 일으킵니다.

1. **1차 가설 — 실행 전 `SingletonLock` 강제 삭제 (`rm -f Singleton*`):**
   기존 프로세스가 비정상 종료된 뒤 남은 잔여 락(Stale Lock)이라면 파일 삭제만으로 풀릴 수 있습니다. 하지만 **실제로 다른 작업이 브라우저를 사용 중인 상태**에서 락 파일을 지우면 두 번째 Chromium이 강제로 기동되며, 두 프로세스가 같은 `Cookies` DB와 `Preferences` JSON을 덮어써 프로필이 영구 손상됩니다.
2. **2차 가설 — 단순 `sleep` 재시도 루프:**
   에러가 발생하면 10초 뒤 재시도하는 방식은 작업 길이가 가변적인 LLM 에이전트나 대용량 업로드 배치에서 통하지 않습니다. 선행 작업이 언제 끝날지 보장되지 않으므로 재시도 횟수를 소진하고 타임아웃으로 실패하거나, 여러 대기 작업이 동시에 깨어나 다시 충돌하는 경합(Thundering Herd)을 만듭니다.

### 프로덕션 해결 아키텍처 4종 비교

실제 자동화 워크플로에서는 임시방편 대신 아래 네 가지 선택지의 구조적 차이를 따져 아키텍처를 결정해야 합니다.

| 비교 항목 | ① `SingletonLock` 강제 삭제 (안티패턴) | ② 파일 락 기반 직렬화 큐 | ③ `storageState` + 임시 컨텍스트 | ④ CDP 단일 브라우저 공유 |
| --- | --- | --- | --- | --- |
| **동시 실행 가능 워커 수** | 1개 (강제 병렬 시 손상) | 1개 (순차 대기 실행) | N개 (CPU·RAM 허용 범위 내 병렬) | N개 (단일 브라우저 내 멀티 탭·컨텍스트) |
| **프로필 DB 손상 위험** | 매우 높음 | 구조적으로 차단 | 구조적으로 차단 | 낮음 (단일 Browser Process 소유) |
| **크롬 확장·캐시 유지** | 깨질 위험 높음 | 완전 유지 | 미지원 (쿠키·스토리지 중심) | 완전 유지 |
| **메모리·프로세스 오버헤드** | 낮음 | 낮음 (항상 1개 브라우저) | 높음 (워커별 브라우저/컨텍스트) | 중간 (단일 프로세스, 탭 수에 비례) |
| **구현·운영 복잡도** | 매우 낮음 | 낮음 | 중간 (인증 갱신 파이프라인 필요) | 높음 (상주 데몬 헬스체크·재기동 필요) |
| **적합한 워크로드** | **사용 금지** | 크론 기반 블로그 발행·단일 계정 배치 | 병렬 크롤링·멀티 에이전트 조회 | MCP 도구·사람과 봇의 하이브리드 세션 |

### 솔직한 트레이드오프와 도입하지 말아야 할 상황

세 가지 정상 패턴 모두 만능이 아닙니다.
자동화 성격과 맞지 않는 패턴을 고르면 유지보수 비용이 오히려 커집니다.

- **파일 락 직렬화**는 구현이 가장 단순하고 확장 프로그램이나 디스크 캐시까지 100% 보존합니다. 반면 병렬 처리량이 1로 고정되므로, 여러 사용자가 동시에 요청하는 실시간 웹 에이전트나 응답 지연에 민감한 API 백엔드에는 도입하지 말아야 합니다.
- **`storageState` 격리**는 병렬 확장성과 안정성 면에서 가장 깔끔한 표준 해법입니다. 다만 인증 쿠키가 짧은 주기로 회전(Refresh Token Rotation)되거나 Chrome 확장 프로그램(예: 사내 보안 플러그인, 특정 애드온)에 의존하는 워크플로라면 세션 복원이 불완전해질 수 있습니다.
- **CDP 포트 공유**는 이미 로그인된 하나의 Chrome 인스턴스에 여러 Playwright 클라이언트나 MCP 서버가 붙어 작업할 수 있어 편리합니다. 하지만 호스트 Chrome 프로세스가 OOM으로 죽으면 연결된 모든 작업이 한꺼번에 끊어지며, 모든 작업이 동일한 기본 컨텍스트 쿠키를 공유할 경우 한 작업의 로그아웃이나 페이지 상태 변경이 다른 작업에 직접 간섭합니다.

> **💡 핵심 포인트**
> 아키텍처 선택의 가장 단순한 기준은 **"병렬 실행이 진짜 필요한가"**와 **"확장 프로그램·로컬 캐시가 필요한가"** 두 가지입니다. 병렬성이 필요하고 쿠키·`localStorage`만으로 로그인이 유지된다면 무조건 `storageState` 패턴을 기본값으로 잡는 편이 안전합니다.

---

## 상황별 실전 가이드와 실행 가능한 코드 예제

현업에서 마주치는 네 가지 대표 시나리오에 맞춰, 복사해 바로 적용할 수 있는 Node.js(ESM) 기반 실행 패턴을 정리합니다.

### 시나리오 1. 병렬 크롤링·로컬 LLM 멀티 에이전트 (`storageState` 격리 패턴)

블로그 글 발행 전 여러 페이지의 상태를 병렬로 수집하거나, 로컬 LLM이 여러 웹 리소스를 동시에 탐색하는 환경에서는 영구 프로필을 공유할 이유가 없습니다.
로그인 단계에서만 단일 프로세스로 인증 상태(`auth-state.json`)를 추출해 저장하고, 실제 작업 워커는 각자 독립된 임시 `BrowserContext`를 생성합니다.

```javascript
// auth-and-worker.mjs
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

const AUTH_STATE_PATH = path.resolve('./runtime/auth-state.json');

/**
 * 1단계: 인증 파일이 없거나 만료되었을 때만 단독으로 실행해 세션을 저장합니다.
 */
export async function saveAuthState(loginUrl, performLogin) {
  await fs.mkdir(path.dirname(AUTH_STATE_PATH), { recursive: true });

  const browser = await chromium.launch({ headless: false });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(loginUrl, { waitUntil: 'networkidle' });

    // 수동 로그인 또는 자동 로그인 콜백 수행
    await performLogin(page);

    // 쿠키와 localStorage를 JSON 스냅샷으로 저장
    await context.storageState({ path: AUTH_STATE_PATH });
  } finally {
    await browser.close();
  }
}

/**
 * 2단계: 여러 자동화 워커가 동시에 호출해도 ProcessSingleton 충돌이 발생하지 않습니다.
 */
export async function runIsolatedWorker(workerId, targetUrl) {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      storageState: AUTH_STATE_PATH,
    });
    const page = await context.newPage();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

    const title = await page.title();
    return { workerId, title };
  } finally {
    await browser.close();
  }
}

// 병렬 실행 예시: 서로 다른 워커가 같은 인증 상태를 공유하되 디스크 프로필은 완전히 격리
const results = await Promise.all([
  runIsolatedWorker('worker-a', 'https://example.com/dashboard'),
  runIsolatedWorker('worker-b', 'https://example.com/analytics'),
]);
console.log(results);
```

이 구조에서는 워커가 2개든 10개든 디스크의 `userDataDir`을 건드리지 않으므로 `ProcessSingleton` 오류가 원천적으로 사라집니다.
인증 스냅샷 파일(`auth-state.json`)에는 민감한 세션 쿠키가 평문으로 들어가므로 반드시 `.gitignore`에 등록하고 파일 권한을 `0600` 수준으로 제한해야 합니다.

---

### 시나리오 2. 크론 기반 블로그 발행·단일 계정 배치 (원자적 파일 락 직렬화)

네이버 블로그·티스토리·SNS 자동 발행처럼 브라우저 지문(Fingerprint), 확장 프로그램, 전체 캐시를 유지하기 위해 반드시 `launchPersistentContext`를 써야 하는 경우도 있습니다.
이때는 두 개의 크론 잡이 겹치더라도 한 번에 하나의 프로세스만 프로필을 열도록 **OS 수준의 원자적 파일 락(`O_CREAT | O_EXCL`)**으로 진입을 직렬화합니다.

```javascript
// persistent-profile-lock.mjs
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * PID가 현재 OS에서 살아 있는지 확인합니다.
 */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM이면 다른 사용자 소유의 살아 있는 프로세스
    return err.code === 'EPERM';
  }
}

/**
 * 원자적 'wx' 플래그로 프로필 진입 락을 획득합니다.
 * 선행 프로세스가 비정상 종료된 Stale Lock만 선별적으로 회수합니다.
 */
async function acquireProfileLock(lockPath, { timeoutMs = 60_000, pollMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const handle = await fs.open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      await handle.close();
      return async () => {
        await fs.rm(lockPath, { force: true });
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      // 기존 락 보유 프로세스가 이미 죽었는지 검증
      try {
        const raw = await fs.readFile(lockPath, 'utf8');
        const { pid } = JSON.parse(raw);
        if (!isProcessAlive(pid)) {
          await fs.rm(lockPath, { force: true });
          continue;
        }
      } catch {
        // 락 파일 작성 직후 읽기에 실패한 경우 다음 폴링에서 재확인
      }

      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  throw new Error(`프로필 락 대기 시간 초과: ${lockPath}`);
}

/**
 * 안전하게 영구 프로필 컨텍스트를 열고, 작업 종료 시 락과 브라우저를 반드시 해제합니다.
 */
export async function withPersistentProfile(userDataDir, taskFn) {
  await fs.mkdir(userDataDir, { recursive: true });
  const lockPath = path.join(userDataDir, '.automation.lock');
  const releaseLock = await acquireProfileLock(lockPath);

  let context;
  try {
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      viewport: { width: 1280, height: 800 },
    });
    return await taskFn(context);
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    await releaseLock();
  }
}
```

이 패턴의 핵심은 Node.js `fs.open(lockPath, 'wx')` 호출입니다.
`'wx'` 플래그는 OS 커널 레벨에서 파일 존재 여부 확인과 생성을 단일 원자 연산으로 처리하므로, 두 크론 스크립트가 밀리초 단위로 동시에 시작되어도 단 하나만 락을 얻고 나머지는 안전하게 대기합니다.

---

### 시나리오 3. MCP 브라우저 에이전트와 로컬 스크립트의 동시 협업 (CDP 포트 공유)

로컬 개발 환경에서 MCP(Model Context Protocol) 브라우저 서버와 별도의 Playwright 자동화 스크립트가 **이미 로그인된 하나의 Chrome 프로필**을 함께 써야 할 때가 있습니다.
이 경우 각 도구가 제각각 Chrome을 새로 띄우지 않도록, Chrome 자체를 상주 디버깅 서버로 먼저 띄우고 클라이언트들은 `connectOverCDP`로 붙는 구조가 안정적입니다.

```bash
# 1단계: 전용 프로필과 로컬 루프백 디버깅 포트로 Chrome을 단독 실행
# macOS 예시 (Linux는 google-chrome 또는 chromium-browser 경로 사용)
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.chrome-automation-profile"
```

```javascript
// cdp-shared-worker.mjs
import { chromium } from 'playwright';

const CDP_ENDPOINT = 'http://127.0.0.1:9222';

/**
 * 상주 Chrome에 CDP로 연결해 독립된 새 탭에서 작업을 수행하고,
 * 작업이 끝난 탭만 정확히 닫아 다른 자동화 클라이언트에 간섭하지 않습니다.
 */
export async function runOnSharedChrome(targetUrl) {
  const browser = await chromium.connectOverCDP(CDP_ENDPOINT);
  const [defaultContext] = browser.contexts();

  if (!defaultContext) {
    throw new Error('실행 중인 기본 BrowserContext를 찾을 수 없습니다.');
  }

  const page = await defaultContext.newPage();
  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    const heading = await page.locator('h1').first().textContent();
    return heading?.trim() ?? '';
  } finally {
    // 호스트 Chrome 전체를 죽이지 않도록 자신이 연 페이지만 닫음
    await page.close().catch(() => {});
    // connectOverCDP로 얻은 browser.close()는 Playwright 측 연결을 정리함
    await browser.close().catch(() => {});
  }
}
```

> **💡 핵심 포인트**
> CDP 원격 디버깅 포트를 열 때는 반드시 `--remote-debugging-address=127.0.0.1`로 루프백 바인딩을 유지해야 합니다. 외부 네트워크(`0.0.0.0`)에 포트가 노출되면 같은 네트워크의 제3자가 브라우저 쿠키와 실행 권한을 그대로 탈취할 수 있습니다.

---

### 시나리오 4. Docker·CI 컨테이너 재시작 후 Stale Lock 복구

Docker 볼륨에 `userDataDir`을 마운트해 영구 프로필을 유지하면, 컨테이너가 OOM Kill 되거나 재배포될 때 Chromium이 종료 정리를 하지 못해 `SingletonLock` 파일이 그대로 남습니다.
새 컨테이너는 이전 컨테이너와 다른 랜덤 호스트명을 부여받기 때문에, 프로세스가 하나도 없는데도 `on another computer` 에러를 내며 영구적으로 기동에 실패합니다.

이 상황에서는 컨테이너 진입점(Entrypoint)에서 **해당 볼륨이 단일 컨테이너 전용임을 보장한 뒤**, 기동 직전 잔여 심볼릭 링크만 정리하는 절차와 `--init`(tini) 설정을 결합해야 합니다.

- 컨테이너 실행 시 `docker run --init` 또는 Compose의 `init: true`를 켜서 좀비 Chromium 자식 프로세스를 즉시 수거합니다.
- `SIGTERM` 시그널 핸들러에서 `await context.close()`가 완료된 뒤 프로세스가 종료되도록 우아한 종료(Graceful Shutdown)를 구현합니다.
- 단일 컨테이너 마운트가 보장된 볼륨에 한해, 컨테이너 시작 스크립트에서 Chrome 실행 전 잔여 `SingletonLock`, `SingletonCookie`, `SingletonSocket` 존재 여부를 점검합니다.

---

## 현장에서 가장 많이 하는 실수와 안티패턴 4가지

프로덕션 자동화를 운영하다 보면 `ProcessSingleton` 오류를 우회하려다 더 치명적인 장애를 만드는 패턴이 반복됩니다.

### 1. 실행 프로세스 확인 없이 `rm -rf Singleton*`을 매번 삽입하는 실수

가장 흔하면서도 위험한 안티패턴입니다.
선행 프로세스가 실제로 페이지를 렌더링하고 쿠키를 갱신하는 도중에 락 파일을 지우면, Chromium 두 개가 동시에 `Default/Cookies` SQLite 파일에 쓰기 작업을 시도합니다.

그 결과 자동화 성공률은 일시적으로 올라가는 것처럼 보이지만, 며칠 뒤 로그인 세션이 이유 없이 풀리거나 프로필 전체가 손상되어 수동 복구가 필요해집니다.
락 제거는 오직 **PID 생존 여부 검증** 또는 **단일 컨테이너 부팅 시점**처럼 실행 중인 Chrome이 없음이 100% 확정된 경우에만 허용해야 합니다.

### 2. 병렬 실행을 위해 `userDataDir` 전체를 매번 `cp -r`로 복제하는 실수

"충돌을 피하려면 워커마다 프로필 폴더를 복사해서 쓰면 되지 않을까"라는 접근도 자주 등장합니다.
하지만 실제 사용 중인 Chrome 프로필은 캐시·서비스 워커·코드 캐시 때문에 수백 MB에서 수 GB까지 쉽게 커집니다.

이 디렉터리를 작업마다 복사하면 디스크 I/O 병목과 용량 고갈이 빠르게 찾아옵니다.
더 큰 문제는 실행 중인 프로필을 복사할 때 `SingletonLock` 파일까지 함께 복제되거나, 쓰기 도중인 SQLite WAL 파일이 불완전하게 복사되어 복제본에서 즉시 에러가 난다는 점입니다.

### 3. `try / finally` 누락과 시그널 미처리로 좀비 Chromium을 남기는 실수

셀렉터 타임아웃이나 네트워크 예외가 발생했을 때 `context.close()`를 호출하지 않고 스크립트가 비정상 종료되면, Node.js 프로세스는 죽었어도 Chromium 백그라운드 프로세스가 살아남을 수 있습니다.
이후 다음 스케줄러가 실행되면 방금 전 죽은 스크립트가 남겨 둔 좀비 Chrome 때문에 `ProcessSingleton` 충돌이 연쇄적으로 터집니다.

모든 `launchPersistentContext`와 `launch` 호출은 반드시 `try / finally`로 감싸야 합니다.
여기에 `SIGINT`, `SIGTERM` 리스너를 등록해 강제 중단 요청 시에도 열려 있는 컨텍스트를 정리한 뒤 종료하도록 구성해야 합니다.

### 4. `storageState`가 확장 프로그램과 모든 브라우저 상태를 복제한다고 착각하는 실수

`storageState`는 기본적으로 쿠키와 `localStorage` 중심으로 상태를 직렬화합니다.
최근 Playwright 버전에서는 옵션으로 IndexedDB 포함 기능이 추가되기도 했지만, 설치된 Chrome 확장 프로그램이나 서비스 워커 캐시, OS 키체인 연동 정보까지 통째로 옮겨 주지는 않습니다.

따라서 확장 프로그램 동작이 필수인 자동화를 무작정 `storageState`로 전환하면 "로그인은 됐는데 핵심 UI 버튼이 동작하지 않는" 현상을 겪게 됩니다.
전환 전에 대상 서비스가 쿠키·스토리지만으로 인증과 기능이 완결되는지 시크릿 창 테스트로 먼저 검증해야 합니다.

---

## 자주 묻는 질문 (FAQ)

**Q1. `Opening in existing browser session.`만 출력되고 Playwright가 바로 닫히는 이유가 무엇인가요?**

이미 같은 컴퓨터에서 동일한 `userDataDir`을 사용하는 Chrome 또는 Chromium 프로세스가 실행 중이기 때문입니다.
새로 뜬 Chromium이 기존 프로세스에 소켓으로 제어권을 넘기고 자기 자신은 종료해 버리므로, Playwright는 자신이 제어할 대상 프로세스가 사라졌다고 판단해 `Target page, context or browser has been closed` 예외를 발생시킵니다.

**Q2. 내가 평소에 쓰는 기본 Chrome 프로필 경로를 Playwright `userDataDir`에 그대로 연결해도 되나요?**

권장하지 않습니다.
평소 브라우징용 Chrome 창이 하나라도 켜져 있으면 즉시 `ProcessSingleton` 충돌이 발생하며, 자동화 스크립트 오류로 개인 북마크·비밀번호·쿠키 DB가 손상될 위험도 있습니다.
자동화 전용 프로필 디렉터리(예: `~/.chrome-automation-profile`)를 별도로 만들어 분리하는 것이 원칙입니다.

**Q3. 같은 `userDataDir`은 아니더라도, 여러 워커가 같은 `auth-state.json` 파일을 동시에 읽으면 충돌하나요?**

단순 읽기(`browser.newContext({ storageState: 'auth-state.json' })`)는 여러 워커가 동시에 수행해도 충돌하지 않습니다.
다만 한 워커가 `context.storageState({ path: 'auth-state.json' })`로 파일을 덮어쓰는 순간 다른 워커가 읽으면 JSON 파싱 에러가 날 수 있습니다.
세션을 갱신할 때는 임시 파일(`auth-state.json.tmp`)에 먼저 쓴 뒤 `fs.rename`으로 원자적 교체를 적용하면 안전합니다.

**Q4. `connectOverCDP`로 여러 스크립트가 붙었을 때, 서로의 작업이 쿠키나 페이지 상태를 방해하지 않게 할 수 있나요?**

`defaultContext`를 그대로 쓰면 쿠키와 로그인 세션을 공유하게 됩니다.
반대로 로그인 세션은 별도로 주입하고 탭 간 격리를 원한다면 `browser.newContext()`로 CDP 연결 내부에 별도의 시크릿(Incognito) 컨텍스트를 생성할 수 있습니다.
단, 호스트 브라우저의 영구 로그인 세션을 그대로 활용해야 하는 경우에는 각 스크립트가 자신만의 `page` 인스턴스를 열고 작업 종료 시 `page.close()`만 호출하도록 엄격히 구분해야 합니다.

**Q5. Windows 환경에서도 `SingletonLock` 파일이 생기나요?**

Windows용 Chromium은 POSIX 심볼릭 링크 기반의 `SingletonLock` 대신 숨겨진 메시지 윈도우(`Chrome_MessageWindow`)와 Named Mutex/Pipe를 사용해 단일 프로세스 여부를 판별합니다.
구현 메커니즘은 OS마다 다르지만, "동일 `userDataDir`에 두 프로세스가 동시에 붙으면 실패한다"는 제약과 해결 아키텍처(`storageState`, 파일 락 직렬화, CDP 공유)는 macOS·Linux·Windows 모두 동일하게 적용됩니다.

**Q6. MCP 브라우저 서버와 별도 크론 스케줄러가 충돌할 때 가장 유지보수하기 편한 조합은 무엇인가요?**

두 도구의 계정 요구사항에 따라 나뉩니다.
같은 계정의 세션을 공유할 필요가 없다면 도구마다 **별도의 `userDataDir` 디렉터리**를 부여하는 것이 가장 단순하고 장애 전파도 없습니다.
반드시 같은 로그인 세션을 공유해야 한다면, OS 서비스(`launchd`나 `systemd`)로 헤드리스 또는 디버깅 Chrome 하나를 상주시키고 두 도구 모두 `127.0.0.1` CDP 포트로 붙도록 통합하는 편이 안정적입니다.

---

## 저장해 두고 쓰는 프로덕션 실행 체크리스트

자동화 파이프라인을 배포하기 전 아래 항목을 순서대로 점검하면 `ProcessSingleton` 장애를 사전에 차단할 수 있습니다.

- [ ] **프로필 분리 확인:** 일상용 Chrome 기본 프로필이 아니라 자동화 전용 `userDataDir`을 별도로 지정했는가?
- [ ] **병렬성 기준 결정:** 병렬 실행이 필요한 워크로드는 `launchPersistentContext` 대신 `storageState` + `newContext()` 구조로 전환했는가?
- [ ] **진입 락 구현:** `launchPersistentContext`가 불가피한 경우 `fs.open(..., 'wx')` 기반 원자적 락과 PID 생존 확인 로직을 래퍼에 적용했는가?
- [ ] **리소스 정리 강제:** 모든 브라우저·컨텍스트·페이지 생성 코드가 `try / finally`와 `SIGINT`/`SIGTERM` 종료 핸들러로 보호되는가?
- [ ] **CDP 보안 바인딩:** `connectOverCDP` 패턴 사용 시 `--remote-debugging-address=127.0.0.1`로 외부 접근을 차단했는가?
- [ ] **인증 스냅샷 보호:** `storageState` JSON 파일이 `.gitignore`에 등록되어 있고, 갱신 시 임시 파일 작성 후 `fs.rename`으로 원자적 교체를 수행하는가?
- [ ] **컨테이너 좀비 방지:** Docker 환경이라면 `--init`(`init: true`) 옵션을 활성화해 고아 Chromium 프로세스가 락을 쥐고 남지 않도록 설정했는가?

---

## 마무리하며

`ProcessSingleton` 오류는 겉보기에는 귀찮은 파일 락 에러처럼 보이지만, 본질적으로는 **"공유 가변 상태(Mutable Shared State)에 여러 프로세스가 동시에 접근할 때 발생하는 동시성 제어 문제"**입니다.
락 파일을 지우는 임시방편으로 증상만 덮으면 결국 프로필 손상이라는 더 큰 장애로 되돌아옵니다.

브라우저 자동화도 일반 백엔드 시스템과 마찬가지로 **상태를 분리할 것인가(`storageState`), 접근을 직렬화할 것인가(파일 락), 단일 소유 프로세스 뒤에 클라이언트만 붙일 것인가(CDP)**를 명확히 설계해야 합니다.
현재 운영 중인 파이프라인의 동시 실행 빈도와 세션 의존도를 먼저 점검하고, 위 세 가지 패턴 중 가장 단순한 구조부터 적용해 보시기 바랍니다.

### 참고 공식 문서

- [Playwright 공식 문서 — Authentication (`storageState` 가이드)](https://playwright.dev/docs/auth)
- [Playwright 공식 API — BrowserType (`launchPersistentContext`, `connectOverCDP`)](https://playwright.dev/docs/api/class-browsertype)
- [Chromium 공식 소스 — `process_singleton.h` (프로필 단일 프로세스 락 설계)](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/process_singleton.h)
- [Node.js 공식 문서 — File System (`fs.open` 플래그 및 원자적 파일 연산)](https://nodejs.org/api/fs.html)

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《데이터 중심 애플리케이션 설계》** — 마틴 클레프만

<img src="{{ '/assets/images/2026-12-28-playwright-processsingleton-github-pages-9-item-1.jpg' | relative_url }}" alt="데이터 중심 애플리케이션 설계 책 표지 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:340px;width:100%;height:auto;border-radius:12px;" />

▲ **《데이터 중심 애플리케이션 설계》** / 출처: yes24.com

브라우저 자동화의 `ProcessSingleton` 충돌은 결국 여러 워커가 하나의 로컬 저장소(SQLite·LevelDB)에 동시 접근할 때 벌어지는 락 경합과 장애 복구 문제로 귀결됩니다.
**《데이터 중심 애플리케이션 설계》**는 스토리지 엔진의 내부 구조부터 동시성 제어, 분산 락의 한계, 원자적 쓰기와 장애 격리 패턴까지 프로덕션 시스템 설계의 본질을 깊이 있게 다룹니다.

단순히 에러 메시지를 검색해 우회하는 수준을 넘어, **왜 락 파일을 임의로 지우면 안 되는지**, **공유 상태를 격리하거나 직렬화할 때 어떤 트레이드오프가 발생하는지**를 근본 원리부터 다지고 싶은 엔지니어에게 **《데이터 중심 애플리케이션 설계》**를 강력히 추천합니다.

👉 <a href="https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=ghpages&pageKey=%EB%8D%B0%EC%9D%B4%ED%84%B0+%EC%A4%91%EC%8B%AC+%EC%95%A0%ED%94%8C%EB%A6%AC%EC%BC%80%EC%9D%B4%EC%85%98+%EC%84%A4%EA%B3%84+%EC%B1%85" target="_blank" rel="sponsored nofollow noopener noreferrer"><strong>《데이터 중심 애플리케이션 설계》</strong> 쿠팡에서 책 정보 보기</a>

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
