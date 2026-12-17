---
layout: post
title: "Playwright로 네이버 블로그 SmartEditor ONE 자동 발행기 만들기: iframe·줄바꿈 붕괴·이미지·인용구·표 카드 렌더링 실전 기록"
date: 2026-12-14 07:30:00 +0900
description: "네이버 블로그 공식 OpenAPI 종료 이후 Playwright(playwright-core 1.66)로 스마트에디터 ONE 자동 발행기를 구현하며 마주친 iframe#mainFrame, 한글 IME 줄바꿈 붕괴, filechooser 이미지 업로드, 인용구 포커스 이탈, HTML-to-PNG 표 카드 렌더링 해법을 실제 코드(mcp_server/naver-publisher.mjs) 기준으로 분석합니다."
image: "/assets/images/2026-12-14-playwright-smarteditor-one-iframe.png"
published: true
english_url: "https://giihans.blogspot.com/2026/12/building-naver-blog-auto-publisher-with.html"
---
> **📌 3줄 요약**
> 1. 네이버 블로그는 **2020년 5월 6일 로그인 방식 글쓰기 OpenAPI를 공식 종료**했기 때문에, 자동 발행 파이프라인을 구축하려면 `playwright-core`로 스마트에디터 ONE의 브라우저 DOM을 직접 제어해야 합니다.
> 2. 실제 프로덕션 코드(`mcp_server/naver-publisher.mjs`) 기준 핵심 난관은 **이중 `iframe#mainFrame` 분기, `keyboard.insertText` 기반 한글 입력과 `Shift+Enter` 제어, `Escape` + `force: true`를 통한 플로팅 툴바 탈출**입니다.
> 3. 깨지기 쉬운 에디터 네이티브 표 대신 **Playwright로 HTML 표를 PNG 카드로 사전 렌더링해 이미지로 업로드**하고, **AI 에이전트**(추론)와 CLI/Playwright 스크립트(실행)를 분리하면 **LLM 토큰 비용 0원**으로 안정성을 확보할 수 있습니다.

워드프레스, Ghost, Blogger, GitHub Pages로 이어지는 멀티 블로그 자동 발행 파이프라인을 구축할 때 가장 마지막까지 발목을 잡는 플랫폼이 **네이버 블로그**입니다. 다른 플랫폼은 REST API나 `git push` 한 번으로 초안 작성부터 이미지 업로드, 태그 등록까지 1초 내에 끝납니다.

반면 네이버 블로그는 **2020년 5월 6일 자로 외부 연동용 '로그인 방식 블로그 오픈 API'를 공식 종료**했습니다. 공식 API가 없는 상태에서 `blog-publisher` 프로젝트처럼 **AI 에이전트**가 생성한 마크다운 원고를 자동 발행하려면, 결국 실제 크롬 브라우저 위에서 **스마트에디터 ONE(SmartEditor ONE)**을 조종하는 길밖에 없습니다.

하지만 막상 Playwright나 Selenium을 붙여 보면 첫 글부터 에디터가 처참하게 무너집니다. 제목 입력창을 못 찾고, 본문 한글 자모가 분리되며, 인용구나 이미지를 하나 넣은 뒤부터는 커서가 컴포넌트 안에 갇혀 다음 문단이 통째로 증발합니다.

이 글에서는 실제 운영 중인 `blog-publisher` 저장소의 `mcp_server/naver-publisher.mjs` 구현체를 바탕으로, 스마트에디터 ONE 자동화에서 부딪히는 5가지 구조적 병목과 실전 해법, 그리고 아키텍처 트레이드오프를 코드 단위로 해부합니다.

---

## 1. 한눈에 보는 브라우저 자동화 및 발행 방식 비교 매트릭스

네이버 블로그 자동화를 설계할 때 가장 먼저 내리는 의사결정은 **"어떤 브라우저 자동화 엔진과 실행 모델을 택할 것인가"**입니다. 단순히 데모 스크립트를 돌리는 수준과, 매일 마크다운 문서를 안정적으로 발행하는 프로덕션 파이프라인은 요구 스펙이 완전히 다릅니다.

