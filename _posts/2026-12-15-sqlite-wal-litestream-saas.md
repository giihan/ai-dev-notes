---
layout: post
title: "SQLite WAL 모드와 Litestream으로 소규모 SaaS를 단일 서버에서 무중단 운영하는 실전 가이드"
date: 2026-12-15 07:30:00 +0900
description: "고가의 클라우드 DB 없이 SQLite와 Litestream을 조합해 비용 효율적인 무중단 백업 및 복구 아키텍처를 구축하는 방법"
published: true
english_url: "https://giihans.blogspot.com/2026/12/sqlite-wal-mode-litestream-zero.html"
---
> **📌 3줄 요약**
> 1. 대규모 트래픽이 없는 소규모 SaaS에서 PostgreSQL의 운영 비용은 과도하며, SQLite는 적절한 설정 시 매우 강력한 대안이 됩니다.
> 2. SQLite의 WAL(Write-Ahead Logging) 모드를 활성화하고 Litestream을 결합하면 S3로의 실시간 스트리밍 백업을 통해 데이터 유실 없는 무중단 운영이 가능합니다.
> 3. 단순 파일 복사가 아닌 트랜잭션 로그 기반의 복구를 통해 장애 시 RPO(목표 복구 시점)를 초 단위로 유지할 수 있습니다.

많은 개발자가 초기 프로덕트 단계에서 PostgreSQL이나 MySQL을 선택하며 인프라 비용과 관리 오버헤드를 떠안습니다.
하지만 수천 명 수준의 사용자나 내부 도구, 혹은 소규모 SaaS라면 복잡한 클러스터링 대신 SQLite를 활용하는 것이 기술적·비용적으로 훨씬 유리합니다.

문제는 SQLite가 단일 파일 기반이라는 점 때문에 발생하는 '안정성'에 대한 우려입니다.
서버가 죽거나 디스크가 손상되면 데이터는 영구적으로 소실됩니다.

이를 해결하기 위해 우리는 SQLite의 WAL 모드를 켜고, Litestream을 통해 실시간으로 변경 사항을 클라우드 스토리지(S3, GCS)에 스트리밍하는 아키텍처를 구축해야 합니다.

## SQLite WAL 모드와 기본 스토리지 아키텍처

SQLite의 기본 모드인 저널 모드는 쓰기 작업 시 데이터베이스 파일을 잠그고 전체를 복사하여 성능 저하를 유발합니다.
반면, WAL(Write-Ahead Logging) 모드는 쓰기 작업을 별도의 `-wal` 파일에 기록하여 읽기와 쓰기가 서로 방해받지 않도록 설계되었습니다.

| 구분 | 저널 모드 (Delete/Truncate) | WAL 모드 |
| --- | --- | --- |
| 읽기/쓰기 동시성 | 불가 (독점 잠금) | 가능 (동시 수행) |
| 성능 | 낮음 (I/O 부하 큼) | 높음 (순차 쓰기) |
| 장애 복구 | 전원 차단 시 불안정 | 체크포인트 기반 안정적 |

> **💡 핵심 포인트**
> WAL 모드는 SQLite를 현대적인 트랜잭션 DB로 변모시키는 핵심입니다.
> `PRAGMA journal_mode=WAL;` 명령 하나만으로 읽기 성능은 비약적으로 향상되며, 동시성 문제의 90%가 해소됩니다.

---

## Litestream을 활용한 실시간 스트리밍 아키텍처

Litestream은 SQLite 데이터베이스의 변경 사항을 실시간으로 읽어 S3 등 원격 저장소에 비동기적으로 전송하는 사이드카 프로세스입니다.
데이터베이스 파일 자체를 주기적으로 복사하는 방식이 아니라, WAL 파일의 트랜잭션 로그를 스트리밍하므로 RPO가 거의 0에 가깝습니다.

### 아키텍처 구성 요소
1. **Application:** SQLite 파일에 트랜잭션을 기록합니다.
2. **Litestream Process:** `.db` 파일과 `-wal` 파일을 감시하며 변경분을 S3로 푸시합니다.
3. **Cloud Storage (S3/GCS):** 복구 시점 정보를 포함한 로그 파일들이 저장됩니다.

```yaml
# litestream.yml 설정 예시
dbs:
  - path: /var/lib/data/prod.db
    replicas:
      - type: s3
        bucket: my-saas-backups
        path: db/prod.db
```

위 설정을 마치고 `litestream replicate` 명령을 실행하면, 데이터베이스에 가해지는 모든 수정 사항이 즉시 S3로 안전하게 전송됩니다.

---

## 심층 비교: 왜 SQLite + Litestream인가?

많은 이들이 "왜 관리형 DB(RDS 등)를 쓰지 않는가?"라고 묻습니다.
아래는 소규모 SaaS 환경에서의 솔직한 트레이드오프입니다.

| 지표 | 관리형 RDS (PostgreSQL) | SQLite + Litestream |
| --- | --- | --- |
| 월 운영 비용 | 최소 \$30 ~ \$100+ | 거의 무료 (S3 스토리지 비용만 발생) |
| 운영 복잡도 | 높음 (패치, 버전 업그레이드) | 낮음 (파일 관리) |
| 연결 오버헤드 | 높음 (커넥션 풀 필요) | 없음 (로컬 파일 접근) |
| 단점 | 가용성 높음 | 서버가 단일 노드일 경우 단일 장애점(SPOF) 존재 |

