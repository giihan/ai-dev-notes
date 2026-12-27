---
layout: post
title: "구글 서치콘솔 robots.txt에 의해 차단됨 Next.js·Jekyll 해결"
date: 2026-12-27 07:30:00 +0900
description: "구글 서치콘솔 robots.txt에 의해 차단됨 오류의 구조적 원인을 분석하고 Next.js와 Jekyll 환경에서 동적 robots.txt 생성 및 CI 검증으로 재발을 막는 실전 가이드입니다."
image: "/assets/images/2026-12-27-robotstxt-nextjsjekyll.jpg"
tags: ["SEO", "GoogleSearchConsole", "NextJS", "Jekyll", "Automation"]
published: true
english_url: "https://giihans.blogspot.com/2026/12/google-search-console-blocked-by.html"
---
* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.

> **📌 3줄 요약**
> 1. 구글 서치콘솔의 **'robots.txt에 의해 차단됨'** 경고는 수동 작성한 정적 파일의 경로 충돌, 배포 환경 혼용, 또는 서버 `5xx` 응답으로 크롤러가 접근을 중단할 때 발생합니다.
> 2. 색인에서 빼려는 URL을 `Disallow`로 막으면 구글봇이 `noindex` 태그를 읽지 못해 오히려 검색 결과에 빈 스니펫으로 남는 역효과가 생깁니다.
> 3. Next.js `app/robots.ts`와 Jekyll Liquid 조건문으로 환경별 동적 `robots.txt`를 생성하고 배포 전 CI 검증 게이트를 걸면 운영 도메인 차단 사고를 구조적으로 막을 수 있습니다.

<img src="{{ '/assets/images/2026-12-27-robotstxt-nextjsjekyll-github-pages-4-cover.jpg' | relative_url }}" alt="구글 서치콘솔 'robots.txt에 의해 차단됨' 오류 해결: Next.js와 Jekyll 동적 robots.txt 생성 가이드 대표 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

웹사이트 리디자인이나 신규 배포를 마친 뒤 구글 서치콘솔을 열었는데, 핵심 랜딩 페이지와 최신 포스트가 **'robots.txt에 의해 차단됨'** 항목으로 쏟아지는 상황은 실무에서 매우 흔합니다. 스테이징 서버에 걸어둔 `Disallow: /` 한 줄이 그대로 프로덕션 브랜치에 병합되거나, 이전 프레임워크의 경로 규칙이 남아 신규 URL을 막아버리는 식입니다.

더 까다로운 점은 `robots.txt`를 수정해 다시 배포해도 구글 검색 색인이 즉시 복구되지 않는다는 사실입니다. 크롤러의 캐시 정책, HTTP 상태 코드 해석 규칙, 그리고 `noindex` 지시어와의 우선순위를 정확히 이해하지 못하면 며칠씩 트래픽 공백을 겪게 됩니다.

---

## 한눈에 보는 robots.txt 상태·크롤러 동작 매트릭스

서치콘솔 페이지 색인 보고서에 표시되는 `robots.txt` 관련 상태는 크게 두 가지로 갈리며, 서버가 반환하는 HTTP 응답 코드에 따라 크롤러의 행동이 완전히 달라집니다. 아래 표는 RFC 9309 표준과 구글 검색 센터 공식 문서를 기준으로 구글봇(Googlebot)과 네이버 검색 로봇(Yeti)의 처리 기준을 정리한 매트릭스입니다.

| 구분 / HTTP 상태 | 서치콘솔 보고서 상태 | 구글봇(Googlebot) 동작 | 네이버(Yeti) 및 실무 대응 포인트 |
| --- | --- | --- | --- |
| `200 OK` + 일치하는 `Disallow` | **robots.txt에 의해 차단됨** | 해당 URL 크롤링 중단, 색인 미생성 | 의도적 차단이 아니라면 규칙 수정 후 캐시 갱신 요청 필요 |
| `200 OK` + 외부 링크 존재 + `Disallow` | **색인은 생성되었으나 robots.txt에 의해 차단됨** | 본문 크롤링 없이 URL만 색인 유지 | 색인 제거가 목적이라면 `Disallow` 해제 후 `noindex` 적용 필수 |
| `4xx` (`404`, `410` 등, `429` 제외) | 제한 없음 (정상 크롤링) | `robots.txt`가 없는 것으로 간주하고 전체 허용 | 홈페이지 전역 크롤링이 허용되므로 민감 경로는 인증·`noindex`로 보호 |
| `5xx` (`500`, `502`, `503`) / `429` | **크롤링 일시 중단 (차단 유사)** | 서버 과부하로 판단해 크롤링을 일시 중단 | 동적 라우트 장애 시 전체 사이트 색인이 멈추므로 정적 캐시·폴백 필수 |
| `3xx` 리다이렉트 (`301`, `302`) | 리다이렉트 추적 (최대 5회) | 최종 목적지 `robots.txt` 규칙 적용 | `http → https` 또는 `www` 리다이렉트 루프 시 404/차단 오판 발생 |