| 비교 항목 | Playwright 커스텀 스크립트 (`playwright-core`) | Playwright MCP (에이전트 실시간 제어) | Puppeteer (`puppeteer-core`) | Selenium WebDriver | GitHub Pages / Blogger (공식 API·Git) |
|---|---|---|---|---|---|
| **통신 프로토콜** | CDP + WebSocket (드라이버리스) | MCP(JSON-RPC) + Playwright | CDP (Chromium 중심) | W3C WebDriver (HTTP) | Git SSH/HTTPS · REST API v3 |
| **iframe 제어** | **`frameLocator` + 자동 대기 내장** | 스냅샷 기반 요소 참조 | `frame.contentFrame()` 수동 관리 | `switch_to.frame()` 컨텍스트 전환 | 해당 없음 (구조화 포맷 직송) |
| **한글·리치에디터 입력** | **`keyboard.insertText()` + 단축키 조합** | 에이전트 툴 호출 반복 | `keyboard.insertText()` 지원 | `send_keys` / JS 주입 병행 | UTF-8 마크다운/HTML 원문 그대로 |
| **파일 업로드** | `waitForEvent('filechooser')` + `setFiles` | 파일 경로 툴 인자 전달 | `ElementHandle.uploadFile` | `<input type="file">` 직접 탐색 | Git 커밋 또는 Multipart 업로드 |
| **발행 1회당 LLM 토큰** | **0 토큰 (스크립트 결정론 실행)** | 매우 높음 (단계당 수만 토큰 누적) | 0 토큰 (스크립트 결정론 실행) | 0 토큰 (스크립트 결정론 실행) | 0 토큰 (MCP/CLI 래퍼 실행) |
| **라이선스 및 도구 비용** | **Apache-2.0 (무료 오픈소스)** | Apache-2.0 (LLM API 과금 별도) | Apache-2.0 (무료 오픈소스) | Apache-2.0 (무료 오픈소스) | 플랫폼 무료 (호스팅 무료) |
| **스마트에디터 ONE 적합도** | **최상 (컴포넌트·팝업 정밀 방어)** | 낮음 (긴 글 입력 시 컨텍스트 비대화) | 중상 (자동 대기 보강 필요) | 중 (명시적 Wait 보일러플레이트 다수) | 대상 외 (네이버 공식 API 종료) |

> 💡 **핵심 포인트: 왜 `playwright` 대신 `playwright-core`인가?**
> `blog-publisher`의 `package.json`에는 풀 패키지(`playwright`)가 아닌 **`playwright-core@^1.66.0`**(Apache-2.0 라이선스, Node.js 20 이상 지원)만 명시되어 있습니다. `playwright-core`는 별도의 테스트용 브라우저 바이너리(Chromium, Firefox, WebKit)를 기본 내려받지 않고, `channel: 'chrome'` 옵션으로 사용자 Mac에 이미 설치된 정품 Google Chrome과 로그인 세션을 그대로 구동합니다.

---

## 2. 왜 스마트에디터 ONE 자동화가 매번 깨지는가? (작동 원리 해부)

스마트에디터 ONE은 과거 `<textarea>`나 단순 `contenteditable="true"` div 하나짜리 에디터가 아닙니다. 네이버가 React/컴포넌트 기반으로 자체 설계한 **블록 단위 리치 에디터**입니다.

겉으로 보기에는 하나의 흰 종이처럼 보이지만, 내부 DOM은 제목(`.se-documentTitle`), 텍스트(`.se-component.se-text`), 인용구(`.se-component.se-quotation`), 이미지(`.se-component.se-image`) 등이 독립된 컴포넌트와 툴바 액션으로 분리되어 있습니다.

여기에 브라우저 자동화 도구가 충돌하는 근본 원인은 크게 **다섯 가지 구조적 함정**에서 비롯됩니다.

### ① 진입 경로에 따라 달라지는 `iframe#mainFrame` 이중 구조

네이버 블로그 글쓰기 URL은 접속 경로에 따라 DOM 계층이 달라집니다. `GoBlogWrite.naver`나 구형 프레임셋 경로로 진입하면 에디터 전체가 **`iframe#mainFrame`** 안에 갇혀 있고, 특정 `blogId/postwrite` 직접 경로로 진입하면 최상위 문서에 마운트되기도 합니다.

`naver-publisher.mjs`는 이 차이를 하드코딩하지 않고, 매 실행마다 `iframe#mainFrame` 존재 여부를 동적으로 판별해 `editor` 컨텍스트를 통일합니다.

```javascript
// mcp_server/naver-publisher.mjs (실제 분기 및 초기 방해 요소 제거 패턴)
const hasMainFrame = (await page.locator('iframe#mainFrame').count()) > 0;
const editor = hasMainFrame ? page.frameLocator('iframe#mainFrame') : page;

const titleBox = editor
  .locator('.se-documentTitle .se-text-paragraph, .se-title-text')
  .first();
await titleBox.waitFor({ state: 'visible', timeout: 20_000 });

// 임시저장 복구 팝업이 떠 있으면 캔버스가 오염되므로 먼저 취소
const cancelDraftBtn = editor.locator('.se-popup-button-cancel');
if ((await cancelDraftBtn.count()) > 0 && (await cancelDraftBtn.first().isVisible())) {
  await cancelDraftBtn.first().click();
  await page.waitForTimeout(500);
}

// 우측·상단 도움말 패널이 툴바 클릭을 가리는 현상 방지
const closeHelpBtn = editor.locator('.se-help-panel-close-button');
if ((await closeHelpBtn.count()) > 0 && (await closeHelpBtn.first().isVisible())) {
  await closeHelpBtn.first().click();
  await page.waitForTimeout(300);
}
```

특히 놓치기 쉬운 것이 **임시저장 복구 모달(`.se-popup-button-cancel`)**과 **도움말 패널(`.se-help-panel-close-button`)**입니다. 직전 발행 시도가 중단돼 임시저장 글이 남아 있으면, 다음 실행 때 에디터 중앙을 덮는 모달 때문에 클릭이 전부 타임아웃으로 실패합니다.

