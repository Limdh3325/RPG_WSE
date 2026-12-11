## 1. 착수 연결 (작업 기록)

- **WORK ID**: `WORK-YYYYMMDD-NN`
- **요청 기록**: `inbox/WORK-YYYYMMDD-NN.md`
- **결과 기록**: `outbox/WORK-YYYYMMDD-NN.md`
- **관련 REQ / TASK / ADR / TEST**: (없으면 사유 명시)
- **대상 기능 / 게임 규칙 요약**: (이번 PR로 실제 게임 세계에 남는 규칙/동작 1줄 요약)

---

## 2. 리뷰 대조 (최초 조건 vs 구현)

| AC ID | 최초 조건 | 변경 파일·설계 연결 | PASS/FAIL/SKIP/NOT RUN | 증거 (테스트/실행 결과 요약) |
|---|---|---|---|---|
| AC-01 | | | | |

- **실제 세계 동작 확인** (게임 규칙·런타임 변경 시 해당 항목 체크 및 관측 결과 기재):
  - [ ] 헤드리스 시뮬레이션 (`simulation-runner` / 결정성 해시·이벤트 로그)
  - [ ] 실서버 + PostgreSQL 통합 (`game-server` / DB 영속·복구)
  - [ ] 웹 클라이언트 / E2E (`web-client` / 2-client E2E 등)
  - [ ] 해당 없음 (사유: )

---

## 3. 빠진 맥락·재작업·사람의 개입

- **빠졌던 맥락과 재작업 이유** (없으면 `없음` 명시):
  - 
- **사람이 판단·개입한 지점** (선택지·결정자·근거; 없으면 `필요 없었음`과 이유 명시):
  - 

---

## 4. 실행한 검사와 건너뛴 검사 (로컬 게이트)

- [ ] `node scripts/check-work-records.mjs --work WORK-YYYYMMDD-NN --require-done` (`PASS / FAIL / SKIP / NOT RUN`)
- [ ] `node scripts/sync-design-docs.mjs --check` (`PASS / FAIL / SKIP / NOT RUN`)
- [ ] `cargo fmt --all -- --check` (`PASS / FAIL / SKIP / NOT RUN`)
- [ ] `cargo clippy --workspace --all-targets -- -D warnings` (`PASS / FAIL / SKIP / NOT RUN`)
- [ ] `cargo test ...` (`PASS / FAIL / SKIP / NOT RUN`)
- [ ] DB / E2E / 런타임 검사 (`PASS / FAIL / SKIP / NOT RUN`)
- **건너뛴 검사(SKIP / NOT RUN) 사유 및 남은 위험**:
  - 

---

## 5. 머지 후 통합 마감 (Close-out)

- [ ] `outbox/WORK-YYYYMMDD-NN.md`의 `## 통합` 섹션에 PR 번호(`#N`), 머지 커밋 SHA, 반영 환경 기록
- [ ] [현재 작업 색인](../docs/work-index.md) 상태(`DONE`) 및 통합 상태 갱신
- [ ] `node scripts/check-work-records.mjs --work WORK-YYYYMMDD-NN --require-merged` 통과 확인
