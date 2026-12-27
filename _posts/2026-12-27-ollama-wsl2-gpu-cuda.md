---
layout: post
title: "Ollama WSL2 GPU 가속 불가 해결 및 CUDA 설정 가이드"
date: 2026-12-27 07:30:00 +0900
description: "Windows WSL2 환경에서 Ollama가 NVIDIA GPU를 인식하지 못하고 CPU로 폴백하는 원인을 분석하고, 드라이버 충돌 제거부터 systemd·KV 캐시 튜닝까지 실전 해결 절차를 정리합니다."
tags: ["Ollama", "WSL2", "CUDA", "GPU", "LocalLLM", "Windows"]
published: true
english_url: "https://giihans.blogspot.com/2026/12/ollama-wsl2-gpu-acceleration-fix-and.html"
---
* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.

> **📌 3줄 요약**
> 1. WSL2에서 Ollama가 GPU를 쓰지 못하고 CPU로 폴백하는 주원인은 Windows 호스트 드라이버 경로(`/usr/lib/wsl/lib`) 오염, `ldconfig` 누락, 또는 VRAM 초과입니다.
> 2. WSL2 내부에는 리눅스용 NVIDIA 디스플레이 드라이버를 절대 설치하지 말고, Windows 호스트 최신 드라이버와 WSL2 전용 `cuda-toolkit` 분리 원칙을 지켜야 합니다.
> 3. 설정 직후 `ollama ps`의 `PROCESSOR` 항목이 `100% GPU`인지 확인하고, `ollama run --verbose`와 공식 SDK 헬스체크로 실제 토큰 생성 속도를 검증하세요.

Windows 환경에서 로컬 LLM 자동화 파이프라인이나 MCP 서버를 띄우려고 WSL2에 Ollama를 설치했는데, 막상 프롬프트를 보내면 그래픽카드 팬은 잠잠하고 CPU 점유율만 100%로 치솟는 경우가 잦습니다.

에러 메시지조차 출력하지 않고 조용히 CPU 모드로 폴백하기 때문에, 추론 속도가 지나치게 느려진 뒤에야 GPU 가속이 꺼져 있다는 사실을 뒤늦게 깨닫곤 합니다.

로컬 LLM은 CPU 시스템 메모리 대역폭에 묶일 때와 GPU VRAM 대역폭을 탈 때의 처리량 격차가 극명하며, 정상적인 CUDA 오프로딩을 복구하면 모델과 하드웨어 구성에 따라 체감 추론 속도가 수 배에서 5배 이상까지 크게 개선됩니다.

---

## 한눈에 보는 WSL2 GPU 가속 실패 진단 매트릭스

문제 해결의 첫 단계는 "GPU 자체가 WSL2에 전달되지 않은 것인지", 아니면 "GPU는 보이지만 Ollama 프로세스만 CUDA 라이브러리를 못 찾은 것인지"를 분리하는 작업입니다.

아래 진단표를 기준으로 현재 환경이 어느 단계에서 막혀 있는지 1분 안에 특정할 수 있습니다.

| 증상 유형 | 대표 징후 / 에러 로그 | 확인 명령어 | 핵심 원인 | 우선 조치 |
| --- | --- | --- | --- | --- |
| **패스스루 단절** | `/dev/dxg` 파일 없음, `nvidia-smi` 실행 불가 | `ls -l /dev/dxg && nvidia-smi` | 구버전 WSL 커널 또는 Windows NVIDIA 드라이버 누락 | Windows 호스트 NVIDIA 드라이버 업데이트 및 `wsl --update` |
| **드라이버 충돌** | `Failed to initialize NVML`, `libcuda.so` 버전 불일치 | `which nvidia-smi && ls -l /usr/lib/wsl/lib/libcuda*` | WSL2 내부에 리눅스용 `nvidia-driver-*` 패키지 잘못 설치 | WSL2 내부 리눅스 드라이버 전면 삭제 후 WSL 재시작 |
| **라이브러리 경로 누락** | `nvidia-smi`는 정상이지만 Ollama 로그에 `no compatible GPUs` | `ldconfig -p \ | grep libcuda` | `/usr/lib/wsl/lib`이 동적 링커 캐시에 미등록 / `ld.so.conf.d` 등록 또는 `systemd`에 `LD_LIBRARY_PATH` 지정 |
| **부분 오프로딩 / OOM** | `ollama ps` 결과가 `40%/60% CPU/GPU` 또는 `100% CPU` | `ollama ps` | 모델 크기 + KV 캐시가 가용 VRAM을 초과 | 양자화 모델 축소, Flash Attention 및 KV 캐시 양자화 활성화 |
| **호스트-WSL 단절** | WSL2에서 Windows Ollama 호출 시 `connection refused` | `curl -s http://localhost:11434/api/tags` | 바인딩 주소가 `127.0.0.1` 고정 또는 NAT 방화벽 차단 | `OLLAMA_HOST=0.0.0.0` 설정 또는 WSL2 `mirrored` 네트워킹 적용 |

