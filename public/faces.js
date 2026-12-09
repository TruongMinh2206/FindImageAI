// Bộ AI khuôn mặt của FindImageAI
//  - Tìm vị trí mặt + 5 điểm mốc (2 mắt, mũi, 2 khoé miệng): YuNet (OpenCV Zoo, face_detection_yunet_2023mar, MIT),
//    chia ảnh thành ô 640×640 chồng nhau để bắt cả mặt rất nhỏ trong ảnh đoàn đông người
//  - Nhận diện: SFace (OpenCV Zoo, Apache 2.0), căn thẳng mặt theo 5 điểm mốc, cho vector 128 chiều đã chuẩn hoá
//  Cả hai chạy bằng onnxruntime-web (wasm) ngay trong trình duyệt.
import * as ort from './ort/ort.wasm.min.mjs';

export const DETECTOR = 'yunet1';       // bộ tìm mặt; ảnh quét bằng bộ cũ (SSD) sẽ được đề nghị quét lại
export const FACE_VERSION = 3;          // đổi số này mỗi khi vector khuôn mặt không còn tương thích (YuNet vẫn dùng chung SFace + mẫu 5 điểm nên giữ 3)
const BIG = 3200, FAST = 1920;          // cạnh dài tối đa của ảnh khi quét kỹ / quét nhanh (1920 = khung hình video)
const T = 640, TSTEP = 512;             // ô 640×640 của YuNet, chồng nhau 128 px
const SCORE = 0.6, NMS = 0.3;
export const MIN_FACE = 20;             // cỡ mặt (px trên ảnh quét) tối thiểu để lấy
const MAX_FACES = 120;
// Vị trí chuẩn của 5 điểm mốc trên ảnh mặt 112x112 (chuẩn ArcFace/SFace)
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];

let session = null, detector = null, loading = null;

async function fetchParts(urls, onProgress) {
  const bufs = []; let got = 0;
  for (const u of urls) {
    const r = await fetch(u); if (!r.ok) throw new Error('Không tải được mô hình (' + r.status + ')');
    const reader = r.body.getReader(); const chunks = [];
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; onProgress?.(got); }
    bufs.push(...chunks);
  }
  const out = new Uint8Array(got); let o = 0; for (const c of bufs) { out.set(c, o); o += c.length; }
  return out;
}

export function loadModels(onMsg) {
  if (!loading) {
    loading = (async () => {
      onMsg?.('Đang tải bộ AI (lần đầu khoảng 38 MB)…');
      ort.env.wasm.numThreads = 1; ort.env.logLevel = 'error';
      ort.env.wasm.wasmPaths = new URL('./ort/', import.meta.url).href;
      const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3 };
      const [det, model] = await Promise.all([
        fetchParts([new URL('./model/yunet.onnx', import.meta.url).href]),
        fetchParts([new URL('./model/sface.part0.bin', import.meta.url).href, new URL('./model/sface.part1.bin', import.meta.url).href], n => onMsg?.(`Đang tải bộ AI… ${Math.round(n / 1048576)}/37 MB`)),
      ]);
      onMsg?.('Đang khởi động bộ AI…');
      detector = await ort.InferenceSession.create(det, opts);
      session = await ort.InferenceSession.create(model, opts);
    })().catch(e => { loading = null; throw e; });
  }
  return loading;
}

export function toCanvas(src, max) {
  const w = src.width || src.naturalWidth, h = src.height || src.naturalHeight;
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c;
}
const starts = L => { if (L <= T) return [0]; const n = Math.ceil((L - T) / TSTEP) + 1, st = (L - T) / (n - 1); return Array.from({ length: n }, (_, i) => Math.round(i * st)); };
const iou = (a, b) => { const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), X = Math.min(a.x + a.w, b.x + b.w), Y = Math.min(a.y + a.h, b.y + b.h); const i = Math.max(0, X - x) * Math.max(0, Y - y); return i / (a.w * a.h + b.w * b.h - i || 1); };
const tileCv = typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: T, height: T }) : null;

// Chạy YuNet trên ô 640×640 đang vẽ trong tileCv. Trả về mặt theo toạ độ của ô.
async function detectTile() {
  const g = tileCv.getContext('2d', { willReadFrequently: true });
  const px = g.getImageData(0, 0, T, T).data, N = T * T, data = new Float32Array(3 * N);
  for (let i = 0; i < N; i++) { data[i] = px[i * 4 + 2]; data[N + i] = px[i * 4 + 1]; data[2 * N + i] = px[i * 4]; }   // BGR, 0..255
  const out = await detector.run({ [detector.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, T, T]) });
  const dets = [];
  for (const s of [8, 16, 32]) {
    const cls = out['cls_' + s].data, obj = out['obj_' + s].data, bb = out['bbox_' + s].data, kp = out['kps_' + s].data, cols = T / s;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
      if (score < SCORE) continue;
      const c = i % cols, r = (i - c) / cols;
      const cx = (c + bb[i * 4]) * s, cy = (r + bb[i * 4 + 1]) * s, w = Math.exp(bb[i * 4 + 2]) * s, h = Math.exp(bb[i * 4 + 3]) * s;
      const kps = []; for (let n = 0; n < 5; n++) kps.push([(kp[i * 10 + 2 * n] + c) * s, (kp[i * 10 + 2 * n + 1] + r) * s]);
      dets.push({ x: cx - w / 2, y: cy - h / 2, w, h, s: score, kps });
    }
  }
  return dets;
}

