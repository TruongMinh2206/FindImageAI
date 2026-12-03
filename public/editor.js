// Dựng video theo kịch bản cho từng khách, chạy hoàn toàn trong trình duyệt.
//  - parseScript: đọc kịch bản dán từ Excel / Google Sheet. Hiểu 2 kiểu bảng:
//      a) bảng dựng có cột "Timecode" (00:08–00:18) + "Thứ tự hình" (2 giây biển kho → 3 giây rõ mặt → …)
//      b) bảng đơn giản mỗi dòng 1 cảnh: "Bắt đầu" / "Kết thúc" / "Thời lượng" / "Loại" / "Hiệu ứng" / "Chữ"
//  - planVideo: chọn ảnh/video cho từng cảnh của 1 khách. Cảnh "riêng" lấy clip có mặt khách đúng ngày,
//    cảnh "chung" lấy tư liệu chung đúng ngày; ngày chưa có tư liệu thì bỏ đoạn đó và dồn thời gian lại.
//  - Renderer: vẽ từng khung hình lên canvas (zoom, chuyển cảnh, chữ, thẻ kết), phát nhạc, ghi lại thành video.

export const FPS = 30;
const FADE = 0.5;          // giây hoà tan giữa 2 đoạn
const FLASH = 0.25;        // nửa thời gian chớp trắng
const END_FADE = 0.8;      // giây tối dần cuối video
const TITLE_MAX = 3.5;     // chữ tiêu đề của mỗi đoạn hiện tối đa ngần này giây
export const NAVY = '#10225C', GOLD = '#E2BE7A';

export const fold = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd').toLowerCase().trim();
const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
export const fmtT = s => { const m = Math.floor(s / 60), r = Math.round((s - m * 60) * 10) / 10; return m + ':' + (r < 10 ? '0' : '') + (r % 1 ? r.toFixed(1) : r); };
// "Ngày 2 Udan C", "NGÀY 1 · …", "D2_KH014_…", "D3-05 - …" -> số ngày
export function dayOf(...strs) {
  for (const s of strs) {
    const f = fold(s); let m;
    if ((m = f.match(/ngay\s*0?(\d{1,2})\b/))) return +m[1];
    if ((m = f.match(/^d(\d{1,2})[-_ ]/))) return +m[1];
  }
  return null;
}

/* ---------------- đọc kịch bản ---------------- */
// Thời gian: 5 · 5s · 2.5 · 0:05 · 00:00:05.5 · 120f (frame) · 00:00:05:12 (timecode hh:mm:ss:ff)
export function parseTime(v, fps = FPS) {
  v = fold(v).replace(',', '.').replace(/\s+/g, ''); if (!v) return null;
  let m;
  if ((m = v.match(/^(\d+)f(rame)?$/))) return +m[1] / fps;
  if ((m = v.match(/^(\d+(?:\.\d+)?)(s|giay)?$/))) return +m[1];
  const parts = v.split(':');
  if (!parts.every(x => /^\d+(\.\d+)?$/.test(x))) return NaN;
  if (parts.length === 4) return +parts[0] * 3600 + +parts[1] * 60 + +parts[2] + +parts[3] / fps;
  if (parts.length === 2 || parts.length === 3) return parts.reduce((s, x) => s * 60 + +x, 0);
  return NaN;
}

export function splitRows(text) {
  const t = String(text || '').replace(/\r\n?/g, '\n').trim(); if (!t) return [];
  const first = t.split('\n')[0];
  const sep = first.includes('\t') ? '\t' : (first.split(';').length > first.split(',').length ? ';' : ',');
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < t.length; i++) {             // hiểu cả ô có dấu ngoặc kép / xuống dòng như Excel xuất ra
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"' && !cell) q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  row.push(cell); rows.push(row);
  return rows.map(r => r.map(c => c.trim())).filter(r => r.some(Boolean));
}