> **💡 핵심 포인트**
> `nvidia-smi`가 정상 출력된다고 해서 Ollama가 자동으로 GPU를 사용하는 것은 아닙니다. 반드시 추론 실행 중에 `ollama ps`를 입력해 `PROCESSOR` 열이 `100% GPU`로 표시되는지 교차 검증해야 합니다.

---

## 왜 WSL2에서 Ollama는 조용히 CPU로 폴백할까

WSL2는 전통적인 듀얼 부팅 리눅스나 PCIe 패스스루 가상머신과 GPU를 다루는 방식이 근본적으로 다릅니다.

이 구조적 차이를 모른 채 일반 우분투 서버용 설치 문서를 그대로 따라 하면 오히려 정상 동작하던 GPU 연결이 깨집니다.

### Windows WDDM GPU 반가상화(`/dev/dxg`) 구조

WSL2 커널은 물리적인 NVIDIA PCIe 장치에 직접 접근하지 않고, Windows 호스트의 WDDM(Windows Display Driver Model) 드라이버를 반가상화 인터페이스로 공유받습니다.

Windows에 WSL 지원 NVIDIA 드라이버가 설치되어 있으면 WSL2 부팅 시 `/dev/dxg` 장치 노드가 자동 생성되고, `/usr/lib/wsl/lib` 디렉터리에 호스트와 연동되는 `libcuda.so`와 `libnvidia-ml.so` 라이브러리가 읽기 전용으로 마운트됩니다.

따라서 WSL2 내부에서 CUDA 연산을 수행하는 모든 프로세스(Ollama, PyTorch, llama.cpp 등)는 반드시 호스트가 주입한 `/usr/lib/wsl/lib`의 스텁 드라이버를 거쳐 Windows 커널로 연산을 위임해야 합니다.

### 일반 리눅스 드라이버 설치가 환경을 망가뜨리는 이유

많은 개발자가 우분투 서버 습관대로 WSL2 터미널에서 `sudo apt install nvidia-driver-550`이나 드라이버가 포함된 메타 패키지(`sudo apt install cuda`)를 실행합니다.

이 순간 일반 리눅스용 `libcuda.so`와 커널 모듈 바이너리가 `/usr/lib/x86_64-linux-gnu` 경로에 깔리면서, 동적 링커가 `/usr/lib/wsl/lib` 대신 호환되지 않는 네이티브 리눅스 라이브러리를 먼저 로드하게 됩니다.

결과적으로 `Failed to initialize NVML: Driver/library version mismatch` 오류가 발생하거나, Ollama 내부의 GPU 탐색 로직이 CUDA 초기화를 포기하고 조용히 CPU 추론 백엔드로 폴백합니다.

### 메모리 대역폭 병목과 VRAM 오프로딩 메커니즘

LLM의 토큰 생성(Decode) 단계는 연산량보다 가중치 전체를 매 토큰마다 읽어 들이는 메모리 대역폭에 강하게 묶이는 메모리 바운드(Memory-bound) 작업입니다.

일반 PC의 시스템 RAM 대역폭은 외장 NVIDIA GPU의 GDDR/HBM VRAM 대역폭보다 몇 배에서 십수 배 이상 낮기 때문에, 단 하나의 레이어라도 CPU로 넘어가면 전체 토큰 생성 속도가 급격히 떨어집니다.

특히 Ollama는 컨텍스트 길이(`num_ctx`)를 크게 늘리거나 병렬 요청 슬롯(`OLLAMA_NUM_PARALLEL`)을 높게 잡을 경우 KV 캐시 점유량이 급증해, 가용 VRAM을 초과하는 순간 일부 또는 전체 레이어를 CPU로 내립니다.

---

## 실패하기 쉬운 1차 가설과 단계별 CUDA 복구 절차

WSL2에서 GPU 가속이 안 될 때 가장 흔하게 시도하지만 실패하는 1차 가설 두 가지가 있습니다.

- **실패 가설 1 — Ollama 재설치로 해결하려는 시도:** Ollama 바이너리는 자체 CUDA 러너 라이브러리를 포함해 배포되므로, 호스트 드라이버 경로가 오염되었거나 `systemd` 환경변수가 빠진 상태에서 설치 스크립트만 반복 실행해도 결과는 동일합니다.
- **실패 가설 2 — WSL2 안에서 `apt install cuda` 전체 설치:** 메타 패키지 `cuda`는 리눅스 디스플레이 드라이버를 의존성으로 함께 끌어와 `/usr/lib/wsl/lib` 연동을 깨뜨립니다. WSL2에서는 오직 드라이버가 제외된 `cuda-toolkit` 계열 패키지나 호스트 스텁만 사용해야 합니다.

이제 원인을 정확히 짚어 복구하는 3단계 실행 코드를 순서대로 적용합니다.

### 1단계: 현재 WSL2 GPU 패스스루 및 Ollama 로그 정밀 진단

먼저 아래 진단 스크립트를 WSL2 셸에서 실행해 어느 계층에서 연결이 끊겼는지 확인합니다.

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "=== 1. WSL GPU 장치 노드 확인 ==="
ls -la /dev/dxg || echo "[ERROR] /dev/dxg 없음: Windows NVIDIA 드라이버 및 wsl --update 필요"

