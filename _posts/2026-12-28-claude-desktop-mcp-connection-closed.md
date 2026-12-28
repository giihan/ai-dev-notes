---
layout: post
title: "Claude Desktop MCP Connection closed 경로·환경변수 해결"
date: 2026-12-28 07:30:00 +0900
description: "Claude Desktop에서 커스텀 MCP 서버 연결 시 발생하는 Connection closed 오류의 원인을 PATH 격리·stdio 오염·환경 변수 누락 관점에서 진단하고 해결합니다."
image: "/assets/images/2026-12-28-claude-desktop-mcp-connection-closed.jpg"
tags: ["MCP", "ClaudeDesktop", "Debugging", "AI", "Automation"]
published: true
english_url: "https://giihans.blogspot.com/2026/12/claude-desktop-mcp-connection-closed.html"
---
* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.

> **📌 3줄 요약**
> 1. 터미널과 Claude Code에서 정상 작동하던 커스텀 MCP 서버가 Claude Desktop에서만 `MCP error -32000: Connection closed`로 끊기는 주원인은 GUI 앱의 최소 `PATH` 격리와 `stdout` 프로토콜 오염입니다.
> 2. `claude_desktop_config.json`의 실행 파일·스크립트를 절대 경로로 고정하고, 서버 내부 로그를 `stderr`로 분리하며, `env -i` 최소 환경 스모크 테스트를 거치면 대부분의 연결 실패를 재현·차단할 수 있습니다.
> 3. 지금 바로 `~/Library/Logs/Claude/mcp-server-*.log`(Windows는 `%APPDATA%\Claude\logs\`)에서 실제 종료 원인을 확인하고, 아래 검증 체크리스트 순서대로 경로와 환경 변수를 재구성하세요.

<img src="{{ '/assets/images/2026-12-28-claude-desktop-mcp-connection-closed-github-pages-8-cover.jpg' | relative_url }}" alt="Claude Desktop 'MCP Error: Connection closed' 디버깅: 커스텀 MCP 서버 환경 변수 및 경로 설정법 대표 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

터미널에서 직접 실행하면 아무 오류 없이 대기하는 커스텀 MCP 서버가 Claude Desktop에 등록하는 순간 `MCP error -32000: Connection closed` 한 줄만 남기고 꺼지는 상황은 MCP 도입 초기에 가장 흔하게 마주치는 장애입니다.

더 혼란스러운 점은 같은 서버 설정이 Claude Code 같은 CLI 기반 AI 에이전트 환경에서는 매끄럽게 붙는데, 유독 데스크톱 앱에서만 도구 목록조차 뜨지 않는다는 사실입니다.

이 오류는 특정 버그 하나를 가리키는 메시지가 아닙니다. 클라이언트가 JSON-RPC 핸드셰이크를 마치기 전에 자식 프로세스의 표준 입출력(`stdio`) 파이프가 닫혔다는 결과만 알릴 뿐이므로, 실행 환경의 차이를 구조적으로 분해해야 정확히 고칠 수 있습니다.

---

## 한눈에 보는 Connection closed 주요 원인 매트릭스

`Connection closed`가 발생했을 때 무작정 서버 코드를 고치기 전에, 실제 로그에 찍히는 패턴과 원인 범주를 먼저 대조해야 합니다. 아래 표는 프로덕션·로컬 자동화 환경에서 가장 빈번하게 발생하는 5대 원인입니다.

| 원인 분류 | 대표 로그 패턴 (`mcp-server-*.log`) | 핵심 발생 배경 | 1차 해결 방향 |
| --- | --- | --- | --- |
| **PATH 격리 (바이너리 미발견)** | `spawn node ENOENT`, `spawn uv ENOENT` | GUI 앱이 `.zshrc`/`.bashrc`를 읽지 않고 최소 `PATH`만 상속 | `command`에 `which`/`where`로 확인한 절대 경로 지정 |
| **stdout 스트림 오염** | `Unexpected token ... is not valid JSON` | `console.log`, `print`, 라이브러리 배너가 JSON-RPC 채널에 혼입 | 모든 디버그 출력을 `stderr` 또는 파일 로그로 강제 전환 |
| **작업 디렉터리(`cwd`) 불일치** | `ENOENT: no such file or directory`, `Cannot find module` | 데스크톱 앱이 서버를 `/` 또는 홈 디렉터리 기준으로 스폰 | 스크립트·설정·`.env` 경로를 절대 경로 및 `__dirname` 기준으로 고정 |
| **환경 변수(`env`) 누락** | `Missing API_KEY`, `401 Unauthorized` 직후 프로세스 종료 | 셸에 등록된 환경 변수와 로컬 `.env`가 자식 프로세스에 미전달 | `claude_desktop_config.json`의 `env` 블록에 필수 값 명시 |
| **런타임·스펙 업데이트 불일치** | `Method not found`, `Protocol version` 경고 후 종료 | Node.js·Python 버전 업그레이드 또는 MCP SDK·도구 스키마 변경 | 런타임 심볼릭 링크 고정 및 MCP Inspector로 핸드셰이크 검증 |

> **💡 핵심 포인트**
> Claude Desktop UI에 뜨는 `Connection closed`는 **최종 증상**일 뿐 근본 원인이 아닙니다. 반드시 OS별 로그 디렉터리의 `mcp-server-<서버이름>.log`를 열어 프로세스가 남긴 마지막 `stderr` 줄을 먼저 확인해야 합니다.

---

## 왜 터미널·Claude Code에서는 되는데 Claude Desktop에서는 깨질까

같은 로컬 MCP 서버라도 호출 주체가 터미널 기반 AI 도구(예: Claude Code)인지, OS GUI 앱(Claude Desktop)인지에 따라 자식 프로세스가 상속받는 실행 컨텍스트가 완전히 다릅니다.

### 1. GUI 런처의 로그인 셸 우회와 최소 PATH 정책

터미널을 열면 macOS의 `zsh`나 Linux의 `bash`는 `~/.zshrc`, `~/.zprofile` 같은 초기화 스크립트를 실행합니다. 개발자가 사용하는 `nvm`, `fnm`, `volta`, `pyenv`, `Homebrew` 경로는 대부분 이 초기화 과정에서 `PATH`에 추가됩니다.

반면 macOS에서 Dock이나 Spotlight로 실행된 Claude Desktop은 `launchd`가 직접 띄우는 GUI 프로세스입니다. 이 프로세스는 사용자의 로그인 셸 설정을 읽지 않으며, 기본적으로 `/usr/bin:/bin:/usr/sbin:/sbin` 수준의 최소 `PATH`만 하위 MCP 서버에 넘겨줍니다.

Windows 환경도 유사합니다. PowerShell 프로필에 추가한 경로가 시스템 환경 변수에 등록되어 있지 않거나, `npx`가 실행 파일이 아닌 `npx.cmd` 배치 래퍼로 존재하는 경우 GUI 앱의 직접 스폰 호출이 실패합니다.

### 2. JSON-RPC 2.0 over stdio 전송 계층의 엄격함

로컬 MCP 서버의 기본 전송 방식인 `stdio`는 프로세스의 표준 입력(`stdin`)으로 요청을 받고, 표준 출력(`stdout`)으로 JSON-RPC 2.0 응답을 반환합니다. Claude Desktop 클라이언트는 `stdout`에서 들어오는 모든 줄을 JSON 메시지로 파싱합니다.

이 구조에서는 서버 시작 시 출력하는 `"Server listening..."` 같은 단순 안내 문구 한 줄도 치명적인 프로토콜 위반이 됩니다. 파싱에 실패한 클라이언트는 전송 계층이 손상되었다고 판단해 즉시 연결을 닫고 `Connection closed`를 반환합니다.

최근에는 서버 코드에 직접 `console.log`를 넣지 않았더라도, 일부 서드파티 라이브러리나 환경 변수 로더(`dotenv` 최신 버전의 실행 팁 출력 등)가 기본값으로 `stdout`에 배너를 출력해 연결을 끊는 사례도 잦습니다.

### 3. 초기화 핸드셰이크 전 조기 크래시와 `cwd` 함정

MCP 연결은 클라이언트가 `initialize` 요청을 보내고 서버가 지원하는 프로토콜 버전과 기능(`capabilities`)을 응답하면서 성립합니다. 만약 서버 프로세스가 `initialize` 응답을 내보내기 전에 예외를 던지고 종료하면, 클라이언트는 파이프 EOF를 감지하고 연결 종료 오류를 띄웁니다.

로컬 개발 중 가장 흔한 조기 크래시 원인은 상대 경로입니다. 터미널에서는 프로젝트 루트에서 `node dist/index.js`를 실행하므로 `./.env`나 `./config/rules.json`이 정상 로드되지만, Claude Desktop이 스폰한 프로세스의 작업 디렉터리(`cwd`)는 프로젝트 폴더가 아닌 시스템 기본 경로인 경우가 많아 파일 로딩 단계에서 즉시 프로세스가 죽습니다.

---

## 실패했던 1차 가설과 단계별 디버깅·실행 코드

현장에서 `Connection closed` 오류를 처음 접했을 때 가장 먼저 시도하지만 반복해서 실패하는 1차 가설들이 있습니다. 원인을 좁혀가는 시행착오 과정을 통해 올바른 해결 패턴을 도출해야 합니다.

### 실패하는 1차 가설 3가지

- **가설 1 — `command`에 `npx`나 `node`만 적어 두면 OS가 알아서 찾을 것이다:** 터미널에서 `node -v`가 정상 출력되더라도, `launchd` 기반 GUI 프로세스는 `nvm`이나 Homebrew 경로를 알지 못해 `spawn node ENOENT`로 즉시 실패합니다.
- **가설 2 — 서버 시작 여부를 보려고 `console.log("init start")`를 추가한다:** 일반 웹 서버 디버깅 습관대로 표준 출력에 로그를 찍으면, 정상 동작하던 핸드셰이크까지 JSON 파싱 오류로 망가져 원인을 오히려 감추게 됩니다.
- **가설 3 — `claude_desktop_config.json` 수정 후 창 닫기(`Cmd+W`/`X`)만 누른다:** Claude Desktop은 창을 닫아도 백그라운드 트레이에 상주하는 경우가 많아, 완전히 프로세스를 종료(`Cmd+Q` 또는 작업 관리자 종료)하고 재실행하기 전까지는 바뀐 설정과 환경 변수가 반영되지 않습니다.

> **💡 핵심 포인트**
> 디버깅 순서는 항상 **① 최소 환경(`env -i`)에서 단독 실행 ➔ ② JSON-RPC `initialize` 응답 확인 ➔ ③ Claude Desktop 설정 반영 및 완전 재시작** 순으로 진행해야 시행착오 시간을 크게 줄일 수 있습니다.

### 실행 코드 1: 절대 경로와 환경 변수를 고정한 `claude_desktop_config.json`

아래 설정은 Node.js 커스텀 서버와 Python(`uv`) 커스텀 서버를 동시에 운영할 때 `PATH` 격리와 `cwd` 불일치를 차단하는 표준 구성입니다. 경로는 자신의 장비에서 `which node`, `which uv`(Windows는 `where node`, `where uv`)로 확인한 실제 절대 경로로 치환해 사용합니다.

```json
{
  "mcpServers": {
    "custom-node-automation": {
      "command": "/opt/homebrew/bin/node",
      "args": [
        "/Users/dev/workspace/mcp-automation/dist/index.js"
      ],
      "env": {
        "NODE_ENV": "production",
        "LOG_LEVEL": "info",
        "DOTENV_CONFIG_QUIET": "true",
        "WORKSPACE_ROOT": "/Users/dev/workspace/mcp-automation",
        "API_TOKEN": "replace-with-your-token"
      }
    },
    "custom-python-tools": {
      "command": "/Users/dev/.local/bin/uv",
      "args": [
        "--directory",
        "/Users/dev/workspace/mcp-py-tools",
        "run",
        "python",
        "-m",
        "mcp_py_tools.server"
      ],
      "env": {
        "PYTHONUNBUFFERED": "1",
        "PYTHONPATH": "/Users/dev/workspace/mcp-py-tools/src",
        "PATH": "/Users/dev/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
      }
    }
  }
}
```

이 설정에서 주목할 핵심 포인트는 세 가지입니다. /`)나 틸드(`~`)를 쓰지 않습니다.