// Phép biến đổi đồng dạng (xoay + co giãn + tịnh tiến) đưa 5 điểm mốc về vị trí chuẩn
function similarity(src, dst) {
  let sx = 0, sy = 0, dx = 0, dy = 0; const n = src.length;
  for (let i = 0; i < n; i++) { sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1]; }
  sx /= n; sy /= n; dx /= n; dy /= n;
  let a = 0, b = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const px = src[i][0] - sx, py = src[i][1] - sy, qx = dst[i][0] - dx, qy = dst[i][1] - dy;
    a += px * qx + py * qy; b += px * qy - py * qx; den += px * px + py * py;
  }
  a /= den; b /= den;
  return { a, b, tx: dx - (a * sx - b * sy), ty: dy - (b * sx + a * sy) };
}

const alignCv = typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: 112, height: 112 }) : null;
async function embed(big, pts5) {
  const t = similarity(pts5, TEMPLATE);
  const ctx = alignCv.getContext('2d', { willReadFrequently: true });
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 112, 112);
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.setTransform(t.a, t.b, -t.b, t.a, t.tx, t.ty);
  // chỉ vẽ vùng quanh mặt để nhanh và nét
  const s = Math.hypot(t.a, t.b), r = 112 / s * 1.2, cx = (pts5[0][0] + pts5[1][0] + pts5[3][0] + pts5[4][0]) / 4, cy = (pts5[0][1] + pts5[1][1] + pts5[3][1] + pts5[4][1]) / 4;
  const x0 = Math.max(0, Math.floor(cx - r)), y0 = Math.max(0, Math.floor(cy - r)), x1 = Math.min(big.width, Math.ceil(cx + r)), y1 = Math.min(big.height, Math.ceil(cy + r));
  ctx.drawImage(big, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
  const px = ctx.getImageData(0, 0, 112, 112).data, N = 112 * 112, data = new Float32Array(3 * N);
  for (let i = 0; i < N; i++) { data[i] = px[i * 4]; data[N + i] = px[i * 4 + 1]; data[2 * N + i] = px[i * 4 + 2]; }   // RGB, 0..255 (mô hình tự chuẩn hoá)
  const out = await session.run({ data: new ort.Tensor('float32', data, [1, 3, 112, 112]) });
  const v = Float32Array.from(out.fc1.data); let nrm = 0; for (const x of v) nrm += x * x; nrm = Math.sqrt(nrm) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= nrm;
  return v;
}

// Tìm mọi khuôn mặt trong ảnh. Trả về [{d: vector 128 chiều, b: khung mặt (phần nghìn), q: cỡ mặt px}], mặt to trước.
// deep = true: quét ảnh ở cạnh dài tới 3200 px (bắt mặt nhỏ trong ảnh đoàn); false: 1920 px (selfie, khung hình video).
export async function scanFaces(src, deep = true) {
  const big = toCanvas(src, deep ? BIG : FAST), W = big.width, H = big.height, g = tileCv.getContext('2d'), all = [];
  // cỡ mặt q luôn tính theo ảnh thu về 3200 px như trước (gom nhóm, tạo ảnh từ video dựa vào con số này)
  const sw = src.width || src.naturalWidth, sh = src.height || src.naturalHeight, qk = Math.min(BIG, Math.max(sw, sh)) / Math.max(W, H);
  for (const y0 of starts(H)) for (const x0 of starts(W)) {
    g.fillStyle = '#000'; g.fillRect(0, 0, T, T); g.drawImage(big, x0, y0, T, T, 0, 0, T, T);
    for (const d of await detectTile()) {
      const e = 2; if ((d.x < e && x0 > 0) || (d.y < e && y0 > 0) || (d.x + d.w > T - e && x0 + T < W) || (d.y + d.h > T - e && y0 + T < H)) continue;   // mặt bị cắt ở mép ô
      all.push({ ...d, x: d.x + x0, y: d.y + y0, kps: d.kps.map(([a, b]) => [a + x0, b + y0]) });
    }
  }
  if (Math.max(W, H) > T) {                              // thêm 1 lượt cả ảnh thu nhỏ để bắt mặt rất to (selfie, cận mặt)
    const k = Math.min(T / W, T / H); g.fillStyle = '#000'; g.fillRect(0, 0, T, T); g.drawImage(big, 0, 0, W * k, H * k);
    for (const d of await detectTile()) all.push({ ...d, x: d.x / k, y: d.y / k, w: d.w / k, h: d.h / k, kps: d.kps.map(([a, b]) => [a / k, b / k]) });
  }
  all.sort((a, b) => b.s - a.s);
  const keep = []; for (const c of all) if (Math.min(c.w, c.h) * qk >= MIN_FACE && !keep.some(q => iou(q, c) > NMS)) keep.push(c);
  keep.sort((a, b) => b.w * b.h - a.w * a.h); keep.length = Math.min(keep.length, MAX_FACES);
  const out = [];
  for (const c of keep) {
    const pts5 = c.kps, eye = Math.hypot(pts5[1][0] - pts5[0][0], pts5[1][1] - pts5[0][1]);
    if (eye < Math.min(c.w, c.h) * 0.18) continue;     // mặt quay ngang hẳn: vector không đáng tin
    const x = Math.max(0, c.x), y = Math.max(0, c.y), w = Math.min(W, c.x + c.w) - x, h = Math.min(H, c.y + c.h) - y;
    out.push({ d: await embed(big, pts5), b: [x / W, y / H, w / W, h / H].map(v => Math.round(v * 1000)), q: Math.round(Math.min(c.w, c.h) * qk) });
  }
  return out;
}