Playwright의 `frameLocator`는 Selenium의 `switch_to.frame()`과 달리 컨텍스트를 수동으로 왕복할 필요가 없으며, 프레임이 DOM에 붙고 내부 요소가 `visible` 상태가 될 때까지 **자동 대기(Auto-waiting)**가 그대로 전파됩니다.

---

### ② 한글 IME 자모 분리와 `contenteditable` 줄바꿈 붕괴 원리

자동화 초보자가 가장 먼저 겪는 참사는 `page.keyboard.type('안녕하세요')`나 `locator.fill()`을 호출했을 때 발생합니다.

Playwright의 `keyboard.type()`(현행 `pressSequentially`)은 물리 키보드 입력을 흉내 내어 문자마다 `keydown` → `keypress` → `keyup` 이벤트를 발사합니다. 문제는 브라우저 자동화 환경에 운영체제 수준의 **한글 IME 조합기(Composition Engine)**가 연결되어 있지 않다는 점입니다.

그 결과 `'안'`을 치면 초성·중성·종성이 깨지거나 자모가 흩어지고, `locator.fill()`은 일반 `<input>`과 달리 복잡한 상태 모델을 가진 스마트에디터 ONE의 `.se-text-paragraph`에서 내부 리액트 상태 동기화를 건너뛰어 발행 시 빈 본문으로 날아가는 버그를 일으킵니다.

해법은 **`page.keyboard.insertText()`**입니다. `insertText()`는 개별 키 이벤트를 건너뛰고 포커스된 요소에 `inputType: "insertText"` 이벤트를 직접 전달하므로 한글 완성형 문자열이 손실 없이 에디터 상태 모델로 흡수됩니다.

더 미묘한 문제는 **줄바꿈(`Enter` vs `Shift+Enter`)**과 **컴포넌트 포커스 탈출**입니다.

```javascript
// mcp_server/naver-publisher.mjs (포커스 복구 및 폰트 크기 재고정 핵심 루틴)
async function focusTrailingTextParagraph(editor, page) {
  // 이미지·인용구 선택 시 뜨는 플로팅 툴바가 다음 클릭을 가로채지 않도록 해제
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);

  const canvasBottom = editor.locator('.se-canvas-bottom').first();
  if ((await canvasBottom.count()) > 0 && (await canvasBottom.isVisible())) {
    await canvasBottom.click({ force: true });
    await page.waitForTimeout(200);
    return;
  }

  const textParagraphs = editor.locator('.se-component.se-text .se-text-paragraph');
  const count = await textParagraphs.count();
  if (count > 0) {
    await textParagraphs.nth(count - 1).click({ force: true });
    await page.waitForTimeout(180);
  }
}
```

스마트에디터 ONE에서 인용구나 이미지를 삽입한 직후 그냥 `Enter`만 누르면, 커서가 여전히 **인용구 박스** 내부에 머물러 있거나 **플로팅 액션 툴바**가 다음 요소 클릭을 가로챕니다.

`naver-publisher.mjs`는 이를 세 단계로 방어합니다.

- **1단계 (`Escape` 키):** 현재 선택된 컴포넌트의 플로팅 툴바와 드롭다운 오버레이를 즉시 닫습니다.
- **2단계 (`.se-canvas-bottom` 강제 클릭):** 에디터 최하단 빈 캔버스 영역을 `{ force: true }` 옵션으로 클릭해 커서를 안전한 최하위 텍스트 블록으로 끌어냅니다.
- **3단계 (`setFontSize(..., 'fs16')` 재선언):** 소제목(`fs24` / `fs19`)이나 인용구·이미지 블록을 지나오면 에디터가 직전 서식 상태를 잃거나 큰 폰트를 유지하는 경우가 많기 때문에, 모든 블록 전환 직후 기본 본문 크기(`fs16`)를 명시적으로 다시 찍어 줍니다.

---

### ③ 인용구 박스(`quotation_line`) 내부 서식과 `Shift+Enter` 분기

마크다운의 `>` 인용구(특히 글 최상단의 `📌 3줄 요약` 박스)를 일반 텍스트로만 넣으면 가독성이 크게 떨어집니다. `naver-publisher.mjs`의 `insertQuotationBlock()`은 툴바의 인용구 스타일 선택기(`.se-document-toolbar-select-option-button`)를 열어 세로 강조선이 들어간 **`quotation_line`** 스타일을 삽입합니다.

여기서도 **줄바꿈 붕괴** 함정이 기다립니다. **인용구 박스** 안에서 일반 `Enter`를 두 번 치거나 `insertText` 안에 `\n`을 섞어 넣으면, 에디터가 **인용구 박스**를 쪼개거나 의도치 않은 빈 여백 노드를 생성합니다.

코드에서는 인용구 첫 줄(`j === 0`)에만 `toggleBold()`로 굵기를 켠 뒤 텍스트를 넣고 다시 `toggleBold()`로 끄며, 줄과 줄 사이는 반드시 **`Shift+Enter`**(Soft Break)로 연결합니다. 마지막 줄까지 입력이 끝나야 비로소 `focusTrailingTextParagraph()`를 호출해 인용구 밖으로 빠져나옵니다.

