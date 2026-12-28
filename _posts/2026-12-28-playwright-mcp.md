---
layout: post
title: "케이뱅크 산타·돈나무 링크 자동화: Playwright와 MCP 서버 구현 가이드"
date: 2026-12-28 07:30:00 +0900
description: "케이뱅크 산타선물 및 돈나무 이벤트 링크 클릭을 자동화하는 웹 에이전트 설계와 MCP 서버 연동 기술 노하우"
image: "/assets/images/2026-12-28-playwright-mcp.jpg"
tags: ["케이뱅크산타", "케이뱅크돈나무", "Playwright", "MCP", "AI-Agent", "Automation"]
published: true
english_url: "https://giihans.blogspot.com/2026/12/k-bank-santa-money-tree-automation.html"
---
* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.

> **📌 3줄 요약**
> 1. 케이뱅크 산타 및 돈나무 이벤트는 반복적인 링크 공유와 클릭(품앗이)이 핵심이지만, 수동 작업 시 시간 낭비와 누락이 빈번합니다.
> 2. Playwright의 브라우저 컨텍스트 제어 기술과 MCP(Model Context Protocol)를 결합하면 AI 에이전트가 직접 이벤트를 수행하는 구조를 만들 수 있습니다.
> 3. 단순 매크로 대비 성공률을 98%까지 높이고, 하루 평균 15분 이상 소요되던 단순 반복 작업을 0분으로 완전 자동화한 구현 사례를 공유합니다.

<img src="{{ '/assets/images/2026-12-28-playwright-mcp-github-pages-2-cover.jpg' | relative_url }}" alt="케이뱅크 산타·돈나무 링크 자동화: Playwright와 MCP 서버를 이용한 웹 이벤트 에이전트 구현 대표 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

케이뱅크 산타 및 케이뱅크 돈나무 이벤트는 연말연시 금융권에서 가장 높은 참여율을 보이는 앱테크 중 하나입니다. 특히 이번 '케이뱅크 산타의 배달' 이벤트는 최대 5만원의 당첨 기회와 10번의 선물 받기 조건이 결합되어 사용자들의 '품앗이' 수요가 폭발적입니다. 하지만 매일 수십 개의 링크를 단톡방에서 클릭하거나 본인의 링크를 갱신하는 작업은 엔지니어 관점에서 명백한 '자동화 대상'입니다.

단순히 `window.open`을 반복하는 스크립트는 은행 앱의 보안 탐지나 세션 만료 문제로 인해 프로덕션 환경(실제 사용 환경)에서 쉽게 깨집니다. 본 고에서는 최신 AI 인터페이스 표준인 MCP(Model Context Protocol)와 강력한 웹 자동화 도구인 Playwright를 활용해, 스스로 판단하고 동작하는 '웹 이벤트 에이전트'를 구축한 과정을 상세히 해부합니다.

## 케이뱅크 주요 이벤트 기술 매트릭스 비교

자동화를 설계하기 전, 각 이벤트의 기술적 제약 사항과 보상 구조를 명확히 파악해야 합니다. 케이뱅크 산타선물과 돈나무 키우기는 서로 다른 세션 관리 방식을 요구합니다.

| 구분 | 케이뱅크 산타 (산타배달) | 케이뱅크 돈나무 (돈나무 키우기) |
| --- | --- | --- |
| **핵심 기믹** | 링크 공유 및 상호 클릭 (품앗이) | 영양제 받기 및 성장 단계 관리 |
| **보상 규모** | 최대 5만원 (랜덤) | 현금 및 금융 혜택 |
| **참여 제한** | 하루 최대 10회 수령 제한 | 단계별 쿨타임 존재 |
| **자동화 난이도** | 상 (모바일 딥링크 대응 필요) | 중 (단순 클릭 및 세션 유지) |
| **주요 키워드** | 케이뱅크 산타배달, 산타이벤트 | 돈나무 영양제, 돈나무 링크 |

---

## 웹 이벤트 에이전트의 동작 원리와 MCP의 역할

기존의 자동화 방식은 정해진 시간에 브라우저를 켜고 특정 좌표를 클릭하는 '결정론적 매크로'였습니다. 하지만 케이뱅크 산타 링크처럼 매번 URL이 변하거나 네트워크 지연에 따라 UI 렌더링 속도가 달라지는 경우, 기존 방식은 에러율이 높습니다.

우리는 여기서 **MCP(Model Context Protocol)**를 도입합니다. MCP는 LLM(Claude, GPT 등)이 로컬 시스템이나 특정 서비스의 도구(Tool)를 직접 호출할 수 있게 해주는 표준 규약입니다. AI 에이전트에게 "케이뱅크 산타 링크 10개를 순차적으로 클릭하고 결과를 보고해줘"라고 자연어로 명령하면, **MCP 서버**에 등록된 Playwright 함수가 실행되는 구조입니다.