const COLS = [   // thứ tự quan trọng: "chuyển cảnh" phải xét trước "chữ"
  ['range', /timecode|time code|moc thoi gian/],
  ['shots', /thu tu hinh|danh sach canh/],
  ['flow', /mach dung/],
  ['pri', /khung uu tien/],
  ['tr', /chuyen canh|transition/],
  ['fx', /hieu ung|effect|chuyen dong|motion|camera/],
  ['start', /bat dau|^start|^tu( |$)|^begin|time ?in|^in$/],
  ['end', /ket thuc|^end|^den( |$)|time ?out|^out$/],
  ['dur', /thoi luong|duration|do dai|so giay|^giay/],
  ['type', /^loai|type|chat lieu|media|tu lieu/],
  ['text', /^chu( |$)|^text|caption|^loi|tieu de|title/],
];
const typeOf = v => { v = fold(v); return /video|clip|quay/.test(v) ? 'v' : /anh|hinh|photo|image|picture/.test(v) ? 'p' : ''; };
const fxOf = v => { v = fold(v);
  if (/zoom ra|zoom out|thu nho|keo ra/.test(v)) return 'out';
  if (/zoom|phong to|day vao|keo vao/.test(v)) return 'in';
  if (/trai|left/.test(v)) return 'left';
  if (/phai|right/.test(v)) return 'right';
  if (/tinh|dung yen|none|khong/.test(v)) return 'none';
  return 'in'; };
const trOf = v => { v = fold(v);
  if (/trang|flash|white|chop/.test(v)) return 'flash';
  if (/cat|cut|cung/.test(v)) return 'cut';
  return 'fade'; };
// Cảnh con trong cột "Thứ tự hình": khách (riêng), tư liệu chung, hay thẻ kết
const wantOf = f => /end ?card|khung ket|the ket|man hinh ket/.test(f) ? 'end'
  : /guong mat|ro mat|chan dung|khach|cam nhan|ca nhan|nhan vat/.test(f) ? 'me' : 'common';
export const WANT_NAME = { me: 'Khách', common: 'Cảnh chung', end: 'Thẻ kết' };

