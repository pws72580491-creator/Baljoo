// ══════════════════════════════════════════════════════
// analyzer.js  —  발주서 파일 업로드 · AI 자동 분석
// ══════════════════════════════════════════════════════

let pendingOrders = [];
const PDF_MAX_PAGES = 5;
const IMAGE_MAX_PX  = 1024;   // 리사이즈 한계 (px) — 발주서는 1024로 충분
const IMAGE_QUALITY = 0.75;   // JPEG 품질 — 속도 우선

// ══════════════════════════════════════════════════════
// v3.3.35: 선명(ship) 자동 보정 — AI가 이미지에서 선명을 오독(OCR성 한두 글자
// 오류)하거나 아예 못 읽는 경우가 있어, 기존에 저장된 선박명과 대조해 보완한다.
// - 기존 발주(orders)에 실제로 쌓인 선명을 빈도순으로 마스터 목록화(하드코딩 없음)
// - 정규화(_normShipKey — 괄호·공백·대소문자 차이 흡수) 후 대조해 이미 같은 배면
//   손대지 않고, 편집거리 1~2 수준의 오타만 자동 보정
// - "1호"·"2호"처럼 선명에 포함된 숫자가 다르면 실제로 다른 선박일 가능성이 높으므로
//   절대 보정하지 않음(안전 우선)
// - 편집거리가 같은 후보가 2개 이상(동점)이면 어느 쪽인지 알 수 없으므로 보정하지
//   않고 원본 유지 — "잘못된 보정보다 원본이 낫다"는 docNo/poNo와 동일한 원칙
// ══════════════════════════════════════════════════════
// v3.3.48: AI가 선명을 인식할 때 괄호() 안의 부가정보(건조연도·조선소·IMO 등)까지
// 그대로 선명에 포함시켜 오는 경우가 있어, 저장되는 선명 자체에서 괄호 부분을 제거한다.
// _normShipKey()(ui.js, 비교용 정규화)와 같은 괄호 제거 규칙을 재사용하되, 대소문자·
// 공백 정규화는 하지 않고 괄호 부분만 순수하게 걷어내 실제 저장/표시되는 값을 다듬는다.
// v3.3.51: [^)]* (첫 ')'에서 멈춤) 대신 그리디 .* 사용 — 조선소명 등에 괄호가 중첩된
// 경우(예: "SHIPYARD (ULSAN) CO LTD") 예전 방식은 안쪽 ')'에서 멈춰 바깥쪽 ')'가 잘린
// 채로 "..., 1453)"처럼 텍스트 잔재가 남았음. 그리디 매칭은 첫 '('부터 문자열의 마지막
// ')'까지를 통째로 제거해 중첩 여부와 무관하게 항상 깨끗하게 지운다.
function _stripShipParen(ship) {
  return (ship || '')
    .replace(/\(.*\)/g, '')     // 첫 '('부터 마지막 ')'까지(중첩 괄호 포함) 통째로 제거
    .replace(/\(.*$/, '')       // 짝이 안 맞는 여는 괄호 이후 전부 제거(잘린 OCR 등 방어)
    .replace(/\s+/g, ' ')       // 연속 공백 → 하나로
    .trim();
}

function _levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}
// 두 선명에 포함된 숫자 부분이 같은지 확인. "동해1호"↔"동해2호"처럼 배 번호만 다른
// 경우는 오탈자가 아니라 완전히 다른 배이므로, 숫자가 다르면 절대 자동 보정하지 않음.
function _shipDigitsMatch(a, b) {
  return (a.match(/\d+/g) || []).join(',') === (b.match(/\d+/g) || []).join(',');
}

// 최근/자주 등장하는 선명일수록 프롬프트에서 먼저 참고되도록 빈도순 정렬 + 상한(150개)으로
// 컷 — 목록이 너무 길면 프롬프트만 늘어나고 오히려 인식 정확도에 도움이 안 됨.
function _buildShipMasterList(maxCount = 150) {
  const freq = new Map();
  (orders || []).forEach(o => {
    // v3.3.50: 마스터 목록 집계 시점에 괄호 부가정보를 제거 — v3.3.48 이전 저장된 옛
    // 데이터에 괄호가 남아있어도 여기서 정리해, 괄호 유무로 같은 배가 서로 다른 항목으로
    // 갈려 빈도가 나뉘거나 자동보정 후보에 괄호가 다시 섞여 들어오는 걸 근본적으로 막는다.
    const s = _stripShipParen(o.ship || '');
    if (s) freq.set(s, (freq.get(s) || 0) + 1);
  });
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxCount).map(e => e[0]);
}

// AI가 인식한 선명(rawShip)을 마스터 목록과 대조해 오탈자 수준이면 자동 보정.
// 애매하면(후보 여러 개 동점) 절대 보정하지 않고 원본 유지.
function _correctShipName(rawShip, masterList) {
  const trimmed = (rawShip || '').trim();
  if (!trimmed || !masterList || !masterList.length) return { ship: trimmed, corrected: false };

  const normInput = _normShipKey(trimmed);
  // 정규화 기준(괄호 제거·공백 정리·대문자화)으로 이미 마스터 목록과 일치하면 그대로 사용
  if (masterList.some(m => _normShipKey(m) === normInput)) return { ship: trimmed, corrected: false };

  const threshold = trimmed.length <= 6 ? 1 : 2; // 짧은 이름은 더 엄격하게
  const candidates = [];
  masterList.forEach(m => {
    const normMaster = _normShipKey(m);
    const dist = _levenshtein(normInput, normMaster);
    if (dist > 0 && dist <= threshold && _shipDigitsMatch(normInput, normMaster)) {
      // v3.3.50: 마스터 목록은 과거(v3.3.48 이전) 저장된 원본 선명을 그대로 모아온 것이라
      // 괄호 부가정보가 남아있을 수 있음 — 후보로 쓸 때 괄호를 제거해, 오탈자 보정이 옛
      // 데이터의 괄호까지 다시 끌고 들어오지 않도록 한다.
      candidates.push({ ship: _stripShipParen(m), dist });
    }
  });
  if (!candidates.length) return { ship: trimmed, corrected: false };
  candidates.sort((a, b) => a.dist - b.dist);
  const minDist = candidates[0].dist;
  const bestCandidates = candidates.filter(c => c.dist === minDist);
  if (bestCandidates.length > 1) return { ship: trimmed, corrected: false }; // 동점 후보 → 보정 보류

  return { ship: bestCandidates[0].ship, corrected: true, original: trimmed };
}

function onDrag(e, on) {
  e.preventDefault();
  document.getElementById('uploadZone').classList.toggle('drag', on);
}
function onDrop(e) {
  e.preventDefault();
  document.getElementById('uploadZone').classList.remove('drag');
  handleFiles(e.dataTransfer.files);
}