echo "=== 2. 호스트 주입 CUDA 라이브러리 확인 ==="
ls -la /usr/lib/wsl/lib/libcuda* || echo "[ERROR] /usr/lib/wsl/lib/libcuda* 없음"

echo "=== 3. nvidia-smi 위치 및 동작 확인 ==="
which nvidia-smi || echo "[ERROR] nvidia-smi 미발견"
nvidia-smi --query-gpu=name,driver_version,memory.total,memory.free --format=csv || true

echo "=== 4. 동적 링커 캐시(ldconfig)에서 libcuda 경로 충돌 점검 ==="
ldconfig -p | grep -E "libcuda\.so|libnvidia-ml\.so" || echo "[WARN] ldconfig에 libcuda 미등록"

echo "=== 5. Ollama systemd 로그에서 GPU 탐색 결과 확인 ==="
if command -v journalctl >/dev/null 2>&1; then
  journalctl -u ollama --no-pager -n 120 | grep -iE "cuda|gpu|vram|offload|library|discover" || true
fi
```

출력 결과 4번 항목에서 `/usr/lib/x86_64-linux-gnu/libcuda.so` 같은 경로가 `/usr/lib/wsl/lib/libcuda.so`보다 먼저 잡히거나 함께 보인다면, WSL2 내부에 리눅스 드라이버가 섞여 들어간 상태입니다.

5번 로그에서 `total vram="0 B"` 또는 `inference compute ... library=cpu`가 찍혀 있다면 Ollama 데몬이 CUDA 초기화를 실패했거나 라이브러리 경로를 못 찾았다는 확실한 증거입니다.

### 2단계: 오염된 드라이버 정리 및 `systemd` 서비스 CUDA 최적화

WSL2 내부에 잘못 설치된 리눅스 드라이버가 있다면 먼저 제거한 뒤, 동적 링커 경로를 고정하고 `systemd` 드롭인(drop-in) 파일로 Ollama GPU 환경변수를 명시합니다.

```bash
# 1) WSL2 내부에 잘못 설치된 리눅스 NVIDIA 드라이버 패키지 제거 (해당 시)
sudo apt-get purge -y 'nvidia-driver-*' 'libnvidia-compute-*' 'cuda-drivers*' || true
sudo apt-get autoremove -y

# 2) WSL 호스트 주입 라이브러리를 최우선 동적 링커 경로로 등록
echo "/usr/lib/wsl/lib" | sudo tee /etc/ld.so.conf.d/00-wsl-nvidia.conf
sudo ldconfig

# 3) (필요 시) 드라이버 없이 CUDA 툴킷만 설치하는 경우의 예시
# 공식 NVIDIA WSL-Ubuntu 저장소 등록 후 반드시 'cuda' 대신 'cuda-toolkit'만 선택합니다.
# sudo apt-get install -y cuda-toolkit

# 4) Ollama systemd 드롭인 설정 생성
sudo mkdir -p /etc/systemd/system/ollama.service.d
sudo tee /etc/systemd/system/ollama.service.d/override.conf >/dev/null <<'EOF'
[Service]
Environment="LD_LIBRARY_PATH=/usr/lib/wsl/lib:/usr/local/cuda/lib64"
Environment="OLLAMA_HOST=0.0.0.0:11434"
Environment="OLLAMA_FLASH_ATTENTION=1"
Environment="OLLAMA_KV_CACHE_TYPE=q8_0"
Environment="OLLAMA_MAX_LOADED_MODELS=1"
Environment="OLLAMA_NUM_PARALLEL=1"
Environment="OLLAMA_KEEP_ALIVE=5m"
EOF

# 5) 데몬 리로드 및 재시작
sudo systemctl daemon-reload
sudo systemctl restart ollama
sudo systemctl status ollama --no-pager
```

> **💡 핵심 포인트**
> `OLLAMA_FLASH_ATTENTION=1`과 `OLLAMA_KV_CACHE_TYPE=q8_0` 조합은 긴 컨텍스트를 다룰 때 KV 캐시가 차지하는 VRAM 사용량을 눈에 띄게 줄여 줍니다. 특히 8GB~12GB VRAM 그래픽카드에서 모델이 부분 CPU 오프로딩으로 밀려나는 현상을 막는 데 매우 효과적입니다.

만약 위 설정 후에도 `/dev/dxg`나 `libcuda` 매핑이 꼬여 있다면, Windows PowerShell에서 `wsl --shutdown`을 실행해 WSL2 경량 VM을 완전히 종료한 뒤 다시 진입해야 호스트 마운트가 깨끗하게 재생성됩니다.

### 3단계: `.wslconfig` 메모리·네트워크 튜닝

WSL2 기본 설정에서는 리눅스 VM이 사용할 수 있는 호스트 RAM이 제한되어 있어, 큰 모델 파일을 디스크에서 메모리로 매핑(`mmap`)해 GPU로 올리는 로딩 단계에서 스왑 폭주나 OOM 킬러가 작동할 수 있습니다.

Windows 사용자 홈 디렉터리(`C:\Users\<사용자명>\.wslconfig`)에 아래 설정을 추가하고 `wsl --shutdown`으로 재시작합니다.

```ini
[wsl2]
# 호스트 전체 RAM의 50~70% 수준으로 환경에 맞게 조정하세요
memory=16GB
swap=8GB
# Windows 11 22H2 이상 최신 WSL에서 호스트-WSL localhost 공유를 단순화합니다
networkingMode=mirrored
autoMemoryReclaim=gradual
```

설정 적용 후 WSL2 터미널에서 실제 모델을 한 번 호출하고 곧바로 `ollama ps`를 실행해 `PROCESSOR`가 `100% GPU`로 고정되는지 확인합니다.

```bash
# 1) 추론 실행 및 토큰 생성 속도(eval rate) 출력
ollama run llama3.2:3b "WSL2에서 CUDA GPU 가속 원리를 3문장으로 설명해줘." --verbose