---

### ④ OS 파일 탐색기 멈춤을 막는 `filechooser` 이미지 업로드

로컬에 저장된 표지 이미지나 본문 이미지를 올릴 때 `imageBtn.click()`만 단독으로 호출하면 운영체제(macOS Finder / Windows 탐색기)의 네이티브 파일 선택 창이 열려 브라우저 자동화가 그 자리에서 멈춰 버립니다.

Playwright에서는 클릭과 동시에 **`page.waitForEvent('filechooser')`**를 `Promise.all`로 묶어 네이티브 다이얼로그가 뜨기 직전에 가로채야 합니다.

```javascript
// mcp_server/naver-publisher.mjs (안전한 비차단 이미지 업로드)
const prevCount = await editor.locator('.se-component.se-image').count();
const [fileChooser] = await Promise.all([
  page.waitForEvent('filechooser', { timeout: 10_000 }),
  imageBtn.click(),
]);
await fileChooser.setFiles(absPath);

// 실제 이미지 서버 업로드 후 DOM에 .se-image 노드가 추가될 때까지 폴링 대기
for (let w = 0; w < 20; w++) {
  await page.waitForTimeout(500);
  const curCount = await editor.locator('.se-component.se-image').count();
  if (curCount > prevCount) break;
}
await page.waitForTimeout(1200);
```

파일을 넘긴 뒤 곧바로 다음 줄을 타이핑하면 업로드 완료 전에 커서가 날아가거나 이미지 캡션 영역에 글자가 써집니다. 따라서 `.se-component.se-image` 개수가 실제로 늘어날 때까지 500ms 간격으로 최대 10초(20회) 확인하고, 업로드 안정화 대기(`1200ms`) 후 `focusTrailingTextParagraph()`로 탈출하는 구조가 필수입니다.

---

### ⑤ 마크다운 표를 포기하고 HTML → PNG 카드로 굽는 이유

네이버 블로그 자동화에서 가장 고통스러운 요소가 바로 **비교표(Table)**입니다. 스마트에디터 ONE의 기본 표 버튼을 눌러 행·열을 추가하고 각 셀을 `Tab` 키로 이동하며 채우는 방식은 세 가지 치명적 약점을 가집니다.

- 셀 이동 중 한글 입력 포커스가 어긋나면 앞 셀에 글자가 겹쳐 써집니다.
- 열이 4~5개만 넘어가도 네이버 모바일 앱 화면에서 표가 잘리거나 가로 스크롤 지옥이 생깁니다.
- 배경색 하이라이트, 둥근 모서리, `word-break: keep-all` 같은 세련된 편집 디자인을 매번 툴바 클릭으로 구현하기가 사실상 불가능합니다.

`naver-publisher.mjs`는 이 문제를 **"에디터 표 기능을 쓰지 않고 Playwright 자체를 이미지 렌더러로 쓰는 발상의 전환"**으로 해결합니다.

`publishToNaver()`는 네이버 에디터 페이지를 열기 전에 마크다운의 모든 `table` 블록을 먼저 순회합니다. `context.newPage()`로 임시 페이지를 열어 깔끔한 CSS 카드 HTML(`#table-card`, 880px 고정 폭, 3열 이상일 때 마지막 컬럼 `#e8f3ff` 하이라이트)을 `setContent()`로 그립니다.

그다음 `card.screenshot({ path: outPath, type: 'png' })`로 임시 PNG를 생성해 일반 이미지처럼 업로드하고, `finally` 블록에서 임시 파일을 깨끗하게 삭제합니다.

> ⚠️ **시니어 엔지니어 개선 포인트 (`deviceScaleFactor: 2` 명시)**
> 현재 `naver-publisher.mjs`의 `renderTableToPng()`는 기존 `launchPersistentContext`에서 `context.newPage()`를 그대로 엽니다. macOS Retina 디스플레이(`headless: false`)에서는 호스트 배율 덕분에 선명하게 찍히지만, Linux 가상 디스플레이(Xvfb)나 표준 1x 모니터로 이관할 때는 별도 `newContext({ viewport: { width: 920, height: 800 }, deviceScaleFactor: 2 })`를 띄워야 2배 해상도(Retina) 품질이 일관되게 보장됩니다.

---

## 3. 아키텍처 심층 비교 및 솔직한 트레이드오프

Playwright로 네이버 발행기를 구축할 때 실무에서 가장 자주 고민하는 두 가지 갈림길이 있습니다. 첫째는 **AI 에이전트에게 MCP로 브라우저를 직접 조작시킬지 vs 결정론적 커스텀 스크립트로 뺄지**, 둘째는 **표·요약칸을 네이티브 DOM으로 넣을지 vs 이미지 카드로 구울지**입니다.

