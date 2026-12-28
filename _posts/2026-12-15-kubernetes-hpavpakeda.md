---
layout: post
title: "Kubernetes HPA·VPA·KEDA 오토스케일링 비교와 트래픽 급증 시 콜드스타트 튜닝"
date: 2026-12-15 07:30:00 +0900
description: "Kubernetes 오토스케일링 3대 도구 비교와 트래픽 급증 시 발생하는 콜드스타트 문제를 해결하기 위한 프로덕션 환경의 실전 튜닝 전략."
published: true
english_url: "https://giihans.blogspot.com/2026/12/kubernetes-hpa-vs-vpa-vs-keda.html"
---
> **📌 3줄 요약**
> 1. HPA는 CPU/메모리 기반의 반응형 스케일링을 담당하지만, 지표 수집 지연으로 인해 급격한 트래픽 스파이크 대응에는 한계가 명확합니다.
> 2. KEDA는 외부 이벤트(Kafka, Redis, Pub/Sub) 기반의 선제적 스케일링이 가능하며, VPA는 리소스 최적화를 통해 낭비를 줄입니다.
> 3. **트래픽 급증** 시 콜드스타트를 줄이려면 `Readiness Probe` 최적화와 `Pause Container` 전략, 그리고 `Predictive Scaling` 도입이 필수입니다.

쿠버네티스 환경에서 서비스를 운영하다 보면, 특정 시간대에 몰리는 트래픽 스파이크(Traffic Spike)를 마주하게 됩니다.
기본적인 HPA(Horizontal Pod Autoscaler) 설정만으로는 파드 생성 속도가 유입되는 트래픽 증가 속도를 따라가지 못해 `503 Service Unavailable` 에러가 빈번하게 발생합니다.

단순히 파드 개수만 늘린다고 해결되지 않는 이유는 노드 프로비저닝 시간과 애플리케이션 초기화(Cold Start) 시간 때문입니다.
오늘은 프로덕션 환경에서 실무자들이 가장 많이 겪는 오토스케일링의 함정과 이를 극복하기 위한 아키텍처 튜닝 전략을 정리합니다.

---

## 1. 쿠버네티스 오토스케일링 도구 핵심 매트릭스

오토스케일링은 대상과 트리거 방식에 따라 세 가지 주요 도구로 나뉩니다.
각 도구의 동작 원리를 이해해야 서비스 특성에 맞는 조합을 선택할 수 있습니다.

| 구분 | HPA (Horizontal) | VPA (Vertical) | KEDA (Event-driven) |
| --- | --- | --- | --- |
| **주요 대상** | 파드 개수 (Scale-out) | 파드 리소스 (Scale-up) | 외부 이벤트 소스 |
| **트리거** | CPU, Memory, Custom Metrics | CPU, Memory 사용량 패턴 | Kafka, Redis, RabbitMQ, Cron |
| **주요 장점** | 표준 구현, 설정 간편 | 리소스 낭비 제거 | 초당 요청 수(RPS) 대응 탁월 |
| **단점** | 지표 수집 지연(Metric Lag) | 파드 재시작 필요 (다운타임) | 추가 CRD 관리 필요 |

> **💡 핵심 포인트**
> HPA는 '반응형' 스케일링이며, KEDA는 '이벤트 기반' 스케일링입니다. 
> 트래픽이 예측 불가능하게 튄다면 지표 기반의 HPA보다는 이벤트 소스를 직접 바라보는 KEDA가 훨씬 유리합니다.

---

## 2. 왜 HPA만으로는 프로덕션 대응이 부족한가?

HPA는 `metrics-server`로부터 지표를 받아옵니다.
이 지표는 일반적으로 15~30초 간격으로 업데이트되며, 쿠버네티스 컨트롤 플레인이 이를 처리하고 스케줄러가 노드를 할당하는 과정에서 최소 1분 이상의 지연이 발생합니다.

트래픽이 1초 만에 10배로 뛰는 상황에서 1분은 서비스가 마비되기에 충분한 시간입니다.
또한, 파드가 새로 생성될 때 애플리케이션이 JVM이나 Node.js 런타임을 초기화하고 DB 커넥션을 맺는 '콜드스타트' 시간까지 포함하면 실제 서비스 가용성은 30% 이하로 떨어집니다.

