---
layout: post
title: "Playwright 영구 프로필로 2차 인증(2FA) 장벽을 넘는 브라우저 자동화 설계"
date: 2026-12-15 07:30:00 +0900
description: "매번 수동으로 로그인을 요구하는 2차 인증 웹 서비스를 Playwright의 Persistent Context를 활용해 안정적으로 자동화하는 엔지니어링 가이드"
image: "/assets/images/2026-12-15-playwright-2-2fa-github-pages-item-1.png"
tags: ["Playwright", "Automation", "2FA", "BrowserContext", "DevOps"]
published: true
---
> **📌 3줄 요약**
> 1. `launchPersistentContext`를 사용하여 브라우저 세션(쿠키, 로컬 스토리지, 인덱스DB)을 로컬 디스크에 영구적으로 저장합니다.
> 2. 최초 1회만 수동으로 2차 인증(OTP, SMS)을 완료하면, 이후 실행 시 별도의 인증 절차 없이 즉시 세션이 복구됩니다.
> 3. 보안을 위해 사용자 데이터 디렉터리를 격리하고, 동시 실행 시 발생하는 '프로필 잠금(Lock)' 에러를 방지하는 설계를 적용해야 합니다.

자동화 스크립트를 배포했는데, 2차 인증(2FA) 팝업 때문에 파이프라인이 멈춰버린 경험이 있으신가요? 
최근 보안 강화로 인해 대부분의 엔터프라이즈 서비스가 단순 ID/PW 로그인을 허용하지 않습니다. 
매번 수동으로 인증 코드를 입력한다면 그것은 더 이상 자동화라고 부를 수 없습니다.

## 1. 핵심 스펙 및 매트릭스 비교

Playwright에서 세션을 관리하는 방법은 크게 두 가지입니다. 
기본적인 임시 컨텍스트와 영구 컨텍스트의 차이를 명확히 이해해야 설계의 방향을 잡을 수 있습니다.

| 구분 | Ephemeral Context (`newContext`) | Persistent Context (`launchPersistentContext`) |
| --- | --- | --- |
| **데이터 저장소** | 메모리 (프로세스 종료 시 삭제) | 로컬 디스크 (지정한 폴더에 유지) |
| **로그인 상태** | 매 실행마다 초기화 (로그인 필요) | 브라우저 종료 후에도 세션 유지 |
| **주요 용도** | 독립적인 병렬 테스트, 일회성 크롤링 | 2FA가 포함된 서비스, 장기 세션 유지 |
| **보안성** | 높음 (흔적을 남기지 않음) | 보통 (디스크 내 세션 데이터 보호 필요) |
| **속도** | 컨텍스트 생성 속도가 매우 빠름 | 디스크 I/O로 인해 초기 로딩이 약간 느림 |

> **💡 핵심 포인트**
> `launchPersistentContext`는 단순히 쿠키만 저장하는 것이 아닙니다. 
> 브라우저의 확장 프로그램, 캐시, IndexedDB, 로컬 스토리지 등 '사용자 프로필' 전체를 물리적인 폴더에 기록합니다.

---

## 2. 원리 및 배경: 왜 영구 프로필인가?

현대 브라우저는 보안을 위해 세션 토큰뿐만 아니라 브라우저 핑거프린트와 기기 신뢰도를 함께 검증합니다. 
단순히 `Set-Cookie` 헤더를 흉내 내는 것만으로는 2차 인증을 우회하기 어렵습니다. 
서비스 운영 측면에서 '신뢰할 수 있는 기기'로 등록되는 과정이 필요하기 때문입니다.

Playwright의 영구 컨텍스트는 Chromium, Firefox, WebKit의 'User Data Directory' 기능을 직접 제어합니다. 
이 방식은 실제 사용자가 브라우저를 사용하는 것과 동일한 환경을 시뮬레이션합니다. 
따라서 한 번 "이 기기를 30일간 기억하기"를 체크하고 로그인하면, 해당 물리 폴더 내에 신뢰 토큰이 저장되어 다음 실행 시 인증을 건너뛸 수 있게 됩니다.

---

## 3. 심층 비교 및 솔직한 단점 분석

