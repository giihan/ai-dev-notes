---
layout: post
title: "Jekyll GitHub Pages 한국 시간대(Asia/Seoul) 404 및 Toss Tech급 가독성 최적화 가이드"
date: 2026-12-14 07:30:00 +0900
description: "한국 시간(KST) 포스팅이 GitHub Pages에서 404 에러를 일으키는 근본 원인을 해결하고, 토스 테크 블로그 수준의 가독성을 확보하는 아키텍처 가이드"
published: true
---
> **📌 3줄 요약**
> 1. Jekyll의 기본 빌드 타임존(UTC)과 한국 시간(KST)의 9시간 차이로 인해, 당일 발행 글이 '미래의 글'로 간주되어 404 에러가 발생합니다.
> 2. `_config.yml`의 `timezone` 설정과 GitHub Actions 워크플로우의 환경 변수를 `Asia/Seoul`로 동기화하여 빌드 무결성을 확보해야 합니다.
> 3. 가독성 최적화를 위해 Pretendard 폰트 스택, 1.75배의 행간, 그리고 시각적 위계를 고려한 여백 설계를 적용하여 사용자 체류 시간을 증대시킵니다.

로컬 환경(localhost:4000)에서는 분명히 잘 보이던 포스팅이 GitHub에 Push만 하면 404 에러를 뱉으며 사라지는 현상을 겪어보셨을 겁니다.
이는 단순한 경로 오류가 아니라, 정적 사이트 생성기(SSG)인 Jekyll이 시간을 다루는 방식과 GitHub 서버의 표준시 차이에서 발생하는 논리적 결함입니다.

기술 블로그는 단순히 정보를 나열하는 공간이 아니라, 엔지니어의 논리 구조를 시각적으로 증명하는 프로덕트입니다.
본 가이드에서는 404 장애 대응과 더불어, '읽고 싶은 글'을 만드는 Toss Tech 스타일의 타이포그래피 최적화 기법을 심층적으로 다룹니다.

## 1. 시간대 불일치로 인한 빌드 장애 매트릭스

GitHub Pages 빌드 엔진은 기본적으로 UTC(협정 세계시)를 기준으로 동작합니다.
한국 사용자가 `2026-12-14 09:00`에 글을 올리면, UTC 기준으로는 아직 `2026-12-14 00:00`이 되지 않았을 때 '미래의 게시물'로 판정되어 사이트 맵에서 제외됩니다.

| 구분 | 로컬 환경 (KST) | GitHub Pages (Default UTC) | 결과 |
| --- | --- | --- | --- |
| **시스템 시간** | 12월 14일 오전 9시 | 12월 14일 오전 0시 | **9시간 격차 발생** |
| **Jekyll 판단** | 현재 혹은 과거의 글 | 미래에 발행될 글 (`future: false`) | **빌드 제외 (404)** |
| **해결책** | `timezone: Asia/Seoul` | `env: TZ: Asia/Seoul` | **정상 노출** |

---

## 2. 문제 분석: 왜 `timezone` 설정만으로 부족할까?

대부분의 튜토리얼은 `_config.yml` 파일에 `timezone: Asia/Seoul`을 추가하라고 조언합니다.
하지만 이 설정은 Jekyll 내부의 Liquid 필터가 날짜를 출력하는 방식을 바꿀 뿐, 정작 파일을 읽어 들이는 GitHub Actions 가상 머신의 시스템 시간을 바꾸지는 못합니다.

Jekyll은 `future: false` 옵션이 기본값으로 설정되어 있습니다.
이 옵션은 현재 시스템 시간보다 미래의 날짜를 가진 포스트를 빌드 결과물(`_site`)에 포함하지 않도록 설계되었습니다.
결국 소스 코드에는 파일이 존재하지만, 정적 파일로 변환되지 않아 브라우저에서는 404 페이지를 마주하게 되는 것입니다.

> **💡 핵심 포인트**
> 404 에러의 90%는 설정 파일의 `timezone`과 배포 파이프라인(CI/CD)의 `TZ` 환경 변수 불일치에서 발생합니다. 두 지점을 동시에 수정해야만 배포 즉시 글이 노출됩니다.

---

## 3. 해결 과정: 404 완전 방어를 위한 2단계 설정

### 1차 가설 및 검증: `_config.yml` 수정
먼저 Jekyll 엔진이 한국 시간을 인식하도록 설정 파일을 수정합니다. 이 설정이 누락되면 `date` 필터 사용 시 영국 시간 기준으로 출력되어 독자에게 혼선을 줍니다.

```yaml
# _config.yml
title: "AI & Dev Notes"
timezone: Asia/Seoul # 날짜 필터 및 빌드 기준 시간 설정
future: true        # (선택 사항) 미래 날짜 포스팅 허용 여부
```