| 의사결정 축 | 선택지 A (현행 `naver-publisher.mjs` 패턴) | 선택지 B (대안 패턴) | 실무 판정 및 숨은 비용 |
|---|---|---|---|
| **제어 방식** | **결정론적 Node.js Playwright 스크립트 + CLI/MCP 래퍼** | **Playwright MCP로 LLM이 매 스텝 클릭·스냅샷 판단** | MCP 실시간 제어는 1편 발행 시 접근성 트리 누적만으로 **10만+ 토큰**을 쉽게 넘기며 컨텍스트 부패(Context Rot)가 발생합니다. 반면 커스텀 스크립트는 초기 셀렉터 파악만 끝나면 **실행당 토큰 0원**으로 수십 배 빠르고 일정합니다. |
| **인증·세션 관리** | **영구 프로필(`launchPersistentContext`) + 로컬 Chrome (`headless: false`)** | **매 실행 `headless: true` 로그인 + Stealth 플러그인** | 네이버 로그인은 2차 인증(2FA)과 캡차가 엄격해 매번 로그인하면 자동화가 즉시 막힙니다. `NAVER_PROFILE_DIR`에 1회 로그인 세션을 영속화하는 편이 훨씬 안전하지만, **클라우드 CI(Docker/GitHub Actions)로 옮기기 어렵다**는 제약이 생깁니다. |
| **표(Table) 렌더링** | **HTML → PNG 카드 렌더링 후 이미지 업로드** | **스마트에디터 ONE 네이티브 표 툴바 클릭·Tab 이동** | PNG 카드는 디자인과 모바일 가독성이 완벽하지만, **표 안의 텍스트가 네이버 검색 인덱싱이나 독자 텍스트 복사에 잡히지 않는** 단점이 있습니다. 표 핵심 키워드는 직전·직후 본문 문단이나 이미지 캡션에 한 줄 보완하는 것이 좋습니다. |

### 솔직한 한계와 이 방식을 쓰지 말아야 할 경우

아무리 정교하게 짠 Playwright 발행기라도 넘을 수 없는 세 가지 벽이 있습니다.

1. **DOM 셀렉터 부채:** 네이버가 스마트에디터 ONE의 `.se-toolbar-option-font-size-code-fs16-button`이나 `publish_btn` 클래스 이름을 변경하는 날, 스크립트는 즉시 실패합니다. GitHub Pages나 워드프레스처럼 버전 고정 API가 아니므로 셀렉터 유지보수 비용을 반드시 감안해야 합니다.

2. **안티봇 탐지와 계정 보호조치 리스크:** 코드에서 `--disable-blink-features=AutomationControlled` 플래그를 주고 실제 Chrome 바이너리(`channel: 'chrome'`)를 띄워도, CDP 연결 흔적과 기계적 입력 속도(65~150ms 간격)는 고급 행위 탐지 레이어에서 완벽히 숨기기 어렵습니다. 데이터센터 IP에서 돌리거나 짧은 간격으로 대량 발행하면 캡차, 로그인 차단, 혹은 블로그 저품질 분류로 이어질 수 있습니다.

3. **완전 무인 클라우드 서버 부적합:** GUI 창이 필요한 `headless: false` 설계상, 로컬 Mac/PC 데스크톱 에이전트나 Xvfb를 갖춘 상시 켜진 워크스테이션이 있어야 안정적으로 동작합니다. 100% 서버리스 무인 자동화가 최우선 목표라면 네이버 블로그 대신 **GitHub Pages + Jekyll** 또는 **Blogger API v3**를 주력 허브로 삼는 편이 합리적입니다.

---

## 4. 상황별·유형별 실전 적용 가이드

### ① 개인 기술·리뷰 블로거 (Mac/Windows 로컬 실행): `draft` 우선 안전 워크플로우

네이버 계정의 안전성과 글의 완성도를 모두 지키려면 처음부터 곧바로 공개 발행(`publish`)으로 쏘지 않는 편이 좋습니다. `naver-publisher.mjs`는 `status === 'draft'` 분기를 내장하고 있으므로, 로컬에서 먼저 **임시저장(`저장` 버튼)**으로 밀어 넣고 최종 10초만 사람이 눈으로 검수한 뒤 발행하는 반자동 루틴이 가장 가성비가 높습니다.

```bash
# 1. 최초 1회 로그인 세션 생성 (대시보드 또는 직접 호출로 2FA 완료 후 프로필 저장)
#    세션 저장 경로: .playwright-profile/naver/

# 2. 마크다운 원고를 먼저 네이버 임시저장함으로 안전하게 업로드
node scripts/publish-cli.mjs 2026-12-14 naver draft naver.md

# 3. 레이아웃·이미지 확인 후 실제 공개 발행이 검증된 파이프라인만 publish 실행
node scripts/publish-cli.mjs 2026-12-14 naver publish naver-2.md
```

### ② AI 에이전트(MCP / SKILL.md) + CLI 결합 파이프라인 설계

에이전트에게 모든 브라우저 클릭을 맡기지 않고 **역할 경계를 분리**하는 패턴입니다. **AI 에이전트**는 웹 검색, 교차 검증, 마크다운 구조화(`>` 요약 박스, `|...|` 표, 2~3문장 짧은 문단)까지만 수행해 파일로 저장하고, 실제 브라우저 제어는 `scripts/publish-cli.mjs` 같은 결정론적 도구 호출 한 줄로 넘깁니다.