> **💡 핵심 포인트**
> `robots.txt` 파일은 **크롤링 제어 장치**이지 **색인 삭제 도구**가 아닙니다. 이미 다른 페이지나 외부 백링크에서 참조 중인 URL을 `robots.txt`로 막아두면, 구글은 페이지 내용을 읽지 못한 채 URL 자체만 검색 결과에 노출합니다.

---

## 왜 멀쩡하던 페이지가 갑자기 막히는가: 원리와 배경

정적 `robots.txt` 파일은 단순해 보이지만, 프로덕션 환경에서는 세 가지 구조적 원리 때문에 예상치 못한 차단 오류를 일으킵니다.

### 1. 작성 순서가 아니라 '최장 경로 일치(Longest-Match)'가 이깁니다

많은 개발자가 방화벽 규칙처럼 위에 적은 줄이나 아래에 적은 줄이 덮어씌워질 것이라 가정합니다. 하지만 RFC 9309 표준을 따르는 구글봇은 `Allow`와 `Disallow`의 **문자열 길이가 더 긴 규칙**을 우선 적용합니다.

예를 들어 `Disallow: /blog/`와 `Allow: /blog/2026/`이 함께 있으면 `/blog/2026/post` 경로는 더 구체적인 `Allow`가 이겨 크롤링이 허용됩니다. 반대로 두 규칙의 길이가 완전히 같을 때는 덜 제한적인 `Allow`가 우선합니다.

### 2. Googlebot 캐시 주기와 500 KiB 크기 제한

구글 공식 문서에 따르면 구글봇은 한 번 가져온 `robots.txt`를 통상 **최대 24시간** 동안 캐시합니다. 따라서 배포 직후 잘못된 `Disallow: /`를 5분 만에 되돌렸더라도, 하필 그 5분 사이에 크롤러가 파일을 수집했다면 최대 하루 동안 크롤링이 막힌 상태로 유지됩니다.

또한 구글봇은 `robots.txt` 파일의 처음 **500 KiB(512,000바이트)**까지만 파싱하고 나머지 내용은 무시합니다. 수천 개의 개별 게시물 URL을 수동으로 나열하는 안티패턴을 쓰다 용량 한도를 넘기면 파일 하단의 `Allow`나 `Sitemap` 선언이 통째로 증발합니다.

### 3. 리디자인·자동화 파이프라인에서 터지는 정적 파일의 한계

최근 블로그나 기업 홈페이지는 Next.js, Jekyll, Hugo 같은 정적·하이브리드 생성기를 거쳐 Vercel, Cloudflare Pages, GitHub Pages로 자동 배포됩니다. 이때 `public/robots.txt`나 루트 `robots.txt`를 일반 텍스트 파일로 고정해 두면 환경 분리가 불가능해집니다.

- **프리뷰 도메인 노출 문제:** 개발·스테이징 URL이 검색에 걸리는 것을 막으려고 정적 파일에 `Disallow: /`를 넣었다가 운영 브랜치로 그대로 병합되는 사고가 반복됩니다.
- **리디자인 경로 변경 누락:** 웹사이트 리디자인 과정에서 과거 관리자·임시 경로(`/v2/`, `/draft/`, `/app/`)를 본 서비스 경로로 재사용할 때 기존 `Disallow` 규칙이 새 페이지를 그대로 막아버립니다.
- **검색엔진별 봇 정책 불일치:** 구글(`Googlebot`), 네이버(`Yeti`), 그리고 AI 학습·검색 크롤러 정책이 뒤섞이면서 의도치 않게 `User-agent: *` 블록이 깨지는 사례도 잦습니다.

---

## 시행착오(Trial & Error)와 동적 robots.txt 구현

실무 환경에서 'robots.txt에 의해 차단됨' 경고를 마주했을 때 가장 흔히 빠지는 1차 대응과, 이를 코드 기반 자동 생성으로 전환해야 하는 이유를 단계별로 살펴봅니다.

### 실패하기 쉬운 1차 가설과 전환 이유

처음 장애가 발생하면 대개 두 가지 임시 처방을 시도합니다. 첫째는 `public/robots.txt` 파일을 열어 문제가 된 경로를 수동으로 지우고 바로 커밋하는 방식입니다.

이 방식은 당장 급한 불은 끄지만, 다음 배포에서 스테이징 브랜치를 병합하거나 환경이 바뀔 때 똑같은 장애를 재발시킵니다. 특히 자동화 파이프라인으로 매일 콘텐츠를 발행하는 환경에서는 단 한 번의 설정 실수가 전체 색인 파이프라인을 하루 이상 마비시킵니다.