# 2) 다른 터미널(또는 실행 직후 keep_alive 유지 중)에서 GPU 오프로딩 비율 확인
ollama ps
```

---

## 실행 아키텍처 심층 비교와 솔직한 트레이드오프

Windows PC에서 WSL2 기반 개발 환경(Node.js, Python, Claude Code, MCP 서버 등)을 쓰면서 Ollama를 붙이는 방법은 크게 세 가지입니다.

무조건 WSL2 내부에 Ollama를 설치하는 것이 정답은 아니며, 워크플로 성격에 따라 아키텍처 선택이 달라집니다.

### 아키텍처 3종 비교표

| 비교 항목 | 방식 A: WSL2 네이티브 Ollama | 방식 B: Windows 네이티브 Ollama + WSL2 API 호출 | 방식 C: Docker Desktop + NVIDIA Container Toolkit |
| --- | --- | --- | --- |
| **GPU 드라이버 안정성** | 높음 (`/usr/lib/wsl/lib` 관리 필요) | **최상** (Windows WDDM 직접 사용) | 높음 (컨테이너 런타임 계층 추가) |
| **모델 파일 I/O 속도** | **최상** (WSL2 ext4 파일시스템 직접 읽기) | 최상 (NTFS 직접 읽기) | 양호 (Docker 볼륨 마운트 오버헤드 주의) |
| **WSL2 앱·MCP 연동 편의성** | **최상** (`localhost:11434` 즉시 접근) | 보통 (`OLLAMA_HOST` 및 방화벽 또는 `mirrored` 필요) | 양호 (포트 포워딩 `11434:11434`) |
| **멀티 서비스·재현성** | 보통 (`systemd` 개별 관리) | 낮음 (Windows GUI 트레이 앱 의존) | **최상** (`docker-compose.yml` 코드화) |
| **추천 대상** | 리눅스 CLI 자동화·백그라운드 스크립트 중심 | 빠른 설치와 안정적인 데스크톱 GUI 병행 | 팀 단위 배포·오픈웹UI·벡터DB 동시 오케스트레이션 |

### CPU 폴백(Before) vs CUDA 가속(After) 구조적 비교

실제 토큰 생성 속도는 보유한 GPU의 VRAM 대역폭, 모델 파라미터 수, 양자화 수준(Q4_K_M 등)에 따라 달라지므로 단일 숫자로 단정할 수 없습니다.

대신 추론 엔진 관점에서 CPU 폴백 상태와 정상 CUDA 가속 상태의 구조적 차이는 명확하게 구분됩니다.

| 관찰 지표 | CPU 폴백 상태 (Before) | CUDA 100% GPU 가속 (After) | 검증 방법 |
| --- | --- | --- | --- |
| **`ollama ps` PROCESSOR** | `100% CPU` 또는 CPU/GPU 혼합 | `100% GPU` | `ollama ps` |
| **주요 하드웨어 병목** | 시스템 DDR 메모리 대역폭 및 CPU 코어 점유 | GPU VRAM 대역폭 (CPU 점유율 대폭 하락) | `nvidia-smi` + `htop` 동시 관찰 |
| **프롬프트 평가 속도 (`prompt eval rate`)** | 긴 시스템 프롬프트·컨텍스트 입력 시 체감 대기 극심 | 병렬 행렬 연산으로 프리필(Prefill) 대기 대폭 단축 | `ollama run --verbose` |
| **토큰 생성 속도 (`eval rate`)** | 대화·자동화 파이프라인 타임아웃 위험 높음 | 동일 모델 기준 수 배 이상(흔히 5배 안팎 이상) 향상 기대 | `ollama run --verbose` |
| **시스템 반응성** | 추론 중 IDE·브라우저까지 동반 버벅임 | CPU 여유 확보로 개발 도구와 병행 작업 원활 | 실사용 중 작업 관리자 확인 |

### 솔직한 단점과 WSL2 내부 Ollama를 피해야 하는 경우

WSL2 내부에 Ollama를 직접 띄우는 방식이 언제나 최선은 아닙니다. 다음과 같은 조건에 해당한다면 WSL2 내부 설치보다 대안을 검토하는 편이 시간 낭비를 줄입니다.

- **AMD Radeon GPU 또는 Intel 내장 그래픽 사용자:** NVIDIA CUDA는 WSL2 패스스루 생태계가 성숙해 있지만, AMD ROCm이나 Intel GPU는 WSL2 환경에서 드라이버·커널 지원 범위가 제한적이거나 설정 난이도가 높습니다. 이 경우 Windows 네이티브 Ollama의 Vulkan/DirectML 또는 공식 지원 런타임을 우선 확인하는 것이 안전합니다.
- **VRAM 4GB 이하 저사양 GPU 환경:** 모델 가중치와 최소 KV 캐시조차 VRAM에 온전히 올라가지 않으면 결국 CPU 부분 오프로딩이 강제됩니다. WSL2 CUDA 설정을 완벽히 마쳐도 체감 속도 향상이 제한적이므로 초소형 양자화 모델(1B~3B급)로 범위를 좁히거나 클라우드 API를 병행해야 합니다.
- **절전 모드·최대 절전 모드(Sleep/Hibernate)를 자주 쓰는 노트북:** Windows가 절전 모드에서 복귀할 때 간헐적으로 WSL2의 `/dev/dxg` 핸들이 초기화되거나 GPU 컨텍스트가 유실되는 사례가 있습니다. 노트북을 수시로 덮었다 여는 환경이라면 Windows 네이티브 Ollama를 띄우고 WSL2에서 API로 호출하는 방식(방식 B)이 훨씬 덜 깨집니다.

---

## 자동화·MCP 파이프라인을 위한 추론 속도 검증 스크립트

로컬 LLM을 블로그 자동화 파이프라인이나 MCP(Model Context Protocol) 에이전트 백엔드로 연결할 때 가장 위험한 장애는 "서버는 200 OK를 주는데 내부적으로 CPU 폴백이 일어나 타임아웃이 연쇄 발생하는 상황"입니다.

Ollama는 공식 Python 및 JavaScript 라이브러리를 제공하므로(GeekNews, 2024년 1월 소개), 파이프라인 시작 전에 GPU 오프로딩 비율과 실제 `eval_rate`를 자동 검증하는 프리플라이트(Preflight) 게이트를 붙여 두면 운영 안정성이 크게 높아집니다.

```python
"""
WSL2 Ollama GPU 가속 상태 및 토큰 생성 속도(tokens/sec) 자동 검증 스크립트.
사전 설치: pip install ollama
"""