async function handleFiles(files) {
  const _tHF = performance.now();
  if (!files.length) return;
  if (!getGeminiKey()) { setStatus('⚠️ API 키를 먼저 입력해주세요.'); return; }
  pendingOrders = [];
  document.getElementById('prev-section').style.display = 'none';
  document.getElementById('prev-cards').innerHTML       = '';
  document.getElementById('progWrap').style.display     = 'block';
  setStatus('파일 분석 중...');

  const all = [];
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) {
      setStatus('ZIP 압축 해제 중...');
      const zip = await JSZip.loadAsync(f);
      for (const [n, e] of Object.entries(zip.files)) {
        if (!e.dir && !n.startsWith('__MACOSX') && !/(^|\/)\._/.test(n) && /\.(pdf|jpg|jpeg|png|webp)$/i.test(n)) {
          const blob = await e.async('blob');
          const ext = n.split('.').pop().toLowerCase();
          const mime = ext === 'pdf' ? 'application/pdf' : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
          all.push(new File([blob], n, { type: mime }));
        }
      }
    } else {
      all.push(f);
    }
  }

  // 백그라운드 처리 유지 시작 (화면 꺼짐·앱 전환 대응)
  AppLog.newRun();
  const _tRun = performance.now();
  AppLog.add('run_start', Object.assign({ files: all.map(f => ({ name: f.name, type: f.type, kb: Math.round(f.size / 1024) })), expandMs: Math.round(_tRun - _tHF) }, AppLog.env()));
  const _tBg = performance.now();
  await BG.start();
  AppLog.add('bg_start', { ms: Math.round(performance.now() - _tBg) });

  const timings = [];   // v3.3.86: 파일별 소요시간·시도 기록
  const failedFiles = [];
  const failReasons = [];   // v3.3.72: 실패 원인을 마지막 안내문에 남기기 위해 수집
  for (let i = 0; i < all.length; i++) {
    setProgress(Math.round(((i + 0.5) / all.length) * 100));
    setStatus(`분석 중 ${i + 1}/${all.length}: ${all[i].name} (분석 중에는 다른 앱으로 나가지 마세요)`);
    window._gemLog = [];
    window._gemWinner = null;
    const _tFile = performance.now();
    let _ok = true, _errMsg = '';
    window._lastPrepMs = 0;
    try { await analyzeFile(all[i]); }
    catch(e) {
      _ok = false; _errMsg = String((e && e.message) || e).slice(0, 200);
      console.warn('[handleFiles] 파일 실패, 다음 파일로 계속:', all[i].name, e.message);
      failedFiles.push(all[i].name);
      failReasons.push(e.message === 'API_KEY_MISSING' ? 'API 키 없음' : (e.message || '알 수 없는 오류'));
    }
    timings.push({ name: all[i].name, ms: Math.round(performance.now() - _tFile), log: (window._gemLog || []).slice(), winner: window._gemWinner || null });
    { const tm = timings[timings.length - 1], api = tm.log.reduce((s, x) => s + x.ms, 0), prep = window._lastPrepMs || 0;
      AppLog.add('file_end', { name: all[i].name, ms: tm.ms, prepMs: prep, apiMs: api, otherMs: Math.max(0, tm.ms - prep - api), tries: tm.log.length, chain: tm.log.map(x => x.model.replace('gemini-', '') + ':' + x.status).join(' → '), ok: _ok, err: _errMsg, winner: window._gemWinner || null }); }
  }
  window._lastAnalyzeTimings = timings;
  AppLog.add('run_end', { totalMs: Math.round(performance.now() - _tRun), files: all.length, failed: failedFiles.length });
  AppLog.end();
  try { console.table(timings.map(t => ({ 파일: t.name, 총ms: t.ms, AIms: t.log.reduce((s, x) => s + x.ms, 0), 시도: t.log.map(x => x.model + ':' + x.status).join(' → ') }))); } catch (e) {}

  await BG.end();

  setProgress(100);
  if (pendingOrders.length > 0) {
    renderPreview();
    document.getElementById('prev-section').style.display = 'block';
    const failMsg = failedFiles.length ? ` (실패 ${failedFiles.length}건: ${failedFiles.join(', ')})` : '';
    const timeMsg = _fmtTimings(timings);
    const warnN = pendingOrders.filter(o => o._truncated || o._pagesCut).length;
    const warnMsg = warnN ? ` ⚠️ ${warnN}건은 응답 잘림/페이지 초과로 품목이 빠졌을 수 있으니 원본과 대조하세요.` : '';
    setStatus(`✅ ${pendingOrders.length}건 분석 완료. 확인 후 저장하세요.${failMsg}${warnMsg}${timeMsg}`);
  } else {
    // v3.3.72: 예전엔 개별 파일의 실제 오류(한도 초과·요청 오류·응답 없음 등)가 이 일반 문구에
    // 덮여서 원인을 알 수 없었음 — 원인을 함께 표시한다.
    const why = failReasons.length ? ` — 원인: ${[...new Set(failReasons)].slice(0, 2).join(' / ')}` : '';
    setStatus(`❌ 발주서 데이터를 찾지 못했습니다${why}`);
  }
}

