---
layout: post
title: "웹 성능 LCP·INP·CLS 실측과 Brotli·코드 스플리팅 최적화"
date: 2026-12-28 07:30:00 +0900
description: "Core Web Vitals(LCP·INP·CLS) 실측 구조부터 Brotli 압축, 코드 스플리팅, 실전 체크리스트까지 웹 로딩과 반응성 개선 기준을 정리합니다."
image: "/assets/images/2026-12-28-lcpinpcls-brotli.jpg"
tags: ["WebPerformance", "CoreWebVitals", "Brotli", "CodeSplitting", "Frontend"]
published: true
english_url: "https://giihans.blogspot.com/2026/12/lcp-inp-and-cls-optimization-with.html"
---
* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.

> **📌 3줄 요약**
> 1. 로컬 개발 환경에서는 빠르게 열리는 홈페이지도 느린 모바일 기기와 저속 망에서는 자바스크립트 비대화(Web Bloat)로 로딩이 5초를 넘기고 화면 반응이 200밀리초 이상 밀릴 수 있습니다.
> 2. LCP(2.5초 이하)·INP(200밀리초 이하)·CLS(0.1 이하) 개선은 단순 점수 올리기가 아니라 **실사용자(RUM) 실측 → 전송량 압축(Brotli) → 실행량 분리(코드 스플리팅)** 순서로 접근해야 회귀를 막습니다.
> 3. 동적 **Brotli 압축** 레벨을 무리하게 높이거나 청크를 과도하게 쪼개면 TTFB와 요청 워터폴이 역전되므로, 빌드 타임 사전 압축과 라우트 단위 분할 기준을 함께 적용해야 합니다.

<img src="{{ '/assets/images/2026-12-28-lcpinpcls-brotli-github-pages-7-cover.jpg' | relative_url }}" alt="웹 성능 핵심 지표(LCP·INP·CLS) 실측과 Brotli·코드 스플리팅 최적화 체크리스트 대표 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

고성능 노트북과 사내 기가비트 Wi-Fi에서 홈페이지가 1초 만에 열린다고 안심하면 안 됩니다. 실제 검색 유입 사용자가 쓰는 보급형 스마트폰과 혼잡한 이동통신 환경에서는 거대한 번들 파일 하나가 초기 화면 로딩을 5초 이상 묶어두고, 버튼 클릭 반응을 200밀리초 넘게 지연시킵니다.

특히 블로그 자동화 사이트, 정적 문서 포털, AI 워크스페이스처럼 스크립트와 외부 위젯이 점진적으로 쌓이는 서비스는 별도 계측 없이 배포를 반복할수록 체감 속도가 조용히 무너집니다. 이 글에서는 Core Web Vitals의 세 가지 핵심 지표(LCP·INP·CLS)를 코드 수준에서 실측하는 방법과 Brotli·코드 스플리팅 적용 시 반드시 지켜야 할 트레이드오프 및 체크리스트를 정리합니다.

---

## 한눈에 보는 웹 성능 핵심 지표 매트릭스

Core Web Vitals는 구글이 검색 순위 신호와 사용자 경험 기준으로 정의한 세 가지 실측 지표입니다. 각 지표는 단순히 서버 응답 속도를 재는 것이 아니라, 사용자가 화면을 보고 누르고 읽는 전 과정의 병목을 분리해 보여줍니다.

| 지표 | 측정 대상 | 양호 (Good) | 개선 필요 | 나쁨 (Poor) | 핵심 병목 구간 | 주요 개선 수단 |
| --- | --- | --- | --- | --- | --- | --- |
| **LCP** (Largest Contentful Paint) | 초기 화면 내 가장 큰 핵심 콘텐츠 표시 시점 | **2.5초 이하** | 2.5초 초과 ~ 4.0초 | **4.0초 초과** | TTFB 지연, 렌더 차단 CSS/JS, 큰 히어로 이미지 | **Brotli 압축**, 핵심 리소스 `preload`, `fetchpriority="high"` |
| **INP** (Interaction to Next Paint) | 페이지 전체 체류 중 입력 후 다음 화면 갱신 지연 | **200밀리초 이하** | 200밀리초 초과 ~ 500밀리초 | **500밀리초 초과** | 메인 스레드 긴 작업(Long Task), 과도한 하이드레이션 | 코드 스플리팅, 작업 분할(`yield`), 이벤트 핸들러 경량화 |
| **CLS** (Cumulative Layout Shift) | 로딩·상호작용 중 예기치 않은 화면 밀림 누적 | **0.1 이하** | 0.1 초과 ~ 0.25 | **0.25 초과** | 크기 미지정 이미지·광고, 웹폰트 교체(FOUT), 동적 배너 | `width`/`height` 명시, `aspect-ratio`, 공간 예약(Skeleton) |

> **💡 핵심 포인트:** 기준 평가는 평균이 아니라 75번째 백분위수(p75)입니다**
> Google Search Console과 CrUX(Chrome User Experience Report)는 전체 페이지 방문 중 **상위 75% 사용자가 양호 기준을 통과했는지**를 봅니다. 빠른 기기 사용자 70%가 쾌적해도 느린 기기 사용자 30%가 5초 로딩과 200밀리초 지연을 겪으면 사이트 전체가 개선 필요 상태로 판정됩니다.