import os
import sys
import ollama

OLLAMA_HOST = os.getenv("OLLAMA_HOST", "http://127.0.0.1:11434")
TARGET_MODEL = os.getenv("OLLAMA_MODEL", "llama3.2:3b")
MIN_TOKENS_PER_SEC = float(os.getenv("MIN_TPS", "20.0"))

def check_ollama_gpu() -> None:
    client = ollama.Client(host=OLLAMA_HOST)

    print(f"[1/2] 추론 워밍업 및 속도 측정 중... (host={OLLAMA_HOST}, model={TARGET_MODEL})")
    response = client.generate(
        model=TARGET_MODEL,
        prompt="Respond with a concise one-paragraph technical summary of CUDA memory bandwidth.",
        options={"num_predict": 64, "temperature": 0.0},
    )

    eval_count = response.get("eval_count", 0)
    eval_duration_ns = response.get("eval_duration", 1)
    tokens_per_sec = eval_count / (eval_duration_ns / 1e9)

    print(f" -> 생성 토큰: {eval_count}, eval_rate: {tokens_per_sec:.2f} tokens/s")

    print("[2/2] /api/ps 기반 VRAM 오프로딩 비율 점검 중...")
    running = client.ps()
    models = running.get("models", [])
    matched = next((m for m in models if m.get("name", "").startswith(TARGET_MODEL)), None)

    if not matched:
        print("[ERROR] 실행 중인 모델 목록에서 대상을 찾지 못했습니다.", file=sys.stderr)
        sys.exit(1)

    size_total = matched.get("size", 0)
    size_vram = matched.get("size_vram", 0)
    vram_ratio = (size_vram / size_total * 100.0) if size_total > 0 else 0.0

    print(f" -> 총 메모리: {size_total / (1024**3):.2f} GB, VRAM 점유: {size_vram / (1024**3):.2f} GB ({vram_ratio:.1f}%)")

    if vram_ratio < 95.0:
        print("[FAIL] CPU 폴백 또는 부분 오프로딩 감지: GPU 가속 설정이나 모델 크기를 점검하세요.", file=sys.stderr)
        sys.exit(2)

    if tokens_per_sec < MIN_TOKENS_PER_SEC:
        print(f"[WARN] 기준 속도({MIN_TOKENS_PER_SEC} tok/s) 미달: 컨텍스트 크기·전력 제한을 확인하세요.", file=sys.stderr)
        sys.exit(3)

    print("[PASS] 100% 수준 GPU 오프로딩 및 추론 속도 기준 통과")

if __name__ == "__main__":
    check_ollama_gpu()