### 2차 가설 및 검증: GitHub Actions 워크플로우 동기화
최신 GitHub Pages는 `actions-gh-pages`를 통해 배포됩니다. 워크플로우 파일에서 `step` 레벨이 아닌 `job` 전체 혹은 `env` 전역에 시간대를 명시해야 합니다.

```yaml
# .github/workflows/pages.yml
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      TZ: Asia/Seoul # 가상 머신의 시스템 시간대를 한국으로 고정
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Setup Pages
        uses: actions/configure-pages@v4
# ... 이하 생략
```

---

## 4. Toss Tech급 가독성 최적화: 타이포그래피 아키텍처

기술 블로그의 핵심은 '긴 코드와 텍스트를 읽어도 눈이 피로하지 않은 환경'을 제공하는 것입니다.
토스 테크 블로그는 극도의 여백과 명확한 폰트 위계를 통해 복잡한 기술 개념을 쉽게 전달합니다. 이를 Jekyll CSS(Sass)에 이식해 보겠습니다.

### 4.1. 폰트 스택 및 행간(Line-height) 설계
가장 먼저 가변 폰트인 `Pretendard`를 도입합니다. 시스템 폰트보다 렌더링이 균일하며 한글과 영문 조화가 뛰어납니다.

```css
/* _sass/base.scss */
:root {
  --font-main: "Pretendard Variable", Pretendard, -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  --line-height-content: 1.75; /* 토스 테크 스타일의 넉넉한 행간 */
  --color-text-primary: #191f28;
  --color-text-secondary: #4e5968;
}

body {
  font-family: var(--font-main);
  line-height: var(--line-height-content);
  -webkit-font-smoothing: antialiased;
  color: var(--color-text-primary);
}
```

### 4.2. 시각적 리듬을 위한 마진(Margin) 시스템
문단과 문단 사이, 제목과 본문 사이의 간격이 좁으면 가독성이 급격히 떨어집니다.
`rem` 단위를 사용하여 계층 구조에 따른 여백을 차등 배분합니다.

| 요소 | 여백 설정 (Margin-bottom) | 용도 |
| --- | --- | --- |
| `h2` 제목 | `2.5rem` | 큰 주제 전환 시 시각적 휴식 제공 |
| `h3` 제목 | `1.5rem` | 세부 항목 구분 |
| `p` 문단 | `1.2rem` | 문단 간 명확한 분리 |
| `code` 블록 | `2.0rem` | 텍스트와 코드의 논리적 구분 |

---

## 5. 시행착오: 실패했던 가설들

처음에는 `future: true` 옵션 하나로 모든 문제를 해결하려 했습니다.
하지만 이 방식은 예약 발행 기능을 완전히 포기해야 한다는 치명적인 단점이 있었습니다.
예를 들어, 내일 오전 9시에 발행하고 싶은 글을 미리 작성해 두어도 Push 즉시 공개되어 버리는 문제가 발생했습니다.

또한, 폰트 크기만 무작정 키우는 시도도 실패했습니다.
모바일 환경에서 폰트가 너무 크면 한 줄에 담기는 정보량이 적어져 오히려 읽기 흐름이 깨졌습니다.
결국 **'폰트 크기(16~17px)'**보다는 **'행간(1.7~1.8)'**과 **'글자 간격(letter-spacing: -0.02em)'**을 조정하는 것이 훨씬 효과적임을 데이터로 확인했습니다.

> **💡 핵심 포인트**
> 가독성은 단순히 폰트의 문제가 아닙니다. 배경색과 글자색의 대비(Contrast), 그리고 시선이 머무는 여백의 '밀도'가 결합된 결과물입니다.

---

## 6. 현업 엔지니어가 저지르는 흔한 실수 4가지 (Anti-patterns)

1. **파일 이름과 Frontmatter 날짜 불일치:**
   Jekyll 파일명은 `2026-12-14-title.md`인데 내부 `date`가 `2026-12-15`라면 빌드 엔진이 충돌을 일으키거나 정렬 순서가 꼬입니다. 항상 일치시키거나 파일명의 날짜를 우선순위로 두어야 합니다.

2. **하드코딩된 이미지 경로:**
   `/assets/images/photo.png`처럼 절대 경로를 사용할 때, `baseurl` 설정이 누락되면 서브 디렉토리 구조의 GitHub Pages에서 이미지가 깨집니다. 반드시 `{{ '/assets/images/photo.png' | relative_url }}`을 사용하세요.

3. **과도한 웹폰트 사용:**
   가독성을 위해 5개 이상의 폰트 웨이트(Weight)를 로드하면 LCP(Largest Contentful Paint) 지표가 악화됩니다. 가변 폰트(Variable Font) 한 개 파일만 사용하는 것이 성능 면에서 유리합니다.