지표를 볼 때는 **실험실 데이터(Lab Data)**와 **실사용자 데이터(Field Data / RUM)**를 구분해야 합니다. Lighthouse나 Chrome DevTools는 재현 가능한 디버깅 환경에는 필수적이지만, 실제 사용자의 단말기 CPU 성능, 캐시 적중률, 뒤로 가기 캐시(bfcache), 스크롤 이후 발생하는 INP·CLS를 모두 대변하지 못합니다.

| 계측 방식 | 대표 도구 | 장점 | 한계 | 적합한 시점 |
| --- | --- | --- | --- | --- |
| **Lab (합성 테스트)** | Lighthouse, PageSpeed Insights(진단), WebPageTest | PR 배포 전 조건 통제 및 회귀 차단 가능 | 초기 로딩 위주 측정, 실제 사용자 입력 패턴 반영 불가 | 개발 로컬, CI/CD 게이트 |
| **Field (실측 데이터)** | CrUX, Search Console, `web-vitals` RUM 수집 | 느린 기기·실제 네트워크의 p75 체감 반영 | 데이터가 쌓이기까지 지연(CrUX는 28일 이동 창) | 프로덕션 상시 관측, SEO 진단 |

---

## 왜 웹 블로트가 5초 로딩과 200밀리초 지연을 만드는가

홈페이지가 느려지는 원인을 단순히 "이미지 용량이 커서"로만 진단하면 절반만 본 것입니다. 현대 웹 애플리케이션에서 체감 속도를 무너뜨리는 주범은 **자바스크립트 번들 비대화(Web Bloat)**입니다.

이미지는 다운로드가 끝나면 디코딩만 거치면 되지만, 자바스크립트는 **다운로드 → 압축 해제 → 파싱 → 컴파일 → 실행(하이드레이션)**이라는 이중 비용을 치릅니다. 느린 보급형 모바일 기기는 최신 플래그십 스마트폰이나 데스크톱 대비 싱글 코어 CPU 처리량이 크게 떨어지기 때문에, 같은 500KB 스크립트라도 메인 스레드 점유 시간이 수 배로 벌어집니다.

### 지표별 내부 시간 분해 구조

성능 개선의 출발점은 각 지표를 하위 단계로 쪼개어 병목 지점을 특정하는 것입니다.

- **LCP의 4단계 분해:** `TTFB(첫 바이트 응답)` + `리소스 로딩 지연` + `리소스 로딩 시간` + `요소 렌더링 지연`으로 나뉩니다. 히어로 이미지가 크지 않아도 HTML이 늦게 오거나 JS가 렌더링을 막으면 LCP는 4~5초를 훌쩍 넘깁니다.
- **INP의 3단계 분해:** `입력 지연(Input Delay)` + `처리 시간(Processing Duration)` + `표시 지연(Presentation Delay)`으로 구성됩니다. 사용자가 메뉴나 필터를 눌렀을 때 메인 스레드가 거대한 번들 초기화나 무거운 DOM 재계산에 묶여 있으면, 입력 지연만으로 200밀리초를 초과합니다.
- **CLS의 구조적 원인:** 브라우저가 레이아웃을 먼저 계산해 화면에 그린 뒤, 치수 정보가 없는 이미지·임베드·웹폰트·동적 공지 배너가 뒤늦게 공간을 밀어내면서 발생합니다. 초기 화면 로딩이 끝난 뒤에도 스크롤 중 비동기 광고나 추천 카드가 삽입되면 점수가 계속 누적됩니다.

### 직접 계산한 압축·대역폭별 전송 시간 비교표

번들 크기와 압축 방식이 실제 네트워크 전송 시간에 얼마나 큰 차이를 만드는지 수식으로 계산해 보면 구조가 명확해집니다. 아래 표는 **순수 데이터 전송 시간 `전송 크기(KB) × 8 ÷ 대역폭(kbps)`**을 기준으로, TCP/TLS 핸드셰이크와 왕복 지연(RTT)을 제외한 최소 다운로드 소요 시간만 산출한 계산표입니다. (압축률은 텍스트 기반 JS/CSS 번들의 일반적 범위인 Gzip 약 70% 절감, Brotli 정적 압축 약 76% 절감 가정치 예시입니다.)

| 원본 JS 번들 크기 | 압축 방식별 전송 크기 (예시) | Fast Wi-Fi (20 Mbps) | Slow 4G (1.6 Mbps) | Slow 3G (400 kbps) |
| --- | --- | --- | --- | --- |
| **1,200 KB** (미분할 SPA) | 무압축: 1,200 KB | 0.48초 | **6.00초** | 24.00초 |
| **1,200 KB** (미분할 SPA) | Gzip (360 KB) | 0.14초 | **1.80초** | 7.20초 |
| **1,200 KB** (미분할 SPA) | Brotli 정적 (288 KB) | 0.12초 | **1.44초** | 5.76초 |
| **350 KB** (라우트 스플리팅 후 초기 청크) | Gzip (105 KB) | 0.04초 | **0.53초** | 2.10초 |
| **350 KB** (라우트 스플리팅 후 초기 청크) | Brotli 정적 (84 KB) | 0.03초 | **0.42초** | **1.68초** |