async function analyzeFile(file) {
  try {
    // v3.3.35: 기존 발주 데이터에 실제로 쌓인 선명들을 AI 인식 참고 목록으로 제공
    // (선명 인식 실패·오인식 보완용). 하드코딩 없이 orders에서 매번 동적으로 구성.
    const shipMaster = _buildShipMasterList();
    const _ta = performance.now();
    AppLog.add('file_start', { name: file.name, type: file.type, kb: Math.round(file.size / 1024), ships: shipMaster.length });
    const shipHintText = shipMaster.length > 0
      ? `\n참고로 이 앱에 이미 등록된 선명 목록입니다. 글자가 흐릿하거나 애매하면 이 목록 중 가장
  유사한 것을 우선 참고하세요. 목록에 없는 새 선박이면 이 목록을 무시하고 문서에 보이는
  그대로 적으세요(목록에 억지로 끼워 맞추지 말 것): [${shipMaster.join(', ')}]`
      : '';

    const prompt = `이 문서를 분석해 아래 JSON 형식으로만 응답하세요. 코드블록 없이 순수 JSON만 출력:
{"docNo":"","date":"YYYY-MM-DD","delivery":"YYYY-MM-DD","ship":"","poNo":"","buyer":"","buyerTel":"","category":"cruise","isReturn":false,"items":[{"desc":"","code":"","qty":0,"unit":"pcs","price":0,"amount":0}],"total":0}
규칙:
- date/delivery=YYYY-MM-DD, category=cruise또는cargo
- isReturn: 문서가 반품서(RETURN, CREDIT NOTE, 반품, 수량/금액이 음수)이면 true, 일반 발주서이면 false
- 반품서인 경우 qty와 amount, total은 반드시 음수(-)로 표기
docNo·poNo 추출 규칙(중요 — 이 두 값은 발주 식별에 반드시 필요하니 문서 전체를 꼼꼼히 살펴볼 것):
- docNo(서류번호): 문서에 "서류번호"·"Document No."·"문서번호"로 표시된, 이 문서 자체의 고유
  식별 번호. 보통 문서 상단(제목 근처 또는 우측 상단)에 위치.
- poNo(거래처발주번호): 거래처(선사/발주처)가 자체적으로 부여한 주문번호. "거래처발주번호"·
  "발주번호"·"P/O No."·"PO NO"·"Order No."·"주문번호" 등으로 표시됨. 문서 상단 또는 선명 근처에
  위치하는 경우가 많으며, 슬래시(/)나 하이픈(-)이 섞인 영숫자 조합인 경우가 많음.
- docNo와 poNo는 서로 다른 값이니 절대 혼동하거나 같은 값을 넣지 말 것.
구매자(buyer)·구매자 전화번호(buyerTel) 추출 규칙:
- buyer: 문서(주로 하단)에서 "구매"·"구매담당"·"구매자"·"Buyer"·"Purchaser" 옆에 적힌 구매 담당자 이름.
  직급·소속팀이 함께 적혀 있으면 그대로 포함(예: "배미지 대리 F&B2팀"). 상단의 "담당자", 하단의 "물류" 담당자와 혼동 금지.
- buyerTel: 위 구매 담당자 줄에 함께 적힌 TEL/전화 번호(예: 051-712-8344). FAX 번호나 상단 "전화번호"(담당자 번호)로 대체 금지.
- 문서에서 확실히 보이지 않으면 추측하지 말고 빈 문자열("")로 둘 것.
- 문서에 이 라벨들이 명확하게 보이지 않으면, 절대로 다른 번호(예: 전화번호·팩스번호·페이지
  번호·품목 코드 등)로 대체하거나 추측해서 채우지 말고 반드시 빈 문자열("")로 둘 것.
  빈 값이 실제로 없는 것보다, 잘못 추측한 값이 훨씬 더 문제가 됨.
ship(선명) 추출 규칙(중요):
- "선명"·"선박명"·"Vessel"·"Vessel Name"·"V/L"·"M/V"·"S/S"·"배정선박"·"납품처" 등으로 표시된
  선박/배 이름을 찾을 것. 보통 문서 상단의 발주 정보 영역(날짜·발주번호 근처)에 위치.
- 글자가 흐릿하거나 작아도 최대한 정확히, 인쇄된 그대로(띄어쓰기·숫자·"호" 등 포함) 옮겨 적을
  것. 임의로 줄이거나 다른 표기로 바꾸거나 번역하지 말 것.
- "1호"·"2호"처럼 선박명 뒤에 붙은 숫자는 서로 다른 배를 구분하는 중요한 정보이니, 흐릿해서
  안 보이더라도 절대 다른 숫자로 추측하지 말 것 — 숫자 자체가 안 보이면 숫자를 뺀 나머지만
  적을 것(예: "골든스타1호"가 안 보이면 "골든스타"까지만).
- 선명 뒤에 괄호로 건조연도·조선소명·IMO 번호 등 부가정보가 함께 적혀 있으면(예: "OCEANA
  RIVER (2019-08, SASEBO HEAVY INDUSTRIES CO. LTD. - SASEBO, 866)") 괄호와 그 안의
  내용은 전부 빼고 배 이름만 적을 것(위 예시는 "OCEANA RIVER"만).
- 선명 자리에 아무 글자도 없거나 정말 알아볼 수 없으면(회사명·화물명 등과 헷갈리지 말고),
  추측해서 채우지 말고 빈 문자열("")로 둘 것 — 저장 전 화면에서 사용자가 직접 확인하도록
  안내됨.${shipHintText}
unit 선택 기준(중요):
- 수량 단위가 DOZ·DOZEN·다스 → unit="doz" (절대 cs/ctn으로 쓰지 말것)
- 수량 단위가 CS·CTN·BOX·CASE·박스 → unit="ctn"
- 수량 단위가 PCS·EA·낱개 → unit="pcs"
- 수량 단위가 PKT·PKG·BAG·SACHET·POUCH·봉지·봉·팩 → unit="pkt"
- 수량 단위가 TRAY·TRAYS·트레이 → unit="tray" (절대 pcs·ctn으로 바꾸지 말고, 12TRAY=1박스이므로 수량을 환산하지 말고 문서에 적힌 TRAY 수 그대로 qty에 적을 것)
- 그 외: kg/l/btl 중 해당하는 것`;

    const parts = [textPart(prompt)];
    let pdfCut = 0;
    if (file.type === 'application/pdf') {
      // v3.3.74: 텍스트 레이어가 있는 PDF는 글자를 직접 추출해 전달(숫자·번호 오독 방지, 이미지 토큰 감소로 더 빠름).
      // 1페이지 이미지는 레이아웃 참고용으로만 함께 보냄. 스캔본(텍스트 없음)은 기존 이미지 방식.
      const _tp = performance.now();
      const pdfTxt = await pdfToText(file).catch(() => '');
      AppLog.add('prep_pdf_text', { ms: Math.round(performance.now() - _tp), chars: pdfTxt.length, textMode: pdfTxt.replace(/[\s|\-]/g, '').length > 150 });
      if (pdfTxt.replace(/[\s|\-]/g, '').length > 150) {
        parts.push(textPart('아래는 PDF에서 직접 추출한 텍스트입니다(열 구분 " | "). 서류번호·수량·금액 등 숫자는 이 텍스트를 그대로 옮기세요. 첨부 이미지는 1페이지 레이아웃 참고용입니다:\n' + pdfTxt.slice(0, 30000)));
        const _ti = performance.now();
        const _im = await pdfToImages(file, IMAGE_MAX_PX, 1);
        _im.forEach(d => parts.push(imagePart(d)));
        AppLog.add('prep_pdf_image', { ms: Math.round(performance.now() - _ti), pages: window._lastPdfPages, imgKB: Math.round(_im.reduce((s, d) => s + d.length, 0) / 1024), mode: '텍스트+1페이지' });
      } else {
        const _ti = performance.now();
        const pages = await pdfToImages(file);
        pages.forEach(dataUrl => parts.push(imagePart(dataUrl)));
        AppLog.add('prep_pdf_image', { ms: Math.round(performance.now() - _ti), pages: window._lastPdfPages, sent: pages.length, imgKB: Math.round(pages.reduce((s, d) => s + d.length, 0) / 1024), mode: '이미지(텍스트 없음)' });
        if (window._lastPdfPages > PDF_MAX_PAGES) pdfCut = window._lastPdfPages;
      }
    } else {
      // 이미지 리사이즈 후 전송 (대용량 오류 방지)
      const _ti = performance.now();
      const dataUrl = await resizeImage(file, IMAGE_MAX_PX, IMAGE_QUALITY);
      AppLog.add('prep_image', { ms: Math.round(performance.now() - _ti), imgKB: Math.round(dataUrl.length / 1024) });
      parts.push(imagePart(dataUrl));
    }

    window._lastPrepMs = Math.round(performance.now() - _ta);
    AppLog.add('prompt_ready', { prepMs: window._lastPrepMs, promptChars: prompt.length, parts: parts.length });
    const _tg = performance.now();
    let txt = await callGeminiHedged(parts, 8000);
    AppLog.add('gemini_done', { ms: Math.round(performance.now() - _tg), textLen: txt.length, finish: window._geminiLastFinish });   // v3.3.72: 4000 → 8000 (품목이 많은 발주서에서 JSON이 잘리지 않도록 여유)

    // 코드블록 제거 후 { } 범위만 추출
    txt = txt.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    const s = txt.indexOf('{'), e = txt.lastIndexOf('}');
    if (s !== -1 && e !== -1 && e > s) txt = txt.slice(s, e + 1);

    let parsed;
    try {
      parsed = JSON.parse(txt);
    } catch (parseErr) {
      // JSON이 잘린 경우 복구 시도
      try {
        let fixed = txt;
        const cut = fixed.lastIndexOf('},');
        if (cut > 0) fixed = fixed.slice(0, cut + 1);   // 마지막 불완전 품목 제거
        fixed = fixed.replace(/,\s*$/, '');
        const opens = (fixed.match(/\[/g)||[]).length - (fixed.match(/\]/g)||[]).length;
        const openb = (fixed.match(/\{/g)||[]).length - (fixed.match(/\}/g)||[]).length;
        for (let i = 0; i < opens; i++) fixed += ']';
        for (let i = 0; i < openb; i++) fixed += '}';
        parsed = JSON.parse(fixed);
        parsed._truncated = true;
        AppLog.add('json_recovered', { items: (parsed.items || []).length });   // 미리보기 안내문에 표시
        console.warn('[analyzer] JSON 복구 성공(일부 품목 누락 가능)');
      } catch (e2) {
        console.warn('[analyzer] JSON 파싱 실패:', parseErr.message, '\n원본:', txt);
        throw new Error('AI 응답을 파싱할 수 없습니다. 다시 시도해주세요. (' + parseErr.message + ')');
      }
    }
    // v3.3.81: 구매자·전화번호 정리 (화면·tel 링크에 안전하게 쓰도록 허용 문자만 남김)
    parsed.buyer    = String(parsed.buyer || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    parsed.buyerTel = String(parsed.buyerTel || '').replace(/[^\d\-+() ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
    // v3.3.74: 날짜 형식 검증(잘못된 값이 정렬·화면·HTML에 들어가지 않도록)
    const _isoD = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '').trim()) ? String(v).trim() : '';
    parsed.date = _isoD(parsed.date); parsed.delivery = _isoD(parsed.delivery);
    // 반품서 판별: AI가 isReturn 반환 OR total이 음수 OR 모든 items qty가 음수
    const aiIsReturn  = !!parsed.isReturn;
    const totalNeg    = (parsed.total || 0) < 0;
    const allQtyNeg   = (parsed.items || []).length > 0 && (parsed.items || []).every(i => (i.qty || 0) < 0);
    const isReturnDoc = aiIsReturn || totalNeg || allQtyNeg;

    if (isReturnDoc) {
      // 반품서: 고유 id 부여 (원본 발주서와 분리), deliveryStatus='returned'로 저장
      parsed.id             = 'RET-' + (sanitizeId(parsed.docNo) || Date.now()) + '-' + Date.now();
      parsed.isReturn       = true;
      parsed.deliveryStatus = 'returned';
      parsed._retMig        = true;  // 생성 시점에 이미 올바른 상태이므로 이후 자동 보정 대상에서 제외
      // total/amount 음수 보정 (AI가 양수로 반환한 경우 강제 음수화)
      if ((parsed.total || 0) > 0) parsed.total = -Math.abs(parsed.total);
      (parsed.items || []).forEach(i => {
        if ((i.qty    || 0) > 0) i.qty    = -Math.abs(i.qty);
        if ((i.amount || 0) > 0) i.amount = -Math.abs(i.amount);
      });
      parsed.returnAmount = Math.abs(parsed.total);
      parsed.returnedDate = parsed.date || '';
    } else {
      // v3.3.17: id를 서류번호만으로 만들면, 거래처가 서류번호를 재사용해 만든
      // "완전히 다른 날짜의 새 발주"가 기존 발주와 같은 id를 갖게 되어 저장 시
      // 조용히 무시되는 문제가 있었음(방금 _findDupMatch에 추가한 발주일자 조건과
      // 어긋남) — 서류번호+발주일자 조합으로 id를 만들어 이 둘을 맞춤.
      const _docNoTrim = (parsed.docNo || '').trim();
      parsed.id = _docNoTrim
        ? (sanitizeId(_docNoTrim + '_' + (parsed.date || '')) || ('UP-' + Date.now()))
        : ('UP-' + Date.now());
      parsed.isReturn       = false;
      parsed.deliveryStatus = 'pending';
      parsed.returnAmount   = 0;
    }
    // v3.3.96: AI가 TRAY 단위를 TRAY/Trays/트레이 등으로 다르게 적어도 'tray' 하나로 통일 (박스 환산 12TRAY=1박스)
    (parsed.items || []).forEach(i => { if (_isTrayUnit(i.unit)) i.unit = 'tray'; });
    parsed.source        = 'upload';
    if (pdfCut) parsed._pagesCut = pdfCut;
    parsed.fileName      = file.name;
    parsed.category      = parsed.category || 'cargo';
    parsed.deliveredDate = '';
    parsed.returnedDate  = parsed.returnedDate || '';
    parsed.cancelledDate = '';
    parsed.updatedAt     = Date.now();
    // v3.3.48: AI가 선명 뒤에 괄호로 붙여오는 부가정보(건조연도·조선소·IMO 등) 제거 —
    // 자동보정(마스터 목록 대조)보다 먼저 적용해, 괄호가 섞인 채로 오탈자 대조가
    // 엉키지 않도록 한다.
    parsed.ship = _stripShipParen(parsed.ship);
    // v3.3.35: 선명 자동 보정 — 마스터 목록과 대조해 오탈자 수준이면 정확한 철자로 교정
    const _shipCorrection = _correctShipName(parsed.ship, shipMaster);
    if (_shipCorrection.corrected) {
      parsed.ship               = _shipCorrection.ship;
      parsed._shipAutoCorrected = true;
      parsed._shipOriginal      = _shipCorrection.original;
    }
    // 선명 누락 플래그
    parsed._shipMissing  = !parsed.ship || !parsed.ship.trim();
    pendingOrders.push(parsed);

  } catch(e) {
    console.error('[analyzer] 분석 오류:', e);
    const msg = e.message === 'API_KEY_MISSING' ? '⚠️ API 키를 먼저 입력해주세요.' : '❌ ' + (e.message || '분석 실패');
    setStatus(msg);
    throw e;
  }
}

// ── 이미지 리사이즈 (Canvas 활용, 대용량 이미지 → API 오류 방지) ──
function resizeImage(file, maxPx, quality) {
  return new Promise((res, rej) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width: w, height: h } = img;
      if (w <= maxPx && h <= maxPx && file.size <= 1024 * 1024) {
        // 리사이즈·압축 불필요 → 원본 base64 그대로
        const r = new FileReader();
        r.onload  = () => res(r.result);
        r.onerror = () => rej(new Error('read fail'));
        r.readAsDataURL(file);
        return;
      }
      const ratio = Math.min(1, maxPx / w, maxPx / h);
      w = Math.round(w * ratio);
      h = Math.round(h * ratio);
      const canvas = document.createElement('canvas');
      canvas.width  = w;
      canvas.height = h;
      const cx = canvas.getContext('2d');
      // v3.3.98: JPEG는 투명을 지원하지 않아 투명 PNG가 검은 배경이 되어 검은 글씨가 안 보였다 — 흰색으로 먼저 채운다
      cx.fillStyle = '#fff';
      cx.fillRect(0, 0, w, h);
      cx.drawImage(img, 0, 0, w, h);
      res(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('이미지 로드 실패')); };
    img.src = url;
  });
}