둘째는 서치콘솔에서 중복 페이지나 테스트 페이지를 없애려고 `robots.txt`에 `Disallow`를 추가하는 방식입니다. 이 경우 구글봇이 해당 페이지의 `<meta name="robots" content="noindex">`나 HTTP `X-Robots-Tag: noindex` 헤더를 아예 읽지 못해, **'색인은 생성되었으나 robots.txt에 의해 차단됨'** 경고만 늘어나는 역효과가 납니다.

> **💡 핵심 포인트**
> 해결의 본질은 텍스트 파일 수동 편집이 아닙니다. **배포 환경 변수(`VERCEL_ENV`, `JEKYLL_ENV`, 커스텀 도메인 여부)에 따라 빌드·런타임 시점에 `robots.txt`를 동적으로 생성하고, CI 단계에서 자동 검증하는 구조**로 전환해야 합니다.

---

### 실행 코드 1: Next.js App Router 동적 `app/robots.ts` 구현

Next.js App Router(13.3 이상)는 `app/robots.ts`(또는 `.js`) 파일에서 `MetadataRoute.Robots` 타입을 반환하는 공식 규약을 제공합니다. 이 방식을 쓰면 `public/robots.txt` 정적 파일을 제거하고, 프로덕션과 프리뷰·개발 환경의 크롤링 허용 정책을 코드로 완벽하게 분리할 수 있습니다.

```typescript
// app/robots.ts
import type { MetadataRoute } from 'next';

const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || 'https://example.com').replace(/\/$/, '');

function isProductionDeployment(): boolean {
  // Vercel, Cloudflare, 자체 Docker 환경 모두 대응하도록 명시적 플래그 우선 확인
  if (process.env.ALLOW_INDEXING === 'true') return true;
  if (process.env.ALLOW_INDEXING === 'false') return false;

  // Vercel 환경에서는 preview/development 브랜치의 검색 노출을 자동 차단
  if (process.env.VERCEL_ENV) {
    return process.env.VERCEL_ENV === 'production';
  }

  return process.env.NODE_ENV === 'production';
}

export default function robots(): MetadataRoute.Robots {
  const isProd = isProductionDeployment();

  // 1. 스테이징·프리뷰 환경은 전체 크롤링 차단
  if (!isProd) {
    return {
      rules: [
        {
          userAgent: '*',
          disallow: '/',
        },
      ],
    };
  }

  // 2. 프로덕션 환경: 핵심 페이지와 정적 리소스는 명시적 허용, 비공개 API·검색 파라미터만 차단
  return {
    rules: [
      {
        userAgent: ['Googlebot', 'Yeti'],
        allow: ['/', '/_next/static/', '/_next/image'],
        disallow: [
          '/api/',
          '/admin/',
          '/private/',
          '/preview/',
          '/*?preview=*',
        ],
      },
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/admin/', '/private/'],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
```

위 코드에서 눈여겨볼 부분은 세 가지입니다. 첫째, `public/robots.txt`가 프로젝트에 함께 남아 있으면 정적 파일이 `app/robots.ts`보다 우선 서빙되거나 충돌할 수 있으므로 **반드시 `public/robots.txt`를 삭제**해야 합니다.

둘째, `/_next/static/`과 `/_next/image`를 차단하지 않도록 명시했습니다. Next.js의 자바스크립트 번들이나 CSS 청크가 `robots.txt`에 막히면 구글봇이 페이지를 정상 렌더링하지 못해 모바일 사용성 및 코어 웹 바이탈 평가가 하락합니다.

셋째, `VERCEL_ENV`만 믿지 않고 `ALLOW_INDEXING` 환경 변수를 최우선으로 두었습니다. 자체 호스팅이나 도커 컨테이너에서는 스테이징 서버도 `NODE_ENV=production`으로 빌드되기 때문에 명시적 스위치가 없으면 스테이징 사이트가 그대로 색인됩니다.

---

### 실행 코드 2: Jekyll + GitHub Pages 동적 Liquid `robots.txt` 구현

Jekyll은 정적 사이트 생성기지만, 파일 최상단에 빈 YAML front matter(`---`)를 추가하면 `.txt` 파일도 Liquid 템플릿 엔진으로 동적 렌더링할 수 있습니다. 이를 활용하면 로컬 개발(`development`), 테스트 브랜치, 프로덕션(`production`) 환경에 맞춰 서로 다른 `robots.txt`를 빌드 시점에 생성할 수 있습니다.

먼저 사이트 루트 디렉터리에 아래 내용으로 `robots.txt` 파일을 작성합니다.

```liquid
---
layout: none
permalink: /robots.txt
---
{% assign is_prod = false %}
{% if jekyll.environment == "production" and site.allow_indexing != false %}
  {% assign is_prod = true %}
{% endif %}

{% if is_prod %}
User-agent: Googlebot
Allow: /
Disallow: /drafts/
Disallow: /assets/internal/
Disallow: /search/

User-agent: Yeti
Allow: /
Disallow: /drafts/
Disallow: /assets/internal/
Disallow: /search/

User-agent: *
Allow: /
Disallow: /drafts/
Disallow: /private/

Sitemap: {{ site.url }}{{ site.baseurl }}/sitemap.xml
{% else %}
User-agent: *
Disallow: /
{% endif %}
```