```

이 스크립트를 배치 작업이나 MCP 초기화 훅 앞단에 걸어 두면, Windows 드라이버 업데이트 직후 CUDA 매핑이 풀렸을 때 몇 시간씩 느린 CPU 추론을 방치하는 사고를 사전에 차단할 수 있습니다.

`MIN_TPS` 기준값은 처음 한 번 정상 GPU 상태에서 실측한 `eval_rate`의 70% 수준으로 설정해 두는 것이 현실적입니다.

---

## 환경별·상황별 실전 구성 가이드

개발자마다 하드웨어 사양과 주력 도구 체인이 다르기 때문에, 자신의 상황에 맞는 경로를 선택해 적용하는 편이 가장 빠릅니다.

### 시나리오 1: 가장 빠르게 안정화하고 싶은 일반 개발자·입문자

- **권장 구성:** Windows 네이티브 Ollama 설치(방식 B) + WSL2 `.wslconfig`의 `networkingMode=mirrored` 설정
- **실행 요령:** Windows에 공식 Ollama 설치 프로그램만 올리면 WDDM 드라이버 연동 문제를 거의 겪지 않습니다. WSL2 내부 스크립트에서는 `http://localhost:11434` 그대로 호출하면 되므로 리눅스 드라이버 충돌 위험을 원천적으로 피할 수 있습니다.

### 시나리오 2: 리눅스 CLI 자동화·MCP 서버·백그라운드 에이전트 운영자

- **권장 구성:** WSL2 네이티브 Ollama(방식 A) + `systemd` 드롭인 + 파이프라인 프리플라이트 스크립트
- **실행 요령:** WSL2에서 `/etc/wsl.conf`에 `systemd=true`를 활성화하고, 앞서 정리한 `00-wsl-nvidia.conf`와 `override.conf`를 적용합니다. 로컬 파일시스템(`ext4`)에 모델 가중치를 보관하므로 모델 콜드 스타트 로딩이 빠르고 리눅스 크론·자동화 스크립트와 통합 관리하기 유리합니다.

### 시나리오 3: 8GB~12GB 제한된 VRAM 환경에서 긴 컨텍스트를 다루는 사용자

- **권장 구성:** 7B~8B급 4비트 양자화 모델(`Q4_K_M`) + Flash Attention + KV 캐시 양자화(`q8_0` 또는 `q4_0`)
- **실행 요령:** 모델 가중치 자체는 VRAM에 들어가더라도 코드 리뷰나 문서 요약처럼 컨텍스트 길이(`num_ctx`)를 16K~32K로 늘리면 KV 캐시가 순식간에 수 GB를 점유합니다. 반드시 `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`, `OLLAMA_NUM_PARALLEL=1`, `OLLAMA_MAX_LOADED_MODELS=1` 네 가지를 묶어 설정해야 CPU 폴백을 방지할 수 있습니다.

### 시나리오 4: Docker Compose 기반 마이크로서비스·팀 표준 환경

- **권장 구성:** Docker Desktop(WSL2 백엔드) + NVIDIA Container Toolkit + GPU 리소스 예약 선언
- **실행 요령:** `docker-compose.yml`에 `deploy.resources.reservations.devices` 항목으로 `driver: nvidia`와 `capabilities: [gpu]`를 명시합니다. 호스트 볼륨을 Windows `/mnt/c/...` 경로에 마운트하면 파일 I/O가 급격히 느려지므로 반드시 Docker Named Volume이나 WSL2 네이티브 경로를 지정해야 합니다.

---

## 현장에서 가장 많이 겪는 실수와 안티패턴 4가지

설정을 마쳤는데도 속도가 오르지 않거나 간헐적으로 멈춘다면 아래 네 가지 안티패턴에 해당하지 않는지 점검해야 합니다.

### 1. WSL2 터미널에서 `apt install nvidia-driver-*` 실행

구글 검색에서 나오는 일반 우분투 서버용 CUDA 설치 가이드를 WSL2에 그대로 복사해 붙여 넣는 실수가 가장 빈번합니다.

WSL2에서는 Windows 호스트 드라이버가 GPU 제어를 전담하므로, 리눅스 커널 드라이버 패키지를 설치하는 즉시 호스트 스텁과 충돌이 발생합니다.

### 2. 모델 파일 경로를 `/mnt/c/`(Windows NTFS) 아래에 두는 실수

디스크 공간을 아끼려고 `OLLAMA_MODELS=/mnt/c/ollama/models`처럼 WSL2에서 Windows 마운트 경로를 지정하는 경우가 많습니다.

WSL2에서 9P 프로토콜을 거쳐 `/mnt/c/`에 접근하면 대용량 GGUF 파일 읽기 속도가 극도로 느려져, GPU 추론은 빨라져도 첫 모델 로딩에만 수십 초에서 수 분씩 걸리는 병목이 생깁니다.

### 3. `OLLAMA_NUM_PARALLEL`과 `num_ctx`를 무리하게 높여 숨은 부분 오프로딩 유발

"동시 요청을 빠르게 처리하겠다"며 `OLLAMA_NUM_PARALLEL=4`와 `num_ctx=32768`을 동시에 올리면 KV 캐시 할당량이 4배로 폭증합니다.