async function pdfToImages(file, maxPx = IMAGE_MAX_PX, maxPages = PDF_MAX_PAGES) {
  if (!window.pdfjsLib) throw new Error('PDF 렌더링 라이브러리 로드 실패');
  const buf    = await file.arrayBuffer();
  const pdf    = await pdfjsLib.getDocument({ data: buf }).promise;
  window._lastPdfPages = pdf.numPages;
  const n = Math.min(pdf.numPages, maxPages);
  const images = [];
  for (let i = 1; i <= n; i++) {
    const page = await pdf.getPage(i);
    // v3.3.57 FIX: 기존엔 scale:1.8로 한 번 확대한 viewport의 width/height로
    // "최대 크기 제한(maxPx)"을 다시 나눠서, 최종 scale이 의도한 것보다 약
    // 1.8배(면적 기준 약 3.2배) 작게 나오던 버그. 원본(scale:1, 72dpi 기준) 크기를
    // 기준으로 계산해야 maxPx 한도까지 제대로 확대된다 — 특히 표가 빽빽하고
    // 글자가 작은 문서(거래명세서 등)에서 인식률이 크게 떨어지는 원인이었음.
    const base  = page.getViewport({ scale: 1 });
    // 최대 크기 제한 (API 오류 방지) — 1.8배까지는 확대하되 maxPx를 넘지 않도록
    const scale = Math.min(1.8, maxPx / Math.max(base.width, base.height));
    const vp2   = page.getViewport({ scale });
    const canvas   = document.createElement('canvas');
    canvas.width   = vp2.width;
    canvas.height  = vp2.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp2 }).promise;
    images.push(canvas.toDataURL('image/jpeg', IMAGE_QUALITY));
  }
  return images;
}