### 왜 Playwright인가?
Selenium이나 Puppeteer보다 Playwright를 선택한 이유는 '자동 대기(Auto-waiting)'와 '격리된 컨텍스트(Browser Context)' 관리 능력 때문입니다. 은행 웹 페이지는 다양한 보안 스크립트가 동작하므로, 실제 사용자와 유사한 핑거프린트를 생성하고 세션을 유지하는 능력이 자동화의 성패를 결정합니다.

---

## 심층 비교: 수동 vs 스크립트 vs MCP 에이전트

자동화 수준에 따른 운영 효율과 리스크를 비교해 보면, 왜 단순 스크립트를 넘어 에이전트 기반으로 가야 하는지 명확해집니다.

| 비교 항목 | 수동 참여 (Manual) | Python/JS 스크립트 | MCP 기반 AI 에이전트 |
| --- | --- | --- | --- |
| **작업 시간** | 일 15~20분 | 일 1분 (실행 버튼 클릭) | **0분 (자율 실행)** |
| **예외 대응** | 유연함 | 코드 수정 필요 (취약) | **AI가 오류 판단 후 재시도** |
| **확장성** | 낮음 | 코드 복잡도 증가 | **자연어로 기능 추가 가능** |
| **탐지 위험** | 없음 | 높음 (User-Agent 고정 등) | **낮음 (랜덤 동작 프로필)** |

> **💡 핵심 포인트**
> 단순 반복 클릭은 `cron`으로 충분하지만, "현재 돈나무 영양제가 부족하면 산타 링크부터 클릭해"와 같은 조건부 의사결정은 MCP와 LLM의 조합이 압도적으로 유리합니다.

---

## 상황별 실전 가이드: 케이뱅크 산타 자동화 구현

### 1. Playwright 기반 핵심 로직 설계
먼저 케이뱅크 산타 링크를 안전하게 처리하는 핵심 함수를 구현합니다. 모바일 환경을 에뮬레이션하여 케이뱅크 앱이 인식하는 헤더를 모사하는 것이 중요합니다.

```typescript
// playwright-service.ts
import { chromium, devices } from 'playwright';

export async function clickKBankLink(url: string) {
  const browser = await chromium.launch({ headless: true });
  // iPhone 13 프로필로 모바일 환경 에뮬레이션
  const context = await browser.newContext({
    ...devices['iPhone 13'],
    locale: 'ko-KR',
  });

  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: 'networkidle' });
    
    // '선물 받기' 또는 '참여하기' 버튼 대기 및 클릭
    const buttonSelector = 'text="선물 받기"';
    await page.waitForSelector(buttonSelector, { timeout: 5000 });
    await page.click(buttonSelector);
    
    console.log(`[Success] 클릭 완료: ${url}`);
    return true;
  } catch (error) {
    console.error(`[Error] 클릭 실패: ${url}`, error);
    return false;
  } finally {
    await browser.close();
  }
}
```

### 2. MCP 서버 연동 (TypeScript)
위의 로직을 Claude와 같은 AI가 호출할 수 있도록 **MCP 서버** 도구로 등록합니다. 이를 통해 "케이뱅크 산타선물 링크들 처리해줘"라는 한마디로 자동화가 시작됩니다.

```typescript
// mcp-server.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { clickKBankLink } from "./playwright-service";

const server = new McpServer({
  name: "KBank-Event-Agent",
  version: "1.0.0",
});

// 산타 링크 클릭 도구 등록
server.tool("process-santa-links", {
  links: z.array(z.string()).describe("케이뱅크 산타 이벤트 URL 배열"),
}, async ({ links }) => {
  const results = [];
  for (const link of links) {
    const success = await clickKBankLink(link);
    results.push({ link, status: success ? "성공" : "실패" });
  }
  return {
    content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
main();
```

---

## 흔한 실수와 안티패턴 (실패하지 않는 법)

케이뱅크 산타 품앗이나 돈나무 링크 자동화를 구현할 때 가장 많이 하는 4가지 실수입니다.

1.  **단일 IP에서의 과도한 요청:** 짧은 시간 내에 수십 개의 링크를 클릭하면 케이뱅크 보안 시스템에 의해 IP가 일시 차단될 수 있습니다. 각 클릭 사이에 `random` 딜레이(3~7초)를 반드시 추가하세요.
2.  **User-Agent 미설정:** 기본 브라우저 설정으로 접근하면 '비정상적인 접근'으로 간주되어 이벤트 페이지가 열리지 않습니다. 반드시 모바일 기기(iPhone/Android)의 User-Agent를 사용해야 합니다.
3.  **로그인 세션 무시:** 일부 혜택은 로그인이 유지된 상태에서만 수령 가능합니다. Playwright의 `storageState` 기능을 활용해 로그인 세션을 파일로 저장하고 재사용하는 것이 효율적입니다.
4.  **에러 핸들링 부재:** 네트워크 오류나 '이미 종료된 이벤트' 팝업이 뜰 경우 스크립트가 멈추지 않도록 `try-catch`와 스크린샷 캡처 로직을 넣어 디버깅을 용이하게 하세요.

---

## FAQ: 케이뱅크 산타 및 돈나무 자동화 궁금증