영구 프로필 방식이 만능은 아닙니다. 
프로덕션 환경에 도입하기 전에 반드시 고려해야 할 트레이드오프가 있습니다.

### 장점 (Pros)
- **2FA 완전 자동화:** 수동 개입 없는 야간 배치 작업이 가능해집니다.
- **네트워크 오버헤드 감소:** 이미지 캐시와 정적 리소스가 디스크에 유지되어 재방문 시 속도가 빨라집니다.
- **복잡한 인증 로직 회피:** OAuth2.0, SAML 등 복잡한 인증 흐름을 매번 코드로 구현할 필요가 없습니다.

### 단점 (Cons)
- **동시성 제약:** 하나의 프로필 폴더는 한 번에 하나의 브라우저 인스턴스만 점유할 수 있습니다. (Sqlite Lock 에러 발생)
- **스토리지 관리:** 프로필 폴더의 크기가 시간이 지남에 따라 수 GB까지 커질 수 있어 주기적인 정리가 필요합니다.
- **CI/CD 이식성 저하:** 로컬 디스크 기반이므로 GitHub Actions 같은 휘발성 환경에서 세션을 유지하려면 별도의 아티팩트 업로드/다운로드 로직이 필요합니다.

---

## 4. 상황별 실전 가이드 및 실행 코드

### 시나리오 1: 최초 인증 및 세션 생성 (Headed Mode)
최초 1회는 사용자가 직접 로그인해야 합니다. 이를 위해 `headless: false` 옵션을 사용합니다.

```javascript
const { chromium } = require('playwright');
const path = require('path');

async function initializeSession() {
  const userDataDir = path.join(__dirname, 'user_data');
  
  // 브라우저 실행 (사용자가 로그인할 수 있도록 화면을 띄움)
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false, // 직접 로그인을 위해 false 설정
    viewport: { width: 1280, height: 720 }
  });

  const page = await context.newPage();
  await page.goto('https://target-service.com/login');

  console.log('로그인을 완료하고 2차 인증을 통과하세요. 완료 후 브라우저를 닫지 마세요.');
  
  // 특정 요소가 나타날 때까지 대기 (로그인 성공 판별)
  await page.waitForSelector('.dashboard-main', { timeout: 0 }); 
  
  await context.close();
  console.log('세션이 성공적으로 저장되었습니다.');
}
```

### 시나리오 2: 저장된 세션으로 자동 작업 수행 (Headless Mode)
세션이 저장된 후에는 백그라운드에서 실행할 수 있습니다.

```javascript
async function runAutomatedTask() {
  const userDataDir = path.join(__dirname, 'user_data');
  
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: true, // 운영 환경에서는 true
    args: ['--disable-extensions'] // 속도 향상을 위한 옵션
  });

  const page = await context.newPage();
  await page.goto('https://target-service.com/dashboard');

  // 이미 로그인된 상태이므로 바로 데이터 추출 가능
  const data = await page.innerText('.data-value');
  console.log(`추출된 데이터: ${data}`);

  await context.close();
}
```

---

## 5. 흔히 발생하는 실수와 안티패턴 (Anti-Patterns)

1. **공용 디렉터리 사용:** 여러 스크립트가 하나의 `user_data` 폴더를 동시에 참조하려고 하면 `Target closed` 또는 `Profile in use` 에러가 발생합니다. 각 계정이나 작업 단위별로 고유한 경로를 지정하세요.
2. **무한 루프 로그인 체크:** 세션이 만료되었을 때 다시 로그인 페이지로 리다이렉트되는 경우를 대비한 예외 처리가 없으면 스크립트가 좀비 프로세스가 됩니다.
3. **CI 환경에서의 경로 오해:** 로컬의 `__dirname`은 서버 환경에서 다를 수 있습니다. 환경 변수를 통해 절대 경로를 주입받는 방식이 안전합니다.
4. **브라우저 컨텍스트 미종료:** `context.close()`를 호출하지 않고 프로세스를 강제 종료하면 `SingletonLock` 파일이 남아서 다음 실행 시 브라우저가 뜨지 않을 수 있습니다.

---

## 6. 실전 FAQ

