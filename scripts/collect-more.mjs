#!/usr/bin/env node
// 공제회·공직유관단체·특수법인·지방공기업·출자출연기관 채용공고 수집기
//
// 잡알리오(collect.mjs)에 안 올라오는 "숨은 공공기관" 공고를 두 곳에서 모읍니다.
//  1) 나라일터(인사혁신처, www.gojobs.go.kr) 일반채용 > 기관유형 "공공기관"
//     → 공제회, 공직유관단체, 특수법인, 협회, 재단 등
//  2) 클린아이 잡플러스(행정안전부, job.cleaneye.go.kr) 채용정보 "모집중"
//     → 지방공사·지방공단(도시공사, 시설관리공단, 교통공사), 지방 출자·출연기관
//
// 둘 다 공개 페이지라 인증키가 필요 없습니다. 사이트 부담을 줄이려고 천천히 읽고,
// 한 번 읽은 상세 내용은 저장해 두었다가 다시 쓰며, 학생용이 아니라고 판단한 공고는
// 번호만 기억해 다음부터 읽지 않습니다.
//
// 결과: docs/data/more.json
// 사용법: node scripts/collect-more.mjs

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tagsOf } from './classify.mjs';
import { extractCerts } from './certs.mjs';
import { needsLicense } from './pro.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'docs/data/more.json');
const PUB = resolve(ROOT, 'docs/data/jobs.json');
const UA = 'Mozilla/5.0 (compatible; school-career-board/1.0)';
const NARA = 'https://www.gojobs.go.kr';
const CLEAN = 'https://job.cleaneye.go.kr';
const MAX_DETAIL = Number(process.env.MAX_DETAIL_FETCH || 900);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));
const todayKST = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
const clean = (s) => String(s ?? '')
  .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&')
  .replace(/[ \t\r]+/g, ' ').replace(/\n\s*/g, '\n').trim();
const oneLine = (s) => clean(s).replace(/\s+/g, ' ');
const short = (s, n = 300) => { const t = oneLine(s); return t.length > n ? t.slice(0, n) + '…' : t; };
const norm = (s) => String(s || '').replace(/\(?(재|사|주)\)?|재단법인|사단법인|주식회사|㈜|\s|[^\w가-힣]/g, '').toLowerCase();

async function get(url, opts = {}, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...opts, headers: { 'User-Agent': UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(1500 * (i + 1));
    }
  }
}

// ───────── 학생용으로 거르기 ─────────
// 제목만 보고 확실히 학생 대상이 아닌 공고(임원·전문직·결과 발표 등)
const NOT_TITLE = /임원|이사(?!회)|감사(?!원)|비상임|사외|위원(?!회)|위원회\s*위원|본부장|원장|센터장|사무국장|사무총장|관장|소장|단장|대표|전문임기제|경력\s*(직|경쟁|채용)|박사|교수|의사|전문의|약사|간호|변호사|노무사|회계사|세무사|건축사|수의사|합격자|결과|발표|면접\s*(일정|대상|시행|전형\s*안내)|서류\s*전형|시험\s*(일정|장소)|연기|취소|정정|변경\s*공고|선정|위촉|공모전|입찰|용역|강사|코치|감독|자원봉사/;
// 응시자격에 대졸 이상·경력이 꼭 필요하다고 적힌 경우
const NEED_DEGREE = /(학사|석사|박사)\s*(학위)?\s*(이상|소지)|(4년제|전문대|대학교?)\s*(졸업|졸)\s*(이상|자|예정자)?(?!.{0,8}(무관|제한\s*없|불문))|(경력|실무\s*경험)\s*[0-9]+\s*년\s*이상/;
const EDU_FREE = /학력\s*(무관|제한\s*(없|없음)|불문|·?\s*전공\s*(무관|제한\s*없))|고졸|고등학교|특성화|마이스터|직업계/;
const SP = /특성화\s*고|마이스터\s*고|직업계\s*고|고졸\s*(제한|전형|채용|공채|인재)|고등학교\s*(졸업|재학)\s*(예정)?\s*자?\s*(만|에\s*한|대상)|학교장\s*추천/;

function judge(j) {
  if (NOT_TITLE.test(j.title)) return null;
  if (needsLicense(j)) return null; // 의사·간호사·교사처럼 전문 면허가 필요한 공고
  if (/경력/.test(j.recruitType || '') && !/신입/.test(j.recruitType || '')) return null;
  if (/비상임/.test(j.hireType || '')) return null;
  const text = `${j.title} ${j.qualification || ''}`;
  if (NEED_DEGREE.test(j.qualification || '') && !EDU_FREE.test(j.qualification || '')) return null;
  return SP.test(text) ? '특성화' : '고졸가능';
}