```javascript
// mcp_server/naver-publisher.mjs의 publishToNaver()를 Node.js에서 직접 호출하는 실행 예시
import fs from 'node:fs/promises';
import { publishToNaver } from './mcp_server/naver-publisher.mjs';

const markdown = await fs.readFile('./posts/2026-12-14/naver.md', 'utf8');
const result = await publishToNaver({
  date: '2026-12-14',
  title: '스마트에디터 ONE 구조 기반 자동 발행 테스트',
  content: markdown,
  tags: ['Playwright', '자동화', '블로그'],
  status: 'draft', // 검증 단계에서는 반드시 'draft'로 먼저 확인
});

console.log(result.status, result.url);
```

이 구조를 취하면 에이전트의 컨텍스트 윈도우에 DOM 스냅샷 찌꺼기가 전혀 쌓이지 않으며, 향후 네이버 에디터 DOM이 바뀌더라도 에이전트 프롬프트나 `SKILL.md`를 뜯어고칠 필요 없이 `naver-publisher.mjs`의 셀렉터 한 줄만 수정하면 됩니다.

### ③ 표 카드가 많은 리뷰·비교 글 작성자: PNG 가독성 최적화 규칙

`renderTableToPng()`를 활용할 때는 마크다운 표를 그릴 때부터 880px 캔버스 제약을 염두에 두어야 합니다. `colCount === 2`일 때는 첫 번째 키 열이 `28%`, 3열 이상일 때는 `20%`로 고정되고 `table-layout: fixed`가 걸리므로, 열 개수는 **최대 3~4열**, 셀 당 텍스트는 **25자 내외**로 압축해야 모바일에서도 한눈에 들어오는 카드가 완성됩니다.

### ④ 리눅스·도커 백그라운드 환경으로 이관해야 하는 팀

만약 개인 Mac이 아닌 Ubuntu 등 헤드리스 리눅스 VM에서 이 발행기를 돌려야 한다면, 단순히 `headless: true`로 바꾸는 것은 피해야 합니다. 폰트 렌더링이나 WebGL 지문 불일치로 봇 탐지에 걸릴 확률이 급증하기 때문입니다.

대신 `xvfb-run`으로 가상 X11 디스플레이를 띄워 `headless: false`를 유지하고, 시스템에 **Google Chrome 정식 패키지**와 **Noto Sans KR / Pretendard 한글 폰트**를 미리 설치해야 `renderTableToPng()`의 표 카드 한글이 두부(`□□□`)로 깨지지 않습니다.

```javascript
// Linux/CI 환경에서도 2배 Retina 표 카드를 일관되게 생성하는 컨텍스트 개선 패턴
const renderCtx = await browser.newContext({
  viewport: { width: 920, height: 800 },
  deviceScaleFactor: 2,
});
const renderPage = await renderCtx.newPage();
await renderPage.setContent(html, { waitUntil: 'load' });
await renderPage.locator('#table-card').screenshot({ path: outPath, type: 'png' });
await renderCtx.close();
```

---

## 5. 현장에서 가장 많이 하는 실수 & 안티패턴 5가지

실제로 스마트에디터 ONE 자동화 코드를 짜다 보면 기능은 도는 것처럼 보이는데 결과물이 망가지는 5가지 대표 안티패턴에 빠집니다.

1. **`locator.fill()`이나 `keyboard.type()`으로 한글 본문 밀어 넣기**
   - *증상:* 한글 자모가 `ㅇㅏㄴㄴㅕㅇ`처럼 풀리거나, 화면에는 글자가 보이는데 저장·발행 버튼을 누르면 본문이 빈 상태로 올라갑니다.
   - *해결:* 반드시 대상 문단을 클릭해 포커스를 잡은 뒤 **`page.keyboard.insertText(text)`**를 사용하세요.

2. **인용구·이미지 삽입 후 `Escape` 없이 다음 텍스트 바로 입력하기**
   - *증상:* 첫 번째 이미지 바로 위 캡션이나 **인용구 박스** 안쪽에 이후 본문 수천 자가 통째로 빨려 들어가 서식이 망가집니다.
   - *해결:* 비텍스트 블록 직후에는 반드시 `Escape`로 플로팅 툴바를 닫고 `.se-canvas-bottom`을 `{ force: true }`로 클릭해 커서를 바깥으로 꺼내야 합니다.

3. **제목(`fs24`) 입력 후 본문 폰트 크기(`fs16`) 복구를 깜빡하기**
   - *증상:* 소제목 뒤에 이어지는 일반 본문까지 전부 24pt 볼드체로 출력되어 블로그 글 전체가 거대한 제목 덩어리가 됩니다.
   - *해결:* `heading`, `quote`, `image`, `hr` 블록이 끝날 때마다 `setFontSize(editor, page, 'fs16')`를 방어적으로 호출해 기준 폰트를 리셋하세요.

4. **임시저장 복구 모달과 도움말 패널 미처리**
   - *증상:* 어제 테스트하다 중단한 세션 때문에 오늘 자동화에서 `.se-popup-button-cancel`이 화면을 막고 타임아웃이 납니다.
   - *해결:* `titleBox`가 보이자마자 복구 팝업 취소 버튼과 도움말 닫기 버튼 존재 여부를 먼저 확인하고 닫은 뒤에 타이핑을 시작하세요.