`_config.yml` 파일에는 프로덕션 도메인 URL과 인덱싱 제어 플래그를 명시합니다.

```yaml
# _config.yml
url: "https://your-domain.com"
baseurl: ""
allow_indexing: true
```

GitHub Pages 기본 빌드 환경은 `JEKYLL_ENV=production`으로 실행됩니다. 만약 커스텀 GitHub Actions 워크플로로 배포한다면 빌드 단계에 반드시 `JEKYLL_ENV: production`을 선언해야 하며, 테스트용 스테이징 브랜치 워크플로에서는 `JEKYLL_ENV: staging`으로 지정해 자동으로 `Disallow: /`가 생성되도록 분리할 수 있습니다.

---

### 실행 코드 3: 배포 전 CI 자동 검증 스크립트 (차단 사고 0% 게이트)

동적 생성 코드를 작성했더라도 환경 변수 오타 한 글자면 프로덕션에 `Disallow: /`가 그대로 배포될 수 있습니다. 이를 원천 차단하려면 GitHub Actions 배포 직후 또는 빌드 결과물 단계에서 `robots.txt`를 파싱해 검증하는 테스트를 붙여야 합니다.

```javascript
// scripts/verify-robots.mjs
import assert from 'node:assert/strict';

const TARGET_URL = process.env.ROBOTS_CHECK_URL || 'https://your-domain.com/robots.txt';
const EXPECT_PROD = process.env.EXPECT_PROD !== 'false';

async function verifyRobots() {
  const res = await fetch(TARGET_URL, { redirect: 'follow' });

  // 1. 5xx 또는 429 응답은 크롤링 전체 중단으로 이어지므로 즉시 실패 처리
  assert.equal(res.status, 200, `Expected HTTP 200, got ${res.status}`);

  const contentType = res.headers.get('content-type') || '';
  assert.match(contentType, /text\/plain/i, `Unexpected Content-Type: ${contentType}`);

  const body = await res.text();
  const byteSize = Buffer.byteLength(body, 'utf8');

  // 2. 구글봇 robots.txt 최대 파싱 한도(500 KiB) 검증
  assert.ok(byteSize <= 512000, `robots.txt exceeds 500 KiB limit (${byteSize} bytes)`);

  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  if (EXPECT_PROD) {
    // 3. 프로덕션 환경에서 루트 전체 차단 규칙이 포함되었는지 검사
    const hasRootDisallow = lines.some((line) => /^Disallow:\s*\/$/i.test(line));
    assert.equal(hasRootDisallow, false, 'CRITICAL: Production robots.txt blocks root (/)!');

    // 4. Sitemap 절대 URL 포함 여부 확인
    const hasSitemap = lines.some((line) => /^Sitemap:\s*https?:\/\/.+/i.test(line));
    assert.equal(hasSitemap, true, 'Missing absolute Sitemap URL in production robots.txt');
  } else {
    const hasRootDisallow = lines.some((line) => /^Disallow:\s*\/$/i.test(line));
    assert.equal(hasRootDisallow, true, 'Staging robots.txt must disallow root (/)');
  }

  console.log(`[PASS] ${TARGET_URL} verified (${byteSize} bytes, prod=${EXPECT_PROD})`);
}

verifyRobots().catch((err) => {
  console.error(`[FAIL] robots.txt verification failed:`, err.message);
  process.exit(1);
});
```

이 스크립트를 배포 파이프라인의 마지막 스텝(`node scripts/verify-robots.mjs`)으로 연결해 두면, 프로덕션에 루트 차단 규칙이 올라가거나 `Content-Type`이 `text/html`(커스텀 404 페이지가 200으로 내려오는 오류)로 깨졌을 때 즉시 알람을 받고 롤백할 수 있습니다.

---

## 심층 비교표 및 솔직한 트레이드오프

정적 파일 관리 방식과 Next.js·Jekyll 동적 생성 방식은 각기 장단점이 뚜렷합니다. 팀 규모와 배포 아키텍처에 따라 어떤 방식을 선택해야 하는지 아래 비교표로 정리했습니다.

