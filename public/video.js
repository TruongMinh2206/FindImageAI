// Video trong album: quét khuôn mặt theo từng giây, ghi lại đoạn thời gian mỗi người xuất hiện.
//  - Mỗi `step` giây (mặc định VID_STEP) lấy 1 khung hình, tìm mặt bằng cùng bộ AI với ảnh (faces.js).
//  - Mặt giống nhau giữa các khung hình được nối thành 1 "vệt" (track): giữ vector của khung rõ nhất
//    và danh sách đoạn [giây bắt đầu, giây kết thúc] người đó có mặt.
//  - Mỗi vệt được lưu như 1 khuôn mặt của ảnh thường (f/b/q), nên tìm bằng selfie và gom nhóm chạy y như ảnh.
import { scanFaces } from './faces.js';

export const VID_STEP = 1;            // giây giữa 2 khung hình được quét (quản trị chọn được 1 hoặc 2 giây)
export const VID_MAX = 1920;          // cạnh dài tối đa của khung hình khi quét
const TRACK_T = 0.8;                  // 2 mặt trong cùng video gần hơn mức này = cùng một người
export const VID_RE = /\.(mp4|m4v|mov|webm)$/i;

export const isVideoFile = f => (f.type || f.mimeType || '').startsWith('video/') || VID_RE.test(f.name || '');
export function videoExt(name, mime) {
  const m = (name || '').match(VID_RE); if (m) return m[1].toLowerCase();
  if (/quicktime/.test(mime || '')) return 'mov';
  if (/webm/.test(mime || '')) return 'webm';
  return 'mp4';
}
export const fmtTime = s => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const r1 = v => Math.round(v * 10) / 10;

// Mở video, trả về {v, seek(t), frame(max), close()}
export async function openVideo(src) {
  const url = typeof src === 'string' ? src : URL.createObjectURL(src);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'; v.src = url;
  const close = () => { v.removeAttribute('src'); v.load(); if (typeof src !== 'string') URL.revokeObjectURL(url); };
  try {
    await new Promise((ok, no) => {
      v.onloadeddata = ok;
      v.onerror = () => no(new Error('Trình duyệt không đọc được video này (thường do mã hoá HEVC/H.265 của iPhone). Dùng Chrome/Edge bản mới hoặc xuất lại video dạng H.264.'));
    });
    if (!v.videoWidth || !isFinite(v.duration)) throw new Error('Không đọc được khung hình hoặc độ dài video');
  } catch (e) { close(); throw e; }
  const seek = t => new Promise((ok, no) => {
    const tm = setTimeout(() => no(new Error('Tua video quá lâu')), 20000);
    v.onseeked = () => { clearTimeout(tm); ok(); };
    v.currentTime = Math.min(Math.max(0, t), Math.max(0, v.duration - 0.05));
  });
  const frame = (max = VID_MAX) => {
    const k = Math.min(1, max / Math.max(v.videoWidth, v.videoHeight));
    const c = document.createElement('canvas'); c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return c;
  };
  return { v, seek, frame, close, dur: v.duration };
}

// Quét toàn bộ video. Trả về {dur, poster: canvas, faces: [{d, b, q, ft, ts:[[s,e],...]}]}
export async function scanVideo(blob, { deep = false, step = VID_STEP, onProgress, shouldStop } = {}) {
  const vid = await openVideo(blob);
  try {
    const dur = vid.dur, times = [];
    for (let t = Math.min(0.3, dur / 2); t < dur; t += step) times.push(t);
    const tracks = []; let poster = null, posterScore = -1;
    for (let k = 0; k < times.length; k++) {
      if (shouldStop?.()) throw new Error('Đã dừng');
      const t = times[k];
      await vid.seek(t);
      const c = vid.frame();
      const res = await scanFaces(c, deep);
      // khung có nhiều mặt to nhất làm ảnh đại diện cho video
      const score = res.reduce((s, r) => s + Math.min(r.q, 300), 0) + (k ? 0 : 1);
      if (score > posterScore) { poster = c; posterScore = score; }
      const used = new Set(), end = r1(Math.min(dur, t + step));
      for (const r of res) {
        let best = -1, bd = TRACK_T;
        tracks.forEach((tr, i) => { if (used.has(i)) return; const d = dist(r.d, tr.d); if (d < bd) { bd = d; best = i; } });
        if (best < 0) { tracks.push({ d: r.d, b: r.b, q: r.q, ft: r1(t), ts: [[r1(t), end]] }); used.add(tracks.length - 1); continue; }
        const tr = tracks[best]; used.add(best);
        const last = tr.ts[tr.ts.length - 1];
        if (t <= last[1] + 0.05) last[1] = end; else tr.ts.push([r1(t), end]);
        if (r.q > tr.q) { tr.d = r.d; tr.b = r.b; tr.q = r.q; tr.ft = r1(t); }
      }
      onProgress?.(k + 1, times.length);
    }
    return { dur: r1(dur), poster: poster || vid.frame(), w: vid.v.videoWidth, h: vid.v.videoHeight, faces: tracks };
  } finally { vid.close(); }
}

// Gộp các đoạn thời gian chồng lên nhau
export function mergeSegs(segs) {
  const s = [...segs].sort((a, b) => a[0] - b[0]), out = [];
  for (const [a, b] of s) { const l = out[out.length - 1]; if (l && a <= l[1] + 0.05) l[1] = Math.max(l[1], b); else out.push([a, b]); }
  return out;
}

function dist(a, b) { let s = 0; for (let i = 0; i < 128; i++) { const d = a[i] - b[i]; s += d * d; } return Math.sqrt(s); }