// "2 giây biển kho → 3 giây rõ mặt" · "00–02 gương mặt; 02–04 khách vẫy tay" · "1 cắt toàn cảnh; 1 cắt đoàn" · "Giữ liền 5–7 giây câu cảm nhận"
function splitShots(txt, segDur) {
  const parts = String(txt || '').split(/→|->|;|\n/).map(x => x.trim().replace(/[.。]+$/, '')).filter(Boolean);
  if (!parts.length) parts.push('');
  const shots = parts.map(p => {
    const f = fold(p).replace(/,/g, '.'); let d = null, m;
    if ((m = f.match(/^(\d+(?:\.\d+)?)\s*[–—-]\s*(\d+(?:\.\d+)?)(?!\s*giay)\b/))) d = +m[2] - +m[1];
    else if ((m = f.match(/(\d+(?:\.\d+)?)(?:\s*[–—-]\s*(\d+(?:\.\d+)?))?\s*giay/))) d = +(m[2] || m[1]);
    return { desc: p, f, d: d > 0 ? d : null };
  });
  const known = shots.filter(s => s.d != null), sumK = known.reduce((a, s) => a + s.d, 0), unk = shots.length - known.length;
  const fill = unk ? Math.max(0.5, (segDur - sumK) / unk) : 0;
  shots.forEach(s => { if (s.d == null) s.d = fill; });
  const k = segDur / shots.reduce((a, s) => a + s.d, 0);   // co giãn cho vừa khít đoạn
  shots.forEach(s => s.d *= k);
  return shots;
}
// Cột chữ đôi khi là chỉ dẫn ("Phụ đề đúng lời khách…") chứ không phải chữ hiện lên: khi đó lấy câu trong ngoặc “…” của dòng
function cleanText(t, row) {
  if (!/^(phu de|subtitle|ghi chu)/.test(fold(t))) return t;
  for (const c of row) { const m = String(c).match(/[“"]([^”"]{3,})[”"]/); if (m) return m[1].trim(); }
  return '';
}

// Trả về {scenes:[{s,e,seg,want,pref,day,desc,fx,tr}], texts:[{s,e,text,kind}], segs:[{s,e,day,label}], dur, errors:[]}
export function parseScript(text, fps = FPS) {
  const rows = splitRows(text), errors = [];
  const colsOf = r => { const idx = {}; r.forEach((c, i) => { const f = fold(c); for (const [k, re] of COLS) if (idx[k] == null && re.test(f)) { idx[k] = i; break; } }); return idx; };
  let hi = rows.findIndex(r => colsOf(r).range != null);
  const ranged = hi >= 0;
  if (!ranged) hi = rows.findIndex(r => { const c = colsOf(r); return c.start != null || c.dur != null; });
  if (hi < 0) return { scenes: [], texts: [], segs: [], dur: 0, errors: ['Không thấy dòng tiêu đề. Cần có cột "Timecode", hoặc "Bắt đầu" / "Thời lượng".'] };
  const idx = colsOf(rows[hi]);
  const scenes = [], texts = [], segs = [];

  if (ranged) {
    for (let r = hi + 1; r < rows.length; r++) {
      const row = rows[r], get = k => idx[k] != null ? row[idx[k]] || '' : '';
      const m = get('range').match(/^\s*(\S+)\s*[–—-]\s*(\S+)\s*$/);
      const s = m ? parseTime(m[1], fps) : NaN, e = m ? parseTime(m[2], fps) : NaN;
      if (!(s >= 0 && e > s)) { if (segs.length) break; continue; }          // hết bảng (sang mục khác của file)
      const flow = get('flow'), txt = cleanText(get('text'), row), day = dayOf(flow, txt);
      // cảnh con thường ở cột "Thứ tự hình"; nếu cột đó không ghi số giây mà cột "Khung ưu tiên" có thì dùng cột kia
      const hasDur = x => /\d\s*giay|^\s*\d+\s*[–—-]\s*\d+/.test(fold(x));
      const shotTxt = hasDur(get('shots')) || !hasDur(get('pri')) ? get('shots') : get('pri');
      const si = segs.length; segs.push({ s, e, day, label: flow || `Đoạn ${si + 1}` });
      let t = s;
      splitShots(shotTxt, e - s).forEach((sh, k) => {
        scenes.push({ s: t, e: t + sh.d, seg: si, want: wantOf(sh.f), pref: '', day, desc: sh.desc, fx: 'in', tr: k ? 'cut' : 'fade' });
        t += sh.d;
      });
      if (txt) {
        const end = scenes.find(x => x.seg === si && x.want === 'end');
        const title = /[|·]/.test(txt) || txt.length <= 24;
        texts.push(end ? { s: end.s, e: end.e, text: txt, kind: 'end' } : title ? { s, e: Math.min(e, s + TITLE_MAX), text: txt, kind: 'title' } : { s, e, text: txt, kind: 'caption' });
      }
    }
  } else {
    const raw = []; let cursor = 0;
    for (let r = hi + 1; r < rows.length; r++) {
      const row = rows[r], get = k => idx[k] != null ? row[idx[k]] || '' : '';
      let s = parseTime(get('start'), fps), e = parseTime(get('end'), fps), d = parseTime(get('dur'), fps);
      if ([s, e, d].some(Number.isNaN)) { errors.push(`Dòng ${r + 1}: không đọc được thời gian`); continue; }
      if (s == null && e == null && d == null) continue;            // dòng ghi chú
      if (s == null) s = cursor;
      if (e == null && d != null) e = s + d;
      raw.push({ s, e, pref: typeOf(get('type')), fx: fxOf(get('fx')), tr: trOf(get('tr')), text: get('text') });
      cursor = e ?? s;
    }
    raw.sort((a, b) => a.s - b.s);
    raw.forEach((sc, i) => { if (sc.e == null) sc.e = raw[i + 1]?.s ?? sc.s + 3; });
    raw.forEach((sc, i) => {
      if (!(sc.e > sc.s)) { errors.push(`Cảnh ${i + 1}: thời gian kết thúc phải sau lúc bắt đầu`); return; }
      const si = segs.length; segs.push({ s: sc.s, e: sc.e, day: null, label: `Cảnh ${si + 1}` });
      scenes.push({ s: sc.s, e: sc.e, seg: si, want: 'me', pref: sc.pref, day: null, desc: '', fx: sc.fx, tr: sc.tr });
      if (sc.text) texts.push({ s: sc.s, e: sc.e, text: sc.text, kind: 'caption' });
    });
  }
  if (!scenes.length && !errors.length) errors.push('Kịch bản chưa có cảnh nào.');
  return { scenes, texts, segs, dur: scenes.reduce((m, sc) => Math.max(m, sc.e), 0), errors };
}

/* ---------------- chọn ảnh / video cho từng cảnh của 1 khách ---------------- */
// mine: ảnh/video có mặt khách [{id, kind:'p'|'v', key, thumb, box, day, dur?, segs?, ft?, q?, d}]
// all: toàn bộ tư liệu của album [{id, kind, key, thumb, box?, day, dur?, faces, cm, name}]
// Trả về kế hoạch dựng {scenes (đã dồn thời gian), assign, texts, dur, ratio, music, dropped:[nhãn đoạn bị bỏ]}
const STOP = new Set(['giay', 'canh', 'khach', 'hoac', 'duoc', 'cung', 'nhung', 'theo', 'the', 'cua', 'cat', 'cac', 'mot', 'hai', 'neu', 'phu']);
const words = s => fold(s).split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !STOP.has(w));
const faceShot = f => /guong mat|ro mat|chan dung|cam nhan/.test(f);

export function planVideo(tpl, mine, all, { name = '' } = {}) {
  const mineIds = new Set(mine.map(m => m.id));
  const others = all.filter(m => !mineIds.has(m.id));
  const used = new Map(), usedAt = new Map();
  const hasDay = d => all.some(m => m.day === d);
  const kw = (desc, nm) => { const w = new Set(words(nm)); return words(desc).filter(x => w.has(x)).length; };
  const pick = (cands, score) => cands.length ? cands.reduce((a, b) => score(b) > score(a) ? b : a) : null;
  const useN = m => used.get(m.id) || 0;
  const scoreMe = (sc, f) => m => (faceShot(f) ? Math.min(m.q || 0, 400) / 3 : 0) + (m.kind === 'v' ? 25 : 0) + (sc.pref && m.kind === sc.pref ? 40 : 0) - m.d * 30 - useN(m) * 80;
  const scoreCommon = (sc) => m => (m.cm ? 60 : 0) + (m.faces ? -10 * Math.min(m.faces, 4) : 25) + kw(sc.desc, m.name) * 25 + (m.kind === 'v' ? 12 : 0) - useN(m) * 80;

  const out = [];
  for (const sc of tpl.scenes) {
    const d = sc.e - sc.s;
    if (sc.want === 'end') { out.push({ sc, as: { end: true } }); continue; }
    if (sc.day != null && !hasDay(sc.day)) { out.push({ sc, as: null }); continue; }   // ngày chưa có tư liệu
    const inDay = list => sc.day == null ? list : list.filter(m => m.day === sc.day);
    let m = null, mineHit = false;
    // tư liệu chung an toàn: thư mục "chung" hoặc không có ai trong hình (không để người khác thành nhân vật)
    const pool = inDay(others), safe = pool.filter(x => x.cm || !x.faces);
    if (sc.want === 'me') {
      m = pick(inDay(mine), scoreMe(sc, fold(sc.desc))); mineHit = !!m;
      if (!m) m = pick(safe, scoreCommon(sc));                             // thiếu clip khách ngày đó: dùng cảnh chung đúng ngày
    } else {
      m = pick(safe.length ? safe : pool, scoreCommon(sc));
      if (!m) { m = pick(inDay(mine), scoreMe(sc, '')); mineHit = !!m; }
    }
    if (!m) { out.push({ sc, as: null }); continue; }
    used.set(m.id, useN(m) + 1);
    let a;
    if (m.kind === 'v') {
      const vd = m.dur || d, after = usedAt.get(m.id) || 0;
      if (mineHit && m.segs?.length) {
        // đoạn khách xuất hiện; cảnh cận mặt thì canh quanh khung hình rõ mặt nhất
        const seg = m.segs.find(([x, y]) => y > after + 0.3) || m.segs[0];
        const center = faceShot(fold(sc.desc)) && m.ft >= seg[0] && m.ft <= seg[1] ? m.ft : seg[0] + d / 2;
        a = clamp(center - d / 2, Math.max(seg[0], after > seg[0] ? Math.min(after, seg[1]) : seg[0]), Math.max(seg[0], seg[1] - d));
      } else a = after || Math.min(1, vd * 0.1);
      a = clamp(a, 0, Math.max(0, vd - d));
      usedAt.set(m.id, a + d);
    }
    out.push({ sc, as: { m, a } });
  }

  // bỏ cảnh trống, dồn thời gian các cảnh sau lên
  const gaps = out.filter(x => !x.as).map(x => [x.sc.s, x.sc.e]);
  const shift = t => gaps.reduce((s, [a, b]) => s + (b <= t + 1e-6 ? b - a : (a < t ? t - a : 0)), 0);
  const map = t => t - shift(t);
  const kept = out.filter(x => x.as);
  const scenes = kept.map(x => ({ ...x.sc, s: map(x.sc.s), e: map(x.sc.e) }));
  const fill = t => t.replace(/\[[^\]]*\]/g, w => /ten/.test(fold(w)) ? name : w).replace(/^\s*[|·•\-–]\s*|\s*[|·•\-–]\s*$/g, '').trim();
  const texts = (tpl.texts || []).map(x => ({ ...x, s: map(x.s), e: map(x.e), text: fill(x.text) })).filter(x => x.text && x.e - x.s > 0.2);
  const droppedSegs = [...new Set(out.filter(x => !x.as).map(x => x.sc.seg))].filter(si => !kept.some(x => x.sc.seg === si));
  return { ratio: tpl.ratio, music: tpl.music, scenes, assign: kept.map(x => x.as), texts,
    dur: scenes.reduce((m, sc) => Math.max(m, sc.e), 0),
    dropped: droppedSegs.map(si => tpl.segs?.[si]?.label || `Đoạn ${si + 1}`),
    mineUsed: kept.filter(x => x.as.m && mineIds.has(x.as.m.id)).length };
}