> **💡 핵심 포인트:** 압축만으로는 부족하고, 실행할 코드 총량 자체를 줄여야 합니다**
> 위 계산표에서 1,200KB 번들에 Brotli만 적용해도 Slow 4G 다운로드 시간은 6.00초에서 1.44초로 줄어듭니다. 하지만 브라우저는 압축을 푼 **원본 1,200KB 전체를 파싱하고 실행**해야 하므로, 느린 기기의 **INP 200밀리초** 제한을 지키려면 반드시 **코드 스플리팅으로 초기 실행 번들 자체를 350KB 이하로 덜어내야** 합니다.

---

## 시행착오: 실무에서 자주 깨지는 1차 가설과 전환 이유

성능 개선 작업을 시작할 때 엔지니어링 팀이 가장 먼저 시도했다가 예상치 못한 역효과를 겪는 전형적인 실패 패턴이 있습니다.

### 실패하기 쉬운 1차 가설 ①: "서버에서 Brotli 최고 압축(레벨 11)만 켜면 끝난다"

Nginx나 리버스 프록시 설정에서 동적 압축 알고리즘을 Gzip에서 Brotli로 바꾸고 압축 레벨을 최댓값(`11`)으로 올리는 접근입니다. 정적 파일 크기 비교표만 보면 압축률이 가장 높아 보이기 때문입니다.

하지만 **동적 요청(HTML SSR 응답, API JSON)에 Brotli 레벨 11을 실시간 적용하면 서버 CPU 사용률이 급증하고 TTFB가 수백 밀리초 이상 밀립니다.** 압축으로 아낀 전송 시간보다 서버가 압축을 계산하느라 보낸 대기 시간이 더 길어져 오히려 LCP가 악화됩니다.

- **전환 기준:** 변경이 잦은 동적 응답은 **Brotli 레벨 4~5**로 가볍게 압축하고, JS·CSS·SVG 같은 정적 번들은 **빌드 단계에서 레벨 11로 사전 압축(`.br`)**해 디스크나 CDN에 올려두고 CPU 비용 0으로 서빙해야 합니다.

### 실패하기 쉬운 1차 가설 ②: "모든 컴포넌트를 `lazy()`로 잘게 쪼개면 초기 로딩이 빨라진다"

번들 크기를 줄이겠다고 버튼, 모달, 카드, 유틸리티 함수 단위까지 모두 동적 `import()`로 분리하는 접근입니다. 초기 청크 크기는 작아지지만, 실제 페이지를 열 때 수십 개의 작은 JS 파일이 연쇄적으로 요청되는 **네트워크 워터폴**이 발생합니다.

게다가 Brotli와 Gzip 같은 사전(Dictionary) 기반 압축 알고리즘은 파일이 너무 작아지면 반복 패턴을 찾지 못해 압축 효율이 급격히 떨어집니다. 또한 라우트나 컴포넌트가 늦게 도착해 화면 높이를 밀어내면 CLS 점수까지 동반 하락합니다.

- **전환 기준:** 코드 스플리팅은 **라우트(페이지) 단위**, **초기 화면(Above-the-fold) 아래 무거운 기능(차트, 코드 에디터, PDF 뷰어, 관리자 패널)**, **클릭 후 열리는 모달**을 기준으로 나누고, 15~20KB 미만의 미세 청크 난립을 피해야 합니다.

---

## 압축·번들 분할 전략 심층 비교와 솔직한 트레이드오프

모든 서비스에 같은 최적화 조합이 정답은 아닙니다. 트래픽 특성, 정적·동적 비율, 배포 파이프라인 복잡도에 따라 선택지가 갈립니다.

| 전략 조합 | 전송량 절감 | 서버 CPU 부하 | 빌드·배포 복잡도 | 숨은 단점 및 주의점 |
| --- | --- | --- | --- | --- |
| **Gzip 동적 압축 (기본)** | 높음 | 낮음 | 매우 낮음 | Brotli 대비 텍스트 전송량이 약 15~20% 더 큼 |
| **Brotli 동적 압축 (레벨 4~5)** | 매우 높음 | 보통 | 낮음 | HTTPS 환경 필수, 구형 프록시·클라이언트용 Gzip 폴백 필요 |
| **Brotli 사전 압축 (`.br` 레벨 11)** | **최상** | **거의 없음** | 보통 (빌드 시간 증가) | CI 빌드 시간이 길어지고 아티팩트 스토리지 용량이 약 2배 필요 |
| **라우트 기반 코드 스플리팅** | 초기 번들 대폭 절감 | 없음 | 낮음 | 라우트 이동 시 짧은 로딩 상태 관리 필요(프리페치 미적용 시 체감 지연) |
| **세밀한 벤더 수동 분할 (`manualChunks`)** | 캐시 적중률 향상 | 없음 | 높음 | 잘못 묶으면 순환 참조(Circular Dependency) 또는 런타임 초기화 순서 오류 발생 |

> **💡 핵심 포인트:** 도입하지 말아야 할 상황도 분명히 존재합니다**
> 전체 페이지 자바스크립트 총량이 50KB 미만인 단순 정적 문서 홈페이지나, 사내 고속 LAN에서만 접근하는 소규모 어드민 툴에 복잡한 수동 청크 분할과 자체 Brotli 파이프라인을 구축하는 것은 과잉 설계입니다. 먼저 실측 데이터로 LCP·INP·CLS 중 실제 병목이 어디인지 확인한 뒤 필요한 최적화만 단계적으로 도입해야 합니다.