5. **무인 크롤러처럼 초고속 연타 및 다량 자동 발행**
   - *증상:* 대기 시간(`waitForTimeout`)을 전부 0으로 깎고 하루 10편 이상씩 연속 발행을 돌리다가 캡차 무한 루프나 계정 보호조치를 맞습니다.
   - *해결:* 각 단계 사이에 적절한 안정화 대기(65~300ms 이상)를 두고, 발행 빈도는 실제 사람이 운영하는 수준(하루 1~2편 내외)과 고품질 고유 원고 기준으로 제한하세요.

---

## 6. 자주 묻는 질문 (FAQ)

**Q1. 네이버 블로그 공식 API(OpenAPI)는 완전히 사라졌나요? 다시 열릴 가능성은 없나요?**
네이버는 어뷰징 및 스팸성 자동 포스팅 차단을 이유로 **2020년 5월 6일 로그인 방식의 블로그 오픈 API(글쓰기 기능)를 공식 종료**했습니다. 이후 현재까지 개인 블로거나 외부 앱이 공식 OAuth 토큰으로 네이버 블로그에 글을 발행할 수 있는 공개 REST API는 제공되지 않으며, 재개 계획도 발표된 바 없습니다.

**Q2. 왜 `playwright` 대신 `playwright-core`와 `channel: 'chrome'`을 사용하나요?**
`playwright` 패키지는 테스트용 Chromium 바이너리를 별도 관리하지만, `playwright-core`는 코어 제어 엔진만 가볍게 포함합니다. `channel: 'chrome'`과 `launchPersistentContext()`를 결합하면 사용자 PC에 설치된 정품 Chrome과 코덱·인증서·로그인 프로필을 그대로 재활용할 수 있어 네이버 로그인 유지 및 봇 탐지 회피에 훨씬 유리합니다.

**Q3. Playwright에서 `Shift+Enter`와 `Enter`는 스마트에디터 ONE에서 어떻게 다르게 동작하나요?**
일반 본문에서 `Enter`는 새로운 `.se-text-paragraph` 문단 노드를 생성하지만, **인용구 박스**(`.se-quotation`) 내부에서 `Enter`를 누르면 박스 레이아웃이 분리되거나 여백이 과도하게 벌어질 수 있습니다. 따라서 **인용구 박스** 안의 여러 줄을 이을 때는 `Shift+Enter`로 부드러운 줄바꿈(`<br>`)을 넣고, 박스를 완전히 빠져나온 뒤에만 `Enter`를 누르는 것이 정석입니다.

**Q4. `headless: true`로 백그라운드 완전 무인 실행을 하면 왜 로그인 풀림이나 차단이 잦나요?**
`headless: true` 환경은 일반 사용자 브라우저와 달리 GPU/WebGL 렌더러 문자열, 창 크기, 미디어 코덱, 폰트 환경 등 다양한 브라우저 핑거프린트 지표에서 차이를 드러냅니다. 로그인 쿠키가 저장된 영구 프로필(`.playwright-profile/naver`)을 쓰더라도 하드웨어 지문이 급변하면 보안 시스템이 비정상 접근으로 판단해 2차 인증이나 캡차를 다시 요구할 확률이 높아집니다.

**Q5. 마크다운 표를 PNG 이미지 카드로 올리면 네이버 검색 노출(SEO)이나 접근성에 불리하지 않나요?**
이미지 내부 텍스트는 크롤러가 직접 읽지 못하므로, 표에만 핵심 키워드를 가두고 본문에 설명을 생략하면 검색 노출 면에서 불리할 수 있습니다. 이를 보완하려면 표 바로 위·아래 본문 문단에 핵심 수치와 제품·기술 키워드를 자연스럽게 요약해 두고, 표에 포함된 이미지 수량이 과도하게 많아지지 않도록 글당 핵심 비교표 1~3개 내외로 절제해 배치하는 것이 좋습니다.

**Q6. Playwright MCP 서버로 AI가 직접 클릭하게 하는 것과 커스텀 Node.js 스크립트 중 무엇을 추천하나요?**
처음 타겟 웹앱의 DOM 구조를 탐색하거나 1회성 디버깅을 할 때는 Playwright MCP가 매우 편리합니다. 하지만 매일 반복 실행하는 **블로그 자동 발행 파이프라인**에서는 매 단계 접근성 트리를 LLM에 왕복시키느라 토큰 비용과 지연 시간이 폭증하므로, 한 번 검증한 흐름을 `naver-publisher.mjs` 같은 결정론적 스크립트로 굳혀 CLI/MCP 도구 한 번으로 호출하는 아키텍처가 압도적으로 유리합니다.

---

## 7. 저장해 두고 쓰는 스마트에디터 ONE 자동화 체크리스트

직접 Playwright 기반 네이버 발행기를 구축하거나 기존 스크립트를 점검할 때 아래 8가지를 순서대로 확인하세요.