| 비교 항목 | 정적 `public/robots.txt` | Next.js `app/robots.ts` | Jekyll Liquid `robots.txt` |
| --- | --- | --- | --- |
| **생성 시점** | 수동 작성 (파일 고정) | 빌드 시 정적 생성 또는 요청 시 런타임 생성 | 정적 사이트 빌드 시점(SSG) |
| **환경별 자동 분기** | 불가능 (브랜치별 수동 덮어쓰기 필요) | 매우 우수 (`VERCEL_ENV`, 커스텀 env 연동) | 우수 (`JEKYLL_ENV`, `_config.yml` 오버라이드) |
| **다중 도메인·멀티테넌트 대응** | 불가능 | 가능 (`headers()`와 결합해 호스트별 동적 응답) | 제한적 (도메인별 별도 빌드 필요) |
| **`5xx` 서버 장애 리스크** | 거의 없음 (CDN 정적 서빙) | 런타임 동적 렌더링(`force-dynamic`) 시 존재 | 없음 (정적 HTML/TXT로 배포) |
| **구현·유지보수 난이도** | 매우 낮음 | 낮음~중간 (TypeScript 타입 안정성 확보) | 낮음 (Liquid 문법 공백 주의 필요) |
| **권장 적용 대상** | 단일 도메인 초소형 정적 사이트 | SaaS, 멀티 환경 웹앱, 프리뷰 배포 팀 | GitHub Pages 기술 블로그, 문서 사이트 |

### 도입 시 반드시 알아야 할 솔직한 단점과 한계

동적 `robots.txt` 생성이 만능은 아닙니다. 실무에 도입하기 전 아래 세 가지 트레이드오프를 반드시 고려해야 합니다.

1. **런타임 동적 생성 시 `5xx` 리스크 증가:** Next.js에서 `app/robots.ts` 내부에 데이터베이스 조회나 외부 API 호출을 넣어 `force-dynamic`으로 동작하게 만들면, DB 장애 순간 `robots.txt`가 `500 Internal Server Error`를 반환합니다. 구글봇은 `5xx`를 만나면 사이트 전체 크롤링을 중단하므로, 동적 `robots.ts`라도 가급적 **외부 I/O 없이 환경 변수 기반으로 빌드 타임 정적 생성(Static Generation)** 되도록 유지하는 것이 안전합니다.
2. **Jekyll Liquid 공백·줄바꿈 오염 문제:** Jekyll 템플릿에서 조건문을 잘못 감싸면 `robots.txt` 파일 최상단에 불필요한 빈 줄이 여러 개 생기거나, `User-agent:` 블록 사이에 의도치 않은 빈 줄이 끼어들어 그룹이 분리될 수 있습니다. 빌드 후 `_site/robots.txt` 실제 출력물을 반드시 확인해야 합니다.
3. **도입하지 말아야 할 상황:** 프리뷰·스테이징 환경이 아예 없고 단일 프로덕션 도메인만 수동 관리하는 초간단 포트폴리오 페이지라면, 동적 생성 로직을 얹는 것 자체가 오버엔지니어링입니다. 이 경우에는 단순 정적 파일과 CI 검증 스크립트 1개만 두는 편이 훨씬 투명하고 안전합니다.

> **💡 핵심 포인트**
> Next.js `app/robots.ts`를 쓸 때 `headers()`나 `cookies()` 같은 동적 함수를 호출하지 않으면 Next.js가 빌드 시점에 정적 파일로 캐싱합니다. 환경 분기의 유연함과 정적 파일의 안정성을 동시에 챙기는 가장 이상적인 패턴입니다.

---

## 상황별·유형별 실전 적용 가이드

운영 중인 사이트의 성격과 장애 원인에 따라 대응 순서를 다르게 가져가야 합니다. 현업에서 가장 자주 부딪히는 4가지 시나리오별 실행 절차입니다.

### 시나리오 1: Next.js + Vercel 프리뷰·프로덕션 이중 도메인 운영 팀

Vercel은 모든 Pull Request마다 `*.vercel.app` 프리뷰 URL을 생성합니다. 기본 설정으로 `X-Robots-Tag: noindex` 헤더가 프리뷰에 붙지만, 커스텀 스테이징 도메인(`staging.example.com`)을 연결한 순간 검색엔진에 노출될 위험이 생깁니다.

1. 프로젝트 루트의 기존 `public/robots.txt` 파일을 삭제합니다.
2. `app/robots.ts`를 생성하고 프로덕션 프로젝트 환경 변수에만 `ALLOW_INDEXING=true`를 설정합니다.
3. 프리뷰·스테이징 프로젝트 환경 변수에는 `ALLOW_INDEXING=false`를 고정합니다.
4. 배포 후 `curl -i https://example.com/robots.txt`와 `curl -i https://staging.example.com/robots.txt`의 응답 본문 및 `HTTP 200` 상태를 교차 확인합니다.

### 시나리오 2: GitHub Pages + Jekyll 자동 발행 기술 블로그

자동화 스크립트로 마크다운 포스트를 커밋·푸시해 발행하는 Jekyll 블로그에서는 `_config.yml`의 `url` 값이 누락되거나 `baseurl` 슬래시가 중복되어 `Sitemap` 경로가 깨지는 일이 흔합니다.