// v3.3.74: PDF 텍스트 레이어 추출 — y좌표가 비슷한 조각을 한 줄로 묶고 x순으로 " | " 구분
// v3.3.86: 소요시간 요약 — 총 시간 중 AI 응답/기타(PDF 준비·재시도 대기)를 나눠 보여 느린 원인을 구분
function _fmtTimings(ts) {
  if (!ts || !ts.length) return '';
  const sec = v => (v / 1000).toFixed(1) + '초';
  const one = t => {
    const ai = Math.min(t.ms, t.log.reduce((s, x) => s + x.ms, 0)), n = t.log.length;   // 동시 요청이면 합이 총 시간보다 클 수 있어 상한 처리
    let s = `총 ${sec(t.ms)} (AI ${sec(ai)} · 기타 ${sec(Math.max(0, t.ms - ai))}`;
    if (n > 1) s += ` · 시도 ${n}회 ${t.log.map(x => x.status).join('→')}`;
    if (t.winner) s += ` · 결과: ${t.winner}`; else if (n) s += ` · ${t.log[n - 1].model}`;
    return s + ')';
  };
  if (ts.length === 1) return `\n⏱ ${one(ts[0])}`;
  const sum = ts.reduce((s, t) => s + t.ms, 0), slow = ts.slice().sort((a, b) => b.ms - a.ms)[0];
  return `\n⏱ 총 ${sec(sum)} · 파일당 평균 ${sec(sum / ts.length)}\n가장 오래 걸린 파일 ${slow.name}: ${one(slow)}`;
}

async function pdfToText(file) {
  if (!window.pdfjsLib) return '';
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  const out = [];
  for (let p = 1; p <= Math.min(pdf.numPages, 10); p++) {
    const tc = await (await pdf.getPage(p)).getTextContent();
    const rows = [];
    tc.items.forEach(it => {
      if (!it.str || !it.str.trim()) return;
      const y = it.transform[5], x = it.transform[4];
      let r = rows.find(r => Math.abs(r.y - y) < 3);
      if (!r) { r = { y, cells: [] }; rows.push(r); }
      r.cells.push({ x, s: it.str.trim() });
    });
    rows.sort((a, b) => b.y - a.y);
    out.push(`--- 페이지 ${p} ---\n` + rows.map(r => r.cells.sort((a, b) => a.x - b.x).map(c => c.s).join(' | ')).join('\n'));
  }
  return out.join('\n');
}

