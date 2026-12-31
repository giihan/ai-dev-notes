---
layout: post
title: "서버리스·오프라인 우선 D100 TRPG 앱 아키텍처: TRPG Table 설계 노트"
date: 2026-12-31 07:30:00 +0900
description: "React, Vite, Capacitor, Turborepo 모노레포로 로그인 없이 오프라인에서도 동작하는 D100 TRPG 캐릭터 시트 앱 TRPG Table의 설계 구조와 상태·백업 전략을 정리했습니다."
image: "/assets/images/2026-12-31-trpg-table-offline-first-d100-architecture.jpg"
tags: ["TRPG", "OfflineFirst", "Capacitor", "React", "TypeScript", "Monorepo", "IndieDev"]
published: true
---
> **📌 3줄 요약**
> 1. **TRPG Table**은 계정·API 서버를 완전히 걷어 내고 기기 로컬 저장소 중심으로 설계한 오프라인 우선 D100 TRPG 캐릭터 시트·3D 주사위 Android 앱입니다.
> 2. pnpm + Turborepo 모노레포(`apps/web`, `packages/shared`, 순수 규칙 계산 패키지)로 UI와 D100 판정 수학을 분리해 웹·PWA와 Capacitor Android 빌드를 한 코드베이스에서 유지합니다.
> 3. JSON 파일 내보내기·가져오기와 Google Drive 앱 전용 폴더 백업으로 서버 유지비 0원과 기기 변경 안정성을 동시에 확보했습니다.

오프라인 보드게임 카페나 지하 스터디룸에서 TRPG를 진행해 본 개발자라면 공통으로 겪는 문제가 있습니다. 셀룰러 신호가 끊기면 웹 시트가 열리지 않고, 주사위 한 번 굴릴 때마다 로그인 세션이 풀리면서 흐름이 깨집니다. **TRPG Table**을 설계할 때 가장 먼저 내린 결정은 "실시간 대화나 캠페인 동기화는 이미 디스코드와 카카오톡이 훨씬 잘하니, 캐릭터 시트와 판정 도구는 서버 없이 기기 안에서 완결되게 만들자"는 것이었습니다.

## 왜 서버리스·무로그인 구조를 선택했는가

소규모 인디 유틸리티 앱에서 상시 API 서버와 회원 체계를 운영하면 기능 가치보다 운영 부채가 더 빨리 커집니다. 데이터베이스 백업, 인증 토큰 만료, 개인정보처리방침 관리, 서버 장애 대응이 전부 플레이 본질과 무관한 비용이 됩니다.

| 설계 항목 | 전통적 서버·계정 기반 앱 | **TRPG Table** 오프라인 우선 구조 |
| --- | --- | --- |
| 첫 실행 진입 장벽 | 이메일 가입·소셜 로그인 필수 | 앱 실행 즉시 캐릭터 생성 시작 |
| 지하·비행기 모드 동작 | API 실패 또는 읽기 전용 캐시 | 시트 조회·수정·3D 주사위 100% 정상 동작 |
| 월간 인프라 고정비 | DB·인증·호스팅 유지비 발생 | 상시 백엔드 API 없음 (정적 웹·로컬 저장소) |
| 데이터 주권·백업 | 서비스 종료 시 데이터 유실 위험 | JSON 파일 내보내기·가져오기 + Drive 앱 전용 폴더 백업 |
| 유지보수 초점 | 서버 스케일링·세션 버그 대응 | 규칙 계산 정확도, 입력 UX, 다국어 품질 |

<img src="{{ '/assets/images/2026-12-31-trpg-table-offline-first-d100-architecture-trpg-sheet.jpg' | relative_url }}" alt="TRPG Table 캐릭터 시트 화면 구성" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

## 모노레포 계층 분리: UI와 규칙 엔진의 경계

전체 저장소는 Node 22+ 환경과 `pnpm` + Turborepo 워크스페이스로 구성했습니다. 핵심 원칙은 D100 판정 수학을 React 컴포넌트 밖의 순수 TypeScript 패키지로 격리하는 일입니다.

```text
trpg-platform/
├── apps/
│   └── web/            # React + Vite + PWA + Capacitor Android 래퍼
└── packages/
    ├── shared/         # 캐릭터·장비·백업 JSON 스키마 공통 타입
    └── coc-engine/     # 부수효과 없는 순수 D100 파생치·판정 계산 모듈
```

### 파생 능력치와 판정 성공 단계의 결정론적 계산

D100 룰에서는 기본 능력치를 굴린 직후 체력, 마력, 이성, 행운, 이동력, 피해 보너스가 일괄 산출됩니다. 이를 React `useEffect` 체인으로 흩어 놓으면 한 값을 바꿀 때 다른 값이 어긋나는 버그가 생기기 쉽습니다. 순수 함수로 성공 단계(`1/2`, `1/5`, 대실패)를 계산하면 단위 테스트로 모든 경계값을 바로 고정할 수 있습니다.

```ts
export type CheckTier = 'extreme' | 'hard' | 'regular' | 'fail' | 'fumble';

export function evaluateD100Check(roll: number, skill: number): CheckTier {
  const fumbleLine = skill < 50 ? 96 : 100;
  if (roll >= fumbleLine) return 'fumble';
  if (roll === 1 || roll <= Math.floor(skill / 5)) return 'extreme';
  if (roll <= Math.floor(skill / 2)) return 'hard';
  if (roll <= skill) return 'regular';
  return 'fail';
}

export function resolveTensDie(
  baseTens: number,
  extraTens: number[],
  mode: 'normal' | 'bonus' | 'penalty'
): number {
  const pool = [baseTens, ...extraTens];
  if (mode === 'bonus') return Math.min(...pool);
  if (mode === 'penalty') return Math.max(...pool);
  return baseTens;
}
```

