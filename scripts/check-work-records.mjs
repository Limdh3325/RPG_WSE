import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORK_ID_FILE_RE = /^WORK-(\d{8})-(\d{2})\.md$/;
const WORK_ID_RE = /^WORK-(\d{8})-(\d{2})$/;
const AC_ID_RE = /^AC-\d{2,}$/;
const VALID_INDEX_STATUSES = new Set(['IN PROGRESS', 'BLOCKED', 'DONE']);
const VALID_VERIFICATION_RESULTS = new Set(['PASS', 'FAIL', 'SKIP', 'NOT RUN']);

const DEFAULT_SINCE = '20261211';

function normalize(text) {
  return text.replace(/\r\n/g, '\n');
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function readNormalized(root, relPath) {
  return normalize(fs.readFileSync(path.join(root, relPath), 'utf8'));
}

function stripFencedCode(text) {
  return text.replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*$/gm, '');
}

function stripCodeForLinks(text) {
  return stripFencedCode(text).replace(/`[^`\n]+`/g, '');
}

function checkMarkdownStructure(root, relPath, errors) {
  const text = readNormalized(root, relPath);
  const fenceMatches = text.match(/^```/gm) || [];
  if (fenceMatches.length % 2 !== 0) {
    errors.push(`[structure] Unbalanced code fence: ${relPath}`);
  }
  const prose = stripCodeForLinks(text);
  for (const match of prose.matchAll(/\]\(([^\s)]+)\)/g)) {
    const target = match[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) continue;
    const cleanTarget = target.split('#')[0];
    if (!cleanTarget) continue;
    const resolved = path.resolve(root, path.dirname(relPath), cleanTarget);
    if (!fs.existsSync(resolved)) {
      errors.push(`[structure] Missing relative link: ${relPath} -> ${target}`);
    }
  }
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map(cell => cell.trim());
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

function parseTables(sectionText) {
  const lines = stripFencedCode(sectionText).split('\n');
  const tables = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].trim().startsWith('|') && i + 1 < lines.length && lines[i + 1].trim().startsWith('|')) {
      const header = splitTableRow(lines[i]);
      const sep = splitTableRow(lines[i + 1]);
      if (isSeparatorRow(sep)) {
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim().startsWith('|')) {
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        tables.push({ header, rows });
        continue;
      }
    }
    i += 1;
  }
  return tables;
}

function parseSections(text) {
  const lines = text.split('\n');
  let h1 = null;
  const h2 = new Map();
  let currentHeading = null;
  let currentLines = [];
  let inFence = false;

  for (const line of lines) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
    }
    if (!inFence) {
      if (h1 === null && /^#\s+/.test(line)) {
        h1 = line.replace(/^#\s+/, '').trim();
      }
      const h2Match = line.match(/^##\s+(.+?)\s*$/);
      if (h2Match) {
        if (currentHeading !== null) {
          h2.set(currentHeading, currentLines.join('\n').trim());
        }
        currentHeading = h2Match[1];
        currentLines = [];
        continue;
      }
    }
    if (currentHeading !== null) {
      currentLines.push(line);
    }
  }
  if (currentHeading !== null) {
    h2.set(currentHeading, currentLines.join('\n').trim());
  }

  return { h1, h2 };
}

function extractBullets(text) {
  const lines = stripFencedCode(text).split('\n');
  const bullets = [];
  let current = null;
  for (const line of lines) {
    const topMatch = line.match(/^-\s+([^:\n]+?)\s*:\s*(.*)$/);
    if (topMatch) {
      current = {
        label: topMatch[1].trim(),
        inlineValue: topMatch[2].trim(),
        children: [],
      };
      bullets.push(current);
      continue;
    }
    if (current && /^\s{2,}-\s+/.test(line)) {
      const child = line.replace(/^\s+-\s+/, '').trim();
      if (child) current.children.push(child);
      continue;
    }
    if (current && /^\s{2,}\S/.test(line)) {
      const cont = line.trim();
      if (cont) current.children.push(cont);
      continue;
    }
    if (line.trim() === '' || /^##\s+/.test(line)) {
      current = null;
    }
  }
  return bullets;
}

function findBulletValue(bullets, prefix) {
  const match = bullets.find(b => b.label === prefix || b.label.startsWith(prefix));
  if (!match) return null;
  const parts = [];
  if (match.inlineValue) parts.push(match.inlineValue);
  if (match.children.length > 0) parts.push(match.children.join('\n'));
  return parts.join('\n').trim();
}