- [ ] `playwright-core`와 `channel: 'chrome'`, `headless: false`, `launchPersistentContext()` 조합으로 영구 로그인 세션을 분리했는가?
- [ ] `iframe#mainFrame` 존재 여부를 동적으로 판별해 `frameLocator`와 `page` 컨텍스트 양쪽을 모두 방어하는가?
- [ ] 에디터 진입 직후 임시저장 복구 팝업(`.se-popup-button-cancel`)과 도움말 패널을 먼저 닫도록 처리했는가?
- [ ] 한글 입력 시 `type()`이나 `fill()` 대신 `page.keyboard.insertText()`를 사용해 자모 분리와 상태 누락을 막았는가?
- [ ] 인용구·이미지·구분선 삽입 직후 `Escape` + `.se-canvas-bottom` 강제 클릭으로 플로팅 툴바와 포커스 갇힘을 탈출하는가?
- [ ] 소제목·블록 전환마다 본문 기본 폰트 크기(`fs16`)를 명시적으로 재설정하는가?
- [ ] 이미지 업로드는 `page.waitForEvent('filechooser')`로 OS 다이얼로그를 가로채고 `.se-component.se-image` 개수 증가를 폴링 확인하는가?
- [ ] 리눅스·도커 환경에서 표 PNG 카드를 굽는다면 한글 폰트(Noto Sans KR 등) 설치와 `deviceScaleFactor: 2` 컨텍스트 설정을 점검했는가?

---

### 마무리: 추론은 AI에게, DOM과 클릭은 결정론적 코드에게

네이버 블로그 자동화에서 가장 큰 깨달음은 **"AI에게 브라우저 마우스 커서를 실시간으로 맡길 필요가 없다"**는 점입니다. **AI 에이전트**가 잘하는 영역은 리서치와 구조화된 글쓰기이고, `iframe#mainFrame`·한글 입력·플로팅 툴바 탈출·PNG 표 카드 렌더링처럼 타이밍과 DOM 상태에 민감한 작업은 잘 테스트된 결정론적 Playwright 코드가 훨씬 싸고 정확합니다.

오늘 살펴본 `mcp_server/naver-publisher.mjs`의 구조처럼 **추론 계층(마크다운 생성)**과 **실행 계층(Playwright 결정론 스크립트)**을 깔끔하게 분리해 두면, 내일 네이버 에디터의 CSS 클래스 하나가 바뀌더라도 에이전트 파이프라인 전체를 건드리지 않고 실행 모듈 한 파일만 고쳐 즉시 복구할 수 있습니다.

---

### 출처 및 참고 자료
- **Microsoft Playwright 공식 문서 — Keyboard (`insertText` / `press`)** ([playwright.dev](https://playwright.dev/docs/api/class-keyboard#keyboard-insert-text)) — `insertText`의 `input` 이벤트 직접 전달과 물리 키 이벤트 우회 명세 확인
- **Microsoft Playwright 공식 문서 — FileChooser & BrowserType (`launchPersistentContext`)** ([upload-files](https://playwright.dev/docs/input#upload-files) · [launchPersistentContext](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context)) — `filechooser` 이벤트 가로채기 및 영구 프로필 컨텍스트 API 명세 확인
- **Microsoft Playwright GitHub Repository & `playwright-core` v1.66.0 패키지 명세** ([LICENSE](https://github.com/microsoft/playwright/blob/main/LICENSE)) — Apache-2.0 라이선스, Node.js `>=20` 엔진 요구사항 및 `playwright` vs `playwright-core` 바이너리 패키징 차이 확인
- **네이버 블로그 공식 공지 — 로그인 방식 블로그 오픈 API 종료 안내 (2020.05.06)** — 공식 글쓰기 OpenAPI 종료 배경 및 일자 교차 확인
- **Playwright MCP vs 커스텀 CLI/스크립트 아키텍처 비교 분석** — 접근성 트리 반복 주입에 따른 토큰 누적(수만~10만+ 토큰) 및 Context Rot 트레이드오프 교차 확인
- **`blog-publisher` 프로젝트 실제 소스코드** (`mcp_server/naver-publisher.mjs`, `mcp_server/publishers.mjs`, `scripts/publish-cli.mjs`) — `iframe#mainFrame` 분기, `.se-*` 셀렉터, `renderTableToPng()` 및 `focusTrailingTextParagraph()` 구현 검증

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《단위 테스트》** — 블라디미르 코리코프

![단위 테스트 책 표지 이미지]({{ '/assets/images/2026-12-14-playwright-smarteditor-one-iframe-github-pages-2-item-1.png' | relative_url }})

▲ **《단위 테스트》** / 출처: yes24.com

Playwright 브라우저 자동화처럼 외부 UI 변화에 취약한 코드를 깨지지 않게 유지보수하려면 테스트 설계 원칙이 핵심입니다. **《단위 테스트》**는 회귀 방어력과 유지보수성 사이의 균형을 잡는 실전 기준을 명쾌하게 정리해 줍니다.

👉 [**《단위 테스트》** 쿠팡에서 책 정보 보기](https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=blogpublisher&pageKey=%EB%8B%A8%EC%9C%84+%ED%85%8C%EC%8A%A4%ED%8A%B8+%EC%B1%85)

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