1. 루트 `robots.txt` 상단에 `layout: none`과 `permalink: /robots.txt` 프런트매터를 선언합니다.
2. 로컬에서 `JEKYLL_ENV=production bundle exec jekyll build`를 실행한 뒤 `_site/robots.txt` 파일이 의도대로 생성됐는지 직접 열어 확인합니다.
3. `sitemap.xml` 주소에 이중 슬래시(`//sitemap.xml`)가 들어가지 않았는지 점검합니다.
4. GitHub Actions 배포 워크플로 마지막에 `verify-robots.mjs` 검증 단계를 추가합니다.

### 시나리오 3: 웹사이트 리디자인·URL 개편 직후 색인 급감 대응

웹사이트를 리디자인할 때 기존 `/board/view` 구조를 `/blog/post`로 옮기면서 구버전 `Disallow` 규칙이나 Cloudflare 방화벽 봇 차단이 그대로 남아 페이지 접근이 막히는 경우가 많습니다.

1. 구글 서치콘솔 **설정 → 크롤링 → robots.txt** 리포트로 이동해 구글이 마지막으로 가져온 `robots.txt` 버전과 타임스탬프를 확인합니다.
2. **URL 검사 도구**에 차단된 대표 URL을 입력하고 **'실제 URL 테스트'**를 눌러 현재 라이브 서버의 `robots.txt` 기준에서도 막히는지 판별합니다.
3. 서버 `robots.txt`를 수정했다면 서치콘솔 `robots.txt` 보고서 우측 메뉴에서 **'다시 크롤링 요청'**을 눌러 24시간 캐시 만료를 앞당깁니다.
4. 리디자인으로 사라진 구버전 URL은 `robots.txt`로 막지 말고, 대응하는 신규 URL로 `301` 영구 리다이렉트 처리해야 기존 검색 평가가 승계됩니다.

### 시나리오 4: 구글 서치콘솔과 네이버 서치어드바이저를 함께 운영하는 국내 홈페이지

국내 트래픽을 노리는 서비스나 블로그는 구글 서치콘솔과 네이버 서치어드바이저에 사이트를 동시에 등록합니다. 네이버 검색 로봇(`Yeti`)은 기본적으로 `User-agent: *` 규칙을 따르지만, `User-agent: Yeti` 그룹이 별도로 존재하면 `User-agent: *` 대신 전용 그룹만 적용합니다.

- **전용 블록 주의:** `User-agent: Yeti`를 선언해 놓고 그 안에 `Disallow`만 적고 `Allow: /`나 공통 제외 경로를 빠뜨리면 구글과 네이버의 크롤링 범위가 완전히 달라집니다.
- **검증 이중화:** `robots.txt` 수정 후에는 구글 서치콘솔의 robots.txt 보고서와 네이버 서치어드바이저의 **검증 → robots.txt** 도구를 둘 다 실행해 각 검색엔진이 정상 수집(`200 OK`)하는지 확인해야 합니다.

---

## 현장에서 가장 많이 하는 실수 & 안티패턴 4가지

코드를 깔끔하게 짜고도 운영 단계에서 반복적으로 발생하는 치명적 안티패턴 4가지입니다.

### 1. 검색 결과에서 페이지를 지우려고 `Disallow`를 거는 실수

가장 흔하면서도 치명적인 오해입니다. 테스트 페이지나 개인정보가 노출된 URL을 급히 검색에서 없애려고 `robots.txt`에 `Disallow: /secret`을 추가하면, 구글봇이 해당 페이지에 방문하지 못해 페이지 안에 넣어둔 `noindex` 메타 태그를 평생 읽지 못합니다.

- **올바른 해결책:** 색인에서 완전히 빼야 하는 페이지는 `robots.txt`에서 크롤링을 **허용한 상태**로 두고, 응답 HTML에 `<meta name="robots" content="noindex">` 또는 HTTP 헤더 `X-Robots-Tag: noindex`를 반환해야 합니다. 보안상 접근 자체를 막아야 하는 페이지라면 인증(401/403)으로 보호하세요.

### 2. CSS·JS·이미지 정적 자산 경로를 차단하는 실수

과거 SEO 팁을 그대로 따라 `Disallow: /assets/`, `Disallow: /_next/`, `Disallow: /static/` 같은 규칙을 넣는 경우입니다. 현대 구글봇은 헤드리스 크롬 기반으로 자바스크립트를 실행해 페이지를 렌더링합니다.

- **올바른 해결책:** 정적 리소스 폴더가 차단되면 구글은 깨진 HTML 화면을 기준으로 페이지 품질과 모바일 가독성을 낮게 평가합니다. 내부 문서나 원본 다운로드 파일만 별도 디렉터리(`/private-assets/`)로 분리해 차단하세요.

### 3. `User-agent` 그룹을 빈 줄 없이 혼합하거나 문법을 어기는 실수

`robots.txt`는 레코드 그룹 단위로 해석됩니다. `User-agent: Googlebot` 아래에 규칙을 적은 뒤 빈 줄을 넣지 않고 `User-agent: Yeti`를 이어 붙이거나, 반대로 두 `User-agent` 사이에 빈 줄을 넣어버리면 의도치 않게 규칙이 합쳐지거나 빈 그룹이 됩니다.