function hasNonEmptyDataRows(table) {
  return table.rows.filter(r => r.some(cell => cell.trim() !== ''));
}

function extractMarkdownLinks(cellText) {
  const links = [];
  for (const match of cellText.matchAll(/\[[^\]]*\]\(([^\s)]+)\)/g)) {
    links.push(match[1]);
  }
  return links;
}

function parseWorkIndex(root, errors) {
  const indexPath = 'docs/work-index.md';
  if (!fs.existsSync(path.join(root, indexPath))) {
    errors.push(`[structure] Missing index file: ${indexPath}`);
    return { rows: [], byId: new Map() };
  }
  const text = readNormalized(root, indexPath);
  const tables = parseTables(text);
  if (tables.length === 0) {
    errors.push(`[structure] Missing work table in ${indexPath}`);
    return { rows: [], byId: new Map() };
  }

  const rows = [];
  const byId = new Map();
  for (const rawRow of tables[0].rows) {
    if (rawRow.every(c => c === '')) continue;
    if (rawRow.length < 7) {
      errors.push(`[structure] Malformed row in ${indexPath}: "${rawRow.join(' | ')}"`);
      continue;
    }
    const [workId, title, reqCell, resCell, status, integration, defects] = rawRow;
    if (!WORK_ID_RE.test(workId)) {
      errors.push(`[structure] Invalid WORK ID in ${indexPath}: "${workId}"`);
      continue;
    }
    if (byId.has(workId)) {
      errors.push(`[structure] Duplicate WORK ID in ${indexPath}: ${workId}`);
      continue;
    }
    const row = {
      workId,
      date: workId.match(WORK_ID_RE)[1],
      title,
      reqCell,
      resCell,
      status,
      integration,
      defects,
    };
    rows.push(row);
    byId.set(workId, row);
  }
  return { rows, byId };
}

function listWorkFiles(root, dirName, errors) {
  const fullDir = path.join(root, dirName);
  if (!fs.existsSync(fullDir)) {
    errors.push(`[structure] Missing directory: ${dirName}`);
    return new Map();
  }
  const map = new Map();
  for (const entry of fs.readdirSync(fullDir).sort()) {
    if (!entry.endsWith('.md') || entry === 'TEMPLATE.md') continue;
    const match = entry.match(WORK_ID_FILE_RE);
    if (!match) {
      errors.push(`[structure] Invalid filename in ${dirName}/ (expected WORK-YYYYMMDD-NN.md): ${entry}`);
      continue;
    }
    const workId = entry.slice(0, -3);
    map.set(workId, toPosix(path.join(dirName, entry)));
  }
  return map;
}

function stripSectionBoilerplate(sectionText, boilerplatePatterns) {
  const tablesRemoved = stripFencedCode(sectionText).replace(/^\|.*$/gm, '');
  const lines = tablesRemoved
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .filter(line => !boilerplatePatterns.some(re => re.test(line)));
  return lines.join('\n').trim();
}

function checkTextSectionPresence(sectionText, boilerplatePatterns) {
  const tables = parseTables(sectionText);
  for (const table of tables) {
    const populatedRows = hasNonEmptyDataRows(table).filter(r => r.every(c => c.trim() !== ''));
    if (populatedRows.length > 0) return true;
  }
  const meaningfulText = stripSectionBoilerplate(sectionText, boilerplatePatterns);
  return meaningfulText.length > 0;
}