Ollama는 OOM 에러를 내고 죽는 대신 일부 레이어를 CPU로 조용히 밀어내므로, 평소보다 체감 속도가 3~5배 느려졌을 때는 반드시 `ollama ps`로 `100% GPU` 유지 여부를 다시 확인해야 합니다.

### 4. `systemd` 환경변수 대신 `.bashrc`에만 `export OLLAMA_*` 선언

사용자의 셸 초기화 파일(`~/.bashrc`, `~/.zshrc`)에 `export OLLAMA_FLASH_ATTENTION=1`을 적어 두면 `ollama serve`를 터미널에서 수동 실행할 때만 적용됩니다.

백그라운드 `systemd` 서비스로 동작하는 Ollama 데몬은 사용자 셸 프로필을 읽지 않으므로, 반드시 `/etc/systemd/system/ollama.service.d/override.conf`에 선언하고 `systemctl daemon-reload`를 거쳐야 합니다.

> **💡 핵심 포인트**
> 설정 변경 후 적용 여부를 확실히 검증하려면 `sudo tr '\0' '\n' < /proc/$(pgrep -x ollama)/environ | grep -E 'OLLAMA|CUDA|LD_LIBRARY'` 명령으로 실제 실행 중인 프로세스의 환경변수를 직접 눈으로 확인하는 습관이 가장 정확합니다.

---

## 자주 묻는 질문 (FAQ)

**Q1. `nvidia-smi`는 WSL2에서 정상 동작하는데 왜 `ollama ps`에는 `100% CPU`로 표시되나요?**

`nvidia-smi`는 실행 파일 자체가 `/usr/lib/wsl/lib` 경로의 라이브러리를 직접 찾지만, `systemd`로 실행된 Ollama 서비스는 `LD_LIBRARY_PATH`나 `ldconfig` 캐시에 `/usr/lib/wsl/lib`이 빠져 있어 `libcuda.so`를 로드하지 못하는 경우가 많습니다. `/etc/ld.so.conf.d/00-wsl-nvidia.conf` 등록과 `systemd` 드롭인 설정 후 `ollama` 서비스를 재시작하고 `journalctl -u ollama`에서 CUDA 초기화 로그를 확인하세요.

**Q2. Windows에 이미 Ollama를 설치했는데 WSL2에도 따로 설치해야 하나요?**

반드시 둘 다 설치할 필요는 없으며, 오히려 모델 파일을 이중으로 저장해 디스크와 VRAM을 낭비하는 원인이 됩니다. Windows 네이티브 Ollama 하나만 띄워 두고 WSL2에서는 `OLLAMA_HOST=http://localhost:11434`(WSL2 `mirrored` 네트워킹 사용 시)로 API 호출만 하는 구조가 관리 측면에서 훨씬 단순하고 안정적입니다.

**Q3. WSL2 내부에 NVIDIA CUDA Toolkit을 꼭 설치해야 Ollama가 GPU를 쓰나요?**

대부분의 최신 Ollama 리눅스 빌드는 필요한 CUDA 런타임 라이브러리를 자체 번들링해 배포하므로, Windows 호스트 최신 NVIDIA 드라이버와 `/usr/lib/wsl/lib/libcuda.so`만 정상 마운트되어 있으면 별도의 전체 CUDA Toolkit 없이도 GPU 가속이 작동합니다. 다만 `nvcc` 컴파일이나 PyTorch/커스텀 확장 빌드를 함께 사용하는 개발 환경이라면 드라이버를 제외한 `cuda-toolkit`만 별도로 설치하세요.

**Q4. 노트북에 내장 그래픽(Intel/AMD)과 외장 NVIDIA GPU가 함께 있을 때 내장 GPU를 잡는 문제를 어떻게 막나요?**

`ollama.service.d/override.conf`에 `Environment="CUDA_VISIBLE_DEVICES=0"`을 명시해 NVIDIA 외장 GPU 인덱스만 노출하도록 고정할 수 있습니다. 추가로 Windows 설정의 `시스템 → 디스플레이 → 그래픽` 메뉴에서 WSL 관련 실행 프로세스나 Ollama가 고성능 NVIDIA GPU를 사용하도록 지정해 두면 전원 절약 정책으로 인한 강제 전환을 줄일 수 있습니다.

**Q5. `ollama ps`에서 `30%/70% CPU/GPU`처럼 일부만 GPU에 올라가는데 어떻게 `100% GPU`로 만들 수 있나요?**

모델 가중치와 컨텍스트 KV 캐시 합계가 현재 가용 VRAM을 넘었다는 뜻입니다. 백그라운드에서 VRAM을 점유하는 브라우저 하드웨어 가속이나 게임/디자인 앱을 정리하고, `OLLAMA_FLASH_ATTENTION=1`과 `OLLAMA_KV_CACHE_TYPE=q8_0`을 켜거나 한 단계 작은 양자화 모델(또는 낮은 `num_ctx`)로 조정하면 `100% GPU`로 전환됩니다.

**Q6. WSL2에서 실행 중인 Ollama에 같은 공유기의 다른 PC나 스마트폰에서 접속할 수 있나요?**