**Q1. 세션 만료 기간이 짧은 서비스는 어떻게 하나요?**  
A: 스크립트 시작 부분에 세션 유효성 검사 로직을 넣으세요. 만약 로그인 페이지로 튕긴다면 메신저(Slack, Telegram)로 알림을 보내고 관리자가 한 번만 다시 로그인하게 유도하는 '하이브리드 자동화' 전략이 필요합니다.

**Q2. GitHub Actions에서 이 방식을 쓸 수 있나요?**  
A: 가능합니다. 다만 실행 전 `actions/cache`를 사용해 `user_data` 폴더를 복원하고, 실행 후 다시 캐시를 업데이트해야 합니다.

**Q3. 보안상 로컬에 쿠키를 저장해도 괜찮을까요?**  
A: 서버의 보안 정책에 따라 다릅니다. 민감한 정보를 다룬다면 해당 폴더를 암호화된 볼륨에 두거나, 작업 종료 후 필요한 토큰만 별도 DB에 저장하고 폴더를 삭제하는 방식을 고려하세요.

**Q4. 여러 브라우저 타입을 섞어서 쓸 수 있나요?**  
A: Chromium 프로필은 Firefox에서 읽을 수 없습니다. 브라우저 엔진별로 별도의 데이터 디렉터리를 운영해야 합니다.

**Q5. 프로필 폴더 용량이 너무 커지는데 해결책이 있나요?**  
A: `Default/Cache`, `Default/Code Cache`, `Default/Service Worker` 폴더를 주기적으로 삭제하는 클리닝 스크립트를 병행하세요. 핵심 세션 정보는 보통 `Default/Cookies`와 `Default/Local Storage`에 있습니다.

---

## 7. 실전 체크리스트 및 출처

### ✅ 안정적인 자동화를 위한 체크리스트
- [ ] 실행 전 `SingletonLock` 파일 존재 여부 확인 및 제거 로직 구현
- [ ] `launchPersistentContext` 호출 시 절대 경로 사용
- [ ] 세션 만료 시 관리자에게 알림을 보내는 폴백(Fallback) 로직
- [ ] 로그 보존을 위해 `recordVideo` 또는 `screenshot` 옵션 활성화
- [ ] 브라우저 인스턴스 종료 시 반드시 `await context.close()` 호출

### 🔗 관련 공식 문서 및 출처
1. [Playwright Official Docs: BrowserContexts](https://playwright.dev/docs/browser-contexts#persistent-authentication)
2. [Chrome DevTools Protocol: User Data Directory](https://chromium.googlesource.com/chromium/src/+/master/docs/user_data_dir.md)
3. Microsoft Playwright GitHub Discussions: Handling 2FA

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** — 애렉스 쉬

![가상 면접 사례로 배우는 대규모 시스템 설계 기초 책 표지 이미지]({{ '/assets/images/2026-12-15-playwright-2-2fa-github-pages-item-1.png' | relative_url }})

▲ **《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** / 출처: yes24.com

대규모 자동화 시스템을 구축할 때 발생하는 동시성 제어, 분산 환경에서의 상태 관리(State), 그리고 시스템의 확장성을 설계하는 관점을 기르는 데 필수적인 도서입니다. Playwright 영구 프로필을 여러 워커에서 관리해야 하는 아키텍처 고민이 있다면 이 책의 분산 락과 일관성 모델 챕터가 큰 도움이 됩니다.

*이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.*

👉 [**《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** 쿠팡에서 책 정보 보기](https://link.coupang.com/re/AFFSDP?lptag=AF7592903&subid=blogpublisher&url=https%3A%2F%2Fwww.coupang.com%2Fnp%2Fsearch%3Fq%3D%25EA%25B0%2580%25EC%2583%2581%2520%25EB%25A9%25B4%25EC%25A0%2591%2520%25EC%2582%25AC%25EB%25A1%2580%25EB%25A1%259C%2520%25EB%25B0%25B0%25EC%259A%25B0%25EB%258A%2594%2520%25EB%258C%2580%25EA%25B7%259C%25EB%25AA%25A8%2520%25EC%258B%259C%25EC%258A%25A4%25ED%2585%259C%2520%25EC%2584%25A4%25EA%25B3%2584%2520%25EA%25B8%25B0%25EC%25B4%2588%2520%25EC%25B1%2585)