- **올바른 해결책:** 서로 다른 규칙을 적용할 봇 그룹 사이는 반드시 **빈 줄 1개**로 분리하고, 경로는 항상 슬래시(`/`)로 시작하며 대소문자를 정확히 구분해야 합니다. (`/Admin/`과 `/admin/`은 완전히 다른 경로입니다.)

### 4. 커스텀 404 에러 페이지가 HTTP `200 OK`로 응답하는 실수

SPA(Single Page Application)나 잘못 설정된 프록시 서버에서는 `/robots.txt` 요청이 실패했을 때 `404 Not Found` 대신 `index.html`을 `200 OK`로 내려보내는 경우가 있습니다. 크롤러 입장에서는 HTML 태그가 가득한 파일을 유효한 `robots.txt`로 받아 파싱 오류를 일으키거나 예기치 않은 크롤링 저하로 이어집니다.

- **올바른 해결책:** `/robots.txt` 응답 헤더가 반드시 `HTTP/2 200`과 `Content-Type: text/plain; charset=utf-8`을 반환하는지 `curl -I` 명령어로 검증하세요.

---

## 실무 롱테일 FAQ 6가지

**Q1. `robots.txt`를 수정해 배포했는데 구글 서치콘솔에는 여전히 '차단됨'으로 뜹니다. 언제 반영되나요?**
구글봇은 `robots.txt` 파일을 보통 최대 24시간 동안 캐시합니다. 즉시 반영이 필요하다면 구글 서치콘솔 좌측 하단 **설정 → 크롤링 → robots.txt** 메뉴로 들어가 해당 호스트의 점 세 개(⋮) 메뉴에서 **'다시 크롤링 요청'**을 클릭하세요. 파일이 갱신된 뒤에도 페이지 색인 보고서의 집계 수치가 완전히 줄어들기까지는 실제 개별 URL 재크롤링 주기에 따라 수일에서 수주가 걸릴 수 있습니다.

**Q2. 'robots.txt에 의해 차단됨'과 '색인은 생성되었으나 robots.txt에 의해 차단됨'의 차이는 무엇인가요?**
전자는 크롤링이 막혀 아예 색인이 만들어지지 않은 상태입니다. 후자는 크롤링은 막혀 있지만 다른 웹페이지의 링크 등을 통해 구글이 해당 URL의 존재를 알고 있어, 본문 설명 없이 URL 제목만 검색 결과에 등록해 둔 상태입니다. 후자를 검색 결과에서 완전히 내리려면 `robots.txt` 차단을 먼저 풀고 `noindex` 태그를 적용해야 합니다.

**Q3. Next.js 프로젝트에서 `app/robots.ts`를 만들었는데 계속 예전 규칙이 나옵니다.**
가장 흔한 원인은 두 가지입니다. 첫째, `public/robots.txt` 정적 파일이 삭제되지 않고 남아 있는 경우 정적 파일이 우선 제공될 수 있습니다. 둘째, Cloudflare나 앞단 CDN에서 `/robots.txt` 경로를 긴 `Cache-Control` TTL로 캐싱하고 있는 경우이므로 CDN 캐시 퍼지(Purge) 후 `curl -i`로 응답 헤더를 확인해야 합니다.

**Q4. GitHub Pages 커스텀 도메인 연결 직후 `robots.txt` 가져오기에 실패합니다.**
`http://`, `https://`, `www`, `non-www` 간 리다이렉트 설정이 꼬여 5회를 초과하는 리다이렉트 루프가 발생했거나, HTTPS 인증서 발급 전이라 연결이 거부되었을 가능성이 큽니다. GitHub 저장소 설정의 **Enforce HTTPS** 활성화 상태와 DNS 레코드(A 레코드 및 CNAME)가 공식 가이드와 일치하는지 먼저 점검하세요.

**Q5. `robots.txt`에 `Sitemap` 주소는 꼭 넣어야 하나요? 상대 경로로 써도 되나요?**
필수는 아니지만 구글·네이버 등 모든 주요 검색엔진이 사이트맵 위치를 자동 발견하도록 돕기 때문에 넣는 것이 표준 모범 사례입니다. 단, `/sitemap.xml` 같은 상대 경로가 아니라 `https://your-domain.com/sitemap.xml`처럼 프로토콜과 도메인이 모두 포함된 **완전한 절대 URL**로 작성해야 합니다.

**Q6. 블로그나 홈페이지에서 AI 크롤러(GPTBot 등)만 막고 구글·네이버 검색 노출은 유지할 수 있나요?**
가능합니다. `robots.txt`는 봇별 개별 그룹 지정을 지원하므로 `User-agent: Googlebot`과 `User-agent: Yeti`에는 `Allow: /`를 부여하고, 차단을 원하는 특정 AI 수집 봇의 `User-agent` 그룹만 별도로 추가해 `Disallow: /`를 지정하면 검색 색인에 영향을 주지 않고 정책을 분리할 수 있습니다.