// "충청남도 천안시 , 충청남도 예산군" → "충남" (클린아이와 같은 짧은 시·도 이름으로 통일)
const SIDO = [['서울', /서울/], ['부산', /부산/], ['대구', /대구/], ['인천', /인천/], ['광주', /광주광역|^광주/], ['대전', /대전/], ['울산', /울산/], ['세종', /세종/], ['경기', /경기/], ['강원', /강원/], ['충북', /충청북|충북/], ['충남', /충청남|충남/], ['전북', /전라북|전북/], ['전남', /전라남|전남/], ['경북', /경상북|경북/], ['경남', /경상남|경남/], ['제주', /제주/]];
function sidoShort(s) {
  const parts = String(s || '').split(/\s*[,/]\s*/).filter(Boolean);
  const out = [...new Set(parts.map((p) => (SIDO.find(([, re]) => re.test(p)) || [p.split(' ')[0]])[0]))];
  return out.join(', ');
}

// ───────── 1) 나라일터 (기관유형: 공공기관) ─────────
function naraList(html) {
  const rows = [];
  for (const m of html.matchAll(/<tr\s*>([\s\S]*?)<\/tr>/g)) {
    const t = m[1];
    const id = t.match(/fn_apmView\('(\d+)',\s*'(\d+)'\)/);
    if (!id || id[1] !== '020') continue;
    const tds = [...t.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((x) => oneLine(x[1]));
    rows.push({ id: id[2], title: oneLine(t.match(/fn_apmView[^>]*>([\s\S]*?)<\/a>/)?.[1]), org: tds[2], start: tds[3], end: tds[4] });
  }
  return rows;
}
function naraDetail(html) {
  const td = (name) => oneLine(html.match(new RegExp(`<th[^>]*>\\s*${name}\\s*</th>\\s*<td[^>]*>([\\s\\S]*?)</td>`))?.[1] || '');
  const links = [...html.matchAll(/title="관련링크"[^>]*value="([^"]+)"/g)].map((x) => x[1]).filter((u) => /^https?:/.test(u));
  // 표 아래 본문(모집분야·자격요건 등)
  const after = html.split('id="apmViewTbl"')[1] || '';
  const bodyHtml = after.replace(/<table[\s\S]*?<\/table>/, '').split(/목록|<\/form>/)[0];
  const body = clean(bodyHtml.replace(/<script[\s\S]*?<\/script>/g, ''));
  const qual = body.match(/(자격\s*요건|응시\s*자격|지원\s*자격)[\s\S]{0,600}/)?.[0] || body.slice(0, 600);
  return {
    region: sidoShort(td('근무지역')),
    position: td('채용직급'),
    start: td('접수시작일') || undefined,
    end: td('접수마감일') || undefined,
    url: links[1] || links[0] || '',
    applyUrl: links[0] || '',
    qualification: short(qual, 300),
    hireType: /무기계약|공무직/.test(body + td('채용직급')) ? '무기계약' : /정규직/.test(body) ? '정규직' : /기간제|계약직|대체/.test(body + td('채용직급')) ? '계약직' : '',
    recruitType: /신입/.test(body) ? '신입' : /경력/.test(body) && !/신입/.test(body) ? '경력' : '',
    certs: extractCerts(body),
    _detail: true,
  };
}
async function fromNara(prev, skip, today) {
  const list = [];
  const since = addDays(today, -45);
  for (let page = 1; page <= 120; page++) {
    const rows = naraList(await get(`${NARA}/apmList.do?menuNo=401&searchInsttsecode=g03&pageIndex=${page}`));
    if (!rows.length) break;
    list.push(...rows);
    if (rows.every((r) => r.start && r.start < since)) break;
    await sleep(500);
  }
  const open = list.filter((r) => !r.end || r.end >= today);
  let fetched = 0;
  const jobs = [], dropped = [];
  for (const r of open) {
    const id = 'n' + r.id;
    if (skip.has(id)) { dropped.push(id); continue; }
    if (NOT_TITLE.test(r.title)) { dropped.push(id); continue; } // 제목만으로 걸러지는 공고는 상세를 읽지 않음
    let d = prev.get(id);
    if (!d?._detail && fetched < MAX_DETAIL) {
      try { d = naraDetail(await get(`${NARA}/apmView.do?searchJobsecode=020&empmnsn=${r.id}&menuNo=401`)); }
      catch (e) { console.warn('나라일터 상세 실패', r.id, e.message); d = {}; }
      fetched++;
      await sleep(500);
    }
    jobs.push({
      ...(d || {}), ...r, id,
      start: d?.start || r.start, end: d?.end || r.end,
      region: sidoShort(d?.region),
      source: '나라일터', group: '공직유관·공제회',
      link: `${NARA}/apmView.do?searchJobsecode=020&empmnsn=${r.id}&menuNo=401`,
    });
  }
  console.log(`나라일터: 목록 ${list.length}건(접수 중 ${open.length}), 상세 새로 받음 ${fetched}건`);
  return { jobs, dropped };
}

// ───────── 2) 클린아이 잡플러스 (모집중) ─────────
const C = {
  entGb: { 707005: '직영기업', 707001: '지방공사', 707002: '지방공단', 707003: '지방출자기관', 707004: '지방출연기관' },
  jobType: { 702001: '정규직', 702002: '무기계약', 702003: '계약직', 702004: '계약직', 702005: '인턴', 702006: '계약직', 702007: '비상임' },
  employGb: { 703001: '신입', 703002: '경력', 703003: '신입+경력' },
  sido: { '007001': '서울', '007002': '부산', '007003': '대구', '007004': '인천', '007005': '광주', '007006': '대전', '007007': '울산', '007017': '세종', '007008': '경기', '007009': '강원', '007010': '충북', '007011': '충남', '007012': '전북', '007013': '전남', '007014': '경북', '007015': '경남', '007016': '제주' },
};
async function cleanPage(page, extra = {}) {
  const body = new URLSearchParams({ status: '709001', pageIndex: String(page), ...extra });
  const txt = await get(`${CLEAN}/user/selectYpRecruitment.do`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' } });
  return JSON.parse(txt);
}
function cleanDetail(html) {
  const t = clean(html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '')).replace(/\s+/g, ' ');
  const between = (a, b) => (t.match(new RegExp(`${a}\\s*([\\s\\S]*?)\\s*(${b})`))?.[1] || '').trim();
  const tidy = (v) => v.replace(/^-$/, '').trim();
  return {
    // 표 제목 "모집분야 및 인원" 다음에 오는 진짜 "모집분야" 칸
    position: tidy(between('모집분야 및 인원\\s*모집분야', '채용인원')),
    headcount: Number(between('채용인원', '채용구분').match(/\d+/)?.[0]) || null,
    qualification: short(tidy(between('응시자격', '우대사항|원서접수')), 300),
    preference: short(between('우대사항', '원서접수'), 200),
    duty: short(between('직무내용', '정년|심사방법'), 200),
    certs: extractCerts(between('근무조건', '원서접수')),
    _detail: true,
    _v: 2, // 읽는 방식을 바꾸면 숫자를 올려 다시 읽게 함
  };
}
async function fromClean(prev, skip) {
  const list = [];
  const first = await cleanPage(1);
  const total = Number(first.cnt || 0);
  list.push(...first.list);
  for (let p = 2; p <= Math.ceil(total / 10) && p <= 150; p++) { await sleep(400); list.push(...(await cleanPage(p)).list); }
  // 우대사항 '고졸'로 한 번 더 조회해 표시
  const highIds = new Set();
  try {
    let p = 1, n = Infinity;
    while ((p - 1) * 10 < n && p <= 30) {
      const r = await cleanPage(p, { 'specialItemList[]': '701008' }); // jQuery 배열 형식 이름이어야 조건이 적용됨
      n = Number(r.cnt || 0);
      r.list.forEach((x) => highIds.add(`${x.empyear}-${x.ypEntId}-${x.entSeq}`));
      p++; await sleep(400);
    }
  } catch (e) { console.warn('고졸 우대 조회 실패', e.message); }

  let fetched = 0;
  const jobs = [], dropped = [];
  for (const x of list) {
    const key = `${x.empyear}-${x.ypEntId}-${x.entSeq}`;
    const id = 'c' + key;
    const base = {
      id, title: oneLine(x.entTitle), org: oneLine(x.entName),
      start: x.pubDate || '', end: x.pubEndDate || '',
      region: C.sido[x.sidoCd] || '',
      hireType: C.jobType[x.jobType] || '',
      recruitType: C.employGb[x.employGb] || '',
      kindName: C.entGb[x.entGb] || '',
      localOnly: x.localYn === 'Y',
      source: '클린아이 잡플러스',
      group: /출자|출연/.test(C.entGb[x.entGb] || '') ? '지방 출자·출연기관' : '지방공기업',
      link: `${CLEAN}/user/ypCareersData.do?empyear=${x.empyear}&ypEntId=${x.ypEntId}&entSeq=${x.entSeq}`,
      highPref: highIds.has(key),
    };
    if (skip.has(id) || NOT_TITLE.test(base.title) || base.hireType === '비상임' || base.recruitType === '경력') { dropped.push(id); continue; }
    let d = prev.get(id);
    if ((!d?._detail || d._v !== 2) && fetched < MAX_DETAIL) {
      try { d = cleanDetail(await get(base.link)); }
      catch (e) { console.warn('클린아이 상세 실패', key, e.message); d = {}; }
      fetched++;
      await sleep(400);
    }
    const { id: _a, title: _b, org: _c, ...dd } = d || {};
    // "지역제한 없음 제한사유 - 자격증 공고문 참조" → "지역제한 없음 · 자격증: 공고문 참조"
    if (dd.qualification && /제한사유/.test(dd.qualification)) {
      dd.qualification = dd.qualification
        .replace(/\s*제한사유\s*-?\s*/, ' · ')
        .replace(/\s*자격증\s*-?\s*/, ' · 자격증: ')
        .replace(/(·\s*)+/g, '· ').replace(/\s*·\s*(자격증:)?\s*$/, '').trim();
    }
    jobs.push({ ...dd, ...base });
  }
  console.log(`클린아이: 모집중 ${total}건, 상세 새로 받음 ${fetched}건`);
  return { jobs, dropped };
}

// ───────── 실행 ─────────
async function main() {
  let prev = { jobs: [], excluded: [], cache: [] };
  try { prev = JSON.parse(await readFile(OUT, 'utf8')); } catch {}
  const prevById = new Map([...(prev.cache || []), ...(prev.jobs || [])].map((j) => [j.id, j]));
  const skip = new Set(prev.excluded || []);
  const today = todayKST();

  const parts = [];
  for (const [name, fn] of [['나라일터', () => fromNara(prevById, skip, today)], ['클린아이', () => fromClean(prevById, skip)]]) {
    try { parts.push(await fn()); }
    catch (e) {
      console.warn(`${name} 수집 실패 → 지난번 자료 유지:`, e.message);
      const src = name === '나라일터' ? '나라일터' : '클린아이 잡플러스';
      parts.push({ jobs: (prev.jobs || []).filter((j) => j.source === src && (!j.end || j.end >= today)), dropped: [] });
    }
  }

  // 잡알리오(공공기관 탭)에 이미 있는 공고, 두 사이트에 같이 올라온 공고는 하나만
  let pubKeys = new Set();
  try { pubKeys = new Set(JSON.parse(await readFile(PUB, 'utf8')).jobs.map((j) => norm(j.title))); } catch {}
  const seen = new Set();
  const firstSeen = new Map((prev.jobs || []).map((j) => [j.id, j.firstSeen]));
  const excluded = new Set(parts.flatMap((p) => p.dropped));
  const jobs = [];
  for (const j of parts.flatMap((p) => p.jobs)) {
    if (j.end && j.end < today) continue;
    const k = norm(j.title);
    if (pubKeys.has(k) || seen.has(k)) { excluded.add(j.id); continue; } // 중복은 다음부터 상세를 다시 읽지 않음
    const track = judge(j);
    if (!track) { excluded.add(j.id); continue; }
    seen.add(k);
    const tags = tagsOf({ hireType: j.hireType, preference: j.preference });
    if (j.highPref && !tags.includes('고졸우대')) tags.push('고졸우대');
    if (j.hireType === '인턴') tags.push('체험형인턴');
    jobs.push({ ...j, track, tags, firstSeen: firstSeen.get(j.id) || today });
  }
  jobs.sort((a, b) => (a.track === b.track ? (a.end || '9').localeCompare(b.end || '9') : a.track === '특성화' ? -1 : 1));

  if (!jobs.length && (prev.jobs || []).length) { console.error('수집 결과 0건 — 기존 자료를 유지합니다.'); process.exit(1); }

  // 거른 공고 중 상세를 읽은 것은 다시 읽지 않도록 번호만 남김(마감된 것은 정리)
  const openIds = new Set(parts.flatMap((p) => [...p.jobs.map((j) => j.id), ...p.dropped]));
  const excl = [...excluded].filter((id) => openIds.has(id)).sort();

  if (stable(jobs) === stable(prev.jobs || []) && stable(excl) === stable(prev.excluded || [])) {
    console.log(`변경 없음 (공고 ${jobs.length}건 그대로)`);
    return;
  }
  const out = {
    updatedAt: new Date().toISOString(),
    counts: {
      total: jobs.length,
      nara: jobs.filter((j) => j.source === '나라일터').length,
      clean: jobs.filter((j) => j.source !== '나라일터').length,
      special: jobs.filter((j) => j.track === '특성화').length,
    },
    jobs,
    excluded: excl,
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(out));
  console.log(`저장: ${OUT}\n전체 ${out.counts.total} (나라일터 ${out.counts.nara}, 클린아이 ${out.counts.clean}, 특성화·고졸전형 ${out.counts.special})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