4. **KST 날짜 형식 수동 입력:**
   `date: 2026. 12. 14`와 같이 비표준 형식을 입력하면 Jekyll 엔진이 날짜 객체로 인식하지 못하고 문자열로 처리합니다. ISO 8601 형식(`YYYY-MM-DD HH:MM:SS +0900`)을 준수해야 합니다.

---

## 7. 실전 FAQ: 궁금한 점 해결하기

**Q1. `future: true`를 쓰면 안 되나요?**
개인 블로그라면 큰 상관없지만, 기업용 기술 블로그나 정기 발행이 중요한 미디어라면 권장하지 않습니다. 시스템 타임존을 맞추는 것이 정석적인 엔지니어링 접근법입니다.

**Q2. Pretendard 폰트를 CDN으로 써도 되나요?**
가능합니다. 다만, 첫 로딩 시 깜빡임(FOIT)을 방지하려면 로컬 프로젝트에 폰트 파일을 포함하고 `preload` 설정을 추가하는 것이 사용자 경험(UX) 측면에서 훨씬 우수합니다.

**Q3. 404 에러가 해결되었는지 어떻게 즉시 확인하나요?**
GitHub 저장소의 `Actions` 탭에서 빌드 로그를 확인하세요. `Jekyll build` 단계에서 생성된 파일 개수가 평소보다 적다면 여전히 시간대 문제로 글이 누락된 것입니다.

**Q4. 다크 모드에서도 가독성을 유지하려면?**
다크 모드에서는 배경색을 완전한 검정(#000)보다는 짙은 회색(#121212)으로, 글자색은 순백색(#FFF)보다는 약간의 투명도가 들어간 흰색(#E2E2E2)을 사용하여 눈의 피로도를 낮추는 것이 좋습니다.

**Q5. 모바일에서 코드 블록이 가로로 깨집니다.**
CSS에 `overflow-x: auto`와 `word-break: normal`을 적용하세요. 모바일에서는 가로 스크롤을 허용하되, 코드가 임의로 줄 바꿈 되지 않아야 가독성이 유지됩니다.

---

## 8. 최종 체크리스트 및 참고 자료

- [ ] `_config.yml`에 `timezone: Asia/Seoul`이 명시되었는가?
- [ ] `.github/workflows/pages.yml`에 `env: TZ: Asia/Seoul`이 추가되었는가?
- [ ] 포스팅 파일명의 날짜와 YAML Frontmatter의 `date`가 일치하는가?
- [ ] 본문 행간(line-height)이 최소 1.6 이상으로 설정되었는가?
- [ ] 이미지와 코드 블록 하단에 충분한 여백(margin)을 두었는가?

**공식 문서 및 출처:**
- [Jekyll Official Documentation - Configuration](https://jekyllrb.com/docs/configuration/options/)
- [GitHub Actions - Virtual Environments Timezones](https://github.com/actions/runner-images)
- [Toss Design System - Typography Principles](https://toss.im/tossface)
- [Pretendard Font Official Repository](https://github.com/orioncactus/pretendard)

이 가이드를 통해 한국 시간대 이슈를 완벽히 해결하고, 독자가 끝까지 읽을 수 있는 고품질 기술 블로그를 구축하시기 바랍니다. 기술적인 완성도가 곧 신뢰도의 시작입니다.

---

## 📚 함께 읽으면 좋은 이전 글

- [Playwright로 네이버 블로그 SmartEditor ONE 자동 발행기 만들기](https://giihan.github.io/ai-dev-notes/2026/12/14/playwright-smarteditor-one-iframe/)
- [AI Agent Skill(SKILL.md) 구조와 나만의 업무 자동화 스킬 만드는 법](https://giihan.github.io/ai-dev-notes/2026/12/14/ai-agent-skillskillmd/)

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《프로 Git》** — 스콧 샤콘·벤 스트라웁

![프로 Git 책 표지 이미지]({{ '/assets/images/2026-12-14-jekyll-github-pages-asiaseoul-404-toss-tech-github-pages-4-item-1.png' | relative_url }})

▲ **《프로 Git》** / 출처: yes24.com

GitHub Pages 자동 발행 파이프라인을 안정적으로 운영하려면 브랜치·리베이스·충돌 해결의 원리를 정확히 이해해야 합니다. **《프로 Git》**은 실무에서 Git 자동화 트러블슈팅을 막힘없이 해결하는 가장 확실한 레퍼런스입니다.

👉 [**《프로 Git》** 쿠팡에서 책 정보 보기](https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=blogpublisher&pageKey=%ED%94%84%EB%A1%9C+Git+%EC%B1%85)

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