이를 해결하기 위해선 다음 세 가지 전략이 필요합니다.

1. **지표 수집 주기 최적화:** `horizontal-pod-autoscaler-sync-period` 값을 낮춰 반응성을 높입니다.
2. **선제적 스케일링(KEDA):** 트래픽 유입 전단(Ingress, Message Queue)을 감시하여 미리 파드를 생성합니다.
3. **리소스 예약(Over-provisioning):** `Pause Pod`를 사용하여 노드에 항상 여유 공간을 확보합니다.

---

## 3. 실전 튜닝: KEDA를 활용한 이벤트 기반 스케일링

KEDA는 쿠버네티스 클러스터 내에서 이벤트 기반으로 오토스케일링을 수행합니다.
특히 Kafka의 `lag` 값을 기반으로 파드를 스케일링하면, 트래픽이 큐에 쌓이기 시작하는 순간 즉시 대응이 가능합니다.

다음은 KEDA를 사용하여 Kafka 토픽의 메시지 양에 따라 파드를 스케일링하는 설정 예제입니다.

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: kafka-scaler
spec:
  scaleTargetRef:
    name: order-processor
  minReplicaCount: 2
  maxReplicaCount: 20
  triggers:
  - type: kafka
    metadata:
      bootstrapServers: kafka-service:9092
      topic: order-topic
      consumerGroup: order-group
      lagThreshold: '50' # 50개 이상 쌓이면 스케일링 시작
```

위 설정을 적용하면 CPU 사용량이 오르기 전, 큐에 메시지가 쌓이는 시점에 스케일링이 트리거됩니다.
이는 HPA의 반응 속도 한계를 극복하는 가장 강력한 방법입니다.

---

## 4. 트래픽 급증 시 콜드스타트 줄이는 3단계 튜닝

애플리케이션이 배포된 후 `Ready` 상태가 되기까지의 시간을 줄이는 것이 핵심입니다.

**Step 1: Readiness Probe 최적화**
너무 보수적인 `initialDelaySeconds`는 파드가 준비되었음에도 불구하고 트래픽을 받지 못하게 만듭니다.
애플리케이션의 헬스 체크 엔드포인트를 경량화하여 1초 이내에 응답하도록 설계하세요.

**Step 2: Pause Pod 활용 (Over-provisioning)**
클러스터에 낮은 우선순위의 '가짜 파드(Pause Pod)'를 미리 띄워둡니다.
실제 서비스 파드가 스케줄링될 때, 가짜 파드가 제거되면서 즉시 리소스를 점유하게 되어 노드 프로비저닝 시간을 건너뛸 수 있습니다.

**Step 3: Graceful Shutdown 및 Connection Pooling**
스케일 인(Scale-in) 시 기존 커넥션을 강제로 끊지 않도록 `preStop` 훅을 사용하세요.
`sleep 30`과 같은 간단한 설정을 통해 로드밸런서가 파드를 타겟에서 제거할 시간을 벌어주어야 합니다.

```bash
# 파드 종료 전 트래픽 유입을 막기 위한 preStop 설정
lifecycle:
  preStop:
    exec:
      command: ["/bin/sh", "-c", "sleep 15"]
