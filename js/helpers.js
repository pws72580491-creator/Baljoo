// ══════════════════════════════════════════════════════
// helpers.js  —  순수 유틸리티 (DOM 의존 없음)
// ══════════════════════════════════════════════════════

// ── XSS 방어: HTML 이스케이프 ──
function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g,  '&amp;')
    .replace(/</g,  '&lt;')
    .replace(/>/g,  '&gt;')
    .replace(/"/g,  '&quot;')
    .replace(/'/g,  '&#x27;');
}

// ── ID 안전화 ──
// 발주 id는 AI가 업로드된 파일에서 추출한 서류번호(docNo)를 그대로 사용하는데,
// docNo는 신뢰할 수 없는 외부 텍스트라 HTML 속성이나 onclick="...('${id}')" 같은
// 인라인 이벤트 핸들러 문자열을 깨뜨릴 수 있는 문자(따옴표/꺾쇠괄호/백슬래시/개행)를
// 포함할 수 있다. id 생성 시점에 한 번만 제거해 모든 사용처를 원천적으로 보호한다.
function sanitizeId(str) {
  // v3.3.95: '&' 도 제거 — onclick="f('x&#39;);...')" 처럼 HTML 엔티티가 속성 파싱 단계에서
  // 따옴표로 디코딩되어 JS 문자열을 탈출하는 경로를 막는다.
  return String(str || '').replace(/[<>"'`\\\r\n&]/g, '');
}

// v3.3.95: 이미 저장돼 있거나 Firebase/백업에서 복원된 id·날짜는 sanitizeId()를 거치지 않았을 수 있다.
// 인라인 onclick="...('${id}')" 에 그대로 들어가는 값이라, 로드 시점(storage.js load())에 한 번 정리해
// 수십 곳의 출력 지점을 일일이 고치지 않고도 원천 차단한다. 정상 id(영숫자·_-. 등)는 그대로 둔다.
const _UNSAFE_ID_RE = /[<>"'`\\\r\n]|&(?:#|[a-z]+;)/i;
function _hash36(s) {
  let h = 5381; s = String(s);
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
function _safeLoadedId(id) {
  if (typeof id !== 'string' || !_UNSAFE_ID_RE.test(id)) return id;
  // 같은 원본 id는 항상 같은 결과(목록 간 일관성) + 서로 다른 원본끼리 충돌하지 않도록 해시 접미사
  return (sanitizeId(id) || 'ID') + '~' + _hash36(id);
}
function _cleanDateStr(s) {
  if (typeof s !== 'string') return s;
  return s.replace(/[^0-9A-Za-z\-\/.: ]/g, '');
}
// 발주 1건의 id·날짜 계열 필드를 정리(제자리 수정). 변경이 있었으면 true.
function sanitizeOrderFields(o) {
  if (!o || typeof o !== 'object') return false;
  let changed = false;
  const setIf = (k, v) => { if (o[k] !== v) { o[k] = v; changed = true; } };
  if (typeof o.id === 'string') setIf('id', _safeLoadedId(o.id));
  ['date', 'deliveredDate', 'returnedDate', 'cancelledDate'].forEach(k => {
    if (typeof o[k] === 'string') setIf(k, _cleanDateStr(o[k]));
  });
  if (Array.isArray(o.deliveryEvents)) {
    o.deliveryEvents.forEach(ev => {
      if (ev && typeof ev.date === 'string') {
        const c = _cleanDateStr(ev.date);
        if (c !== ev.date) { ev.date = c; changed = true; }
      }
    });
  }
  return changed;
}

// ── 안전한 JSON 파싱 ──
function safeParse(txt, fallback = null) {
  try {
    return JSON.parse(txt);
  } catch (e) {
    console.warn('[safeParse] 파싱 실패:', e.message);
    return fallback;
  }
}

// ── 오늘 날짜 (YYYY-MM-DD, 로컬 기준) ──
function todayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// ── 포맷 ──
const fmt  = n => (n != null && n !== '') ? '₩' + Number(n).toLocaleString() : '-';
// v3.3.95: fmtQ는 HTML 템플릿 전용이므로 단위를 이스케이프한다 (AI·복원 데이터의 unit이 태그를 포함해도 안전)
const fmtQ = i => i.qty ? `${Number(i.qty).toLocaleString()} ${escapeHtml(displayUnit(i.unit)) || ''}` : '-';

// ── 배지 HTML ──
const badge = c => {
  if (c === 'cruise') return '<span class="badge b-cruise">크루즈</span>';
  if (c === 'cargo')  return '<span class="badge b-cargo">카고</span>';
  if (c === 'return') return '<span class="badge b-returned">반품</span>';
  return '<span class="badge b-manual">직접입력</span>';
};

const statusBadge = s => {
  if (s === 'delivered') return '<span class="badge b-delivered">납품완료</span>';
  if (s === 'partial')   return '<span class="badge b-partial">🚚 부분납품</span>';
  if (s === 'returned')  return '<span class="badge b-returned">반품</span>';
  if (s === 'cancelled') return '<span class="badge b-cancelled">🚫 발주취소</span>';
  return '<span class="badge b-pending">미납품</span>';
};

// ── 박스 계산 ──
// v3.3.96: TRAY(트레이) 단위 — 12TRAY = 1박스. 예전엔 'tray'가 어떤 규칙에도 없어(getBoxDivisor가 null)
// TRAY 단위 품목은 박스 수가 0으로 계산됐고, AI가 단위를 pcs/ctn 등 엉뚱한 값으로 바꿔 적으면 수량이 그대로
// 박스(ctn) 또는 360분의 1(pcs)로 잘못 환산됐다.
const TRAY_PER_BOX = 12;
function _isTrayUnit(unit) {
  const u = String(unit || '').toLowerCase().replace(/[\s.\-_]/g, '');
  return u === 'tray' || u === 'trays' || u === '트레이';
}
function getBoxDivisor(unit) {
  if (!unit) return null;
  if (_isTrayUnit(unit)) return TRAY_PER_BOX;   // 12TRAY = 1박스
  const u = String(unit).toLowerCase().trim().replace(/[^a-z]/g, '');

  // CTN / BOX / CASE / CARTON → qty = 박스 수 (1:1)
  if (u === 'ctn' || u === 'case' || u === 'carton' || u === 'box' || u === 'ct') return 1;

  // PKT / PKG / BAG / SACHET / POUCH (봉지) → 10봉지 = 1박스
  if (u === 'pkt' || u === 'pkg' || u === 'bag' || u === 'sachet' || u === 'pouch') return 10;

  // DOZ / DOZEN → 30doz = 1박스
  if (u.startsWith('doz') || u === 'dozen') return 30;

  // CS / PC / PCS / EA / PIECE → 360pcs = 1박스  (cs는 pcs와 동일 취급)
  if (u === 'cs' || u.startsWith('pc') || u === 'pcs' || u === 'ea' || u === 'each' || u === 'piece' || u === 'pieces') return 360;

  return null;
}

// 깐메추리알(절임/통조림) 여부 판단: BRINE/PEELED/깐 포함
function _isQuailBrine(item) {
  const d = String(item.desc || '').toUpperCase();
  return (d.includes('QUAIL') || d.includes('메추리')) &&
         (d.includes('BRINE') || d.includes('PEELED') || d.includes('깐') ||
          d.includes('PICKLED') || d.includes('SALTED'));
}

// 생메추리알 여부 판단 (QUAIL/메추리 포함, 단 깐메추리 제외)
function _isQuailEgg(item) {
  const d = String(item.desc || '').toUpperCase();
  const isQuail = d.includes('QUAIL') || d.includes('메추리');
  return isQuail && !_isQuailBrine(item);
}

function calcItemBoxCount(item) {
  // boxes 필드가 직접 있으면 우선 사용
  if (item.boxes != null && Number(item.boxes) > 0) return Number(item.boxes);

  // 단위가 box/ctn/case/carton이면 qty = 박스 수 (1:1) — 생메추리 포함 모든 품목
  const unitNorm = String(item.unit || '').toLowerCase().replace(/[^a-z]/g, '');
  const isBoxUnit = unitNorm === 'box' || unitNorm === 'ctn' || unitNorm === 'case' || unitNorm === 'carton' || unitNorm === 'ct';
  if (isBoxUnit) {
    return Number(item.qty) || 0;
  }

  // PKT/PKG/BAG/SACHET/POUCH 단위 — 10pkt = 1박스 (봉지 단위)
  const isPktUnit = unitNorm === 'pkt' || unitNorm === 'pkg' || unitNorm === 'bag'
                 || unitNorm === 'sachet' || unitNorm === 'pouch';
  if (isPktUnit) return (Number(item.qty) || 0) / 10;

  // v3.3.96: TRAY 단위 — 12TRAY = 1박스 (생메추리 포함 모든 품목. 아래 메추리 pcs/doz 특례·desc 패턴보다 먼저 적용해야
  // TRAY 수량이 480pcs·360EA 같은 낱개 기준으로 다시 나눠지지 않음. 반품서 음수 qty도 그대로 처리)
  if (_isTrayUnit(item.unit)) return (Number(item.qty) || 0) / TRAY_PER_BOX;

  // 생메추리알 특별 처리: pcs → 480pcs=1박스 / doz → 40doz=1박스 (반품서 음수 qty도 처리)
  if (_isQuailEgg(item)) {
    const qty = Number(item.qty) || 0;
    if (qty !== 0) {
      const u = unitNorm;
      const isDoz = u.startsWith('doz') || u === 'dozen';
      return qty / (isDoz ? 40 : 480);
    }
  }

  // 일반 품목: desc에서 "NNN PCS/BOX" 또는 "NNN DOZ/BOX" 패턴 파싱
  // ⚠️ 반드시 품목의 실제 단위(unit)와 패턴이 가리키는 단위가 일치할 때만 적용.
  // 예) unit=doz(다스)인데 desc에 "360EA/BOX"라고 적혀있어도, 이는 낱개(EA) 기준
  // 정보라서 다스 수량(qty)을 그대로 나누면 12배 축소된 잘못된 값이 나옴
  // (2,100doz ÷ 360 = 5.8박스 — 잘못됨. 실제로는 30doz=360EA=1박스이므로 70박스가 맞음).
  if (!isBoxUnit && item.desc) {
    const isEaLikeUnit  = unitNorm === 'cs' || unitNorm.startsWith('pc') || unitNorm === 'pcs'
                        || unitNorm === 'ea' || unitNorm === 'each' || unitNorm === 'piece' || unitNorm === 'pieces';
    const isDozLikeUnit = unitNorm.startsWith('doz') || unitNorm === 'dozen';

    // v3.3.95: "1,200EA/BOX" 같은 천단위 쉼표 표기를 200이 아닌 1200으로 읽도록 쉼표 허용
    // v3.3.98: 쉼표는 3자리 그룹일 때만 천단위로 본다("3,24PCS/BOX"를 324로 오독하지 않도록)
    const mPcs = String(item.desc).match(/(\d{1,3}(?:,\d{3})+|\d+)\s*(?:PCS|EA)[\s\/]*(?:BOX|CTN|CS|CASE)/i);
    if (mPcs && isEaLikeUnit) {
      const perBox = Number(String(mPcs[1]).replace(/,/g, ''));
      if (perBox > 0 && item.qty) return Number(item.qty) / perBox;
    }
    const mDoz = String(item.desc).match(/(\d{1,3}(?:,\d{3})+|\d+)\s*(?:DOZ|DOZEN)[\s\/]*(?:BOX|CTN|CS|CASE)/i);
    if (mDoz && isDozLikeUnit) {
      const perBox = Number(String(mDoz[1]).replace(/,/g, ''));
      if (perBox > 0 && item.qty) return Number(item.qty) / perBox;
    }
  }

  const d = getBoxDivisor(item.unit);
  if (!d || !item.qty) return 0;
  return Number(item.qty) / d;
}

// 품목 설명(desc)에서 파싱한 "NNN DOZ/BOX" · "NNN PCS/BOX" 배수가 이 앱의
// 표준 배수(DOZ 30 / PCS·EA 360)와 3배 이상 차이나면 경고 메시지를 반환한다.
// AI가 원본 발주서 숫자를 잘못 읽었을 가능성(예: "30"→"300" 0 오인식)을
// 저장 전 미리보기 단계에서 사용자에게 알리기 위함 — 값을 임의로 고치지는 않음.
function _boxRatioWarning(item) {
  // v3.3.96: TRAY 단위인데 품목설명에 "NN TRAY/BOX"가 12가 아닌 값으로 적혀 있으면 안내(값은 고치지 않음 — 앱 기준 12TRAY=1박스)
  if (item && item.desc && _isTrayUnit(item.unit)) {
    const mt = String(item.desc).match(/(\d{1,3}(?:,\d{3})+|\d+)\s*TRAYS?[\s\/]*(?:BOX|CTN|CS|CASE)/i);
    const n = mt ? Number(mt[1].replace(/,/g, '')) : 0;
    if (n > 0 && n !== TRAY_PER_BOX) {
      return `⚠️ 품목설명 "${mt[0]}" 인식 — 앱은 ${TRAY_PER_BOX}TRAY=1박스로 계산합니다. 원본 발주서의 박스당 TRAY 수를 확인해주세요.`;
    }
    return null;
  }
  if (!item || !item.desc || _isQuailEgg(item)) return null;
  const unitNorm = String(item.unit || '').toLowerCase().replace(/[^a-z]/g, '');
  const isBoxUnit = unitNorm === 'box' || unitNorm === 'ctn' || unitNorm === 'case' || unitNorm === 'carton' || unitNorm === 'ct';
  if (isBoxUnit) return null;

  const isEaLikeUnit  = unitNorm === 'cs' || unitNorm.startsWith('pc') || unitNorm === 'pcs'
                      || unitNorm === 'ea' || unitNorm === 'each' || unitNorm === 'piece' || unitNorm === 'pieces';
  const isDozLikeUnit = unitNorm.startsWith('doz') || unitNorm === 'dozen';

  const mPcs = isEaLikeUnit  ? String(item.desc).match(/(\d{1,3}(?:,\d{3})+|\d+)\s*(?:PCS|EA)[\s\/]*(?:BOX|CTN|CS|CASE)/i)   : null;
  const mDoz = isDozLikeUnit ? String(item.desc).match(/(\d{1,3}(?:,\d{3})+|\d+)\s*(?:DOZ|DOZEN)[\s\/]*(?:BOX|CTN|CS|CASE)/i) : null;
  const m = mPcs || mDoz;
  if (!m) return null;

  const parsed   = Number(String(m[1]).replace(/,/g, ''));
  const standard = getBoxDivisor(mPcs ? 'pcs' : 'doz'); // 360 or 30
  if (!parsed || !standard) return null;

  const ratio = parsed / standard;
  if (ratio >= 3 || ratio <= 1 / 3) {
    const unitLabel = mPcs ? '개' : '다스';
    return `⚠️ 품목설명 "${m[0]}" 인식 — 통상 박스당 ${standard}${unitLabel}인데 ${parsed}${unitLabel}로 읽혔습니다. 원본 발주서를 확인해주세요.`;
  }
  return null;
}

function formatBoxCount(bc) {
  if (!bc) return '0박스';
  return (bc % 1 === 0) ? `${bc}박스` : `${bc.toFixed(1)}박스`;
}

// v3.3.75: 깐메추리 재고 표시 — 박스(소수) → 'N박스 M봉지' (10봉지=1박스)
function formatBrineCount(bc) { return formatPktCount(Math.round((Number(bc) || 0) * 10)); }

// pkt(봉지) 단위 품목용 표시: 박스 + 나머지 봉지
// 예) qty=25pkt → 2박스 5봉지 / qty=10pkt → 1박스 / qty=3pkt → 3봉지
function formatPktCount(qty) {
  const q = Number(qty) || 0;
  if (q === 0) return '0봉지';
  const sign  = q < 0 ? '-' : '';
  const abs   = Math.abs(q);
  const boxes = Math.floor(abs / 10);
  const pkts  = abs % 10;
  if (boxes > 0 && pkts > 0) return `${sign}${boxes}박스 ${pkts}봉지`;
  if (boxes > 0)              return `${sign}${boxes}박스`;
  return `${sign}${pkts}봉지`;
}

// 품목의 단위가 pkt 계열인지 판별
function _isPktUnit(unit) {
  const u = String(unit || '').toLowerCase().replace(/[^a-z]/g, '');
  return u === 'pkt' || u === 'pkg' || u === 'bag' || u === 'sachet' || u === 'pouch';
}

// v3.3.96: tray 단위 표시 — 박스 + 나머지 TRAY. 예) 30TRAY → 2박스 6TRAY / 12TRAY → 1박스 / 5TRAY → 5TRAY
function formatTrayCount(qty) {
  const q = Number(qty) || 0;
  if (q === 0) return '0TRAY';
  const sign  = q < 0 ? '-' : '';
  const abs   = Math.abs(q);
  const boxes = Math.floor(abs / TRAY_PER_BOX + 1e-9);
  const rem   = Math.round((abs - boxes * TRAY_PER_BOX) * 100) / 100;
  if (boxes > 0 && rem > 0) return `${sign}${boxes}박스 ${rem}TRAY`;
  if (boxes > 0)             return `${sign}${boxes}박스`;
  return `${sign}${rem}TRAY`;
}

// 품목 박스 문자열 표시 (pkt 품목은 박스+봉지, tray 품목은 박스+TRAY 혼합, 일반은 박스)
function formatItemBoxStr(item) {
  if (_isTrayUnit(item.unit)) {
    const q = Number(item.qty) || 0;
    return q ? formatTrayCount(q) : '';
  }
  if (_isPktUnit(item.unit)) {
    const q = Number(item.qty) || 0;
    return q ? formatPktCount(q) : '';
  }
  const bc = calcItemBoxCount(item);
  return bc ? formatBoxCount(bc) : '';
}

// v3.3.38: deliveryNote에는 사용자가 직접 입력한 메모 외에, 납품사진 자동확인 시
// 시스템이 덧붙이는 "[납품사진 자동확인]" 태그가 섞여 있을 수 있다(예: "긴급 [납품사진 자동확인]").
// 목록 미리보기(📝)에는 자동으로 붙은 태그는 노출할 필요가 없고 사람이 직접 쓴 메모만
// 보여주는 게 맞으므로, 이 태그를 제거한 "순수 수동 메모"만 뽑아내는 헬퍼.
function manualDeliveryNote(note) {
  return (note || '').replace(/\[납품사진 자동확인\]/g, '').trim();
}

// ctn/case/carton/box 단위는 화면에 'box'로 통일 표시
// pkt/pkg/bag 단위는 '봉지'로 통일 표시
function displayUnit(unit) {
  if (!unit) return '';
  const u = String(unit).toLowerCase().replace(/[^a-z]/g, '');
  if (u === 'ctn' || u === 'case' || u === 'carton' || u === 'ct') return 'box';
  if (u === 'pkt' || u === 'pkg' || u === 'bag' || u === 'sachet' || u === 'pouch') return '봉지';
  if (_isTrayUnit(unit)) return 'TRAY';   // v3.3.96: tray/trays/트레이 표기 통일
  return unit; // pcs, doz 등은 그대로
}

function calcOrderBoxes(order) {
  return (order.items || []).reduce((s, i) => s + calcItemBoxCount(i), 0);
}

// ══════════════════════════════════════════════════════
// v3.3.28: 부분납품(partial delivery) — 품목별 진행 상황 추적
// ══════════════════════════════════════════════════════
// item.deliveredBoxes: 이 품목에서 지금까지 실제로 배송된 박스 수(누적).
// undefined/0 = 아직 없음, calcItemBoxCount(item)와 같거나 크면 완료.
// 항상 0 ~ 해당 품목 전체 박스 수 사이로 clamp해서 사용한다.
function calcItemDeliveredBoxes(item) {
  const total = calcItemBoxCount(item);
  const d = Number(item.deliveredBoxes) || 0;
  return Math.max(0, Math.min(d, total));
}

function calcOrderDeliveredBoxes(order) {
  return (order.items || []).reduce((s, i) => s + calcItemDeliveredBoxes(i), 0);
}

// ══════════════════════════════════════════════════════
// v3.3.99: 부분납품 발주 — 미납 품목 강조 표시용 헬퍼 (화면 표시 전용)
// 박스 수 계산·집계는 기존 calcItemBoxCount / calcItemDeliveredBoxes를 그대로 쓴다.
// ══════════════════════════════════════════════════════
function calcItemRemainBoxes(item) {
  return Math.max(0, calcItemBoxCount(item) - calcItemDeliveredBoxes(item));
}

// 박스 수를 품목 단위에 맞는 문자열로 표시 (pkt → 'N봉지', TRAY → 'N TRAY', 그 외 → 'N박스')
function formatItemBoxesByUnit(item, boxes) {
  const b = Math.max(0, Number(boxes) || 0);
  if (b <= 0) return '';
  const total = calcItemBoxCount(item);
  const totalQty = Number(item.qty) || 0;
  // pkt(10봉지=1박스)·TRAY(12TRAY=1박스)는 박스 수를 원래 단위 수량으로 되돌려 표시
  if (total > 0 && (_isPktUnit(item.unit) || _isTrayUnit(item.unit))) {
    const qty = Math.round((b / total) * totalQty * 100) / 100;
    return _isPktUnit(item.unit) ? formatPktCount(qty) : formatTrayCount(qty);
  }
  return formatBoxCount(b);
}
function formatItemRemainStr(item) {
  return formatItemBoxesByUnit(item, calcItemRemainBoxes(item));
}
function formatItemDeliveredStr(item) {
  return formatItemBoxesByUnit(item, calcItemDeliveredBoxes(item));
}

// 부분납품(partial) 발주일 때만 품목별 상태를 돌려준다.
// 'unmet' = 전량 미납(done 0) · 'partial' = 일부 납품·잔여 있음 · 'done' = 납품 완료
// 'none' = 부분납품 발주가 아니거나 박스 수를 계산할 수 없는 품목(기존 표시 그대로)
function getPartialItemState(item, order) {
  if (!order || order.deliveryStatus !== 'partial') return 'none';
  const total = calcItemBoxCount(item);
  if (!(total > 0)) return 'none';
  const done = calcItemDeliveredBoxes(item);
  if (done <= 0) return 'unmet';
  if (total - done <= 0) return 'done';
  return 'partial';
}

// 발주총액 중 "지금까지 배송된 박스 비율만큼"의 금액 — 품목별로 계산해 합산
// (품목마다 단가가 다를 수 있어 전체 박스 비율이 아니라 품목별 비율로 계산해야 정확함)
function calcPartialDeliveredAmount(order) {
  return (order.items || []).reduce((s, i) => {
    const total = calcItemBoxCount(i);
    if (total <= 0) return s;
    const done = calcItemDeliveredBoxes(i);
    return s + (Number(i.amount) || 0) * (done / total);
  }, 0);
}

// 품목별 deliveredBoxes 값들을 보고 발주 전체 상태를 판정한다.
// 반환: 'pending'(전혀 없음) | 'partial'(일부만) | 'delivered'(전부 완료)
function _deriveDeliveryStatusFromItems(order) {
  const items = order.items || [];
  if (!items.length) return 'pending';
  const totalBoxes = items.reduce((s, i) => s + calcItemBoxCount(i), 0);
  const doneBoxes  = calcOrderDeliveredBoxes(order);
  if (totalBoxes <= 0 || doneBoxes <= 0) return 'pending';
  if (doneBoxes >= totalBoxes) return 'delivered';
  return 'partial';
}

// ── 반품건 재고 처리 보정 ──
// "수동 반품처리"(isReturn=false, deliveryStatus='returned')는 원래 "납품완료 → 반품"
// 흐름을 전제로, 이미 나간 재고가 되돌아온 것으로 보고 박스 수를 마이너스로 잡는다.
// 그런데 상세 모달의 "반품 처리" 버튼은 미납품 상태에서도 눌러 곧바로 반품으로 전환할 수 있어
// (납품완료를 거친 적이 없으면 deliveredDate가 비어있음), 이 경우 실제로는 재고가 나간 적이
// 없는데도 "반품으로 돌아온 재고"로 잘못 가산되는 문제가 있었다.
// → 납품완료 이력 없이(=deliveredDate 없이) 바로 반품 처리된 건은 "phantom return"으로 보고
//    박스/재고 집계에서는 0으로 처리한다 (금액·표시는 그대로 유지, 재고 수치만 보정).
function _isPhantomReturn(o) {
  return o.deliveryStatus === 'returned' && !o.isReturn && !o.deliveredDate;
}

// 박스/재고 집계 전용 부호: 납품완료 = +1, phantom 반품(납품 이력 없음) = 0.
// v3.3.41: 반품(수동 반품·업로드 반품서 모두)은 발주목록의 "반품 확인" 체크가 될 때까지는
// 재고에 반영하지 않도록 변경(사용자 요청 — 실물 회수를 직접 확인하기 전엔 재고 수치를
// 섣불리 바꾸고 싶지 않다는 것). _isReturnChecked()는 ui.js에 있지만 이 함수는 항상
// 렌더링 시점(전체 스크립트 로드 후)에만 호출되므로 파일 순서와 무관하게 안전하게 참조된다
// (다른 헬퍼들과 마찬가지로 별도 존재 확인 없이 직접 호출 — 코드베이스 전반의 관례와 통일).
//   - 수동 반품(isReturn=false): 미확인 → 아직 '납품' 상태로 취급(+1, 반품 이전과 동일),
//     확인 → 반품 반영(-1, 기존 로직).
//   - 업로드 반품서(isReturn=true, 수량·금액이 이미 음수로 기록됨): 미확인 → 영향 없음(0,
//     이 레코드 자체가 반품 전용이라 "이전 상태"가 없으므로 0이 자연스러운 기본값),
//     확인 → 그대로 반영(+1, 이미 음수인 값을 그대로 통과시켜 재고에서 차감).
function _boxSign(o) {
  if (_isPhantomReturn(o)) return 0;
  if (o.deliveryStatus !== 'returned') return 1;
  const confirmed = _isReturnChecked(o.id);
  if (o.isReturn) return confirmed ? 1 : 0;
  return confirmed ? -1 : 1;
}

// 발주 전체가 실제로 재고/집계에 기여하는 박스 수(부호 포함) — '부분납품'은
// 지금까지 배송된 만큼만, 그 외(납품완료/반품)는 기존 규칙(calcOrderBoxes * _boxSign) 그대로.
// 미납품/발주취소는 항상 0(실제 박스 이동이 없으므로) — 호출부에서 미리 걸러주지
// 않아도 안전하도록 방어적으로 처리.
function calcOrderImpactBoxes(order) {
  if (!['delivered', 'partial', 'returned'].includes(order.deliveryStatus)) return 0;
  const bc = (order.deliveryStatus === 'partial') ? calcOrderDeliveredBoxes(order) : calcOrderBoxes(order);
  return bc * _boxSign(order);
}

// 품목 하나가 실제로 재고/집계에 기여하는 박스 수(부호 포함) — order를 함께 받아
// 'partial'이면 그 품목의 배송분만, 아니면 전체 박스 수를 사용. 미납품/발주취소는 0.
function _itemImpactBoxes(item, order) {
  if (!['delivered', 'partial', 'returned'].includes(order.deliveryStatus)) return 0;
  const bc = (order.deliveryStatus === 'partial') ? calcItemDeliveredBoxes(item) : calcItemBoxCount(item);
  return bc * _boxSign(order);
}

// v3.3.95: 반품금액(양수) 단일 기준 — 화면(통계·납품현황·반품목록)과 엑셀 내보내기가 서로 다른 식
// (`returnAmount ?? total` / `isReturn ? |total| : ...`)을 따로 쓰던 것을 하나로 통일.
function calcReturnAmount(o) {
  if (!o) return 0;
  if (o.isReturn) return Math.abs(Number(o.total) || 0);                 // 업로드 반품서: total이 음수
  return o.returnAmount ?? Math.abs(Number(o.total) || 0);              // 수동 반품: returnAmount는 양수
}

// ── 실납품금액 계산 ──
function calcNetDelivery(order) {
  const total = order.total || 0;
  if (order.deliveryStatus === 'delivered') return total;
  if (order.deliveryStatus === 'partial') return calcPartialDeliveredAmount(order);
  if (order.deliveryStatus === 'returned') {
    // 업로드된 반품서(isReturn=true): total이 이미 음수
    if (order.isReturn) return total;
    // 수동 반품 처리: returnAmount는 양수, 음수로 반환
    // v3.3.95: -0 이 '₩-0'으로 표시되지 않게 0으로 정규화
    const v = -(order.returnAmount ?? Math.abs(total));
    return v === 0 ? 0 : v;
  }
  // 발주취소(cancelled) 건은 항상 0 — 모든 집계에서 제외
  return 0;
}

// ══════════════════════════════════════════════════════
// v3.3.33: 부분납품 배송 이력(deliveryEvents) — 여러 날짜에 걸친 부분납품을
// 날짜별로 정확히 재고/납품현황에 반영하기 위한 이력 기록.
// ══════════════════════════════════════════════════════
// order.deliveryEvents: [{ date:'YYYY-MM-DD', perItem:{ '0':30, '2':10 } }, ...]
// 각 이벤트는 "그 날짜에 추가로(증분) 배송된 박스 수"를 품목 배열 인덱스별로 기록한다
// (누적값이 아님 — item.deliveredBoxes가 누적값이고, deliveryEvents는 그 누적이
//  어느 날짜에 얼마씩 쌓였는지의 이력). 반품/발주취소/미납품으로 되돌아가면
// 이력을 초기화한다(반품은 기존처럼 deliveredDate 하나로 처리되는 별도 흐름 유지).

// 이전 배송량(prevBoxesArr, 품목 배열과 같은 순서) → 새 배송량(nextBoxesArr)의
// 차이를 dateVal 날짜의 이벤트로 기록(같은 날짜에 여러 번 저장하면 그 날짜 이벤트에 합산).
function _recordDeliveryDelta(order, dateVal, prevBoxesArr, nextBoxesArr) {
  if (!dateVal) return;
  const items = order.items || [];
  const deltaByIdx = {};
  let hasDelta = false;
  items.forEach((it, i) => {
    const prev = Number(prevBoxesArr[i]) || 0;
    const next = Number(nextBoxesArr[i]) || 0;
    const delta = next - prev;
    if (delta) { deltaByIdx[i] = delta; hasDelta = true; }
  });
  if (!hasDelta) return;
  if (!Array.isArray(order.deliveryEvents)) order.deliveryEvents = [];
  let ev = order.deliveryEvents.find(e => e.date === dateVal);
  if (!ev) { ev = { date: dateVal, perItem: {} }; order.deliveryEvents.push(ev); }
  Object.keys(deltaByIdx).forEach(i => {
    ev.perItem[i] = (Number(ev.perItem[i]) || 0) + deltaByIdx[i];
  });
  // 델타가 상쇄돼 0이 된 항목/이벤트는 정리
  order.deliveryEvents = order.deliveryEvents
    .map(e => ({ date: e.date, perItem: Object.fromEntries(Object.entries(e.perItem || {}).filter(([,v]) => v)) }))
    .filter(e => Object.keys(e.perItem).length > 0);
}

function _clearDeliveryEvents(order) {
  order.deliveryEvents = [];
}

// 발주 1건을 "날짜별 배송 기록(record)"으로 펼친다.
// - deliveryEvents 이력이 있으면(납품완료/부분납품만 해당) 그 이력 기준으로 여러
//   날짜에 걸친 레코드를 반환.
// - 이력이 없으면(과거 데이터·반품·발주취소 등) 기존 방식대로 deliveredDate/date
//   하나에 전량을 담은 레코드 1개를 반환(하위호환 — 반품 부호 포함).
// 레코드: { order, date, perItemBoxes:{idx:박스수}, boxes(합계), amt(그 날짜분 금액) }
function _deliveryRecordsFor(order) {
  const items = order.items || [];
  const useHistory = ['delivered', 'partial'].includes(order.deliveryStatus)
                    && Array.isArray(order.deliveryEvents) && order.deliveryEvents.length > 0;

  if (useHistory) {
    const used = {};  // v3.3.80: 품목별로 이력 누적이 그 품목의 총 박스를 넘지 못하게 제한
    return order.deliveryEvents.map(ev => {
      const perItemBoxes = {};
      let boxes = 0, amt = 0;
      Object.keys(ev.perItem || {}).forEach(idx => {
        const it = items[Number(idx)];
        if (!it) return; // 수정으로 사라진 품목(방어적 처리)
        const totalB = calcItemBoxCount(it);
        let b = Number(ev.perItem[idx]) || 0;
        if (totalB > 0) b = Math.min(b, Math.max(0, totalB - (used[idx] || 0)));
        if (!b) return;
        used[idx] = (used[idx] || 0) + b;
        perItemBoxes[idx] = b;
        boxes += b;
        if (totalB > 0) amt += (Number(it.amount) || 0) * (b / totalB);
      });
      return { order, date: ev.date, perItemBoxes, boxes, amt: Math.round(amt) };
    }).filter(r => r.boxes);
  }

  if (!['delivered', 'partial', 'returned'].includes(order.deliveryStatus)) return [];
  const d = order.deliveredDate || order.date || '미상';
  const perItemBoxes = {};
  items.forEach((it, i) => { perItemBoxes[i] = _itemImpactBoxes(it, order); });
  return [{ order, date: d, perItemBoxes, boxes: calcOrderImpactBoxes(order), amt: calcNetDelivery(order) }];
}

// ── 발주서 중복 판정 (업로드 미리보기 등, 발주 1건 vs 저장된 전체 목록) ──
// v3.3.15: 서류번호(docNo) 또는 거래처발주번호(poNo)가 저장된 발주와 하나라도
// 같으면 중복으로 통일. 이전엔 docNo·poNo가 둘 다 없을 때 "선명+날짜 일치"를
// 예비 기준으로 썼는데, 선명은 더 이상 중복 판정에 쓰지 않기로 해서 제거함
// (그런 경우 비교할 기준이 없는 것으로 보고 중복 판정하지 않음).
// analyzer.js의 renderPreview()에서 이 함수 하나만 참조하도록 정리 —
// 이전엔 같은 조건식이 두 군데(카드별 뱃지 / 상단 건수 집계)에 따로 박혀 있어
// 기준을 바꿀 때 한쪽만 고치고 놓치기 쉬웠음.
//
// v3.3.16: 어느 필드(docNo/poNo)가 어떤 기존 발주와 겹쳤는지까지 반환하도록
// _findDupMatch()로 확장. 화면엔 서류번호만 보이는데 실제로는 안 보이는
// 거래처발주번호 쪽이 겹쳐서 중복 판정되는 경우, 사용자가 "왜 중복이라는데
// 서류번호로 검색하면 안 나오지?"라며 헷갈리는 문제가 있었음 — 매칭된
// 필드·값·상대 발주를 그대로 보여주면 바로 확인 가능해짐.
//
// v3.3.17: 발주일자 일치까지 조건에 추가, 반품서는 비교 대상(x)에서도 제외.
// 실사용 중 거래처가 서류번호·거래처발주번호를 재사용해 완전히 다른 날짜의
// 새 발주를 넣었는데도 "이미 등록됨"으로 잘못 뜨는 사례 발견— 번호가 같아도
// 발주일자가 다르면 별개 건으로 판단하도록 함. 또한 이전엔 x(비교 대상)에서
// 반품서를 걸러내지 않아서, 원본 발주와 그 반품서가 같은 서류번호를 공유할 때
// (반품서는 원본 번호를 그대로 참조) 배열 순서에 따라 반품서 쪽이 매칭되어
// 엉뚱한 상대가 표시되거나(안내문구) saveAll()에서 잘못 덮어써질 수 있었음.
function _findDupMatch(o) {
  if (o.isReturn) return null;
  const oDoc = (o.docNo || '').trim();
  const oPo  = (o.poNo  || '').trim();
  if (!oDoc && !oPo) return null;
  for (const x of orders) {
    if (x.isReturn) continue;         // 반품서는 원본 서류번호를 그대로 참조 — 비교 대상에서 제외
    if (x.date !== o.date) continue;  // 번호가 같아도 발주일자가 다르면 별개 건
    const xDoc = (x.docNo || '').trim();
    const xPo  = (x.poNo  || '').trim();
    // v3.3.79: 서류번호가 같아도 발주번호가 서로 다르면(양쪽 다 값이 있을 때) 별개의 발주 — 덮어쓰지 않음
    const poDiff = !!(oPo && xPo && _normNo(oPo) !== _normNo(xPo));
    // v3.3.80: 발주번호가 한쪽에 없어 비교 불가한 경우, 내용(총액·수량)이 다르면 다른 발주일 가능성이 커서 덮어쓰지 않음
    const contentDiffers = !(oPo && xPo) && !_sameContent(o, x);
    if (oDoc && xDoc && xDoc === oDoc && !poDiff && !contentDiffers) return { order: x, field: 'docNo' };
    if (oPo  && xPo  && _normNo(xPo) === _normNo(oPo)) return { order: x, field: 'poNo' };
  }
  return null;
}
function _sameContent(a, b) {
  if (Math.abs((Number(a.total) || 0) - (Number(b.total) || 0)) < 1) return true;
  const q = o => (o.items || []).map(i => Number(i.qty) || 0).join(',');
  return q(a) === q(b);
}
// v3.3.79: 발주번호 비교용 정규화(대소문자·공백·하이픈 차이 무시)
function _normNo(s) { return String(s || '').toUpperCase().replace(/[\s\-_.]/g, ''); }
// 서류번호·발주일자는 같은데 발주번호만 달라 '별도 발주'로 추가되는 경우(미리보기 안내용)
function _findDocSamePoDiff(o) {
  if (o.isReturn) return null;
  const oDoc = (o.docNo || '').trim(), oPo = (o.poNo || '').trim();
  if (!oDoc) return null;
  for (const x of orders) {
    if (x.isReturn || x.date !== o.date) continue;
    if ((x.docNo || '').trim() !== oDoc) continue;
    const xPo = (x.poNo || '').trim();
    if (oPo && xPo && _normNo(xPo) !== _normNo(oPo)) return { order: x };          // 발주번호 다름
    if (!(oPo && xPo) && !_sameContent(o, x)) return { order: x };                // 번호 비교 불가 + 내용(총액·수량) 다름
  }
  return null;
}
// v3.3.95: 반품서 중복 업로드 감지 — 반품서는 id에 Date.now()가 들어가고 saveAll()이 항상 신규 추가해서,
// 같은 반품서를 두 번 올리면 반품(차감)이 이중으로 잡혔다. 서류번호·발주일자·총액·품목 수량이 모두 같으면
// '같은 문서 재업로드'로 본다(같은 서류번호의 서로 다른 반품서는 내용이 다르므로 영향 없음).
function _findDupReturn(o) {
  if (!o || !o.isReturn) return null;
  const oDoc = (o.docNo || '').trim();
  if (!oDoc) return null;
  const sig = r => (r.items || []).map(i => Number(i.qty) || 0).join(',');
  for (const x of orders) {
    if (!x.isReturn) continue;
    if ((x.docNo || '').trim() !== oDoc || x.date !== o.date) continue;
    if (Math.abs((Number(x.total) || 0) - (Number(o.total) || 0)) >= 1) continue;
    if (sig(x) !== sig(o)) continue;
    return { order: x };
  }
  return null;
}
function _isDupOfSaved(o) {
  return !!_findDupMatch(o);
}

// ── 발주서 "번호는 같은데 날짜만 다른" 케이스 감지 (정보 제공용 — 병합 판정과 무관) ──
// v3.3.17에서 _findDupMatch()에 발주일자 일치 조건이 추가되면서(서류번호 재사용 오탐
// 방지 목적), 같은 문서를 재촬영/재업로드했는데 AI가 발주일자를 살짝 다르게 읽은 경우
// (흐릿한 날짜 도장 등)에는 "중복 아님"으로 조용히 완전히 새 건이 추가돼버리는 사각지대가
// 생겼음. 이 함수는 saveAll()의 병합 여부에는 전혀 관여하지 않고(그 안전장치는 그대로
// 유지), 미리보기에서 "번호는 같은데 날짜가 다르다"는 것만 사용자에게 알려주는 용도.
function _findNumberOnlyMatch(o) {
  if (o.isReturn) return null;
  const oDoc = (o.docNo || '').trim();
  const oPo  = (o.poNo  || '').trim();
  if (!oDoc && !oPo) return null;
  for (const x of orders) {
    if (x.isReturn) continue;
    if (x.date === o.date) continue; // 날짜까지 같으면 _findDupMatch가 이미 처리
    const xDoc = (x.docNo || '').trim();
    const xPo  = (x.poNo  || '').trim();
    const poDiff = !!(oPo && xPo && _normNo(oPo) !== _normNo(xPo));
    if (oDoc && xDoc && xDoc === oDoc && !poDiff) return { order: x, field: 'docNo' };
    if (oPo  && xPo  && _normNo(xPo) === _normNo(oPo)) return { order: x, field: 'poNo' };
  }
  return null;
}

// ── 서류번호·발주번호 중복 검사 (저장된 발주 전체 대상) ──
// 반품서(isReturn)는 원본 발주의 서류번호/발주번호를 그대로 참조하는 경우가 많아
// 중복 판정에서 제외한다 (업로드 미리보기 단계의 중복 판별과 동일한 기준 —
// analyzer.js의 _findDupMatch() 참고).
// v3.3.17: _findDupMatch()와 동일하게 발주일자까지 같아야 중복 그룹으로 묶이도록
// 키를 "번호|발주일자" 조합으로 변경 (번호 재사용에 대한 오탐 방지).
function _computeDupOrderIdSet() {
  const docMap = new Map(); // "docNo|date" -> [id, ...]
  const poMap  = new Map(); // "poNo|date"  -> [id, ...]
  orders.forEach(o => {
    if (o.isReturn) return;
    if (o.docNo) { const k = o.docNo + '|' + (o.date || '') + '|' + _normNo(o.poNo); if (!docMap.has(k)) docMap.set(k, []); docMap.get(k).push(o.id); }
    if (o.poNo)  { const k = o.poNo  + '|' + (o.date || ''); if (!poMap.has(k))  poMap.set(k, []);  poMap.get(k).push(o.id); }
  });
  const dupIds = new Set();
  docMap.forEach(ids => { if (ids.length > 1) ids.forEach(id => dupIds.add(id)); });
  poMap.forEach(ids  => { if (ids.length > 1) ids.forEach(id => dupIds.add(id)); });
  return dupIds;
}

// ── 필터된 발주 목록 ──
// ── 정렬 상태: 'date_desc'|'date_asc'|'name_asc'|'name_desc' ──
let sortMode = 'date_desc';

function filtered() {
  // v3.3.53: 휴지통 모드는 orders가 아닌 deletedOrders를 대상으로 함 (완전히 별도 배열)
  if (statusMode === 'trash') {
    const dq = searchQ.toLowerCase();
    return [...deletedOrders]
      .filter(o => !searchQ || [o.ship, o.docNo, o.poNo, o.buyer].join(' ').toLowerCase().includes(dq))
      .sort((a, b) => (b.deletedAt || '').localeCompare(a.deletedAt || '')); // 최근 삭제한 것부터
  }

  const from = document.getElementById('fDateFrom')?.value || '';
  const to   = document.getElementById('fDateTo')?.value   || '';
  const isArchiveMode = statusMode === 'archived';
  const dupIds = dupOnlyMode ? _computeDupOrderIdSet() : null;
  const list = orders
    .filter(o => isArchiveMode ? !!o.archived : !o.archived)
    .filter(o => filterMode === 'all' || o.category === filterMode)
    .filter(o => isArchiveMode || statusMode === 'all' || o.deliveryStatus === statusMode)
    .filter(o => !searchQ || [o.ship, o.docNo, o.poNo, o.buyer].join(' ').toLowerCase().includes(searchQ.toLowerCase()))
    .filter(o => !from || o.date >= from)
    .filter(o => !to   || o.date <= to)
    .filter(o => !dupOnlyMode || dupIds.has(o.id));

  list.sort((a, b) => {
    switch (sortMode) {
      case 'date_asc':  return (a.date||'').localeCompare(b.date||'');
      case 'name_asc':  return (a.ship||'').localeCompare(b.ship||'');
      case 'name_desc': return (b.ship||'').localeCompare(a.ship||'');
      default:          return (b.date||'').localeCompare(a.date||''); // date_desc
    }
  });
  return list;
}

// ── 토스트 ──
let toastTimer;
function toast(msg, duration = 2500) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

// ══════════════════════════════════════════════════════
// v3.3.87: 분석 로그 — 인식이 느리거나 실패할 때 원인을 파일로 확인하기 위한 기록
// 기록: 단계별 소요시간·모델·상태코드·토큰 수·재시도·화면 전환/네트워크 상태. (API 키·문서 내용은 기록하지 않음)
// ══════════════════════════════════════════════════════
const AppLog = (() => {
  const KEY = 'baljuAnalyzeLog_v1', MAX_EVENTS = 600, MAX_BYTES = 350000;
  let buf = [];
  try { const p = JSON.parse(localStorage.getItem(KEY) || '[]'); if (Array.isArray(p)) buf = p; } catch (e) {}
  let timer = null, run = 0, active = false;
  const p2 = n => String(n).padStart(2, '0');

  function flush() {
    clearTimeout(timer); timer = null;
    let s = JSON.stringify(buf);
    while (s.length > MAX_BYTES && buf.length > 20) { buf.splice(0, Math.ceil(buf.length * 0.2)); s = JSON.stringify(buf); }
    try { localStorage.setItem(KEY, s); }
    catch (e) { try { buf.splice(0, Math.ceil(buf.length / 2)); localStorage.setItem(KEY, JSON.stringify(buf)); } catch (e2) {} }
  }
  function add(ev, data) {
    buf.push(Object.assign({ t: new Date().toISOString(), run, ev }, data || {}));
    if (buf.length > MAX_EVENTS) buf.splice(0, buf.length - MAX_EVENTS);
    if (!timer) timer = setTimeout(flush, 400);   // 멈춘 경우에도 최근 기록이 남도록 짧게 저장
  }
  function env() {
    const c = navigator.connection || {};
    return {
      ver: typeof APP_VERSION !== 'undefined' ? APP_VERSION : '',
      ua: navigator.userAgent,
      online: navigator.onLine,
      net: c.effectiveType ? `${c.effectiveType}/${c.downlink}Mbps/rtt${c.rtt}ms/saveData:${!!c.saveData}` : '정보없음',
      visible: document.visibilityState,
      tz: (Intl.DateTimeFormat().resolvedOptions() || {}).timeZone,
      screen: `${screen.width}x${screen.height}@${window.devicePixelRatio}`,
      mem: navigator.deviceMemory || '', cores: navigator.hardwareConcurrency || '',
      standalone: !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
    };
  }
  function local(iso) { const d = new Date(iso); return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`; }
  function report() {
    const e = env(), L = [];
    L.push('=== 발주관리 분석 로그 ===');
    L.push(`생성: ${local(new Date().toISOString())} (기기 현지시각)   앱: ${e.ver}`);
    L.push(`기기: ${e.ua}`);
    L.push(`화면: ${e.screen}  메모리: ${e.mem}GB  코어: ${e.cores}  설치형(PWA): ${e.standalone}  시간대: ${e.tz}`);
    L.push(`네트워크: ${e.net}  online: ${e.online}`);
    L.push(`API 키 개수: ${typeof getGeminiKeys === 'function' ? getGeminiKeys().length : '?'}  모델: ${GEMINI_MODEL} → ${GEMINI_MODEL_F2} → ${GEMINI_MODEL_FB}`);
    L.push('');
    const ends = buf.filter(x => x.ev === 'file_end');
    L.push(`── 파일별 요약 (${ends.length}건) · 총 = 준비(PDF/이미지) + API + 대기·기타 ──`);
    ends.forEach(x => L.push(`${local(x.t).slice(0, 14)} | ${x.name} | 총 ${(x.ms / 1000).toFixed(1)}초 = 준비 ${(x.prepMs / 1000).toFixed(1)} + API ${(x.apiMs / 1000).toFixed(1)} + 대기·기타 ${(x.otherMs / 1000).toFixed(1)} | 시도 ${x.tries}회 ${x.chain || ''}${x.winner ? ' · 결과:' + x.winner : ''} | ${x.ok ? '성공' : '실패: ' + (x.err || '')}`));
    const dels = buf.filter(x => x.ev === 'del_end');
    if (dels.length) { L.push(''); L.push(`── 납품 리스트 분석 (${dels.length}건) ──`); dels.forEach(x => L.push(`${local(x.t).slice(0, 14)} | 총 ${(x.ms / 1000).toFixed(1)}초 | ${x.ok ? '성공' : '실패: ' + (x.err || '')}`)); }
    L.push('');
    L.push('── 상세 이벤트 (기기 현지시각, #는 실행 번호) ──');
    buf.forEach(x => { const { t, ev, run: r, ...rest } = x; L.push(`${local(t)} #${String(r).slice(-5)} ${ev} ${JSON.stringify(rest)}`); });
    return L.join('\n');
  }
  function makeFile() {
    const d = new Date();
    return new File([report()], `발주관리_분석로그_${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}.txt`, { type: 'text/plain' });
  }
  function download() {
    flush();
    const f = makeFile(), url = URL.createObjectURL(f), a = document.createElement('a');
    a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    return f.name;
  }
  async function share() {
    flush();
    const f = makeFile();
    if (navigator.canShare && navigator.canShare({ files: [f] })) {
      try { await navigator.share({ files: [f], title: '발주관리 분석 로그' }); return 'shared'; }
      catch (e) { if (e && e.name === 'AbortError') return 'cancel'; }
    }
    download(); return 'downloaded';
  }
  function clear() { buf = []; flush(); }

  // 분석 중 화면 전환(백그라운드)·네트워크 변화·자바스크립트 오류도 함께 기록 — 느림의 원인이 되는 경우가 많음
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (active) add('visibility', { state: document.visibilityState });
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); flush(); }
    else if (active && hiddenAt) {   // v3.3.90: 분석 중 앱을 벗어났다 돌아오면 멈춰 있던 시간을 알려줌(앱이 백그라운드에 있는 동안은 통신이 멈춤)
      const sec = Math.round((Date.now() - hiddenAt) / 1000); hiddenAt = 0;
      if (sec >= 15 && typeof toast === 'function') toast(`⏸ 앱을 벗어나 분석이 ${sec}초 멈춰 있었어요. 분석 중에는 이 화면을 유지해 주세요`, 5000);
    }
  });
  window.addEventListener('pagehide', flush);
  window.addEventListener('online', () => { if (active) add('network', { online: true }); });
  window.addEventListener('offline', () => { if (active) add('network', { online: false }); });
  window.addEventListener('error', ev => add('js_error', { msg: String(ev.message || '').slice(0, 200), src: String(ev.filename || '').split('/').pop(), line: ev.lineno }));
  window.addEventListener('unhandledrejection', ev => add('js_rejection', { msg: String((ev.reason && ev.reason.message) || ev.reason || '').slice(0, 200) }));

  return { add, flush, env, report, download, share, clear, count: () => buf.length, newRun() { run = Date.now(); active = true; }, end() { active = false; flush(); } };
})();

function exportAnalyzeLog() {
  if (!AppLog.count()) { toast('기록된 분석 로그가 아직 없습니다. 문서를 한 번 분석한 뒤 눌러주세요'); return; }
  toast(`📄 ${AppLog.download()} 저장됨 (다운로드 폴더 확인)`);
}
async function shareAnalyzeLog() {
  if (!AppLog.count()) { toast('기록된 분석 로그가 아직 없습니다. 문서를 한 번 분석한 뒤 눌러주세요'); return; }
  const r = await AppLog.share();
  if (r === 'downloaded') toast('공유가 지원되지 않아 파일로 저장했습니다 (다운로드 폴더)');
}
function clearAnalyzeLog() {
  if (!confirm('분석 로그를 모두 지울까요?')) return;
  AppLog.clear(); toast('분석 로그를 비웠습니다');
}