function renderPreview() {
  document.getElementById('prev-cards').innerHTML = pendingOrders.map((o, idx) => {
    // 반품서는 중복 판별 대상에서 완전히 제외
    const isReturnDoc  = !!o.isReturn;
    const dupReturn    = isReturnDoc ? _findDupReturn(o) : null;   // v3.3.95: 같은 반품서 재업로드 감지
    const shipMissing  = !!o._shipMissing;
    const shipCorrected = !!o._shipAutoCorrected; // v3.3.35: 기존 선박명으로 자동 보정됐는지
    const dupMatch = _findDupMatch(o);
    const isDup = !!dupMatch;
    // v3.3.39: 서류번호·발주번호는 같은데 발주일자만 다른 경우 — 병합 대상은 아니지만
    // "같은 문서를 재스캔했는데 AI가 날짜를 다르게 읽었을 가능성"을 사용자에게 알려줌
    const looseMatch = (!isDup && !isReturnDoc) ? _findNumberOnlyMatch(o) : null;
    const isLooseDup = !!looseMatch;
    const docOnly = (!isDup && !isReturnDoc) ? _findDocSamePoDiff(o) : null;  // v3.3.79

    // v3.3.16: 중복 사유(어느 필드가 기존 어떤 발주와 겹쳤는지)를 사람이 읽을 수 있게 구성
    const dupFieldLabel = dupMatch ? (dupMatch.field === 'docNo' ? '서류번호' : '거래처발주번호') : '';
    const dupValue      = dupMatch ? (dupMatch.field === 'docNo' ? dupMatch.order.docNo : dupMatch.order.poNo) : '';
    const dupShip       = dupMatch ? (dupMatch.order.ship || '선명없음') : '';
    const looseFieldLabel = looseMatch ? (looseMatch.field === 'docNo' ? '서류번호' : '거래처발주번호') : '';
    const looseValue      = looseMatch ? (looseMatch.field === 'docNo' ? looseMatch.order.docNo : looseMatch.order.poNo) : '';
    const looseShip       = looseMatch ? (looseMatch.order.ship || '선명없음') : '';
    const looseExistDate  = looseMatch ? (looseMatch.order.date || '미상') : '';

    // 뱃지: 반품서 / 선명누락 / 중복 / 번호일치·날짜다름 / 신규
    const statusBadgeHtml = isReturnDoc
      ? `<span class="badge b-returned" style="margin-left:4px;">↩️ 반품서</span>`
      : shipMissing
        ? `<span class="badge" style="background:#fee2e2;color:#991b1b;margin-left:4px;">⚠️ 선명 누락</span>`
        : isDup
          ? `<span class="badge" style="background:#fef3c7;color:#92400e;margin-left:4px;" title="${escapeHtml(dupFieldLabel)}(${escapeHtml(dupValue)})가 '${escapeHtml(dupShip)}' 발주와 동일">⚠️ 중복</span>`
          : isLooseDup
            ? `<span class="badge" style="background:#e0e7ff;color:#3730a3;margin-left:4px;" title="${escapeHtml(looseFieldLabel)}(${escapeHtml(looseValue)})가 '${escapeHtml(looseShip)}' 발주와 동일하지만 발주일자가 다름(기존 ${escapeHtml(looseExistDate)})">🔎 번호일치·날짜다름</span>`
            : `<span class="badge" style="background:#dcfce7;color:#15803d;margin-left:4px;">신규</span>`;

    // 카드 테두리: 반품서=빨강, 선명누락=주황-빨강, 중복=노랑, 번호일치·날짜다름=인디고, 신규=기본
    const cardStyle = isReturnDoc
      ? 'border:2px solid #dc2626;background:#fff5f5;'
      : shipMissing
        ? 'border:2px solid #f97316;background:#fff7ed;'
        : isDup
          ? 'border:2px solid #f59e0b;background:#fffbeb;'
          : isLooseDup
            ? 'border:2px solid #6366f1;background:#eef2ff;'
            : '';

    // 안내 메시지 — 중복인 경우 어느 필드가 어떤 기존 발주와 겹쳤는지 구체적으로 표시
    const infoMsg = (isReturnDoc && dupReturn)
      ? `<div style="font-size:11px;color:#92400e;background:#fde68a;border-radius:6px;padding:5px 8px;grid-column:1/-1;">⚠️ 이미 등록된 반품서와 서류번호·날짜·금액·수량이 모두 같습니다("${escapeHtml(dupReturn.order.ship || '선명없음')}"). 저장 시 <b>중복 등록은 건너뜁니다</b> — 별개의 반품이라면 제거 후 서류번호나 날짜를 확인하세요.</div>`
      : isReturnDoc
      ? `<div style="font-size:11px;color:#991b1b;background:#fee2e2;border-radius:6px;padding:5px 8px;grid-column:1/-1;">↩️ 반품서로 인식되었습니다. 기존 발주서는 유지되고 반품 내역으로 별도 추가됩니다.</div>`
      : shipMissing
        ? `<div style="font-size:11px;color:#9a3412;background:#ffedd5;border-radius:6px;padding:5px 8px;grid-column:1/-1;">⚠️ AI가 선명을 인식하지 못했습니다. 저장 전 선명을 직접 확인하거나 수정 후 저장하세요.</div>`
        : isDup
          ? `<div style="font-size:11px;color:#92400e;background:#fde68a;border-radius:6px;padding:5px 8px;grid-column:1/-1;">⚠️ <b>${escapeHtml(dupFieldLabel)}</b>(${escapeHtml(dupValue)})가 기존 발주 "<b>${escapeHtml(dupShip)}</b>"와 동일합니다. 제거하거나 저장 시 기존 데이터를 덮어씁니다.</div>`
          : isLooseDup
            ? `<div style="font-size:11px;color:#3730a3;background:#e0e7ff;border-radius:6px;padding:5px 8px;grid-column:1/-1;">🔎 <b>${escapeHtml(looseFieldLabel)}</b>(${escapeHtml(looseValue)})가 기존 발주 "<b>${escapeHtml(looseShip)}</b>"와 동일하지만 발주일자가 다릅니다(기존 ${escapeHtml(looseExistDate)} / 이번 ${escapeHtml(o.date||'미상')}). 같은 문서를 다시 올린 것이라면 발주일자를 확인해주세요 — 지금 저장하면 별개 발주로 새로 추가됩니다.</div>`
            : docOnly
              ? `<div style="font-size:11px;color:#166534;background:#dcfce7;border-radius:6px;padding:5px 8px;grid-column:1/-1;">➕ 서류번호(${escapeHtml(o.docNo || '')})는 기존 발주 "<b>${escapeHtml(docOnly.order.ship || '선명없음')}</b>"와 같지만 <b>발주번호·내용이 달라</b> 별도 발주로 추가됩니다. (기존 발주번호: ${escapeHtml(docOnly.order.poNo || '없음')} · 기존 총액: \u20a9${Number(docOnly.order.total || 0).toLocaleString()})</div>`
              : '';

    const totalStyle = isReturnDoc ? 'color:#dc2626;font-weight:700;' : '';
    // 선명 입력창 — 선명 누락/오인식 시 이 자리에서 바로 수정 후 전체 저장 가능
    const shipInputHtml = `<input type="text" class="prev-ship" id="pship-${idx}"
      value="${escapeHtml(o.ship || '')}" placeholder="선명 입력" enterkeyhint="done"
      onchange="updatePendingShip(${idx}, this.value)"
      style="border:${shipMissing ? '1.5px solid #f97316' : '1px solid transparent'};
             border-radius:6px;padding:2px 6px;margin:-2px -6px;min-width:0;
             background:${shipMissing ? '#fff7ed' : 'transparent'};
             color:${shipMissing ? '#f97316' : 'inherit'};
             font-family:inherit;
             font-style:${shipMissing ? 'italic' : 'normal'};">`;
    // v3.3.35: 선명이 기존 선박명으로 자동 보정된 경우, 원래 AI가 읽은 값을 함께 보여줘서
    // 사용자가 잘못된 보정이면 바로 확인하고 고칠 수 있게 함
    const shipCorrectedNote = shipCorrected
      ? `<div style="font-size:10px;color:#0369a1;grid-column:1/-1;">🔧 자동보정: "${escapeHtml(o._shipOriginal)}" → "${escapeHtml(o.ship)}" (다르면 위에서 직접 수정)</div>`
      : '';
    // v3.3.29: 서류번호·거래처발주번호도 AI가 놓치거나 잘못 읽는 경우가 있어,
    // 선명과 동일하게 이 자리에서 바로 확인·수정할 수 있도록 입력창으로 변경
    // (거래처발주번호는 기존엔 미리보기에 아예 표시되지 않았음)
    const docNoMissing = !(o.docNo || '').trim();
    const poNoMissing  = !(o.poNo  || '').trim();
    const docNoInputHtml = `<input type="text" class="prev-docno" id="pdocno-${idx}"
      value="${escapeHtml(o.docNo || '')}" placeholder="서류번호 없음 — 확인 필요" enterkeyhint="done"
      onchange="updatePendingDocNo(${idx}, this.value)"
      style="border:${docNoMissing ? '1.5px solid #f97316' : '1px solid transparent'};
             border-radius:4px;padding:1px 4px;margin:-1px -4px;width:100%;box-sizing:border-box;
             background:${docNoMissing ? '#fff7ed' : 'transparent'};
             color:${docNoMissing ? '#f97316' : 'inherit'};
             font-family:inherit;font-size:inherit;
             font-style:${docNoMissing ? 'italic' : 'normal'};">`;
    const poNoInputHtml = `<input type="text" class="prev-pono" id="ppono-${idx}"
      value="${escapeHtml(o.poNo || '')}" placeholder="발주번호 없음 — 확인 필요" enterkeyhint="done"
      onchange="updatePendingPoNo(${idx}, this.value)"
      style="border:${poNoMissing ? '1.5px solid #f97316' : '1px solid transparent'};
             border-radius:4px;padding:1px 4px;margin:-1px -4px;width:100%;box-sizing:border-box;
             background:${poNoMissing ? '#fff7ed' : 'transparent'};
             color:${poNoMissing ? '#f97316' : 'inherit'};
             font-family:inherit;font-size:inherit;
             font-style:${poNoMissing ? 'italic' : 'normal'};">`;

    return `
    <div class="prev-card" id="pcard-${idx}" style="${cardStyle}">
      <div class="prev-head">
        ${shipInputHtml}
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          ${badge(o.category)}${statusBadgeHtml}
          <button onclick="removePending(${idx})" style="background:#fee2e2;border:none;border-radius:6px;color:#dc2626;font-size:12px;font-weight:700;padding:3px 8px;cursor:pointer;flex-shrink:0;">✕ 제거</button>
        </div>
      </div>
      <div class="prev-meta">
        <div><span class="pm-label">서류번호</span>${docNoInputHtml}</div>
        <div><span class="pm-label">발주번호</span>${poNoInputHtml}</div>
        <div><span class="pm-label">구매자</span><input type="text" value="${escapeHtml(o.buyer || '')}" placeholder="없음" enterkeyhint="done" onchange="updatePendingField(${idx},'buyer',this.value)" style="border:1px dashed #cbd5e1;border-radius:4px;padding:1px 4px;margin:-1px -4px;width:100%;box-sizing:border-box;background:transparent;font-family:inherit;font-size:inherit;"></div>
        <div><span class="pm-label">전화번호</span><input type="tel" value="${escapeHtml(o.buyerTel || '')}" placeholder="없음" enterkeyhint="done" onchange="updatePendingField(${idx},'buyerTel',this.value)" style="border:1px dashed #cbd5e1;border-radius:4px;padding:1px 4px;margin:-1px -4px;width:100%;box-sizing:border-box;background:transparent;font-family:inherit;font-size:inherit;"></div>
        <div><span class="pm-label">발주일자</span>${escapeHtml(o.date) || '-'}</div>
        <div><span class="pm-label">납기일자</span>${escapeHtml(o.delivery) || '-'}</div>
        <div><span class="pm-label">총액</span><strong style="${totalStyle}">${fmt(o.total)}</strong></div>
        ${shipCorrectedNote}
        ${infoMsg}
      </div>
      <table class="prev-table">
        <thead><tr><th>품목</th><th>수량</th><th>박스</th><th>단가</th><th>금액</th></tr></thead>
        <tbody>
          ${(o.items || []).map(i => {
            const boxWarn = _boxRatioWarning(i);
            return `<tr>
            <td>${escapeHtml(i.desc) || '-'}</td>
            <td style="font-family:monospace;${(i.qty||0)<0?'color:#dc2626;':''}">${fmtQ(i)}</td>
            <td style="font-family:monospace;${(i.qty||0)<0?'color:#dc2626;':''}${boxWarn ? 'color:#c2410c;font-weight:700;background:#fff7ed;' : ''}"${boxWarn ? ` title="${escapeHtml(boxWarn)}"` : ''}>${formatBoxCount(calcItemBoxCount(i))}${boxWarn ? ' ⚠️' : ''}</td>
            <td style="font-family:monospace;">${i.price ? '\u20a9' + Number(i.price).toLocaleString() : '-'}</td>
            <td style="font-family:monospace;font-weight:700;${(i.amount||0)<0?'color:#dc2626;':''}">${i.amount ? '\u20a9' + Number(i.amount).toLocaleString() : '-'}</td>
          </tr>${boxWarn ? `<tr><td colspan="5" style="font-size:10px;color:#9a3412;background:#ffedd5;padding:5px 8px;">${escapeHtml(boxWarn)}</td></tr>` : ''}`;
          }).join('')}
          <tr class="total-row">
            <td colspan="3">TOTAL</td>
            <td colspan="2" style="${isReturnDoc?'color:#dc2626;':''}">${fmt(o.total)}</td>
          </tr>
        </tbody>
      </table>
    </div>`;
  }).join('');

  // 상태 메시지 — 선명누락 / 중복 / 번호일치·날짜다름 / 반품서 건수 표시
  const shipMissingCnt = pendingOrders.filter(o => o._shipMissing).length;
  const dupCnt = pendingOrders.filter(o => _isDupOfSaved(o)).length;
  const looseDupCnt = pendingOrders.filter(o => !o.isReturn && !_isDupOfSaved(o) && _findNumberOnlyMatch(o)).length;
  const retCnt = pendingOrders.filter(o => o.isReturn).length;
  const parts  = [];
  if (shipMissingCnt > 0) parts.push(`🚢 선명 누락 ${shipMissingCnt}건`);
  if (dupCnt > 0)         parts.push(`⚠️ 중복 ${dupCnt}건`);
  if (looseDupCnt > 0)    parts.push(`🔎 번호일치·날짜다름 ${looseDupCnt}건`);
  if (retCnt > 0)         parts.push(`↩️ 반품서 ${retCnt}건`);
  if (parts.length > 0) {
    setStatus(`📋 ${pendingOrders.length}건 확인 중 — ${parts.join(' · ')}. 확인 후 저장하세요.`);
  } else {
    setStatus(`✅ ${pendingOrders.length}건 분석 완료. 확인 후 저장하세요.`);
  }
}