가능하지만 두 가지 설정이 추가로 필요합니다. 먼저 Ollama 서비스에 `OLLAMA_HOST=0.0.0.0:11434`를 설정하고, Windows 방화벽 인바운드 규칙에서 TCP 11434 포트를 허용해야 합니다. 보안을 위해 공용 네트워크에서는 절대 전체 개방하지 말고 로컬 사설망 대역으로만 접근을 제한하거나 리버스 프록시 인증을 붙이세요.

---

## 저장해 두고 쓰는 WSL2 CUDA 점검 체크리스트

설정을 처음 잡거나 Windows 업데이트 이후 추론 속도가 갑자기 느려졌을 때 아래 7개 항목을 위에서부터 순서대로 점검하면 원인을 빠르게 좁힐 수 있습니다.

- [ ] Windows 호스트에 최신 NVIDIA Game Ready 또는 Studio 드라이버가 설치되어 있는가?
- [ ] PowerShell에서 `wsl --update`와 `wsl --version`으로 WSL2 커널이 최신 상태인지 확인했는가?
- [ ] WSL2 내부에 `nvidia-driver-*` 같은 리눅스 디스플레이 드라이버가 잘못 깔려 있지 않은가?
- [ ] `ls -l /dev/dxg`와 `ldconfig -p | grep libcuda`에서 `/usr/lib/wsl/lib`이 최우선으로 잡히는가?
- [ ] `systemd` 드롭인(`override.conf`)에 `LD_LIBRARY_PATH`, `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`이 반영되었는가?
- [ ] 모델 추론 직후 `ollama ps`의 `PROCESSOR` 열이 `100% GPU`로 표시되는가?
- [ ] `ollama run --verbose` 또는 Python 검증 스크립트로 측정한 `eval rate`가 기준 속도 이상으로 유지되는가?

로컬 LLM 인프라에서 가장 비싼 비용은 GPU 하드웨어 자체가 아니라, 가속이 꺼진 줄도 모르고 느린 파이프라인을 방치하며 허비하는 개발자의 대기 시간입니다.

한 번만 드라이버 경계와 `systemd` 환경변수를 깔끔하게 분리해 두고 헬스체크 스크립트를 자동화 루틴에 심어 두면, Windows 기반 개발 환경에서도 흔들리지 않는 안정적인 로컬 추론 엔진을 운영할 수 있습니다.

### 참고 자료 및 공식 문서
- [NVIDIA CUDA on WSL User Guide (공식 문서)](https://docs.nvidia.com/cuda/wsl-user-guide/index.html)
- [Ollama 공식 문서 및 GitHub 저장소](https://github.com/ollama/ollama)
- [Microsoft Learn — WSL2에서 NVIDIA CUDA GPU 가속 활성화 가이드](https://learn.microsoft.com/en-us/windows/ai/directml/gpu-cuda-in-wsl)
- [Ollama, Python & JavaScript 라이브러리 공개 — GeekNews (2024년 1월 26일)](https://news.google.com/rss/articles/CBMiS0FVX3lxTE9OcjFsYXR3bjR2WDZqcHNfaS1mcjQ3czBVMWdLQ0Z2RGs3cXVlTFA4bVFVNXJLZWwzYVVwSlFxT3Q3Q211NmppZzNObw?oc=5)

---

## 📚 함께 읽으면 좋은 추천 개발서

### ① **《AI 엔지니어링》** — 칩 후옌(Chip Huyen)

<img src="{{ '/assets/images/2026-12-27-ollama-wsl2-gpu-cuda-github-pages-2-item-1.jpg' | relative_url }}" alt="AI 엔지니어링 책 표지 이미지" loading="lazy" style="display:block;margin:16px auto;max-width:340px;width:100%;height:auto;border-radius:12px;" />

▲ **《AI 엔지니어링》** / 출처: yes24.com

로컬 LLM의 GPU 가속을 복구한 뒤에는 자연스럽게 "양자화 수준에 따른 품질 저하를 어떻게 측정할 것인가", "KV 캐시와 배치 크기가 지연시간(TTFT)과 처리량(Throughput)에 어떤 트레이드오프를 만드는가" 같은 서빙 아키텍처 고민으로 이어집니다.

**《AI 엔지니어링》**은 파운데이션 모델을 실제 프로덕션 애플리케이션으로 구축할 때 반드시 마주치는 추론 최적화, 메모리 병목, 평가 파이프라인, 모델 라우팅 전략을 실무 관점에서 체계적으로 정리한 필독서입니다.

단순한 프롬프트 팁을 넘어 Ollama 같은 로컬 추론 엔진과 클라우드 API를 조합해 안정적인 AI 시스템을 설계하려는 엔지니어라면 **《AI 엔지니어링》**의 추론 최적화와 평가 챕터를 곁에 두고 참고하기에 가장 적합합니다.

👉 <a href="https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=ghpages&pageKey=AI+%EC%97%94%EC%A7%80%EB%8B%88%EC%96%B4%EB%A7%81+%EC%B1%85" target="_blank" rel="sponsored nofollow noopener"><strong>《AI 엔지니어링》</strong> 쿠팡에서 책 정보 보기</a>

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