/* ---------------- vẽ & ghi video ---------------- */
const SIZES = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080] };
export function canvasSize(ratio, small) {
  const [w, h] = SIZES[ratio] || SIZES['9:16']; const k = small ? 2 / 3 : 1;
  return [Math.round(w * k / 2) * 2, Math.round(h * k / 2) * 2];
}
export function pickMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const t of ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'])
    if (MediaRecorder.isTypeSupported(t)) return t;
  return null;
}

export class Renderer {
  // plan: kết quả planVideo; src(key) -> URL cùng tên miền (để canvas không bị khoá khi ghi); logos: key ảnh logo cho thẻ kết
  constructor(canvas, plan, { src, audioCtx, small = false, logos = [] }) {
    this.cv = canvas; this.plan = plan; this.src = src; this.ctx = audioCtx; this.logoKeys = logos.filter(Boolean);
    [canvas.width, canvas.height] = canvasSize(plan.ratio, small);
    this.g = canvas.getContext('2d');
    this.T = plan.dur; this.items = []; this.running = false; this.logos = [];
  }

  async prepare(onMsg) {
    const bmps = new Map(), host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;overflow:hidden';
    document.body.appendChild(host); this.host = host;
    try { await Promise.all(['700', '600'].map(w => document.fonts?.load(`${w} 40px "Be Vietnam Pro"`))); } catch (e) {}
    const n = this.plan.scenes.length;
    for (let i = 0; i < n; i++) {
      onMsg?.(`Đang chuẩn bị cảnh ${i + 1}/${n}…`);
      const sc = this.plan.scenes[i], as = this.plan.assign[i];
      const it = { sc, as, box: as?.m?.box };
      if (as?.m?.kind === 'p') {
        if (!bmps.has(as.m.key)) bmps.set(as.m.key, await createImageBitmap(await (await fetch(this.src(as.m.key))).blob()));
        it.img = bmps.get(as.m.key);
      } else if (as?.m?.kind === 'v') {
        const v = document.createElement('video');
        v.muted = true; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'; v.src = this.src(as.m.key);
        host.appendChild(v);
        try {
          await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(new Error('video')); setTimeout(() => no(new Error('timeout')), 30000); });
          it.vid = v;
        } catch (e) { console.warn('Không mở được video cảnh', i + 1, e); }
      }
      this.items.push(it);
    }
    for (const k of this.logoKeys) { try { this.logos.push(await createImageBitmap(await (await fetch(this.src(k))).blob())); } catch (e) {} }
    if (this.plan.music && !this.buf) {
      onMsg?.('Đang tải nhạc…');
      this.buf = await this.ctx.decodeAudioData(await (await fetch(this.src(this.plan.music))).arrayBuffer());
    }
  }

  async seekAll() {
    await Promise.all(this.items.filter(it => it.vid).map(it => new Promise(ok => {
      const v = it.vid; v.pause();
      const t = Math.min(it.as.a || 0, Math.max(0, v.duration - 0.1));
      if (Math.abs(v.currentTime - t) < 0.01) return ok();
      const done = () => { clearTimeout(tm); ok(); }, tm = setTimeout(done, 8000);
      v.addEventListener('seeked', done, { once: true }); v.currentTime = t;
    })));
  }

  // record=false: xem trước có tiếng; record=true: trả về Blob video
  async play({ record = false, onProgress } = {}) {
    if (this.running) return null;
    this.running = true; this.stopped = false;
    await this.ctx.resume(); await this.seekAll();
    const ctx = this.ctx, T = this.T, gain = ctx.createGain();
    let dest = null, rec = null, chunks = [], mime = null;
    if (record) {
      mime = pickMime(); if (!mime) { this.running = false; throw new Error('Trình duyệt này không hỗ trợ xuất video. Hãy dùng Chrome, Edge hoặc Safari bản mới.'); }
      dest = ctx.createMediaStreamDestination(); gain.connect(dest);
      const stream = new MediaStream([...this.cv.captureStream(FPS).getVideoTracks(), ...dest.stream.getAudioTracks()]);
      rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: this.cv.width * this.cv.height > 1.5e6 ? 6e6 : 4e6, audioBitsPerSecond: 192000 });
      rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    } else gain.connect(ctx.destination);
    const st = ctx.currentTime + 0.2;
    let node = null;
    if (this.buf) {
      node = ctx.createBufferSource(); node.buffer = this.buf; node.connect(gain);
      gain.gain.setValueAtTime(1, st + Math.max(0, T - 1.5)); gain.gain.linearRampToValueAtTime(0, st + T);
      node.start(st); node.stop(st + T + 0.1);
    }
    this.draw(0);
    rec?.start(250);
    // vòng vẽ bằng hẹn giờ (không dùng requestAnimationFrame vì nó dừng hẳn khi cửa sổ bị che)
    await new Promise(done => {
      const tick = () => {
        const t = ctx.currentTime - st;
        this.syncVideos(t); this.draw(clamp(t, 0, T));
        onProgress?.(clamp(t / T));
        if (t >= T || this.stopped) return done();
        setTimeout(tick, 1000 / (FPS + 10));
      };
      tick();
    });
    try { node?.stop(); } catch (e) {}
    for (const it of this.items) it.vid?.pause();
    let blob = null;
    if (rec) { await new Promise(ok => { rec.onstop = ok; rec.stop(); }); if (!this.stopped) blob = new Blob(chunks, { type: mime.split(';')[0] }); }
    gain.disconnect(); this.running = false;
    return blob;
  }
  stop() { this.stopped = true; }
  destroy() { this.stop(); for (const it of this.items) if (it.vid) { it.vid.removeAttribute('src'); it.vid.load(); } this.host?.remove(); this.items = []; }

  // cảnh đầu của đoạn sau có "mờ dần" thì cảnh trước kéo dài thêm FADE giây ở dưới
  tail(i) { const nx = this.plan.scenes[i + 1]; return nx && nx.tr === 'fade' ? FADE : 0; }

  // Video của mỗi cảnh chạy theo đồng hồ nhạc; lệch quá 0,3 giây thì kéo lại
  syncVideos(t) {
    this.items.forEach((it, i) => {
      const v = it.vid; if (!v) return;
      const { s, e } = it.sc, on = t >= s - 0.05 && t < e + this.tail(i);
      if (!on) { if (!v.paused) v.pause(); return; }
      const want = (it.as.a || 0) + Math.max(0, t - s);
      if (want >= v.duration - 0.05) { if (!v.paused) v.pause(); return; }   // hết video: giữ khung cuối
      if (Math.abs(v.currentTime - want) > 0.3) v.currentTime = want;
      if (v.paused) v.play().catch(() => {});
    });
  }

  draw(t) {
    const g = this.g, W = this.cv.width, H = this.cv.height;
    g.globalAlpha = 1; g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
    this.items.forEach((it, i) => {
      const { s, e, tr } = it.sc, end = e + this.tail(i);
      if (t < s || t >= end) return;
      g.globalAlpha = tr === 'fade' ? clamp((t - s) / (i ? FADE : 0.4)) : 1;
      if (it.as?.end) this.drawEnd(t); else this.drawMedia(it, clamp((t - s) / (end - s)));
    });
    g.globalAlpha = 1;
    for (const it of this.items) {               // chớp trắng
      if (it.sc.tr !== 'flash' || !it.sc.s) continue;
      const k = 1 - Math.abs(t - it.sc.s) / FLASH;
      if (k > 0) { g.globalAlpha = k; g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.globalAlpha = 1; }
    }
    for (const x of this.plan.texts) {           // chữ trên màn hình
      if (x.kind === 'end' || t < x.s || t >= x.e) continue;
      const a = Math.min(clamp((t - x.s) / 0.35), clamp((x.e - t) / 0.35));
      x.kind === 'title' ? this.drawTitle(x.text, a) : this.drawCaption(x.text, a);
    }
    if (t > this.T - END_FADE) { g.globalAlpha = clamp((t - (this.T - END_FADE)) / END_FADE); g.fillStyle = '#000'; g.fillRect(0, 0, W, H); g.globalAlpha = 1; }
  }

  drawMedia(it, u) {
    const g = this.g, W = this.cv.width, H = this.cv.height;
    const src = it.img || it.vid; if (!src) return;
    const bw = it.img ? src.width : src.videoWidth, bh = it.img ? src.height : src.videoHeight; if (!bw || !bh) return;
    const fx = it.sc.fx, b = it.box;
    // tâm khuôn mặt khách (phần nghìn) để khung dọc 9:16 không cắt mất mặt
    const cx = b ? (b[0] + b[2] / 2) / 1000 : 0.5, cy = b ? (b[1] + b[3] / 2) / 1000 : 0.45;
    let z = 1;
    if (it.img) z = fx === 'in' ? 1 + 0.12 * u : fx === 'out' ? 1.12 - 0.12 * u : fx === 'none' ? 1 : 1.12;
    else z = fx === 'in' ? 1 + 0.05 * u : fx === 'out' ? 1.05 - 0.05 * u : 1;
    const k = Math.max(W / bw, H / bh) * z, sw = bw * k, sh = bh * k;
    let dx = W / 2 - cx * sw, dy = H * 0.42 - cy * sh;
    if (it.img && (fx === 'left' || fx === 'right')) { const span = sw - W; dx = fx === 'left' ? -span * u : -span * (1 - u); }
    dx = clamp(dx, W - sw, 0); dy = clamp(dy, H - sh, 0);
    g.drawImage(src, dx, dy, sw, sh);
  }

  wrap(text, maxW) {
    const g = this.g, lines = [];
    for (const para of String(text).split(/\n/)) {
      let line = '';
      for (const w of para.split(/\s+/).filter(Boolean)) { const tryL = line ? line + ' ' + w : w; if (g.measureText(tryL).width > maxW && line) { lines.push(line); line = w; } else line = tryL; }
      if (line) lines.push(line);
    }
    return lines;
  }

  drawCaption(text, alpha) {
    const g = this.g, W = this.cv.width, H = this.cv.height, fs = Math.round(Math.min(W, H) * 0.06);
    g.save(); g.globalAlpha = alpha;
    g.font = `700 ${fs}px "Be Vietnam Pro", system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
    const lines = this.wrap(text, W * 0.84), lh = fs * 1.3, y0 = H * 0.8 - (lines.length - 1) * lh / 2;
    g.shadowColor = 'rgba(0,0,0,.65)'; g.shadowBlur = fs * 0.4; g.fillStyle = '#fff';
    lines.forEach((l, i) => g.fillText(l, W / 2, y0 + i * lh));
    g.restore();
  }

  // "NGÀY 1 | KHO LB GLOBAL": dòng nhỏ màu vàng + dòng lớn màu trắng trên dải navy, nằm trên vùng phụ đề
  drawTitle(text, alpha) {
    const g = this.g, W = this.cv.width, H = this.cv.height, u = Math.min(W, H);
    const parts = String(text).split(/\s*[|·]\s*/).filter(Boolean);
    const small = parts.length > 1 ? parts[0] : '', big = parts.length > 1 ? parts.slice(1).join(' · ') : parts[0] || '';
    const fsB = Math.round(u * 0.068), fsS = Math.round(u * 0.04);
    g.save(); g.globalAlpha = alpha; g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    g.font = `700 ${fsB}px "Be Vietnam Pro", system-ui, sans-serif`;
    const lines = this.wrap(big.toUpperCase(), W * 0.78);
    const pad = u * 0.045, x = W * 0.07, lh = fsB * 1.15;
    const boxH = pad * 1.6 + (small ? fsS * 1.5 : 0) + lines.length * lh;
    const y = H * 0.66 - boxH / 2, slide = (1 - alpha) * u * 0.04;
    g.fillStyle = 'rgba(16,34,92,.82)'; g.fillRect(0, y, W * 0.93 - slide, boxH);
    g.fillStyle = GOLD; g.fillRect(0, y, u * 0.018, boxH);
    let ty = y + pad;
    if (small) { g.font = `600 ${fsS}px "Be Vietnam Pro", system-ui, sans-serif`; g.fillStyle = GOLD; g.fillText(small.toUpperCase(), x - slide, ty + fsS * 0.8); ty += fsS * 1.5; }
    g.font = `700 ${fsB}px "Be Vietnam Pro", system-ui, sans-serif`; g.fillStyle = '#fff';
    lines.forEach((l, i) => g.fillText(l, x - slide, ty + fsB * 0.85 + i * lh));
    g.restore();
  }

  // Thẻ kết: nền navy, logo, chữ chiến dịch màu vàng
  drawEnd(t) {
    const g = this.g, W = this.cv.width, H = this.cv.height, u = Math.min(W, H);
    const bg = g.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#0b1842'); bg.addColorStop(1, NAVY);
    g.fillStyle = bg; g.fillRect(0, 0, W, H);
    const x = this.plan.texts.find(x => x.kind === 'end' && t >= x.s - 0.05 && t < x.e + 1);
    let y = H * 0.36;
    if (this.logos.length) {
      const lh = u * 0.16, gap = u * 0.06;
      const ws = this.logos.map(b => b.width * lh / b.height), total = ws.reduce((a, b) => a + b, 0) + gap * (ws.length - 1);
      const k = Math.min(1, W * 0.8 / total); let lx = (W - total * k) / 2;
      this.logos.forEach((b, i) => { g.drawImage(b, lx, y - lh * k / 2, ws[i] * k, lh * k); lx += (ws[i] + gap) * k; });
      y += lh * 0.9;
    }
    g.fillStyle = GOLD; g.fillRect(W / 2 - u * 0.12, y, u * 0.24, Math.max(2, u * 0.004)); y += u * 0.08;
    if (x) {
      const lines = String(x.text).split(/\s*\/\s*|\n/).filter(Boolean);
      g.textAlign = 'center'; g.textBaseline = 'middle';
      lines.forEach((l, i) => {
        const fs = Math.round(u * (i ? 0.045 : 0.062));
        g.font = `${i ? 600 : 700} ${fs}px "Be Vietnam Pro", system-ui, sans-serif`; g.fillStyle = i ? GOLD : '#fff';
        for (const w of this.wrap(l, W * 0.84)) { g.fillText(w, W / 2, y); y += fs * 1.35; }
        y += u * 0.02;
      });
    }
  }
}