둘째, Python `uv` 실행 시 `--directory` 인자를 명시해 GUI 앱의 `cwd`와 무관하게 프로젝트 루트를 고정합니다. PATH`에 필요한 바이너리 디렉터리를 명시적으로 포함합니다.

### 실행 코드 2: `stdout` 오염 차단 및 안전한 절대 경로 기반 `.env` 로더 (Node.js ESM)

서버 코드 내부에서 상대 경로 의존성과 `stdout` 오염을 원천 차단하려면 진입점 최상단에서 로깅 스트림과 파일 기준 경로를 강제해야 합니다.

```javascript
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// 1. 실행 위치(cwd)와 무관하게 현재 스크립트 기준으로 프로젝트 루트 계산
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

// 2. stdout 배너 출력을 억제(quiet)하고 절대 경로의 .env만 명시적으로 로드
dotenv.config({
  path: path.join(projectRoot, '.env'),
  quiet: true,
});

// 3. 서드파티 라이브러리가 console.log를 호출해도 stdout을 오염시키지 않도록 stderr로 우회
console.log = (...args) => {
  process.stderr.write(`[mcp-redirect-stdout] ${args.join(' ')}\n`);
};

export function logError(stage, err) {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  process.stderr.write(`[mcp-error][${stage}] ${message}\n`);
}