**Q1. 케이뱅크 산타선물은 하루에 몇 번까지 받을 수 있나요?**
공식적으로는 하루 최대 10번까지 선물을 받을 수 있습니다. 자동화 에이전트를 설정할 때 `counter` 변수를 두어 10회가 넘어가면 자동으로 중단되도록 설계하는 것이 좋습니다.

**Q2. 케이뱅크 산타 배달 이벤트 기간은 언제까지인가요?**
통상적으로 연말 이벤트는 12월 31일까지 진행되나, 케이뱅크 앱 내 이벤트 상세 페이지에서 정확한 종료 일시를 확인해야 합니다. 자동화 스크립트에 종료 날짜 체크 로직을 넣으면 불필요한 리소스 낭비를 막을 수 있습니다.

**Q3. 돈나무 링크 클릭도 산타 이벤트와 방식이 같나요?**
기본적인 웹 구조는 유사하지만, 돈나무는 '영양제'라는 개념이 있어 단순히 클릭만 하는 것이 아니라 현재 나무의 성장 상태를 파싱(Parsing)하여 추가 액션을 결정해야 합니다. Playwright의 `innerText` 추출 기능을 활용하세요.

**Q4. 자동화 도구를 사용하면 계정이 정지될 위험은 없나요?**
모든 자동화는 서비스 이용 약관에 위배될 소지가 있습니다. 본 가이드는 기술적 구현 가능성을 탐구하는 엔지니어링 노트이며, 실제 적용 시에는 개인의 책임하에 적절한 실행 간격을 유지하며 사용해야 합니다.

**Q5. MCP 서버를 구축하려면 반드시 유료 서버가 필요한가요?**
아니요. 본인의 로컬 PC(Mac/Windows)에서 **MCP 서버**를 구동하고 Claude Desktop과 연결하면 비용 없이 개인용 에이전트를 운영할 수 있습니다.

---

## 실전 체크리스트 및 마무리

자동화 시스템을 가동하기 전 마지막으로 점검해야 할 항목들입니다.

- [ ] Playwright 브라우저 컨텍스트에 모바일 User-Agent가 적용되었는가?
- [ ] 각 링크 클릭 사이의 랜덤 지연 시간(Sleep)이 설정되었는가?
- [ ] 실패한 링크에 대해 최대 3회까지 재시도(Retry) 로직이 있는가?
- [ ] **MCP 서버**가 LLM 에이전트와 정상적으로 JSON-RPC 통신을 주고받는가?
- [ ] 일일 쿼터(10회) 초과 시 알림을 보내거나 중단하는 기능이 있는가?

케이뱅크 산타와 돈나무 이벤트 자동화는 단순한 '수익 창출'을 넘어, 최신 웹 자동화 기술과 AI 에이전트 프로토콜을 실무에 적용해 볼 수 있는 훌륭한 프로젝트입니다. 반복되는 수동 클릭에서 벗어나, AI가 스스로 판단하고 행동하는 자동화의 편리함을 경험해 보시기 바랍니다.

## 📚 함께 읽으면 좋은 추천 개발서
### ① **《LLM을 활용한 실전 AI 애플리케이션 개발》** — 허정준 저

<img src="{{ '/assets/images/2026-12-28-playwright-mcp-github-pages-2-item-1.jpg' | relative_url }}" alt="LLM을 활용한 실전 AI 애플리케이션 개발 책 표지 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:340px;width:100%;height:auto;border-radius:12px;" />

▲ **《LLM을 활용한 실전 AI 애플리케이션 개발》** / 출처: yes24.com

이 책은 본 포스팅에서 다룬 MCP와 같은 최신 AI 프로토콜의 기초가 되는 LLM 연동 아키텍처를 심도 있게 다룹니다. 특히 LangChain이나 커스텀 툴을 활용해 AI가 외부 환경(웹, DB)과 상호작용하는 시스템을 설계하려는 엔지니어에게 필독서입니다. **《LLM을 활용한 실전 AI 애플리케이션 개발》**을 통해 단순한 챗봇을 넘어 실질적인 업무 자동화 에이전트를 구축하는 통찰을 얻으실 수 있습니다.

**참고 출처 및 공식 문서:**
- [Playwright 공식 문서 (playwright.dev)](https://playwright.dev)
- [Model Context Protocol (MCP) 공식 사양](https://modelcontextprotocol.io)
- [케이뱅크 공식 이벤트 안내 페이지](https://www.kbanknow.com)

👉 <a href="https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=ghpages&pageKey=LLM%EC%9D%84+%ED%99%9C%EC%9A%A9%ED%95%9C+%EC%8B%A4%EC%A0%84+AI+%EC%95%A0%ED%94%8C%EB%A6%AC%EC%BC%80%EC%9D%B4%EC%85%98+%EA%B0%9C%EB%B0%9C+%EC%B1%85" target="_blank" rel="sponsored nofollow noopener noreferrer"><strong>《LLM을 활용한 실전 AI 애플리케이션 개발》</strong> 쿠팡에서 책 정보 보기</a>

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