// 미리보기 카드에서 선명을 직접 입력/수정했을 때 반영 (AI가 선명을 인식 못한 경우 등)
function updatePendingShip(idx, val) {
  if (!pendingOrders[idx]) return;
  const trimmed = String(val || '').trim();
  pendingOrders[idx].ship = trimmed;
  pendingOrders[idx]._shipMissing = !trimmed;
  pendingOrders[idx]._shipAutoCorrected = false; // v3.3.35: 사용자가 직접 고쳤으니 자동보정 안내는 제거
  renderPreview();
}

// v3.3.29: 서류번호·발주번호도 미리보기에서 바로 수정 가능 — 중복 판정(_findDupMatch)이
// 두 값 모두를 사용하므로, 값이 바뀌면 중복 배지도 다시 계산되도록 전체 재렌더링
function updatePendingDocNo(idx, val) {
  if (!pendingOrders[idx]) return;
  pendingOrders[idx].docNo = String(val || '').trim();
  renderPreview();
}

function updatePendingField(idx, key, val) {
  if (!pendingOrders[idx] || (key !== 'buyer' && key !== 'buyerTel')) return;
  const v = String(val || '').replace(/\s+/g, ' ').trim();
  pendingOrders[idx][key] = key === 'buyerTel' ? v.replace(/[^\d\-+() ]/g, '').slice(0, 30) : v.slice(0, 60);
  renderPreview();
}

