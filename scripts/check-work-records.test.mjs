import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateWorkspace } from './check-work-records.mjs';

function makeFixtureRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wse-work-check-'));
}

function writeFile(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function validInbox(workId = 'WORK-20261211-01') {
  return `# ${workId} — 테스트 작업

- 요청일/기록일 (Asia/Seoul): 2026-12-11
- 사용자 요청과 출처: 테스트 요청
- 목적 / 범위 / 비범위 / 제약:
  - 목적: 테스트
- 기준 브랜치·커밋 / 기존 작업 트리 변경: main / abc1234, clean
- 전달 맥락·관련 파일 / REQ·TASK·ADR·TEST (없으면 이유): docs/22-agent-work-measurement.md (게임 REQ 해당 없음)
- 유지할 설계 의도: 결정론 유지
- 위임: 없음

## 최초 인수 조건

| ID | 완료 조건 | 검증 방법·필요 환경 |
|---|---|---|
| AC-01 | 첫 번째 조건 | \`node --test\` |
| AC-02 | 두 번째 조건 | \`cargo test\` |

## 변경·인계 기록

| 시점 | 변경/추가/제외 및 이유 | 결정 주체·근거 | 영향·다음 작업에 전달할 맥락 |
|---|---|---|---|

## 연결

- 결과 기록: [${workId}](../outbox/${workId}.md)
- 색인: [현재 작업](../docs/work-index.md)
`;
}

function validOutbox(workId = 'WORK-20261211-01', overrides = {}) {
  const ac2Result = overrides.ac2Result ?? 'PASS';
  const includeAc2 = overrides.includeAc2 ?? true;
  const integrationCommit = overrides.integrationCommit ?? 'abc1234 / PR #42';
  const integrationTarget = overrides.integrationTarget ?? 'main 병합 완료';
  const failSectionBody = overrides.failSectionBody ?? '관찰 기간 내 없음.';
  const judgeSectionBody = overrides.judgeSectionBody ?? '필요 없었음 (기존 범위 내 수행).';

  const ac2Row = includeAc2
    ? `| AC-02 | \`src/lib.rs\` | \`cargo test\` / local | ${ac2Result} | 10 passed |`
    : '';

  return `# ${workId} — 작업 결과

- 요청 기록: [${workId}](../inbox/${workId}.md)
- 상태 / 관찰 종료일 (Asia/Seoul): DONE / 2026-12-11
- 변경 파일·요약: \`src/lib.rs\` 수정
- 관련 REQ·TASK·ADR·TEST (없으면 이유): 해당 없음

## 인수 조건별 검증

| AC ID | 변경 파일·설계 연결 | 명령·환경·대상 버전 | PASS/FAIL/SKIP/NOT RUN | 결과 요약·증거 |
|---|---|---|---|---|
| AC-01 | \`scripts/check.mjs\` | \`node --test\` / Node v24 | PASS | 5 passed |
${ac2Row}

- 최초 조건 수 / 추가·제외 조건과 요청 기록의 변경 근거: 최초 2건, 변경 없음
- PASS 조건 수 / 현재 적용 조건 수: 2 / 2
- 미검증 항목·사유·남은 위험: 없음

## 실패한 접근과 수정

${failSectionBody}

## 사람의 판단

${judgeSectionBody}

## 통합

- 커밋 / PR (없으면 미커밋 / 없음): ${integrationCommit}
- 통합 대상·상태·검증 증거 (로컬 변경이면 미통합): ${integrationTarget}
- 배포 여부 / 롤백 제약: 배포 없음

## 후속 발견 결함

2026-12-11 관찰 종료 시점까지 발견된 결함 없음.

## 측정 요약

- 착수 전 인수 조건 기록 여부 / 맥락 누락 재작업 건수: 예 / 0건
- 근거 없는 조건 변경 / 통합 실패 건수: 0건 / 0건
- 수정한 실패 접근 수 / 재검증 수 / 동일 원인 재발 수: 0건 / N/A / 0건
- 후속 발견 결함 수·관찰 종료일: 0건 / 2026-12-11
`;
}

function setupBasicWorkspace(root, indexRows, files = {}) {
  writeFile(root, 'AGENTS.md', '# Rules\n');
  writeFile(root, 'AGENTS.en.md', '# Rules\n');
  writeFile(root, 'inbox/TEMPLATE.md', '# TEMPLATE\n');
  writeFile(root, 'outbox/TEMPLATE.md', '# TEMPLATE\n');
  const tableHeader = [
    '# 현재 작업 색인',
    '',
    '| WORK ID | 작업 | 요청 | 결과 | 상태 | 통합 상태 | 미해결 후속 결함 |',
    '|---|---|---|---|---|---|---|',
    ...indexRows,
    '',
  ].join('\n');
  writeFile(root, 'docs/work-index.md', tableHeader);
  for (const [rel, content] of Object.entries(files)) {
    writeFile(root, rel, content);
  }
}

test('1. valid complete work record (20261211) passes with 0 errors and 0 warnings', () => {
  const root = makeFixtureRoot();
  try {
    setupBasicWorkspace(
      root,
      ['| WORK-20261211-01 | 테스트 | [요청](../inbox/WORK-20261211-01.md) | [결과](../outbox/WORK-20261211-01.md) | DONE | main 병합 (#42) | 현재 발견 없음 |'],
      {
        'inbox/WORK-20261211-01.md': validInbox('WORK-20261211-01'),
        'outbox/WORK-20261211-01.md': validOutbox('WORK-20261211-01'),
      },
    );
    const res = validateWorkspace(root);
    assert.equal(res.errors.length, 0, res.errors.join('\n'));
    assert.equal(res.warnings.length, 0, res.warnings.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('2. missing required inbox metadata or empty AC cell fails', () => {
  const root = makeFixtureRoot();
  try {
    const brokenInbox = validInbox('WORK-20261211-01')
      .replace('- 위임: 없음', '- 위임:')
      .replace('| AC-02 | 두 번째 조건 | `cargo test` |', '| AC-02 | 두 번째 조건 |  |');
    setupBasicWorkspace(
      root,
      ['| WORK-20261211-01 | 테스트 | [요청](../inbox/WORK-20261211-01.md) | 미작성 | IN PROGRESS | 미커밋·미통합 | 현재 발견 없음 |'],
      { 'inbox/WORK-20261211-01.md': brokenInbox },
    );
    const res = validateWorkspace(root);
    assert.ok(res.errors.some(e => e.includes('- 위임:')));
    assert.ok(res.errors.some(e => e.includes('AC-02')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('3. silently dropped AC (present in inbox, missing in outbox) fails', () => {
  const root = makeFixtureRoot();
  try {
    setupBasicWorkspace(
      root,
      ['| WORK-20261211-01 | 테스트 | [요청](../inbox/WORK-20261211-01.md) | [결과](../outbox/WORK-20261211-01.md) | DONE | main (#42) | 현재 발견 없음 |'],
      {
        'inbox/WORK-20261211-01.md': validInbox('WORK-20261211-01'),
        'outbox/WORK-20261211-01.md': validOutbox('WORK-20261211-01', { includeAc2: false }),
      },
    );
    const res = validateWorkspace(root);
    assert.ok(res.errors.some(e => e.includes('AC-02') && e.includes('missing')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('4. invalid verification status (통과 instead of PASS) fails', () => {
  const root = makeFixtureRoot();
  try {
    setupBasicWorkspace(
      root,
      ['| WORK-20261211-01 | 테스트 | [요청](../inbox/WORK-20261211-01.md) | [결과](../outbox/WORK-20261211-01.md) | DONE | main (#42) | 현재 발견 없음 |'],
      {
        'inbox/WORK-20261211-01.md': validInbox('WORK-20261211-01'),
        'outbox/WORK-20261211-01.md': validOutbox('WORK-20261211-01', { ac2Result: '통과' }),
      },
    );
    const res = validateWorkspace(root);
    assert.ok(res.errors.some(e => e.includes('invalid result "통과"')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5. DONE record with FAIL AC or missing outbox fails', () => {
  const root = makeFixtureRoot();
  try {
    setupBasicWorkspace(
      root,
      ['| WORK-20261211-01 | 테스트 | [요청](../inbox/WORK-20261211-01.md) | [결과](../outbox/WORK-20261211-01.md) | DONE | main (#42) | 현재 발견 없음 |'],
      {
        'inbox/WORK-20261211-01.md': validInbox('WORK-20261211-01'),
        'outbox/WORK-20261211-01.md': validOutbox('WORK-20261211-01', { ac2Result: 'FAIL' }),
      },
    );
    const resFail = validateWorkspace(root);
    assert.ok(resFail.errors.some(e => e.includes('cannot have FAIL result')));

    fs.rmSync(path.join(root, 'outbox/WORK-20261211-01.md'));
    const resMissing = validateWorkspace(root);
    assert.ok(resMissing.errors.some(e => e.includes('outbox/WORK-20261211-01.md is missing')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('6. template boilerplate left unfilled in failure/judgment sections fails', () => {
  const root = makeFixtureRoot();
  try {
    setupBasicWorkspace(
      root,
      ['| WORK-20261211-01 | 테스트 | [요청](../inbox/WORK-20261211-01.md) | [결과](../outbox/WORK-20261211-01.md) | DONE | main (#42) | 현재 발견 없음 |'],
      {
        'inbox/WORK-20261211-01.md': validInbox('WORK-20261211-01'),
        'outbox/WORK-20261211-01.md': validOutbox('WORK-20261211-01', {
          failSectionBody: '없으면 관찰 기간 내 없음으로 기록한다.\n\n| 시점 | 접근·관찰된 실패 | 원인·수정 | 재검증 결과·증거 |\n|---|---|---|---|',
          judgeSectionBody: '없으면 필요 없었음과 이유를 기록한다.\n\n| 시점 | 판단이 필요한 이유·선택지·영향 | 결정자·결정·근거 | 반영 결과 |\n|---|---|---|---|',
        }),
      },
    );
    const res = validateWorkspace(root);
    assert.ok(res.errors.some(e => e.includes('## 실패한 접근과 수정')));
    assert.ok(res.errors.some(e => e.includes('## 사람의 판단')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('7. orphan inbox file not registered in docs/work-index.md fails', () => {
  const root = makeFixtureRoot();
  try {
    setupBasicWorkspace(root, [], {
      'inbox/WORK-20261211-01.md': validInbox('WORK-20261211-01'),
    });
    const res = validateWorkspace(root);
    assert.ok(res.errors.some(e => e.includes('Orphan inbox file')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('8. broken relative link fails while links in fenced code and inline backticks are ignored', () => {
  const root = makeFixtureRoot();
  try {
    const inboxWithCodeLinks = validInbox('WORK-20261211-01') + [
      '',
      'Inline code example: `[ignored](../nonexistent/inline.md)`',
      '',
      '```markdown',
      '[fenced](../nonexistent/fenced.md)',
      '```',
    ].join('\n');

    setupBasicWorkspace(
      root,
      ['| WORK-20261211-01 | 테스트 | [요청](../inbox/WORK-20261211-01.md) | [결과](../outbox/WORK-20261211-01.md) | DONE | main (#42) | 현재 발견 없음 |'],
      {
        'inbox/WORK-20261211-01.md': inboxWithCodeLinks,
        'outbox/WORK-20261211-01.md': validOutbox('WORK-20261211-01'),
      },
    );
    const cleanRes = validateWorkspace(root);
    assert.equal(cleanRes.errors.length, 0, cleanRes.errors.join('\n'));

    writeFile(
      root,
      'inbox/WORK-20261211-01.md',
      inboxWithCodeLinks + '\nReal broken link: [broken](../does-not-exist.md)\n',
    );
    const brokenRes = validateWorkspace(root);
    assert.ok(brokenRes.errors.some(e => e.includes('Missing relative link') && e.includes('does-not-exist.md')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('9. historical record (< since) emits WARN by default, ERROR under --strict-all or --work', () => {
  const root = makeFixtureRoot();
  try {
    const legacyInbox = '# WORK-20261116-01 — 구 기록\n\n- 요청일/기록일: 2026-11-16\n';
    setupBasicWorkspace(
      root,
      ['| WORK-20261116-01 | 구 작업 | [요청](../inbox/WORK-20261116-01.md) | 미작성 | IN_PROGRESS | 미통합 | 없음 |'],
      { 'inbox/WORK-20261116-01.md': legacyInbox },
    );

    const defaultRes = validateWorkspace(root);
    assert.equal(defaultRes.errors.length, 0);
    assert.ok(defaultRes.warnings.length > 0);

    const strictAllRes = validateWorkspace(root, { strictAll: true });
    assert.ok(strictAllRes.errors.length > 0);

    const targetRes = validateWorkspace(root, { work: 'WORK-20261116-01' });
    assert.ok(targetRes.errors.length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('10. --require-merged rejects uncommitted/unmerged records and passes with PR/commit SHA', () => {
  const root = makeFixtureRoot();
  try {
    setupBasicWorkspace(
      root,
      ['| WORK-20261211-01 | 테스트 | [요청](../inbox/WORK-20261211-01.md) | [결과](../outbox/WORK-20261211-01.md) | DONE | 미커밋·미통합 | 현재 발견 없음 |'],
      {
        'inbox/WORK-20261211-01.md': validInbox('WORK-20261211-01'),
        'outbox/WORK-20261211-01.md': validOutbox('WORK-20261211-01', {
          integrationCommit: '미커밋 / 없음',
          integrationTarget: '미통합 (로컬 변경)',
        }),
      },
    );
    const unmergedRes = validateWorkspace(root, { work: 'WORK-20261211-01', requireMerged: true });
    assert.ok(unmergedRes.errors.some(e => e.includes('uncommitted/unmerged')));
    assert.ok(unmergedRes.errors.some(e => e.includes('commit SHA')));

    setupBasicWorkspace(
      root,
      ['| WORK-20261211-01 | 테스트 | [요청](../inbox/WORK-20261211-01.md) | [결과](../outbox/WORK-20261211-01.md) | DONE | main 병합 완료 (PR #42) | 현재 발견 없음 |'],
      {
        'inbox/WORK-20261211-01.md': validInbox('WORK-20261211-01'),
        'outbox/WORK-20261211-01.md': validOutbox('WORK-20261211-01', {
          integrationCommit: 'abc1234 / PR #42',
          integrationTarget: 'main 병합 완료',
        }),
      },
    );
    const mergedRes = validateWorkspace(root, { work: 'WORK-20261211-01', requireMerged: true });
    assert.equal(mergedRes.errors.length, 0, mergedRes.errors.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