```

---

## 5. 도입 시 주의해야 할 안티패턴 4가지

많은 팀이 오토스케일링을 도입하면서 다음과 같은 실수를 범합니다.

1. **지나치게 짧은 스케일링 주기:** `stabilizationWindowSeconds`를 너무 짧게 잡으면 트래픽이 아주 잠깐 튀는 것만으로도 파드가 생성/삭제를 반복하는 'Flapping' 현상이 발생합니다.
2. **리소스 제한(Limit) 설정 누락:** 리밋이 없으면 특정 파드가 노드의 자원을 독점하여 다른 파드들이 `Eviction` 당하게 됩니다.
3. **HPA와 VPA 동시 사용:** 두 도구가 같은 지표를 바라보고 설정되면 리소스 경합(Conflict)이 발생하여 스케일링 로직이 꼬이게 됩니다. (하나만 선택하거나, VPA는 권장값 확인용으로만 사용)
4. **외부 의존성 무시:** 파드 개수는 늘렸지만, DB의 Connection Pool 한도를 늘리지 않으면 결국 DB 병목으로 인해 전체 서비스가 다운됩니다.

---

## 6. 자주 묻는 질문 (FAQ)

**Q1. HPA와 KEDA 중 무엇을 먼저 도입해야 하나요?**
A. 표준적인 CPU/Memory 기반 스케일링이 필요하면 HPA로 시작하십시오. 하지만 이벤트 큐나 외부 API 트래픽 기반의 정교한 대응이 필요하다면 처음부터 KEDA를 검토하는 것이 좋습니다.

**Q2. VPA는 언제 사용하나요?**
A. 애플리케이션의 적정 리소스(Request/Limit)를 찾기 어려울 때 사용합니다. 'Recommendation' 모드로 운영하며 실제 사용량을 분석하는 도구로 활용하는 것을 추천합니다.

**Q3. 파드가 너무 자주 생성/삭제됩니다.**
A. HPA의 `behavior` 설정을 통해 `scaleDown.stabilizationWindowSeconds` 값을 300초 이상으로 늘려보세요.

**Q4. 노드 프로비저닝 속도가 너무 느립니다.**
A. Cluster Autoscaler를 사용 중이라면 노드 그룹의 크기를 최소 단위로 유지하지 말고, 피크 시간에 맞춰 미리 노드를 확장하는 'Schedule-based' 스케일링을 혼용하십시오.

**Q5. 콜드스타트가 너무 심해요.**
A. 언어 특성상 어쩔 수 없다면, 파드의 최소 개수(minReplicaCount)를 높게 유지하는 것이 가장 경제적인 타협안입니다.

---

## 7. 실전 오토스케일링 체크리스트

- [ ] CPU/Memory Request가 실제 사용량의 80% 수준으로 적절히 설정되어 있는가?
- [ ] HPA의 `min/max` 설정이 서비스의 가용성과 비용 사이에서 최적화되었는가?
- [ ] 갑작스러운 트래픽 증가 시에도 DB 커넥션 풀이 충분히 확보되어 있는가?
- [ ] Readiness Probe가 애플리케이션의 상태를 정확하게 반영하는가?
- [ ] KEDA를 사용할 경우, 이벤트 소스의 Metric 서버가 안정적인가?

## 📚 함께 읽으면 좋은 추천 개발서
### ① **《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** — 알렉스 쉬

![가상 면접 사례로 배우는 대규모 시스템 설계 기초 책 표지 이미지]({{ '/assets/images/2026-12-15-kubernetes-hpavpakeda-github-pages-12-item-1.png' | relative_url }})

▲ **《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** / 출처: yes24.com

이 책은 단순히 스케일링 도구를 사용하는 법을 넘어, 대규모 트래픽 환경에서 데이터베이스, 캐시, 로드밸런서를 어떻게 구성해야 하는지에 대한 근본적인 아키텍처 원리를 다룹니다. 오토스케일링 튜닝을 고민하는 엔지니어라면 반드시 읽어야 할 필독서입니다.

---
**출처 및 참고 문서**
1. [Kubernetes Documentation: Horizontal Pod Autoscaler](https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/)
2. [KEDA Documentation: Scalers and Triggers](https://keda.sh/docs/latest/scalers/)
3. [Google Cloud: Optimizing Kubernetes Autoscaling for Production](https://cloud.google.com/blog/products/containers-kubernetes/kubernetes-autoscaling-101)

👉 [**《가상 면접 사례로 배우는 대규모 시스템 설계 기초》** 쿠팡에서 책 정보 보기](https://link.coupang.com/re/AFFSRP?lptag=AF7592903&subid=blogpublisher&pageKey=%EA%B0%80%EC%83%81+%EB%A9%B4%EC%A0%91+%EC%82%AC%EB%A1%80%EB%A1%9C+%EB%B0%B0%EC%9A%B0%EB%8A%94+%EB%8C%80%EA%B7%9C%EB%AA%A8+%EC%8B%9C%EC%8A%A4%ED%85%9C+%EC%84%A4%EA%B3%84+%EA%B8%B0%EC%B4%88+%EC%B1%85)

---

* 이 게시물은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.