---

## 저장해 두고 쓰는 배포 전 robots.txt 체크리스트

프로덕션 배포나 리디자인 릴리즈 직전에 아래 7개 항목을 순서대로 점검하세요.

- [ ] **HTTP 상태 & MIME 타입:** `curl -I https://도메인/robots.txt` 실행 시 `200 OK`와 `text/plain` 응답 확인
- [ ] **정적·동적 파일 충돌 제거:** Next.js `app/robots.ts` 사용 시 기존 `public/robots.txt` 완전 삭제 여부 확인
- [ ] **프로덕션 루트 차단 방지:** 운영 환경 결과물에 `Disallow: /`가 포함되지 않았는지 CI 스크립트로 검증
- [ ] **정적 리소스 허용:** CSS, JS, 폰트, 이미지 경로(`/_next/static/`, `/assets/` 등)가 차단되지 않았는지 확인
- [ ] **`noindex` 충돌 점검:** 색인에서 제외하려는 페이지가 `robots.txt`에 막혀 있지 않은지 확인
- [ ] **절대 경로 사이트맵 선언:** `Sitemap: https://...` 주소가 실제 `200 OK` XML을 반환하는지 확인
- [ ] **검색엔진 재수집 확인:** 구글 서치콘솔 `robots.txt` 보고서 및 네이버 서치어드바이저 검증 도구 통과 확인

검색엔진 최적화 장애의 상당수는 복잡한 알고리즘 변화보다 **배포 파이프라인에 방치된 단 한 줄의 설정 파일**에서 시작됩니다. `robots.txt`를 수동 편집 대상이 아닌 **환경별 코드와 자동 검증 테스트의 대상**으로 격상시키면, 리디자인이나 잦은 배포 환경에서도 색인 중단 사고를 구조적으로 예방할 수 있습니다.

---

## 공식 문서 및 참고 출처

1. **Google Search Central — robots.txt 사양 및 Google의 해석 방식**: [https://developers.google.com/search/docs/crawling-indexing/robots/robots_txt](https://developers.google.com/search/docs/crawling-indexing/robots/robots_txt)
2. **IETF RFC 9309 — Robots Exclusion Protocol 공식 표준**: [https://www.rfc-editor.org/rfc/rfc9309.html](https://www.rfc-editor.org/rfc/rfc9309.html)
3. **Next.js 공식 문서 — Metadata Files (`robots.txt` / `app/robots.ts`)**: [https://nextjs.org/docs/app/api-reference/file-conventions/metadata/robots](https://nextjs.org/docs/app/api-reference/file-conventions/metadata/robots)
4. **Jekyll 공식 문서 — Front Matter 및 Environment 설정**: [https://jekyllrb.com/docs/configuration/environments/](https://jekyllrb.com/docs/configuration/environments/)
5. **오픈애즈 — 구글 서치콘솔 사용법, 등록부터 AI 실적 보고서까지 (2026-10-14)**
6. **매드클럽 — 웹사이트를 리디자인할 때, SEO 체크리스트 (2024-02-13)**

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《HTTP 완벽 가이드》** — 데이빗 고울리, 브라이언 토티 외

<img src="{{ '/assets/images/2026-12-27-robotstxt-nextjsjekyll-github-pages-4-item-1.jpg' | relative_url }}" alt="HTTP 완벽 가이드 책 표지 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:340px;width:100%;height:auto;border-radius:12px;" />

▲ **《HTTP 완벽 가이드》** / 출처: yes24.com

`robots.txt` 차단 오류를 표면적인 문법 암기로만 접근하면 `3xx` 리다이렉트 루프, `5xx` 일시 중단, CDN 캐시 헤더(`Cache-Control`), `X-Robots-Tag` 같은 HTTP 프로토콜 레벨의 문제를 만나자마자 막히게 됩니다. **《HTTP 완벽 가이드》**는 웹 크롤러의 동작 구조와 로봇 배제 표준(`robots.txt`)을 전담 챕터로 다루며, 상태 코드·리다이렉트·캐싱 메커니즘까지 웹 인프라의 원리를 깊이 있게 설명합니다. Next.js나 정적 사이트 배포 파이프라인을 운영하며 검색엔진 크롤링과 HTTP 응답 제어를 탄탄히 다지고 싶은 개발자에게 **《HTTP 완벽 가이드》** 일독을 권합니다.

👉 <a href="https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=ghpages&pageKey=HTTP+%EC%99%84%EB%B2%BD+%EA%B0%80%EC%9D%B4%EB%93%9C+%EC%B1%85" target="_blank" rel="sponsored nofollow noopener noreferrer"><strong>《HTTP 완벽 가이드》</strong> 쿠팡에서 책 정보 보기</a>

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