실제 앱에서는 여기에 행운 포인트 차감, 강행 판정 플래그, 이성 판정 상실량 적용, 무기 피해 굴림, 그리고 화면에서 굴러가는 3D 주사위 연출까지 같은 계산 결과를 소비하도록 묶었습니다. UI 계층은 계산을 다시 하지 않고 결과 상태만 그립니다.

<img src="{{ '/assets/images/2026-12-31-trpg-table-offline-first-d100-architecture-trpg-dice.jpg' | relative_url }}" alt="TRPG Table 3D 주사위 판정 화면" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

## 로컬 저장소 설계와 안전한 백업 파이프라인

서버를 없애면 개발자가 가장 신경 써야 하는 지점은 기기 변경·앱 초기화 상황입니다. **TRPG Table**은 데이터 보존을 두 겹으로 처리합니다.

1. **표준 JSON 파일 내보내기·가져오기**: 캐릭터 데이터 전체를 버전 필드가 포함된 단일 JSON 파일로 내려받고, 다른 안드로이드 기기나 웹 환경에서 그대로 복원할 수 있습니다.
2. **Google Drive 앱 전용 폴더 백업**: 사용자의 일반 드라이브 파일을 건드리지 않고 격리된 앱 전용 영역(`appDataFolder`)을 이용해 수동 클라우드 백업·복구를 지원합니다.

스키마가 바뀌더라도 구버전 JSON을 읽을 때 누락 필드에 기본값을 채우는 정규화 계층을 두면 오래 만든 캐릭터가 깨지지 않습니다.

<img src="{{ '/assets/images/2026-12-31-trpg-table-offline-first-d100-architecture-trpg-backup.jpg' | relative_url }}" alt="TRPG Table 백업 및 데이터 관리 화면" loading="lazy" style="display:block;margin:16px auto;max-width:720px;width:100%;height:auto;border-radius:12px;" />

## 8개 언어 지원과 수익 모델 설계 원칙

글로벌 D100 커뮤니티를 고려해 한국어, 영어, 일본어, 중국어(간체·번체), 스페인어, 독일어, 프랑스어 등 총 8개 언어를 지원합니다. 기능명·직업명·판정 라벨처럼 규칙 문맥이 중요한 문자열은 하드코딩 대신 리소스 키로 관리하고, 56종의 직업·성별 맞춤 인물 그림과 캐릭터 스토리도 같은 식별자 체계로 연결했습니다.

수익 모델은 유지비 구조에 맞춰 단순하게 잡았습니다.

- 기본 캐릭터 슬롯 **3명 무료** 제공 (가입·결제 없이 즉시 생성)
- 보상형 광고 시청 시 **1명씩 최대 20명**까지 슬롯 확장
- 광고 제거는 **1회 구매**로 영구 적용 (**구독 없음**)

## 도입·빌드 검증 체크리스트

- [ ] 오프라인(비행기 모드)에서 캐릭터 생성 → 기능 배분 → 1D100 판정까지 네트워크 요청 0회인지 확인
- [ ] `pnpm -r typecheck`, `pnpm lint`, 엔진 단위 테스트로 `1/2`, `1/5`, 대실패 경계값 회귀 검증
- [ ] JSON 내보내기 직후 앱 데이터 초기화 → 파일 가져오기 복원 시 이성·부상·체크된 성장 기능 보존 확인
- [ ] Capacitor Android 릴리스 빌드 전 광고 제거 1회 구매 복원 및 다국어 레이아웃 줄바꿈 점검

## 자주 묻는 질문 (FAQ)

### Q1. 왜 실시간 온라인 세션이나 앱 내 채팅을 넣지 않았나요?
이미 음성·텍스트 세션은 디스코드나 카카오톡 같은 전문 도구가 압도적으로 안정적입니다. 중복 기능을 얹으면 서버 비용과 지연 시간이 커지고 오히려 주사위·시트 반응 속도가 느려집니다. **TRPG Table**은 플레이 도중 숫자를 가장 빨리 확인하고 굴리는 역할에 집중합니다.

### Q2. 앱을 삭제하거나 기기를 바꾸면 캐릭터는 어떻게 옮기나요?
기기에만 저장되는 구조이므로 기기 변경 전 JSON 백업 파일을 내보내거나 Google Drive 앱 전용 폴더 백업을 실행해 두어야 합니다. 새 기기에서 같은 파일을 가져오면 캐릭터 능력치와 메모, 성장 체크 기록이 그대로 복구됩니다.

### Q3. 규칙서를 따로 사지 않고 이 앱만 있으면 바로 플레이할 수 있나요?
아니요. **TRPG Table**은 플레이 중 계산과 기록을 돕는 비공식 보조 도구이며 공식 규칙서를 대신하지 않습니다. 판정과 시나리오 진행 기준은 반드시 정식 규칙서를 따라야 합니다.

### Q4. 어디에서 내려받을 수 있나요?
Android 버전은 Google Play 스토어에서 무료로 내려받을 수 있습니다.
- [Google Play에서 TRPG Table - 캐릭터 시트 보기](https://play.google.com/store/apps/details?id=com.giihan.trpgtable)

## 참고 문서
- [Capacitor 공식 문서 (크로스 플랫폼 네이티브 런타임)](https://capacitorjs.com/docs)
- [Turborepo 공식 문서 (TypeScript 모노레포 빌드 시스템)](https://turbo.build/repo/docs)
- [TRPG Table - 캐릭터 시트 (Google Play)](https://play.google.com/store/apps/details?id=com.giihan.trpgtable)

---

※ 팬이 만든 비공식 도구이며, 특정 게임 출판사와 관련이 없습니다. 규칙서를 대신하지 않습니다.