// 4. 핸드셰이크 이전 필수 환경 변수 검증 (조기 실패 시 원인을 stderr에 명시)
const requiredEnv = ['API_TOKEN'];
for (const key of requiredEnv) {
  if (!process.env[key]) {
    logError('boot', `Missing required environment variable: ${key}`);
    process.exit(1);
  }
}
```

특히 `console.log`를 `process.stderr.write`로 리다이렉트하는 가드 코드는 매우 실용적입니다. 직접 작성한 코드뿐 아니라 외부 NPM 패키지가 경고나 초기화 메시지를 `console.log`로 흘려보내더라도 JSON-RPC 채널이 깨지지 않으며, 모든 메시지가 Claude Desktop의 `mcp-server-*.log`에 그대로 기록됩니다.

### 실행 코드 3: Claude Desktop과 동일한 최소 격리 환경(`env -i`) 스모크 테스트

설정을 바꿀 때마다 Claude Desktop을 껐다 켜는 것은 비효율적입니다. 아래 셸 명령을 사용하면 `launchd`가 제공하는 최소 환경과 동일한 조건을 터미널에서 재현해 `initialize` 핸드셰이크 성공 여부와 `stdout` 오염 여부를 1초 만에 검증할 수 있습니다.

```bash
#!/usr/bin/env bash
set -euo pipefail

NODE_BIN="/opt/homebrew/bin/node"
SERVER_ENTRY="/Users/dev/workspace/mcp-automation/dist/index.js"