> **💡 핵심 포인트**
> SQLite + Litestream 조합은 '비용 절감'과 '운영 단순화'라는 두 마리 토끼를 잡지만, 수만 명의 동시 접속자가 발생하는 환경에서는 한계가 분명합니다.
> 자신의 서비스가 단일 서버의 CPU/RAM 한계 내에 있는지 먼저 검증해야 합니다.

---

## 상황별 실전 가이드

### 1. 초기 런칭 단계 (MVP)
단일 서버에서 모든 서비스를 운영 중이라면 SQLite만으로 충분합니다.
이때 반드시 초기부터 Litestream을 설정하여 데이터 유실을 방지하세요.

### 2. 소규모 트래픽 발생 단계
읽기 작업이 많아진다면 `read-only` 복제본을 고려해야 합니다.
Litestream을 사용하면 S3의 로그를 다른 서버에서 읽어와 읽기 전용 복제본을 동기화하는 것도 가능합니다.

### 3. 장애 발생 시 복구 절차
`litestream restore` 명령을 사용하면 특정 시점 혹은 최신 상태로 DB를 즉시 복구할 수 있습니다.

```bash
# 최신 상태로 DB 복구
litestream restore -o /var/lib/data/prod.db s3://my-saas-backups/db/prod.db

# 특정 시점으로 복구 (Point-in-time recovery)
litestream restore -o /var/lib/data/prod.db -if-exists -timestamp '2026-12-14T15:00:00Z' s3://my-saas-backups/db/prod.db
```

---

## 흔한 실수와 안티패턴

1. **WAL 모드 미활성화:** WAL을 켜지 않으면 Litestream이 실시간 로그를 캡처할 수 없어 데이터 유실 위험이 큽니다.
2. **파일 시스템 제한:** 네트워크 파일 시스템(NFS, EFS)에 SQLite 파일을 두지 마세요. 파일 잠금 메커니즘이 달라 데이터가 100% 손상됩니다.
3. **백업 모니터링 부재:** 백업이 성공하고 있는지 알림 설정을 하지 않는 경우입니다. `litestream`의 메트릭을 Prometheus로 보내 상태를 체크하세요.
4. **쓰기 부하 과다:** 모든 쓰기를 단일 SQLite 파일에 집중하면 트랜잭션 경합이 발생합니다. 애플리케이션 레벨에서 쓰기 큐를 분리하는 전략이 필요할 수 있습니다.

---

## FAQ

**Q1. SQLite는 동시성 처리가 약하지 않나요?**
A1. WAL 모드와 적절한 `busy_timeout` 설정을 사용하면 소규모 SaaS에서는 충분한 동시성을 확보할 수 있습니다.

**Q2. Litestream은 유료인가요?**
A2. Litestream은 오픈 소스이며 상업적 이용이 가능합니다. 다만 배포 버전인 'Litestream Cloud' 등 관리형 서비스를 사용할 경우 비용이 발생할 수 있습니다.

**Q3. 데이터가 수십 GB가 넘어가도 괜찮을까요?**
A3. SQLite는 수 TB까지 지원하지만, 복구 시간(RTO)을 고려해야 합니다. 수십 GB라면 복구에 시간이 걸릴 수 있으므로 주기적인 스냅샷 최적화가 필수입니다.

**Q4. 여러 서버에서 동시에 데이터베이스를 수정할 수 있나요?**
A4. 불가능합니다. SQLite는 파일 기반이므로 단일 프로세스/서버에서만 쓰기가 가능합니다. 분산 환경이라면 PostgreSQL로 이전해야 합니다.

**Q5. 어떤 클라우드 스토리지를 권장하나요?**
A5. AWS S3, Google Cloud Storage, Azure Blob Storage 등 S3 호환 API를 지원하는 모든 객체 스토리지를 권장합니다.

---

## 실전 체크리스트

- [ ] 데이터베이스 파일 경로에 WAL 모드 설정(`PRAGMA journal_mode=WAL`) 완료
- [ ] 서버에 Litestream 바이너리 설치 및 시스템 데몬으로 등록
- [ ] S3 버킷 생성 및 IAM 권한(Read/Write) 확인
- [ ] `litestream.yml` 설정 파일 작성 및 복구 테스트 완료
- [ ] 장애 시 복구 프로시저(Restore) 문서화 완료

## 📚 함께 읽으면 좋은 추천 개발서
### ① **《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** — 알렉스 쉬

![가상 면접 사례로 배우는 대규모 시스템 설계 기초 책 표지 이미지]({{ '/assets/images/2026-12-15-sqlite-wal-litestream-saas-github-pages-7-item-1.png' | relative_url }})

▲ **《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** / 출처: yes24.com
---
**출처 및 참고 문서**
1. [SQLite Official: WAL Mode](https://www.sqlite.org/wal.html)
2. [Litestream Documentation](https://litestream.io/docs/)
3. SQLite Performance & Architecture — SQLite.org

👉 [**《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** 쿠팡에서 책 정보 보기](https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=blogpublisher&pageKey=%EA%B0%80%EC%83%81+%EB%A9%B4%EC%A0%91+%EC%82%AC%EB%A1%80%EB%A1%9C+%EB%B0%B0%EC%9A%B0%EB%8A%94+%EB%8C%80%EA%B7%9C%EB%AA%A8+%EC%8B%9C%EC%8A%A4%ED%85%9C+%EC%84%A4%EA%B3%84+%EA%B8%B0%EC%B4%88+%EC%B1%85)

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