---

## 복사해 바로 적용하는 실전 코드·설정 스니펫 3종

측정 없는 최적화는 감에 의존하는 튜닝에 불과합니다. 아래 세 가지 코드는 **① 실사용자 지표(RUM) 수집 → ② Brotli 사전 압축 + 코드 스플리팅 빌드 및 서버 설정 → ③ 메인 스레드 양보로 INP 200밀리초 방어** 순서로 바로 프로젝트에 적용할 수 있는 실전 템플릿입니다.

### 코드 1. `web-vitals` 기반 LCP·INP·CLS 실측(RUM) 수집 모듈

Google Chrome 팀의 공식 `web-vitals` 라이브러리(attribution 빌드)를 사용하면 점수 숫자뿐 아니라 **어느 DOM 요소가 LCP를 늦췄는지, 어떤 이벤트가 INP를 유발했는지**까지 함께 수집할 수 있습니다. 페이지 이탈 시에도 유실 없이 보내기 위해 `navigator.sendBeacon`을 우선 사용합니다.

```ts
// src/telemetry/webVitals.ts
import { onCLS, onINP, onLCP, type MetricWithAttribution } from 'web-vitals/attribution';

interface VitalsPayload {
  name: 'LCP' | 'INP' | 'CLS';
  value: number;
  rating: 'good' | 'needs-improvement' | 'poor';
  path: string;
  target: string;
  effectiveType: string;
  timestamp: number;
}

function extractTarget(metric: MetricWithAttribution): string {
  if (metric.name === 'LCP') {
    return metric.attribution.element ?? 'unknown';
  }
  if (metric.name === 'INP') {
    return `${metric.attribution.interactionType}:${metric.attribution.interactionTarget ?? 'unknown'}`;
  }
  if (metric.name === 'CLS') {
    return metric.attribution.largestShiftTarget ?? 'unknown';
  }
  return 'unknown';
}

function sendMetric(metric: MetricWithAttribution): void {
  const navConnection = (navigator as Navigator & {
    connection?: { effectiveType?: string };
  }).connection;

  const payload: VitalsPayload = {
    name: metric.name as VitalsPayload['name'],
    value: Number(metric.value.toFixed(metric.name === 'CLS' ? 4 : 1)),
    rating: metric.rating,
    path: window.location.pathname,
    target: extractTarget(metric),
    effectiveType: navConnection?.effectiveType ?? 'unknown',
    timestamp: Date.now(),
  };

  const body = JSON.stringify(payload);
  const endpoint = '/api/telemetry/web-vitals';

  if (typeof navigator.sendBeacon === 'function') {
    const blob = new Blob([body], { type: 'application/json' });
    navigator.sendBeacon(endpoint, blob);
    return;
  }

  fetch(endpoint, {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
  }).catch(() => {
    // 텔레메트리 실패가 사용자 흐름을 방해하지 않도록 무시
  });
}

export function initWebVitalsTelemetry(): void {
  onLCP(sendMetric);
  onINP(sendMetric);
  onCLS(sendMetric);
}
```

### 코드 2. Vite Brotli 사전 압축 + 코드 스플리팅 & Nginx 서빙 설정

빌드 시점에 정적 자산을 Brotli(`.br`)와 Gzip(`.gz`)으로 미리 압축해 두고, 무거운 서드파티 라이브러리(차트, 마크다운 렌더러 등)를 안정적인 벤더 청크로 분리합니다.

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { compression } from 'vite-plugin-compression2';
import { constants } from 'node:zlib';