function validateInboxStrict(workId, relPath, text, emit) {
  const { h1, h2 } = parseSections(text);
  if (!h1 || !h1.startsWith(workId)) {
    emit(`${workId} (${relPath}): H1 heading must start with "# ${workId}"`);
  }

  const headerPart = text.split(/\n##\s+/)[0];
  const bullets = extractBullets(headerPart);
  const requiredFields = [
    '요청일/기록일',
    '사용자 요청과 출처',
    '목적 / 범위 / 비범위 / 제약',
    '기준 브랜치·커밋 / 기존 작업 트리 변경',
    '전달 맥락·관련 파일 / REQ·TASK·ADR·TEST',
    '유지할 설계 의도',
    '위임',
  ];
  for (const field of requiredFields) {
    const val = findBulletValue(bullets, field);
    if (!val) {
      emit(`${workId} (${relPath}): Missing or empty metadata field "- ${field}:"`);
    }
  }

  const acSection = h2.get('최초 인수 조건');
  const inboxAcIds = [];
  if (!acSection) {
    emit(`${workId} (${relPath}): Missing required section "## 최초 인수 조건"`);
  } else {
    const tables = parseTables(acSection);
    if (tables.length === 0) {
      emit(`${workId} (${relPath}): "## 최초 인수 조건" must contain a markdown table`);
    } else {
      const seenAc = new Set();
      const rows = hasNonEmptyDataRows(tables[0]);
      if (rows.length === 0) {
        emit(`${workId} (${relPath}): "## 최초 인수 조건" table must have at least 1 AC row`);
      }
      for (const row of rows) {
        const acId = (row[0] || '').trim();
        const cond = (row[1] || '').trim();
        const method = (row[2] || '').trim();
        if (!AC_ID_RE.test(acId)) {
          emit(`${workId} (${relPath}): Invalid AC ID "${acId}" in "## 최초 인수 조건" (expected AC-XX)`);
          continue;
        }
        if (seenAc.has(acId)) {
          emit(`${workId} (${relPath}): Duplicate AC ID "${acId}" in "## 최초 인수 조건"`);
          continue;
        }
        seenAc.add(acId);
        inboxAcIds.push(acId);
        if (!cond || !method) {
          emit(`${workId} (${relPath}): AC row ${acId} must have non-empty condition and verification method`);
        }
      }
    }
  }

  if (!h2.has('변경·인계 기록')) {
    emit(`${workId} (${relPath}): Missing required section "## 변경·인계 기록"`);
  }

  const linkSection = h2.get('연결');
  if (!linkSection) {
    emit(`${workId} (${relPath}): Missing required section "## 연결"`);
  } else if (!/work-index\.md/.test(linkSection)) {
    emit(`${workId} (${relPath}): "## 연결" must link to work-index.md`);
  }

  return inboxAcIds;
}

function validateOutboxStrict(workId, relPath, text, inboxAcIds, indexStatus, options, emit) {
  const { h1, h2 } = parseSections(text);
  if (!h1 || !h1.startsWith(workId)) {
    emit(`${workId} (${relPath}): H1 heading must start with "# ${workId}"`);
  }

  const headerPart = text.split(/\n##\s+/)[0];
  const bullets = extractBullets(headerPart);
  const requiredFields = [
    '요청 기록',
    '상태 / 관찰 종료일',
    '변경 파일·요약',
    '관련 REQ·TASK·ADR·TEST',
  ];
  for (const field of requiredFields) {
    const val = findBulletValue(bullets, field);
    if (!val) {
      emit(`${workId} (${relPath}): Missing or empty metadata field "- ${field}:"`);
    } else if (field === '요청 기록' && !val.includes(`../inbox/${workId}.md`)) {
      emit(`${workId} (${relPath}): "- 요청 기록:" must link to ../inbox/${workId}.md`);
    }
  }

  // ## 인수 조건별 검증
  const acSection = h2.get('인수 조건별 검증');
  if (!acSection) {
    emit(`${workId} (${relPath}): Missing required section "## 인수 조건별 검증"`);
  } else {
    const tables = parseTables(acSection);
    if (tables.length === 0) {
      emit(`${workId} (${relPath}): "## 인수 조건별 검증" must contain a markdown table`);
    } else {
      const table = tables[0];
      const headerJoined = table.header.join(' | ');
      if (!headerJoined.includes('AC ID') || !headerJoined.includes('PASS/FAIL/SKIP/NOT RUN')) {
        emit(`${workId} (${relPath}): "## 인수 조건별 검증" table header must include "AC ID" and "PASS/FAIL/SKIP/NOT RUN"`);
      }
      const seenOutboxAc = new Set();
      const rows = hasNonEmptyDataRows(table);
      for (const row of rows) {
        const acId = (row[0] || '').trim();
        const fileLink = (row[1] || '').trim();
        const cmdEnv = (row[2] || '').trim();
        const result = (row[3] || '').trim();
        const evidence = (row[4] || '').trim();

        if (!AC_ID_RE.test(acId)) {
          emit(`${workId} (${relPath}): Invalid AC ID "${acId}" in "## 인수 조건별 검증"`);
          continue;
        }
        if (seenOutboxAc.has(acId)) {
          emit(`${workId} (${relPath}): Duplicate AC ID "${acId}" in "## 인수 조건별 검증"`);
          continue;
        }
        seenOutboxAc.add(acId);

        if (!fileLink || !cmdEnv || !evidence) {
          emit(`${workId} (${relPath}): Verification row ${acId} must fill file/design link, command/env/version, and evidence`);
        }
        if (!VALID_VERIFICATION_RESULTS.has(result)) {
          emit(`${workId} (${relPath}): Verification row ${acId} has invalid result "${result}" (allowed: PASS, FAIL, SKIP, NOT RUN)`);
        }
        if ((indexStatus === 'DONE' || options.requireDone) && result === 'FAIL') {
          emit(`${workId} (${relPath}): Work marked DONE cannot have FAIL result on ${acId}`);
        }
      }

      for (const expectedAc of inboxAcIds) {
        if (!seenOutboxAc.has(expectedAc)) {
          emit(`${workId} (${relPath}): Inbox criterion ${expectedAc} is missing from "## 인수 조건별 검증"`);
        }
      }
    }

    const acBullets = extractBullets(acSection);
    for (const label of ['최초 조건 수', 'PASS 조건 수', '미검증 항목·사유·남은 위험']) {
      if (!findBulletValue(acBullets, label)) {
        emit(`${workId} (${relPath}): "## 인수 조건별 검증" missing or empty bullet "- ${label}:"`);
      }
    }
  }

  // ## 실패한 접근과 수정
  const failSection = h2.get('실패한 접근과 수정');
  if (!failSection) {
    emit(`${workId} (${relPath}): Missing required section "## 실패한 접근과 수정"`);
  } else {
    const ok = checkTextSectionPresence(failSection, [
      /^없으면 관찰 기간 내 없음으로 기록한다\.?$/,
      /^없으면 관찰 기간 내 없음으로 기록한다\.\s*\(.*\)$/,
    ]);
    if (!ok) {
      emit(`${workId} (${relPath}): "## 실패한 접근과 수정" must contain a filled table row or explicit statement (not template boilerplate alone)`);
    }
  }

  // ## 사람의 판단
  const judgeSection = h2.get('사람의 판단');
  if (!judgeSection) {
    emit(`${workId} (${relPath}): Missing required section "## 사람의 판단"`);
  } else {
    const ok = checkTextSectionPresence(judgeSection, [
      /^없으면 필요 없었음과 이유를 기록한다\.?$/,
    ]);
    if (!ok) {
      emit(`${workId} (${relPath}): "## 사람의 판단" must contain a filled table row or explicit statement with reason (not template boilerplate alone)`);
    }
  }

  // ## 통합
  const intSection = h2.get('통합');
  let commitVal = null;
  let targetVal = null;
  if (!intSection) {
    emit(`${workId} (${relPath}): Missing required section "## 통합"`);
  } else {
    const intBullets = extractBullets(intSection);
    commitVal = findBulletValue(intBullets, '커밋 / PR');
    targetVal = findBulletValue(intBullets, '통합 대상·상태·검증 증거');
    const deployVal = findBulletValue(intBullets, '배포 여부 / 롤백 제약');
    if (!commitVal) emit(`${workId} (${relPath}): "## 통합" missing or empty bullet "- 커밋 / PR:"`);
    if (!targetVal) emit(`${workId} (${relPath}): "## 통합" missing or empty bullet "- 통합 대상·상태·검증 증거:"`);
    if (!deployVal) emit(`${workId} (${relPath}): "## 통합" missing or empty bullet "- 배포 여부 / 롤백 제약:"`);
  }

  // ## 후속 발견 결함
  const defectSection = h2.get('후속 발견 결함');
  if (!defectSection) {
    emit(`${workId} (${relPath}): Missing required section "## 후속 발견 결함"`);
  } else {
    const ok = checkTextSectionPresence(defectSection, [
      /^관찰 종료일까지 확인된 사실만 적는다\..*$/,
    ]);
    if (!ok) {
      emit(`${workId} (${relPath}): "## 후속 발견 결함" must contain a filled table row or explicit status statement (not template boilerplate alone)`);
    }
  }

  // ## 측정 요약
  const metricSection = h2.get('측정 요약');
  if (!metricSection) {
    emit(`${workId} (${relPath}): Missing required section "## 측정 요약"`);
  } else {
    const metricBullets = extractBullets(metricSection);
    for (const prefix of [
      '착수 전 인수 조건 기록 여부',
      '근거 없는 조건 변경',
      '수정한 실패 접근 수',
      '후속 발견 결함 수',
    ]) {
      if (!findBulletValue(metricBullets, prefix)) {
        emit(`${workId} (${relPath}): "## 측정 요약" missing or empty bullet "- ${prefix}..."`);
      }
    }
  }

  return { commitVal, targetVal };
}

export function validateWorkspace(root, options = {}) {
  const since = options.since ?? DEFAULT_SINCE;
  const targetWork = options.work ?? null;
  const strictAll = Boolean(options.strictAll);
  const requireDone = Boolean(options.requireDone);
  const requireMerged = Boolean(options.requireMerged);

  if (since && !/^\d{8}$/.test(since)) {
    throw new Error(`Invalid --since date (expected YYYYMMDD): ${since}`);
  }
  if (targetWork && !WORK_ID_RE.test(targetWork)) {
    throw new Error(`Invalid --work ID (expected WORK-YYYYMMDD-NN): ${targetWork}`);
  }

  const errors = [];
  const warnings = [];

  const inboxMap = listWorkFiles(root, 'inbox', errors);
  const outboxMap = listWorkFiles(root, 'outbox', errors);
  const index = parseWorkIndex(root, errors);

  // Repository-wide markdown structure & link validation
  const mdFiles = [
    'docs/work-index.md',
    'AGENTS.md',
    'AGENTS.en.md',
    '.github/pull_request_template.md',
    'inbox/TEMPLATE.md',
    'outbox/TEMPLATE.md',
    ...inboxMap.values(),
    ...outboxMap.values(),
  ];
  for (const relPath of mdFiles) {
    if (fs.existsSync(path.join(root, relPath))) {
      checkMarkdownStructure(root, relPath, errors);
    }
  }

  // Orphan checks
  for (const [workId, relPath] of inboxMap.entries()) {
    if (!index.byId.has(workId)) {
      errors.push(`[structure] Orphan inbox file not registered in docs/work-index.md: ${relPath}`);
    }
  }
  for (const [workId, relPath] of outboxMap.entries()) {
    if (!index.byId.has(workId)) {
      errors.push(`[structure] Orphan outbox file not registered in docs/work-index.md: ${relPath}`);
    }
  }

  // Index row link integrity
  for (const row of index.rows) {
    const expectedInboxRel = `../inbox/${row.workId}.md`;
    const reqLinks = extractMarkdownLinks(row.reqCell).map(l => l.split('#')[0]);
    if (!reqLinks.includes(expectedInboxRel) || !inboxMap.has(row.workId)) {
      errors.push(`[structure] ${row.workId}: docs/work-index.md request column must link to existing ${expectedInboxRel}`);
    }

    const expectedOutboxRel = `../outbox/${row.workId}.md`;
    const resLinks = extractMarkdownLinks(row.resCell).map(l => l.split('#')[0]);
    if (resLinks.length > 0) {
      if (!resLinks.includes(expectedOutboxRel) || !outboxMap.has(row.workId)) {
        errors.push(`[structure] ${row.workId}: docs/work-index.md result link must point to existing ${expectedOutboxRel}`);
      }
    } else if (outboxMap.has(row.workId)) {
      errors.push(`[structure] ${row.workId}: outbox/${row.workId}.md exists on disk but docs/work-index.md result column does not link to it`);
    }

    if (row.status === 'DONE' && !outboxMap.has(row.workId)) {
      errors.push(`[structure] ${row.workId}: Status is DONE in docs/work-index.md but outbox/${row.workId}.md is missing`);
    }
  }

  if (targetWork && !index.byId.has(targetWork) && !inboxMap.has(targetWork) && !outboxMap.has(targetWork)) {
    errors.push(`[target] Specified work ID not found: ${targetWork}`);
  }

  const rowsToEvaluate = targetWork
    ? index.rows.filter(r => r.workId === targetWork)
    : index.rows;

  let strictCheckedCount = 0;
  let warnCheckedCount = 0;

  for (const row of rowsToEvaluate) {
    const isStrict = strictAll || (targetWork === row.workId) || row.date >= since;
    if (isStrict) strictCheckedCount += 1;
    else warnCheckedCount += 1;

    const emit = msg => {
      if (isStrict) errors.push(`[strict] ${msg}`);
      else warnings.push(`[historical] ${msg}`);
    };

    if (!VALID_INDEX_STATUSES.has(row.status)) {
      emit(`${row.workId} (docs/work-index.md): Invalid status "${row.status}" (allowed: IN PROGRESS, BLOCKED, DONE)`);
    }

    let inboxAcIds = [];
    const inboxRel = inboxMap.get(row.workId);
    if (inboxRel) {
      const inboxText = readNormalized(root, inboxRel);
      inboxAcIds = validateInboxStrict(row.workId, inboxRel, inboxText, emit);
    }

    const outboxRel = outboxMap.get(row.workId);
    if ((requireDone || requireMerged) && !outboxRel) {
      emit(`${row.workId}: Outbox file outbox/${row.workId}.md is required`);
    }
    if (requireDone && row.status !== 'DONE') {
      emit(`${row.workId}: Status in docs/work-index.md must be DONE (--require-done), found "${row.status}"`);
    }

    if (outboxRel) {
      const outboxText = readNormalized(root, outboxRel);
      const { commitVal, targetVal } = validateOutboxStrict(
        row.workId,
        outboxRel,
        outboxText,
        inboxAcIds,
        row.status,
        { requireDone, requireMerged },
        emit,
      );

      if (requireMerged) {
        if (row.status !== 'DONE') {
          emit(`${row.workId}: Status must be DONE (--require-merged), found "${row.status}"`);
        }
        if (/미커밋|미통합/.test(row.integration)) {
          emit(`${row.workId} (docs/work-index.md): Integration column still shows uncommitted/unmerged ("${row.integration}")`);
        }
        const combinedInt = `${commitVal || ''}\n${targetVal || ''}`;
        if (/미커밋|미통합/.test(combinedInt)) {
          emit(`${row.workId} (${outboxRel}): "## 통합" still states uncommitted/unmerged`);
        }
        if (!/\b[0-9a-f]{7,40}\b|#\d+/i.test(combinedInt)) {
          emit(`${row.workId} (${outboxRel}): "## 통합" must reference a commit SHA (7-40 hex chars) or PR number (#N)`);
        }
      }
    }
  }

  return {
    errors,
    warnings,
    stats: {
      totalIndexed: index.rows.length,
      evaluated: rowsToEvaluate.length,
      strictChecked: strictCheckedCount,
      historicalWarnChecked: warnCheckedCount,
    },
  };
}

function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--work') {
      if (i + 1 >= argv.length) throw new Error('--work requires a value (WORK-YYYYMMDD-NN)');
      options.work = argv[++i];
    } else if (arg === '--since') {
      if (i + 1 >= argv.length) throw new Error('--since requires a value (YYYYMMDD)');
      options.since = argv[++i];
    } else if (arg === '--root') {
      if (i + 1 >= argv.length) throw new Error('--root requires a directory path');
      options.root = argv[++i];
    } else if (arg === '--strict-all') {
      options.strictAll = true;
    } else if (arg === '--require-done') {
      options.requireDone = true;
    } else if (arg === '--require-merged') {
      options.requireMerged = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const usage = 'Usage: node scripts/check-work-records.mjs [--work WORK-YYYYMMDD-NN] [--since YYYYMMDD] [--strict-all] [--require-done] [--require-merged] [--root <dir>]';
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const root = cliOptions.root ? path.resolve(cliOptions.root) : defaultRoot;
    const result = validateWorkspace(root, cliOptions);

    console.log(
      `Checked work records: ${result.stats.evaluated} evaluated (strict: ${result.stats.strictChecked}, historical: ${result.stats.historicalWarnChecked}, total indexed: ${result.stats.totalIndexed})`,
    );

    for (const w of result.warnings) {
      console.warn(`WARN  ${w}`);
    }
    for (const e of result.errors) {
      console.error(`ERROR ${e}`);
    }

    if (result.errors.length > 0) {
      console.error(`FAILED: ${result.errors.length} error(s), ${result.warnings.length} warning(s).`);
      process.exit(1);
    }
    console.log(`PASS: 0 errors, ${result.warnings.length} warning(s).`);
  } catch (err) {
    console.error(err.message);
    console.error(usage);
    process.exit(1);
  }
}