# 실제 설치된 MCP SDK가 지원하는 protocolVersion에 맞춰 요청 페이로드 구성
INIT_PAYLOAD='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"env-smoke-test","version":"1.0.0"}}}'

# env -i로 현재 터미널의 .zshrc 환경 변수를 모두 제거하고 최소 PATH만 주입
printf '%s\n' "$INIT_PAYLOAD" | env -i \
  PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
  HOME="$HOME" \
  NODE_ENV="production" \
  DOTENV_CONFIG_QUIET="true" \
  API_TOKEN="test-token" \
  "$NODE_BIN" "$SERVER_ENTRY" \
  2> /tmp/mcp-smoke-stderr.log \
  | tee /tmp/mcp-smoke-stdout.log

echo "--- STDERR LOG ---"
cat /tmp/mcp-smoke-stderr.log
```

정상적인 서버라면 `/tmp/mcp-smoke-stdout.log`의 첫 줄이 반드시 `{"jsonrpc":"2.0","id":1,"result":...}` 형태의 유효한 JSON 한 줄로 출력되어야 합니다. 만약 JSON 앞에 일반 텍스트가 한 글자라도 섞여 있거나, `/tmp/mcp-smoke-stderr.log`에 `Cannot find module` 또는 `ENOENT`가 찍힌다면 Claude Desktop에 올리기 전에 정확히 그 지점을 고치면 됩니다.

---

## 실행 방식별 심층 비교 및 도입 전후 구조 변화

커스텀 MCP 서버를 Claude Desktop에 연결하는 방식은 크게 4가지로 나뉩니다. 개발 편의성만 보고 `npx`나 전역 명령에 의존하면 업데이트 시점에 장애가 반복되므로, 각 방식의 트레이드오프를 비교해 선택해야 합니다.

### 커스텀 MCP 서버 실행 방식 4종 심층 비교

| 비교 항목 | `npx` / 글로벌 명령 직접 호출 | 절대 경로 바이너리 고정 | 래퍼 셸 스크립트 (`run.sh` / `.cmd`) | 컨테이너(Docker) / MCPB 번들 패키징 |
| --- | --- | --- | --- | --- |
| **초기 설정 난이도** | 매우 낮음 | 낮음 | 중간 | 높음 (초기 패키징 작업 필요) |
| **GUI `PATH` 격리 내성** | 매우 취약 (`ENOENT` 빈발) | 높음 | 매우 높음 (스크립트 내 환경 제어) | 매우 높음 (런타임·의존성 자체 내장) |
| **Node·Python 업데이트 내성** | 취약 | 중간 (`nvm` 버전 경로 변경 시 깨짐) | 높음 (동적 심볼릭 링크·버전 탐색 가능) | 매우 높음 |
| **팀 공유·배포 편의성** | 중간 (네트워크·버전 차이 발생) | 낮음 (개인별 절대 경로 수정 필요) | 중간 | 매우 높음 (원클릭 설치·재현성 확보) |
| **솔직한 숨은 단점** | 오프라인 실행 불가, 부팅 지연으로 타임아웃 유발 가능 | 장비 교체·런타임 업그레이드 시 JSON 재편집 필요 | 실행 권한(`chmod +x`) 누락 및 OS별 별도 관리 부담 | 로컬 파일시스템 접근 마운트 설정 및 이미지 유지 비용 |

특히 2026년 10월 GeekNews에서도 다뤄진 것처럼 로컬 MCP 서버를 **MCPB(MCP Bundle)** 형태로 패키징해 Claude Desktop의 원클릭 확장으로 배포하는 흐름이 확산되고 있습니다. 개인 개발 환경에서는 절대 경로 고정이나 래퍼 스크립트가 빠르지만, 비개발 직군이나 팀원에게 배포해야 한다면 수동 JSON 편집 대신 번들 패키징이나 표준 컨테이너 방식을 검토하는 편이 지원 비용을 크게 줄입니다.

### 설정 표준화 전후 구조 비교 (Before vs After)

| 점검 지표 | 기본 설정 (Before) | 경로·환경·스트림 표준화 (After) |
| --- | --- | --- |
| **바이너리 탐색 방식** | GUI 최소 `PATH`에 의존 (`node`, `python`, `npx`) | 절대 경로 또는 안정 심 경로 고정 (`/opt/homebrew/bin/node` 등) |
| **표준 출력(`stdout`) 무결성** | `console.log`·라이브러리 배너 혼입 위험 상존 | `stderr` 강제 리다이렉트 및 `quiet` 옵션으로 JSON-RPC 순수성 보장 |
| **작업 디렉터리(`cwd`) 의존성** | 호출 주체(터미널 vs GUI)에 따라 `.env`·상대 경로 해석 변동 | `import.meta.url` / `uv --directory`로 프로젝트 루트 불변 고정 |
| **오류 진단 소요 절차** | UI의 `Connection closed`만 보고 추측성 수정 반복 | `env -i` 스모크 테스트 + `mcp-server-*.log`로 1차 원인 즉시 특정 |
| **AI 도구 간 호환성** | Claude Code(CLI)에서만 동작하고 Claude Desktop(GUI)에서 실패 | CLI·GUI·전용 테스트 앱(MCP Inspector 등) 전반에서 동일 동작 |

### 솔직한 트레이드오프와 피해야 할 접근

절대 경로와 `env` 명시 주입이 만능은 아닙니다. 아래와 같은 상황에서는 오히려 보안 리스크나 유지보수 부채가 커지므로 주의해야 합니다.

- **전체 셸 환경 변수 덤프 금지:** `env` 설정이 귀찮다는 이유로 래퍼 스크립트에서 `source ~/.zshrc`를 통째로 불러오면, `.zshrc` 안의 프롬프트 테마(Oh My Zsh 등)나 환영 메시지가 `stdout`에 출력되어 오히려 `Connection closed`를 재유발할 수 있습니다.
- **평문 시크릿의 저장소 유출 위험:** `claude_desktop_config.json`은 로컬 평문 JSON 파일입니다. 팀 공용 템플릿을 Git에 올릴 때는 반드시 더미 값만 남기고, 실제 토큰은 OS 키체인 조회 스크립트나 `.gitignore` 처리된 프로젝트 전용 `.env`에서 읽도록 분리해야 합니다.
- **장시간 백그라운드·팀 공용 워크로드의 한계:** 여러 AI 에이전트(Claude Desktop, Claude Code, 외부 자동화 파이프라인 등)가 동시에 같은 상태와 OAuth 세션을 공유해야 한다면 로컬 `stdio` 프로세스를 매번 띄우는 방식 자체가 맞지 않습니다. 이 경우에는 원격 MCP 서버 전송 방식(Streamable HTTP 등)으로 아키텍처를 전환하는 편이 적합합니다.

---

## 상황별 실전 설정 가이드 (4가지 시나리오)

운영체제와 언어 런타임 관리 도구에 따라 `Connection closed`의 정확한 해법이 달라집니다. 자신의 개발 환경에 해당하는 시나리오를 적용하세요.

### 시나리오 1: macOS에서 `nvm` / `fnm` / `volta`를 쓰는 Node.js 개발자

`nvm`은 버전별로 `/Users/<user>/.nvm/versions/node/v22.x.x/bin/node`처럼 경로가 바뀝니다. 이 경로를 `claude_desktop_config.json`에 그대로 적으면 Node.js 마이너 버전을 업데이트하는 날 서버가 즉시 끊어집니다.

- **권장 해법 A (안정 심 경로 사용):** `volta`를 사용 중이라면 버전이 바뀌어도 고정되는 `~/.volta/bin/node`를 지정하거나, Homebrew의 안정 심볼릭 링크(`/opt/homebrew/bin/node`)를 사용합니다.
- **권장 해법 B (`nvm` 고정 심볼릭 링크 생성):** `nvm`을 유지해야 한다면 `ln -sfn "$(nvm which default)" "$HOME/.local/bin/mcp-node"`로 고정 링크를 만든 뒤, 설정 파일에는 `$HOME` 대신 풀 경로(`/Users/<user>/.local/bin/mcp-node`)를 기입합니다.

### 시나리오 2: `uv` / `venv` 기반 Python 커스텀 MCP 서버 운영자

Python 환경에서는 시스템 기본 `/usr/bin/python3`가 호출되어 의존성 패키지(`mcp`, `httpx` 등)를 찾지 못하고 `ModuleNotFoundError`로 죽는 사례가 가장 많습니다.

- **`uv` 사용 시:** `which uv`로 확인한 절대 경로를 `command`에 넣고, `args`의 맨 앞에 `"--directory", "/절대/경로/프로젝트"`를 배치합니다.
- **기존 `venv` 사용 시:** 가상환경 내부의 인터프리터 자체(`/절대/경로/프로젝트/.venv/bin/python`)를 `command`에 직접 지정하면 별도 `activate` 과정 없이 해당 가상환경의 `site-packages`를 그대로 사용합니다.
- **버퍼링 및 로그 제어:** Python의 기본 `print()`는 `stdout`으로 나가므로 반드시 `sys.stderr`로 출력하거나 `logging.basicConfig(stream=sys.stderr)`를 최상단에 선언하고, `env`에 `"PYTHONUNBUFFERED": "1"`을 추가합니다.

### 시나리오 3: Windows (PowerShell / WSL2) 환경 개발자

Windows에서 가장 자주 터지는 오류는 백슬래시(`\`) 이스케이프 누락, 경로 공백, 그리고 `npx` 실행 방식 차이입니다.

- **경로 표기 규칙:** JSON 문자열 안에서는 `C:\\Users\\dev\\mcp\\index.js`처럼 백슬래시를 이중으로 쓰거나, Node.js·Python이 모두 인식하는 슬래시(`C:/Users/dev/mcp/index.js`)를 사용하는 편이 오타를 줄입니다.
- **`npx` 대신 직접 실행:** `npx` 호출이 `ENOENT`나 콘솔 창 깜빡임을 유발하면 `cmd`의 `/c` 래핑(`"command": "cmd"`, `"args": ["/c", "npx", "-y", "..."]`)을 쓰거나, 패키지를 로컬에 설치한 뒤 `C:/Program Files/nodejs/node.exe`로 직접 엔트리 JS 파일을 실행합니다.
- **WSL2 연동 시:** Windows의 Claude Desktop에서 WSL2 내부 서버를 띄우려면 `"command": "wsl.exe"`와 `"args": ["-d", "Ubuntu", "--", "/home/dev/.local/bin/node", "/home/dev/mcp/index.js"]` 형태로 리눅스 절대 경로를 넘겨야 합니다.

### 시나리오 4: Claude Code(CLI)·Claude Desktop·외부 AI 도구 병행 운영자

최근에는 Claude Code로 바이브 코딩이나 디자인·개발 자동화를 돌리면서, 동시에 Claude Desktop이나 Claude Cowork 워크플로에 같은 커스텀 MCP 도구를 붙여 쓰는 경우가 많습니다.

- **도구 단위 선행 검증:** Claude Desktop에 바로 붙이기 전에 공식 **MCP Inspector**(`npx @modelcontextprotocol/inspector <command> <args...>`)나 Spring AI Playground 같은 MCP 테스트 전용 데스크톱 도구를 사용해 `tools/list` 스키마와 실제 도구 호출 응답을 먼저 검증합니다.
- **설정 파일 분리 관리:** Claude Code의 프로젝트별 `.mcp.json`은 현재 셸 환경 변수를 물려받기 때문에 상대 경로가 통과할 수 있습니다. 두 클라이언트가 같은 서버를 공유한다면 처음부터 **절대 경로 + `stderr` 로깅 + 명시적 `env` 주입**이라는 가장 엄격한 GUI 기준에 맞춰 서버를 작성해야 어느 쪽에서도 깨지지 않습니다.

---

## 현장에서 가장 많이 하는 실수 & 안티패턴 4가지

경로와 환경 변수를 맞췄는데도 여전히 연결이 닫힌다면 아래 4가지 안티패턴 중 하나에 해당할 가능성이 높습니다.

### 1. 서드파티 라이브러리의 숨은 `stdout` 출력 방치

직접 작성한 코드에서 `console.log`를 모두 지웠는데도 `Unexpected token` 오류가 계속 남는 경우가 있습니다. 데이터베이스 클라이언트, ORM 디버그 모드, 혹은 환경 변수 로더(`dotenv` 등)가 초기화 시점에 안내 문구나 쿼리 로그를 표준 출력으로 내보내기 때문입니다.

앞서 소개한 `console.log` 리다이렉트 가드를 진입점 최상단(다른 `import`보다 먼저 실행되는 프리로드 모듈이나 초기화 블록)에 배치하고, `env -i` 테스트로 `stdout`의 첫 바이트가 반드시 `{`로 시작하는지 검증해야 합니다.

### 2. JSON 문법 오류(후행 쉼표·스마트 따옴표·UTF-8 BOM) 간과

`claude_desktop_config.json`을 수동 편집하다가 마지막 속성 뒤에 쉼표(`,`)를 남기거나, 메모장·에디터에서 복사한 둥근 따옴표(`“ ”`)나 UTF-8 BOM 헤더가 섞이면 설정 파일 전체가 로드되지 않거나 서버 정의가 무시됩니다.

수정 직후에는 반드시 터미널에서 `jq . ~/Library/Application\ Support/Claude/claude_desktop_config.json` 또는 `python3 -m json.tool <파일경로>`로 유효한 JSON인지 기계적으로 검증하는 습관을 들여야 합니다.

### 3. 런타임·클라이언트 업데이트 후 구버전 경로와 SDK 스키마 방치

Homebrew나 `nvm`으로 Node.js를 메이저 업데이트하거나, Claude Desktop 앱 업데이트와 함께 MCP 프로토콜·SDK(v2 계열 스펙 및 검증 규칙 강화 포함)가 갱신될 때 기존 커스텀 서버가 갑자기 연결 거부될 수 있습니다.

특히 도구(`tools`) 정의의 `inputSchema`가 엄격한 JSON Schema 규칙(`type: "object"` 누락, 잘못된 `properties` 타입 등)을 어기면 최신 클라이언트 검증 단계에서 세션이 강제 종료될 수 있습니다. 업데이트 직후 장애가 발생했다면 바이너리 존재 여부와 함께 MCP SDK 버전 및 도구 스키마 유효성을 함께 점검해야 합니다.

### 4. `npx -y` 기반 원격 다운로드 지연으로 인한 초기화 타임아웃

네트워크 상태가 불안정하거나 사내 프록시 환경에서 `"command": "npx"`, `"args": ["-y", "@org/mcp-server"]`를 사용하면, Claude Desktop이 시작할 때마다 패키지 레지스트리 조회와 임시 설치가 발생합니다.

설치 시간이 클라이언트의 초기화 대기 한도를 넘기면 서버 코드에 아무 문제가 없어도 `Connection closed` 또는 타임아웃 오류가 발생합니다. 자주 쓰는 MCP 서버는 로컬 프로젝트에 미리 설치해 고정 경로로 실행하는 편이 부팅 속도와 안정성 모두 유리합니다.

> **💡 핵심 포인트**
> `npx -y`는 빠른 일회성 테스트에는 편리하지만, 매일 사용하는 프로덕션·개인 자동화 MCP 서버에는 로컬 고정 설치(`npm ci` 후 절대 경로 실행)를 쓰는 것이 타임아웃과 예기치 않은 버전 변경을 동시에 막는 정석입니다.

---

## 자주 묻는 질문 (FAQ)

**Q1. Claude Desktop의 MCP 오류 로그는 정확히 어디서 확인하나요?**
macOS는 `~/Library/Logs/Claude/` 폴더, Windows는 `%APPDATA%\Claude\logs\` 폴더에 로그가 저장됩니다. 전체 연결 흐름은 `mcp.log`에, 개별 서버의 `stderr` 출력과 크래시 스택 트레이스는 `mcp-server-<설정한서버명>.log`에 기록되므로 `tail -f ~/Library/Logs/Claude/mcp-server-*.log`로 실시간 확인하는 것이 가장 빠릅니다.

**Q2. Claude Code에서는 잘 작동하는 MCP 서버가 Claude Desktop에서만 `Connection closed`가 뜨는 이유는 무엇인가요?**
Claude Code는 사용자가 실행한 터미널 셸의 `PATH`와 환경 변수, 그리고 현재 프로젝트 작업 디렉터리(`cwd`)를 그대로 상속받습니다. 반면 Claude Desktop은 OS GUI 런처에서 실행되어 로그인 셸 설정을 읽지 않으므로, `nvm`·`uv` 경로와 `.env` 파일 위치를 찾지 못해 초기화 전에 프로세스가 종료됩니다.

**Q3. `claude_desktop_config.json` 경로에 `~`나 `$HOME` 변수를 써도 되나요?**
안 됩니다. Claude Desktop은 설정 JSON의 `command`와 `args` 문자열을 셸 확장 없이 프로세스 스폰 API에 직접 전달하므로 `~`나 `$HOME`이 문자 그대로 해석되어 파일 미발견(`ENOENT`) 오류가 납니다. 반드시 `/Users/<사용자명>/...` 또는 `C:/Users/<사용자명>/...` 형태의 완전한 절대 경로를 적어야 합니다.

**Q4. `env` 블록에 API 키를 평문으로 넣는 것이 부담스럽습니다. 대안이 있나요?**
프로젝트 전용 `.env` 파일을 로컬에만 두고(`.gitignore` 필수) 서버 코드 내부에서 `import.meta.url` 기준 절대 경로로 로드하거나, macOS 키체인(`security find-generic-password`)·1Password CLI 같은 비밀 관리 도구를 래퍼 스크립트에서 조회해 환경 변수로 주입한 뒤 `exec`로 MCP 서버를 실행하는 방식을 권장합니다.

**Q5. 설정을 수정했는데 Claude Desktop에 변경 사항이 전혀 반영되지 않습니다.**
macOS에서 빨간 닫기 버튼이나 Windows의 `X` 버튼을 누르는 것만으로는 백그라운드 프로세스가 완전히 내려가지 않는 경우가 많습니다. macOS는 메뉴 막대에서 `Quit Claude`(`Cmd+Q`), Windows는 시스템 트레이 아이콘 우클릭 종료(또는 작업 관리자에서 잔여 프로세스 확인) 후 다시 실행해야 `claude_desktop_config.json`이 재로드됩니다.

**Q6. 팀원들에게 커스텀 MCP 서버를 공유할 때마다 경로 오류를 겪지 않으려면 어떻게 해야 하나요?**
팀원마다 OS와 사용자 계정명이 다르므로 개인 절대 경로가 박힌 JSON을 공유하면 설정 오류가 반복됩니다. 사내 배포가 목적이라면 MCPB 원클릭 확장 패키징을 적용하거나, Docker 컨테이너 기반 실행, 혹은 팀 공용 원격 MCP 서버(HTTP 기반)로 전환해 로컬 경로 의존성 자체를 없애는 것이 가장 유지보수 비용이 낮습니다.

---

## 저장해 두고 쓰는 MCP 연결 디버깅 체크리스트

새로운 커스텀 MCP 서버를 등록하거나 업데이트 후 `Connection closed`가 떴을 때 아래 8단계를 위에서부터 순서대로 점검하세요.

- [ ] **로그 확인:** `mcp-server-<서버명>.log`에서 실제 오류 메시지(`ENOENT`, `JSON parse error`, `ModuleNotFoundError` 등)를 확보했는가?
- [ ] **JSON 유효성 검증:** `jq .` 또는 `python3 -m json.tool`로 `claude_desktop_config.json` 문법 오류(후행 쉼표, BOM 등)가 없음을 확인했는가?
- [ ] **절대 경로 고정:** `command`와 `args`의 모든 실행 파일·스크립트 경로에서 `~`, `./`, `$HOME`을 제거하고 절대 경로로 바꿨는가?
- [ ] **작업 디렉터리 독립성:** 서버 코드가 `cwd`에 의존하지 않고 `__dirname`/`import.meta.url` 또는 `uv --directory` 기준으로 내부 파일을 읽는가?
- [ ] **`stdout` 순수성 검증:** 모든 디버그 로그가 `stderr`로 출력되며, `dotenv` 등 외부 라이브러리의 배너 출력이 차단되었는가?
- [ ] **최소 환경 스모크 테스트:** `env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin"` 조건에서 JSON-RPC `initialize` 요청에 유효한 JSON 응답이 돌아오는가?
- [ ] **도구 스키마 검증:** MCP Inspector로 `tools/list` 및 주요 도구 1회 호출이 오류 없이 통과하는가?
- [ ] **완전 재시작:** Claude Desktop 창 닫기가 아닌 앱 완전 종료(`Cmd+Q` / 트레이 종료) 후 재실행했는가?

---

## 마무리하며

`MCP error -32000: Connection closed`는 프로토콜이 복잡해서라기보다, 터미널 개발 환경과 OS GUI 프로세스 실행 환경 사이의 보이지 않는 경계에서 발생하는 전형적인 운영 문제입니다.

경로를 절대화하고, 표준 출력과 에러 로그를 엄격히 분리하며, 최소 환경(`env -i`)에서 핸드셰이크를 먼저 검증하는 세 가지 습관만 자리 잡으면 어떤 언어와 런타임으로 커스텀 MCP 서버를 만들더라도 연결 디버깅에 시간을 빼앗기지 않게 됩니다.

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《AI 엔지니어링》** — 칩 후옌(Chip Huyen)

<img src="{{ '/assets/images/2026-12-28-claude-desktop-mcp-connection-closed-github-pages-8-item-1.jpg' | relative_url }}" alt="AI 엔지니어링 책 표지 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:340px;width:100%;height:auto;border-radius:12px;" />

▲ **《AI 엔지니어링》** / 출처: yes24.com

커스텀 MCP 서버를 안정적으로 연결하는 일은 단순히 도구 하나를 붙이는 설정 작업을 넘어, 프로덕션 환경에서 신뢰할 수 있는 AI 에이전트 시스템을 설계·운영하는 첫걸음입니다. **《AI 엔지니어링》**은 파운데이션 모델 위에 실제 애플리케이션을 구축할 때 마주하는 컨텍스트 구성, 도구 호출(Tool Use)과 에이전트 아키텍처, 평가 파이프라인, 그리고 운영 단계의 장애 대응 원리를 체계적으로 정리한 실무 필독서입니다.

로컬 자동화나 MCP 기반 워크플로를 개인 실험 수준에서 끝내지 않고, 관측 가능성(Observability)과 안정성을 갖춘 프로덕션 AI 시스템으로 끌어올리고 싶은 엔지니어라면 **《AI 엔지니어링》**을 통해 도구 연동 이후의 전체 설계 그림을 단단하게 잡을 수 있습니다.

👉 <a href="https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=ghpages&pageKey=AI+%EC%97%94%EC%A7%80%EB%8B%88%EC%96%B4%EB%A7%81+%EC%B1%85" target="_blank" rel="sponsored nofollow noopener noreferrer"><strong>《AI 엔지니어링》</strong> 쿠팡에서 책 정보 보기</a>

---

## 참고 출처

- [Model Context Protocol 공식 문서](https://modelcontextprotocol.io/) — MCP 아키텍처, `stdio` 전송 계층 및 클라이언트·서버 명세
- [Model Context Protocol Debugging Guide](https://modelcontextprotocol.io/docs/tools/debugging) — Claude Desktop 로그 경로(`mcp.log`, `mcp-server-*.log`), MCP Inspector 활용 및 연결 오류 진단 공식 가이드
- [Model Context Protocol Inspector GitHub](https://github.com/modelcontextprotocol/inspector) — 로컬 MCP 서버의 `initialize` 핸드셰이크 및 도구 스키마 검증용 공식 디버깅 도구
- [Anthropic 공식 문서 (MCP 및 Claude 도구 연동)](https://docs.anthropic.com/) — Claude Desktop 및 Claude Code의 MCP 연동 구성 및 운영 기준
- [Astral `uv` 공식 문서](https://docs.astral.sh/uv/) — `--directory` 옵션 기반 Python 프로젝트 격리 실행 가이드
- [GeekNews — MCPB로 로컬 MCP 서버를 Claude Desktop 원클릭 확장으로 만들기 (2026.10)](https://news.google.com/rss/articles/CBMiS0FVX3lxTE9hV09WOFhxYUJUcFZqU0NIMzVScFpBSmJ0ZW5ROGdYTnlld1h5MHpGeHAxRkR4eE9HRVBjb21IX0FRTWREN2NJX3B4QQ?oc=5) — 로컬 MCP 서버 배포 및 패키징 동향 참고
- [GeekNews — Spring AI Playground: MCP 툴 작성·테스트 데스크톱 앱 (2026.04)](https://news.google.com/rss/articles/CBMiS0FVX3lxTFAzaVZpT1VBcS1ERVFSbmZLUkZsbTJSYS1VTDhKcHNhNGlYejRPOW1kN3I2RjZOM0U1YzVpUjEzYXpQU0lwelhFSHB6aw?oc=5) — MCP 도구 사전 테스트 환경 참고

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