export default defineConfig({
  plugins: [
    react(),
    // 1) 빌드 타임 Brotli 사전 압축 (최고 압축률, 런타임 CPU 비용 0)
    compression({
      algorithms: ['brotliCompress'],
      threshold: 1024, // 1KB 미만 초소형 파일 제외
      compressionOptions: {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: 11,
        },
      },
      deleteOriginalAssets: false,
    }),
    // 2) 미지원 클라이언트·프록시용 Gzip 폴백 사전 압축
    compression({
      algorithms: ['gzip'],
      threshold: 1024,
      deleteOriginalAssets: false,
    }),
  ],
  build: {
    target: 'es2020',
    sourcemap: false,
    chunkSizeWarningLimit: 350, // 초기 청크 비대화 조기 경고
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('react') || id.includes('react-dom') || id.includes('scheduler')) {
            return 'vendor-react';
          }
          if (id.includes('recharts') || id.includes('d3-')) {
            return 'vendor-charts';
          }
          if (id.includes('marked') || id.includes('highlight.js')) {
            return 'vendor-markdown';
          }
        },
      },
    },
  },
});
```

Nginx에서 위 빌드 산출물을 서빙할 때는 정적 `.br` 파일을 우선 전송하고, 동적 HTML·API 응답에만 가벼운 압축 레벨을 적용합니다.

```nginx
# /etc/nginx/conf.d/performance.conf
server {
  listen 443 ssl http2;
  server_name example.com;

  # 정적 사전 압축 파일(.br / .gz) 우선 서빙 (CPU 연산 없음)
  brotli_static on;
  gzip_static on;

  # 동적 응답용 실시간 압축 (TTFB 보호를 위해 레벨 4~5 유지)
  brotli on;
  brotli_comp_level 4;
  brotli_min_length 1024;
  brotli_types text/plain text/css application/javascript application/json image/svg+xml;

  gzip on;
  gzip_comp_level 5;
  gzip_min_length 1024;
  gzip_vary on;
  gzip_types text/plain text/css application/javascript application/json image/svg+xml;

  # 해시가 포함된 정적 번들은 장기 캐시 적용
  location /assets/ {
    add_header Cache-Control "public, max-age=31536000, immutable";
  }
}
```

### 코드 3. INP 200밀리초 방어를 위한 메인 스레드 양보(`yieldToMain`)와 무거운 기능 지연 로딩

검색 필터링, 대량 목록 정렬, 마크다운 미리보기처럼 이벤트 핸들러 안에서 메인 스레드를 오래 점유하는 작업은 50밀리초 이상 연속 실행되지 않도록 청크 단위로 나누어 브라우저에 페인트 기회를 넘겨주어야 합니다. 최신 브라우저의 `scheduler.yield()`를 우선 사용하고, 미지원 환경에서는 `setTimeout` 폴백을 둡니다.

```ts
// src/utils/yieldToMain.ts
export async function yieldToMain(): Promise<void> {
  const globalWithScheduler = globalThis as typeof globalThis & {
    scheduler?: { yield?: () => Promise<void> };
  };

  if (typeof globalWithScheduler.scheduler?.yield === 'function') {
    await globalWithScheduler.scheduler.yield();
    return;
  }

  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

// 대량 아이템 필터링·변환 시 메인 스레드 점유를 분산하는 패턴
export async function processInChunks<T, R>(
  items: T[],
  transform: (item: T) => R,
  chunkSize = 100
): Promise<R[]> {
  const results: R[] = [];

  for (let i = 0; i < items.length; i += chunkSize) {
    const slice = items.slice(i, i + chunkSize);
    for (const item of slice) {
      results.push(transform(item));
    }
    // 다음 청크 처리 전 브라우저에 입력 처리·페인트 권한 양보
    if (i + chunkSize < items.length) {
      await yieldToMain();
    }
  }

  return results;
}
```

---

## 상황별·유형별 실전 최적화 가이드

서비스의 렌더링 아키텍처와 사용자 환경에 따라 최우선으로 건드려야 할 지표와 실행 순서가 달라집니다.

### 시나리오 1. 정적 기술 블로그·문서 홈페이지 (GitHub Pages·Astro·SSG)

콘텐츠 중심 홈페이지의 최우선 지표는 **LCP와 CLS**입니다. 서버 연산보다 초기 화면 이미지, 웹폰트, 광고·임베드 영역이 체감 품질을 결정합니다.

- **LCP 고정:** 본문 최상단 히어로 이미지에는 `loading="lazy"`를 절대 넣지 말고 `fetchpriority="high"`와 명시적 `width`·`height`를 함께 지정합니다.
- **CLS 차단:** 모든 본문 이미지, 코드 블록 위젯, 애드센스·쿠팡 카드 같은 외부 컨테이너에 CSS `aspect-ratio` 또는 `min-height`를 사전에 예약합니다.
- **폰트 최적화:** 한글 웹폰트는 서브셋(Subset) `woff2` 파일로 제한하고 `font-display: swap`을 적용해 텍스트가 빈 화면으로 숨는(FOIT) 현상을 방지합니다.

### 시나리오 2. 대시보드·AI 워크스페이스형 SPA (React·Vue·Next.js)

복잡한 상태 관리와 차트, 코드 에디터, 채팅 스트리밍이 섞인 웹 앱에서는 **INP 200밀리초 초과**가 가장 치명적인 병목이 됩니다.

- **기능 단위 스플리팅:** 초기 화면에 보이지 않는 설정 모달, 마크다운 에디터, 차트 라이브러리, 엑셀 내보내기 모듈은 사용자 상호작용 시점에 `import()`로 로드합니다.
- **긴 작업 분해:** 스트리밍 토큰이 들어올 때마다 전체 DOM을 재렌더링하지 않도록 프레임 단위 배칭(`requestAnimationFrame`)이나 `useTransition`으로 비긴급 업데이트를 분리합니다.
- **라우트 프리페치:** 링크에 마우스를 올리거나 뷰포트에 진입할 때 다음 라우트 청크를 미리 받아두면 스플리팅으로 인한 화면 전환 지연을 줄일 수 있습니다.

### 시나리오 3. 느린 모바일 기기·저속 망 유입이 많은 랜딩·이커머스 홈페이지

검색 광고나 소셜 링크를 타고 들어오는 방문자는 캐시가 비어 있는 첫 방문(Cold Load) 상태인 경우가 대부분입니다. 이때 JS 총량이 크면 로딩이 5초를 넘기며 콘텐츠를 보기도 전에 이탈합니다.

- **전송 예산(Performance Budget) 상한 설정:** 초기 페이지 렌더링에 필요한 압축 후 JS 총량을 150~200KB 이하로 관리하고, 외부 추적 스크립트(태그 매니저, 픽셀, 채팅 위젯)를 분기별로 정리합니다.
- **중요 경로 우선:** 헤더 내비게이션과 첫 상품·CTA 영역의 HTML은 서버에서 완성된 상태로 내려주고(SSR/SSG), 리뷰 목록이나 추천 캐러셀은 스크롤 진입 시점에 지연 로드합니다.
- **이미지 차세대 포맷 전환:** AVIF 또는 WebP 포맷과 `srcset` 반응형 크기를 적용해 모바일 화면에 2,000px짜리 데스크톱 원본 이미지가 내려가지 않도록 막습니다.

### 시나리오 4. 블로그 자동화·CI/CD 파이프라인 운영 팀

자동화 파이프라인으로 매일 콘텐츠를 발행하거나 기능을 배포하는 환경에서는 한 번 최적화해 두어도 새 라이브러리나 무거운 임베드가 추가되면 지표가 쉽게 회귀합니다.

- **PR 단계 자동 게이트:** 번들 크기 변화(예: `bundle-stats` 또는 Vite 빌드 경고)와 Lighthouse CI 예산을 GitHub Actions에 연결해 기준치를 넘기면 병합 전 알림을 띄웁니다.
- **실측 주간 리포트 연결:** 앞선 `web-vitals` 수집 데이터를 주 단위로 집계해 p75 기준으로 LCP 2.5초, **INP 200밀리초**, CLS 0.1을 넘긴 상위 5개 URL만 자동 추려내는 루틴을 운영하면 관리 비용을 최소화할 수 있습니다.

---

## 현장에서 가장 많이 하는 실수 & 안티패턴 4가지

최적화 도구를 도입하고도 지표가 개선되지 않는 프로젝트에는 반복적으로 나타나는 4가지 실수가 있습니다.

### 1. 모든 이미지에 `loading="lazy"`를 일괄 적용하는 실수

성능 플러그인이나 공통 `<Image />` 컴포넌트에 `loading="lazy"`를 기본값으로 걸어두면, 첫 화면에 즉시 보여야 할 히어로 이미지까지 브라우저가 레이아웃 계산을 마칠 때까지 다운로드를 미룹니다. 결과적으로 LCP가 수백 밀리초에서 1초 이상 악화됩니다. 첫 화면(Above-the-fold) 핵심 이미지 1~2장은 반드시 즉시 로딩(`loading="eager"` + `fetchpriority="high"`)으로 예외 처리해야 합니다.

### 2. CDN과 오리진 서버의 Brotli 이중 설정 및 캐시 헤더 누락

오리진 서버에서 Brotli를 켰는데 중간 프록시나 CDN이 `Accept-Encoding` 기반 `Vary: Accept-Encoding` 헤더를 제대로 처리하지 못하면, Brotli를 지원하지 않는 구형 클라이언트나 크롤러에 깨진 바이너리가 전달될 수 있습니다. 또한 Cloudflare나 GitHub Pages처럼 에지(Edge)에서 자동으로 Brotli를 제공하는 환경이라면, 오리진 압축 설정과 충돌하지 않는지 `Content-Encoding: br` 응답 헤더를 개발자 도구 네트워크 탭에서 직접 검증해야 합니다.

### 3. 랩 점수(Lighthouse 95점)만 보고 실사용자 p75 데이터를 외면하는 실수

데스크톱 빠른 환경에서 측정한 Lighthouse 점수는 좋게 나오지만, 실제 Search Console의 코어 웹 바이탈 보고서에서는 모바일 "개선 필요"나 "나쁨"이 뜨는 사례가 매우 많습니다. Lighthouse는 초기 로딩 후 사용자가 필터를 클릭하거나 메뉴를 여는 동작을 수행하지 않으므로 INP 문제를 놓치기 쉽습니다. 반드시 RUM 실측과 4x~6x CPU 스로틀링을 켠 Chrome DevTools 성능 프로파일링을 병행해야 합니다.

### 4. 제3자 스크립트(분석·광고·채팅 위젯)를 `<head>`에 동기 로딩하는 실수

자체 React·Vite 번들을 아무리 쪼개도, `<head>`에 동기 `<script>`로 삽입된 외부 마케팅 태그나 채팅 SDK 하나가 메인 스레드를 수백 밀리초씩 점유하면 LCP와 INP가 동시에 무너집니다. 외부 스크립트는 `defer` 또는 `async`를 기본으로 두고, 채팅 위젯처럼 첫 화면에 불필요한 도구는 페이지 로드 완료 이후나 사용자 첫 스크롤·클릭 시점에 지연 주입해야 합니다.

---

## 실무 롱테일 FAQ 6가지

**Q1. 홈페이지 로딩이 5초를 넘기는데 LCP, INP, CLS 중 무엇부터 개선해야 하나요?**
가장 먼저 **LCP(특히 TTFB와 초기 JS/CSS 차단 요소)**부터 잡는 것이 효율적입니다. 초기 번들 크기를 줄이고 **Brotli 압축**과 코드 스플리팅을 적용해 5초 로딩을 2.5초 이내로 끌어내리면, 메인 스레드 부하가 함께 줄어들면서 INP 지표까지 연쇄적으로 개선되는 경우가 많습니다. 그다음 치수 지정으로 CLS를 0.1 이하로 고정하고, 마지막에 남아 있는 긴 이벤트 핸들러를 분해해 INP를 다듬는 순서가 정석입니다.

**Q2. Lighthouse 점수는 90점이 넘는데 Google Search Console에서는 Core Web Vitals 실패로 나옵니다. 왜 그런가요?**
Lighthouse는 단일 기기·고정 네트워크 조건에서 측정한 **실험실(Lab) 시뮬레이션**이고, Search Console은 실제 크롬 방문자의 최근 28일간 데이터를 집계한 **실사용자(Field) p75 기준**이기 때문입니다. 느린 모바일 기기 유입 비중이 높거나, 페이지 로드 이후 발생하는 스크롤 CLS·클릭 INP가 나쁘면 두 수치가 크게 벌어집니다. 또한 개선 배포를 마쳐도 Search Console(CrUX) 지표가 완전히 반영되기까지는 최대 28일이 걸립니다.

**Q3. Brotli를 적용하면 기존 Gzip 설정은 완전히 제거해도 되나요?**
제거하지 않고 **Gzip을 폴백(Fallback)으로 유지하는 것이 안전합니다.** 대부분의 최신 브라우저는 HTTPS 연결에서 `Accept-Encoding: gzip, deflate, br`을 보내지만, 일부 구형 HTTP 클라이언트, 사내 보안 프록시, 봇·크롤러는 여전히 `gzip`만 지원하는 경우가 있습니다. 서버나 CDN이 요청 헤더를 보고 지원 클라이언트에 `br`, 미지원 클라이언트에 `gzip`을 내려주도록 구성하면 호환성 이슈를 원천 차단할 수 있습니다.

**Q4. INP가 200밀리초를 간헐적으로 넘길 때 가장 먼저 의심할 원인은 무엇인가요?**
첫 번째는 **하이드레이션 직후의 입력 지연**이고, 두 번째는 **입력 이벤트 핸들러 내부의 동기식 대규모 DOM 갱신**입니다. 사용자가 페이지가 보이자마자 검색창이나 탭을 눌렀을 때 메인 스레드가 초기 번들 실행에 묶여 있으면 클릭 반응이 200밀리초를 쉽게 넘깁니다. Chrome DevTools의 Performance 패널에서 `Interactions` 트랙을 열어 붉게 표시된 긴 프레임(Long Animation Frame)의 호출 스택을 확인하면 원인이 되는 함수를 바로 찾을 수 있습니다.

**Q5. 코드 스플리팅을 적용했는데 오히려 화면 전환이 끊기거나 CLS가 나빠졌습니다. 어떻게 해결하나요?**
동적 `import()`로 불러오는 컴포넌트가 도착하기 전후의 레이아웃 높이가 다르기 때문입니다. `Suspense`의 `fallback`에 `null`이나 한 줄 텍스트를 넣으면 실제 컴포넌트가 마운트되는 순간 아래 요소들이 한꺼번에 밀려 CLS가 급증합니다. 스플리팅된 영역에는 최종 컴포넌트와 동일한 높이를 유지하는 **고정 높이 스켈레톤(Skeleton)**을 배치하고, 사용자가 자주 이동하는 다음 경로는 링크 호버 시점에 프리페치해야 끊김이 사라집니다.

**Q6. GitHub Pages나 Cloudflare Pages 같은 정적 호스팅을 쓰는데도 Brotli 사전 압축을 직접 빌드해야 하나요?**
대부분의 최신 정적 호스팅 및 CDN(Cloudflare, Fastly, GitHub Pages 앞단 Fastly CDN 등)은 전송 구간에서 자체적으로 **Brotli 압축**을 자동 제공합니다. 따라서 먼저 배포된 사이트의 개발자 도구 네트워크 탭에서 응답 헤더에 `content-encoding: br`이 이미 붙어 있는지 확인해야 합니다. 이미 에지 CDN이 Brotli를 자동 처리하고 있다면 별도 `.br` 사전 압축 플러그인을 중복 구축할 필요 없이 **코드 스플리팅, 이미지 최적화, 메인 스레드 경량화**에 집중하는 편이 훨씬 효과적입니다.

---

## 배포 전 저장해 두고 쓰는 웹 성능 최적화 체크리스트

새 기능이나 테마 변경을 프로덕션에 배포하기 전 아래 항목을 순서대로 점검하면 대형 성능 회귀를 사전에 차단할 수 있습니다.

### 1. 실측 및 관측 (Telemetry)
- [ ] `web-vitals` 기반 RUM 수집 코드가 프로덕션에서 p75 기준 LCP·INP·CLS를 기록하고 있는가?
- [ ] Chrome DevTools에서 **CPU 4x 스로틀링 + Slow 4G** 조건으로 실제 느린 기기 체감을 재현했는가?
- [ ] Google Search Console의 모바일·데스크톱 코어 웹 바이탈 보고서에서 p75 실패 URL 그룹을 확인했는가?

### 2. LCP & CLS (초기 화면 로딩·안정성)
- [ ] 최상단 LCP 히어로 이미지에서 `loading="lazy"`를 제거하고 `fetchpriority="high"`를 적용했는가?
- [ ] 모든 이미지, 동영상, 임베드, 광고 슬롯에 `width`·`height` 또는 CSS `aspect-ratio`를 명시했는가?
- [ ] 웹폰트에 `font-display: swap`과 서브셋(woff2) 최적화를 적용해 텍스트 깜빡임과 밀림을 막았는가?

### 3. Brotli 압축 & 코드 스플리팅 (전송·실행량)
- [ ] 응답 헤더에 `Content-Encoding: br`과 `Vary: Accept-Encoding`이 정상 적용되고, Gzip 폴백이 살아 있는가?
- [ ] 오리진 동적 응답에 Brotli 레벨 11을 걸어 TTFB를 지연시키는 실수가 없는가? (동적 4~5 / 정적 사전 압축 11)
- [ ] 차트·에디터·모달·관리자 화면 등 비핵심 기능이 라우트 또는 상호작용 단위 동적 `import()`로 분리되었는가?
- [ ] `Suspense` 폴백에 고정 높이 스켈레톤을 두어 스플리팅으로 인한 추가 CLS를 방지했는가?

### 4. INP 200밀리초 방어 (반응성)
- [ ] 50밀리초 이상 메인 스레드를 점유하는 긴 작업(Long Task)을 `yieldToMain` 또는 청크 처리로 분할했는가?
- [ ] 제3자 분석·마케팅·채팅 스크립트를 `defer` 또는 사용자 상호작용 이후 지연 로딩으로 분리했는가?

---

웹 성능 최적화는 한 번 점수를 95점으로 찍고 끝나는 일회성 이벤트가 아닙니다. 기능이 늘고 콘텐츠가 쌓일수록 자바스크립트와 외부 리소스는 자연스럽게 불어나기 때문에, **실측 데이터 수집 → 전송 압축(Brotli) → 초기 실행량 통제(코드 스플리팅) → CI 회귀 차단**이라는 파이프라인을 구조적으로 깔아두어야 느린 기기 사용자까지 안정적으로 지킬 수 있습니다.

## 참고 출처

1. [web.dev — Core Web Vitals 공식 가이드 (LCP·INP·CLS 기준 및 최적화)](https://web.dev/articles/vitals)
2. [web.dev — Optimize Interaction to Next Paint (INP)](https://web.dev/articles/optimize-inp)
3. [IETF RFC 7932 — Brotli Compressed Data Format 공식 명세](https://datatracker.ietf.org/doc/html/rfc7932)
4. [Vite 공식 문서 — Building for Production & Rollup Options](https://vite.dev/guide/build.html)
5. [Core Web Vitals SEO: LCP CLS INP 실무에서 꼭 봐야 하는 이유 — 아이보스 (2026-03-22)](https://news.google.com/rss/articles/CBMiT0FVX3lxTFBwb0EtSDN3ZmxtczlWUmN1VDM3T0RIRFpqdHlqSGRqYU9oSFNkTTIyMFB5X09jZE0wS1lka1ZENFJsMF9KQkp4V0hNaUR3aUU?oc=5)
6. [실제 성능 개선 2025 — Akamai (2025-07-03)](https://news.google.com/rss/articles/CBMigwFBVV95cUxOc21kZGFsLWdVeUllb19adG9zeWpJb29qeDNiOEpNTXZNZ3VrdGJtcWswWk1qTllyY2lYVFROaWl3Y3FNVV9NSjliMi1ndWxEMjl3dk1GWEphRWswMHNEaUlDbzB3UU96OHliMHNoaXBqNDZfaV9FalFUNWh1WE5HaTdQTQ?oc=5)
7. [느린 기기를 사용하는 사용자들에게 미치는 웹 블로트의 영향 — GeekNews (2024-03-17)](https://news.google.com/rss/articles/CBMiS0FVX3lxTE1mTmtoSWZaR1d4OW5hXzFtNHBZalRmNEdEQXdWTGRqWGs0UGYxM3dqV0hlVmVfanpEQ3RDOFdUbWg3QVpEOFR2QkRjVQ?oc=5)

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《프론트엔드 성능 최적화 가이드》** — 유동균

<img src="{{ '/assets/images/2026-12-28-lcpinpcls-brotli-github-pages-7-item-1.jpg' | relative_url }}" alt="프론트엔드 성능 최적화 가이드 책 표지 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:340px;width:100%;height:auto;border-radius:12px;" />

▲ **《프론트엔드 성능 최적화 가이드》** / 출처: yes24.com

이 글에서 다룬 LCP·CLS 진단, 텍스트 압축(Gzip·Brotli), 코드 스플리팅, 이미지·폰트 최적화 과정을 실제 React 예제 서비스에 단계별로 적용해 보며 익힐 수 있는 실무 입문서입니다. 단순히 개념만 나열하지 않고 Chrome DevTools의 Network·Performance·Lighthouse 패널을 직접 열어 병목 원인을 추적하고 수정 전후를 검증하는 흐름을 따라가기 때문에, **《프론트엔드 성능 최적화 가이드》** 한 권으로 프론트엔드 성능 튜닝의 전체 맥락을 탄탄하게 잡을 수 있습니다. 특히 서비스 초기 번들이 커지기 시작한 팀에서 성능 예산 기준과 코드 분할 원칙을 공유할 때 실무 레퍼런스로 활용하기 좋습니다.

👉 <a href="https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=ghpages&pageKey=%ED%94%84%EB%A1%A0%ED%8A%B8%EC%97%94%EB%93%9C+%EC%84%B1%EB%8A%A5+%EC%B5%9C%EC%A0%81%ED%99%94+%EA%B0%80%EC%9D%B4%EB%93%9C+%EC%B1%85" target="_blank" rel="sponsored nofollow noopener noreferrer"><strong>《프론트엔드 성능 최적화 가이드》</strong> 쿠팡에서 책 정보 보기</a>

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