function updatePendingPoNo(idx, val) {
  if (!pendingOrders[idx]) return;
  pendingOrders[idx].poNo = String(val || '').trim();
  renderPreview();
}

function removePending(idx) {
  pendingOrders.splice(idx, 1);
  if (pendingOrders.length === 0) {
    document.getElementById('prev-section').style.display = 'none';
    setStatus('분석 결과가 없습니다. 파일을 다시 업로드해주세요.');
  } else {
    renderPreview();
    setStatus(`📋 ${pendingOrders.length}건 확인 중. 확인 후 저장하세요.`);
  }
}

// v3.3.80: 재분석 병합 시 납품 진행량(deliveredBoxes·배송 이력)을 이어받아도 되는지 — 품명·수량·단위가 모두 같을 때만
function _sameItemsForCarry(a, b) {
  if (a.length !== b.length) return false;
  const n = s => String(s || '').toUpperCase().replace(/\s+/g, '');
  return a.every((it, i) => n(it.desc) === n(b[i].desc) && (Number(it.qty) || 0) === (Number(b[i].qty) || 0) && n(it.unit) === n(b[i].unit));
}

function saveAll() {
  let added = 0, updated = 0, returnAdded = 0, returnSkipped = 0;
  pendingOrders.forEach(newOrder => {
    delete newOrder._truncated; delete newOrder._pagesCut;
    // 반품서: 항상 신규 추가 (기존 발주서 덮어쓰기 금지)
    if (newOrder.isReturn) {
      // v3.3.95: 같은 반품서를 다시 올린 경우 이중 차감 방지를 위해 건너뜀
      if (_findDupReturn(newOrder)) { returnSkipped++; return; }
      orders.push({ ...newOrder, updatedAt: Date.now() });
      returnAdded++;
      return;
    }
    // 일반 발주서: 미리보기 중복 판정(_findDupMatch)과 동일한 기준으로 겹치는
    // 기존 건을 찾아 업데이트, 없으면 신규 추가. 이전엔 서류번호만 보고 찾아서
    // 거래처가 서류번호를 재사용해 만든 완전히 다른(날짜가 다른) 새 발주를
    // 저장할 때 기존 건 데이터를 통째로 덮어써버릴 위험이 있었음 — 이제 미리보기와
    // 완전히 같은 로직(날짜까지 일치해야 동일 건)을 타므로 그 위험이 없음.
    const match = _findDupMatch(newOrder);
    if (match) {
      const idx  = orders.indexOf(match.order);
      const prev = orders[idx];
      // v3.3.32: 재분석 시 newOrder.items가 통째로 새 배열이라 기존 품목의 부분납품
      // 진행량(deliveredBoxes)이 사라지던 문제 수정. 품목 개수가 그대로면 같은 순서로
      // 대응된다고 보고 진행량을 이어받는다(개수가 바뀌면 안전하게 매칭할 기준이 없어
      // 이어받지 않되, 아래에서 deliveryStatus를 재계산해 모순을 방지).
      // v3.3.33: 같은 조건으로 날짜별 배송 이력(deliveryEvents)도 함께 이어받는다.
      if (!newOrder.buyer && prev.buyer) newOrder.buyer = prev.buyer;
      if (!newOrder.buyerTel && prev.buyerTel) newOrder.buyerTel = prev.buyerTel;
      if (prev.items && newOrder.items && _sameItemsForCarry(prev.items, newOrder.items)) {  // v3.3.80: 품목 내용(품명·수량·단위)이 같을 때만 납품 진행량 이어받음
        newOrder.items.forEach((it, i) => {
          if (prev.items[i] && prev.items[i].deliveredBoxes) it.deliveredBoxes = prev.items[i].deliveredBoxes;
        });
        if (Array.isArray(prev.deliveryEvents) && prev.deliveryEvents.length) {
          newOrder.deliveryEvents = prev.deliveryEvents.map(ev => ({ date: ev.date, perItem: { ...ev.perItem } }));
        }
      }
      orders[idx] = {
        ...newOrder,
        id:             prev.id,              // 병합해도 원래 발주의 id는 유지(재분석해도 안 바뀌게)
        deliveryStatus: prev.deliveryStatus,
        deliveryNote:   prev.deliveryNote,
        returnAmount:   prev.returnAmount,
        partialAmount:  prev.partialAmount,
        deliveredDate:  prev.deliveredDate,   // 재분석으로 납품일자가 초기화되는 것 방지
        returnedDate:   prev.returnedDate,    // 반품일자도 동일하게 보존
        cancelledDate:  prev.cancelledDate,   // 발주취소일자도 동일하게 보존
        archived:       prev.archived,        // 재분석으로 보관 상태가 풀리는 것 방지
        updatedAt:      Date.now()
      };
      // v3.3.32: 부분납품 상태였다면 재분석된 품목 기준으로 상태 재확인
      // (품목 개수가 바뀌어 진행량을 이어받지 못한 경우 등 → 미납품으로 파생될 수 있음)
      if (orders[idx].deliveryStatus === 'partial') {
        const derivedStatus = _deriveDeliveryStatusFromItems(orders[idx]);
        orders[idx].deliveryStatus = derivedStatus;
        if (derivedStatus === 'pending') {
          orders[idx].deliveredDate = '';
          _clearDeliveryEvents(orders[idx]); // v3.3.33
        }
      }
      updated++; return;
    }
    // v3.3.79: id(서류번호_발주일자)가 기존 발주와 겹치지만 중복이 아닌 경우(발주번호만 다름) 조용히 버려지지 않도록 발주번호를 붙여 고유 id 생성
    if (orders.find(x => x.id === newOrder.id)) {
      const base = sanitizeId(newOrder.id + '_' + (newOrder.poNo || '').trim());
      let nid = base, k = 2;
      while (orders.find(x => x.id === nid)) nid = base + '-' + (k++);
      newOrder.id = nid;
    }
    orders.push({ ...newOrder, updatedAt: Date.now() }); added++;
  });
  save();
  clearPrev();
  const msg = [
    added       ? `✅ ${added}건 신규 추가`    : '',
    updated     ? `🔄 ${updated}건 업데이트`   : '',
    returnAdded ? `↩️ ${returnAdded}건 반품 등록` : '',
    returnSkipped ? `⏭️ 중복 반품서 ${returnSkipped}건 건너뜀` : '',
  ].filter(Boolean).join(' · ');
  toast(msg || '저장 완료');
  renderAll();
  setStatus('✅ 저장 완료. 다음 발주서를 등록해주세요.');
}

function clearPrev() {
  pendingOrders = [];
  document.getElementById('prev-section').style.display = 'none';
  document.getElementById('progWrap').style.display     = 'none';
  setStatus('');
  const input = document.getElementById('fileInput');
  if (input) input.value = '';  // 같은 파일 재선택 가능하도록 초기화
}

function setProgress(p) { document.getElementById('progBar').style.width = p + '%'; }
function setStatus(m)   { document.getElementById('upStatus').textContent = m; }
