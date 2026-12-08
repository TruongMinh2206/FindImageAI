// FindImageAI – Cloudflare Worker
// Phục vụ trang web (thư mục public/) và API lưu ảnh / chỉ mục khuôn mặt trên R2.
//
// Biến môi trường:
//   ADMIN_PASSWORD  (Secret)  – mật khẩu quản trị album
//   PUBLIC_URL      (tuỳ chọn) – tên miền công khai của bucket R2, VD https://anh.tenmien.com
//   GOOGLE_API_KEY  (Secret, tuỳ chọn) – để nhập ảnh từ thư mục Google Drive công khai
// Binding:
//   BUCKET – R2 bucket chứa ảnh và index.json
//   ASSETS – thư mục public/

const INDEX_KEY = 'index.json';
const FACES_KEY = 'faces.json';  // dữ liệu khuôn mặt của từng ảnh/video, tách riêng cho trang mở nhanh
const ADMIN_KEY = 'admin.json';   // cấu hình chỉ quản trị xem được (VD: link thư mục Drive của từng team)
const FILE_RE = /^((p|t|f)\/[A-Za-z0-9_-]{6,80}\.jpg|l\/[A-Za-z0-9_-]{6,64}\.png|v\/[A-Za-z0-9_-]{6,80}\.(mp4|m4v|mov|webm)|a\/[A-Za-z0-9_-]{6,80}\.(mp3|m4a|aac|wav|ogg))$/;
// .mov của điện thoại thường là H.264 nên trả về dạng video/mp4 để trình duyệt chịu phát
const TYPES = { jpg: 'image/jpeg', png: 'image/png', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg' };
const typeOf = key => TYPES[key.split('.').pop()] || 'application/octet-stream';
const FILE_META = key => ({ contentType: typeOf(key), cacheControl: 'public, max-age=31536000, immutable' });
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,100}$/;

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });

function isAdmin(req, env) {
  const pw = env.ADMIN_PASSWORD;
  if (!pw) return false;
  const got = req.headers.get('authorization') || '';
  const want = 'Bearer ' + pw;
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (!env.BUCKET) return json({ error: 'Chưa gắn R2 bucket (binding BUCKET).' }, 500);

    const method = req.method;

    // Cấu hình công khai cho trang web
    if (path === '/api/config' && method === 'GET') {
      return json({
        publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
        hasPassword: !!env.ADMIN_PASSWORD,
        hasDrive: !!env.GOOGLE_API_KEY,
      });
    }

    // Kiểm tra mật khẩu quản trị
    if (path === '/api/auth' && method === 'POST') {
      return isAdmin(req, env) ? json({ ok: true }) : json({ ok: false }, 401);
    }

    // Chỉ mục album: thông tin + danh sách ảnh + vector khuôn mặt
    if (path === '/api/index') {
      if (method === 'GET') {
        const obj = await env.BUCKET.get(INDEX_KEY);
        if (!obj) return json({ v: 1, info: {}, photos: [] });
        return new Response(obj.body, {
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
      if (method === 'PUT') {
        if (!isAdmin(req, env)) return json({ error: 'Sai mật khẩu' }, 401);
        await env.BUCKET.put(INDEX_KEY, req.body, {
          httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' },
        });
        return json({ ok: true });
      }
    }

    // Dữ liệu khuôn mặt (vector, khung mặt…) tách khỏi index.json để trang mở nhanh; khách chỉ cần khi tìm mặt
    if (path === '/api/faces') {
      if (method === 'GET') {
        const obj = await env.BUCKET.get(FACES_KEY);
        if (!obj) return json({ faces: null });
        return new Response(obj.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      }
      if (method === 'PUT') {
        if (!isAdmin(req, env)) return json({ error: 'Sai mật khẩu' }, 401);
        await env.BUCKET.put(FACES_KEY, req.body, { httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' } });
        return json({ ok: true });
      }
    }

    // Cấu hình riêng của quản trị
    if (path === '/api/admin-config') {
      if (!isAdmin(req, env)) return json({ error: 'Sai mật khẩu' }, 401);
      if (method === 'GET') {
        const obj = await env.BUCKET.get(ADMIN_KEY);
        return obj ? new Response(obj.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } }) : json({});
      }
      if (method === 'PUT') {
        await env.BUCKET.put(ADMIN_KEY, req.body, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
        return json({ ok: true });
      }
    }

    // Xoá toàn bộ ảnh (giữ logo). Mỗi lần gọi xoá 1 đợt; trang web gọi lặp đến khi done = true.
    if (path === '/api/purge' && method === 'POST') {
      if (!isAdmin(req, env)) return json({ error: 'Sai mật khẩu' }, 401);
      for (const prefix of ['p/', 't/', 'f/', 'v/']) {
        const l = await env.BUCKET.list({ prefix, limit: 500 });
        const keys = l.objects.map(o => o.key);
        if (keys.length) {
          await env.BUCKET.delete(keys);
          return json({ deleted: keys.length, done: false });
        }
      }
      return json({ deleted: 0, done: true });
    }

    // File ảnh: p/<id>.jpg (ảnh lớn), t/<id>.jpg (ảnh thu nhỏ)
    if (path.startsWith('/api/file/')) {
      const key = decodeURIComponent(path.slice('/api/file/'.length));
      if (!FILE_RE.test(key)) return json({ error: 'Tên file không hợp lệ' }, 400);

      if (method === 'GET' || method === 'HEAD') {
        // Hỗ trợ Range để tua video (Safari bắt buộc phải có)
        const wantRange = req.headers.has('range');
        let obj;
        try { obj = await env.BUCKET.get(key, wantRange ? { range: req.headers } : {}); }
        catch (e) { return new Response('Range Not Satisfiable', { status: 416 }); }
        if (!obj) return new Response('Not found', { status: 404 });
        const h = new Headers();
        obj.writeHttpMetadata(h);
        h.set('etag', obj.httpEtag);
        h.set('cache-control', 'public, max-age=31536000, immutable');
        h.set('accept-ranges', 'bytes');
        let status = 200;
        if (wantRange && obj.range) {
          const r = obj.range;
          const offset = 'suffix' in r ? obj.size - r.suffix : (r.offset || 0);
          const length = 'suffix' in r ? r.suffix : (r.length ?? obj.size - offset);
          h.set('content-range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
          h.set('content-length', String(length));
          status = 206;
        } else h.set('content-length', String(obj.size));
        return new Response(method === 'HEAD' ? null : obj.body, { status, headers: h });
      }
      if (method === 'PUT') {
        if (!isAdmin(req, env)) return json({ error: 'Sai mật khẩu' }, 401);
        await env.BUCKET.put(key, req.body, { httpMetadata: FILE_META(key) });
        return json({ ok: true, key });
      }
      if (method === 'DELETE') {
        if (!isAdmin(req, env)) return json({ error: 'Sai mật khẩu' }, 401);
        await env.BUCKET.delete(key);
        return json({ ok: true });
      }
    }

    // Tải video lớn lên R2 theo từng phần (Worker giới hạn mỗi lượt gửi 100 MB)
    if (path.startsWith('/api/mpu/') && method !== 'GET') {
      if (!isAdmin(req, env)) return json({ error: 'Sai mật khẩu' }, 401);
      const key = url.searchParams.get('key') || '';
      if (!FILE_RE.test(key) || !key.startsWith('v/')) return json({ error: 'Tên file không hợp lệ' }, 400);
      if (path === '/api/mpu/create') {
        const m = await env.BUCKET.createMultipartUpload(key, { httpMetadata: FILE_META(key) });
        return json({ uploadId: m.uploadId });
      }
      const uploadId = url.searchParams.get('uploadId') || '';
      if (!uploadId) return json({ error: 'Thiếu uploadId' }, 400);
      const m = env.BUCKET.resumeMultipartUpload(key, uploadId);
      if (path === '/api/mpu/part' && method === 'PUT') {
        const n = +url.searchParams.get('n');
        if (!Number.isInteger(n) || n < 1 || n > 10000) return json({ error: 'Số phần không hợp lệ' }, 400);
        const part = await m.uploadPart(n, await req.arrayBuffer());
        return json({ partNumber: part.partNumber, etag: part.etag });
      }
      if (path === '/api/mpu/complete' && method === 'POST') {
        const { parts } = await req.json();
        await m.complete(parts);
        return json({ ok: true, key });
      }
      if (path === '/api/mpu/abort' && method === 'POST') {
        try { await m.abort(); } catch (e) {}
        return json({ ok: true });
      }
    }

    // Nhập ảnh từ Google Drive (chỉ quản trị)
    if (path.startsWith('/api/drive/') && (method === 'GET' || (method === 'POST' && (path === '/api/drive/copy' || path === '/api/drive/copypart')))) {
      if (!isAdmin(req, env)) return json({ error: 'Sai mật khẩu' }, 401);
      const key = env.GOOGLE_API_KEY;
      const apiBase = env.DRIVE_API_BASE || 'https://www.googleapis.com/drive/v3';

      if (path === '/api/drive/list') {
        if (!key) return json({ error: 'Chưa đặt GOOGLE_API_KEY trên Cloudflare.' }, 400);
        const folder = url.searchParams.get('folder') || '';
        if (!DRIVE_ID_RE.test(folder)) return json({ error: 'Link thư mục Drive không hợp lệ' }, 400);
        const qs = new URLSearchParams({
          q: `'${folder}' in parents and trashed = false and (mimeType contains 'image/' or mimeType contains 'video/' or mimeType = 'application/vnd.google-apps.folder')`,
          fields: 'nextPageToken,files(id,name,size,modifiedTime,mimeType)',
          pageSize: '1000',
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true',
          key,
        });
        const token = url.searchParams.get('pageToken');
        if (token) qs.set('pageToken', token);
        const r = await fetch(`${apiBase}/files?${qs}`);
        if (!r.ok) {
          let msg = '';
          try { msg = (await r.json()).error?.message || ''; } catch (e) {}
          return json({ error: `Google Drive báo lỗi ${r.status}. ${msg}`.trim() }, 502);
        }
        const d = await r.json();
        const all = d.files || [];
        return json({
          files: all.filter(f => f.mimeType !== 'application/vnd.google-apps.folder'),
          folders: all.filter(f => f.mimeType === 'application/vnd.google-apps.folder').map(f => ({ id: f.id, name: f.name })),
          next: d.nextPageToken || null,
        });
      }

      // Chép 1 phần (byte start–end) của video Drive vào 1 phần multipart upload trên R2.
      // Trình duyệt chia file thành nhiều phần, gọi song song, phần nào lỗi/treo thì thử lại riêng phần đó.
      if (path === '/api/drive/copypart') {
        if (!key) return json({ error: 'Chưa đặt GOOGLE_API_KEY trên Cloudflare.' }, 400);
        const id = url.searchParams.get('id') || '', dest = url.searchParams.get('key') || '', uploadId = url.searchParams.get('uploadId') || '';
        const n = +url.searchParams.get('n'), start = +url.searchParams.get('start'), end = +url.searchParams.get('end');
        if (!DRIVE_ID_RE.test(id)) return json({ error: 'Mã file không hợp lệ' }, 400);
        if (!FILE_RE.test(dest) || !dest.startsWith('v/') || !uploadId) return json({ error: 'Tên file không hợp lệ' }, 400);
        if (!Number.isInteger(n) || n < 1 || n > 10000 || !(start >= 0) || !(end >= start)) return json({ error: 'Phần không hợp lệ' }, 400);
        const want = end - start + 1;
        const r = await fetch(`${apiBase}/files/${id}?alt=media&supportsAllDrives=true&key=${key}`, { headers: { range: `bytes=${start}-${end}` } });
        const ct = r.headers.get('content-type') || '', len = +r.headers.get('content-length') || 0;
        if (!r.ok || /json|html|text\//.test(ct)) {
          let msg = '';
          try { msg = (await r.json()).error?.message || ''; } catch (e) {}
          return json({ error: `Drive báo lỗi ${r.status}. ${msg}`.trim() }, 502);
        }
        // Drive phải trả đúng đoạn đã xin (206); nếu trả cả file thì chỉ chấp nhận khi đó đúng là cả file
        if (r.status !== 206 && !(start === 0 && len === want)) { try { await r.body?.cancel(); } catch (e) {} return json({ error: 'Drive không hỗ trợ tải từng phần' }, 502); }
        const body = len === want ? r.body : await r.arrayBuffer();
        const part = await env.BUCKET.resumeMultipartUpload(dest, uploadId).uploadPart(n, body);
        return json({ partNumber: part.partNumber, etag: part.etag });
      }

      // Chép video từ Drive thẳng sang R2 ngay trên Cloudflare (không đi qua mạng của máy quản trị)
      if (path === '/api/drive/copy') {
        if (!key) return json({ error: 'Chưa đặt GOOGLE_API_KEY trên Cloudflare.' }, 400);
        const id = url.searchParams.get('id') || '', dest = url.searchParams.get('key') || '';
        if (!DRIVE_ID_RE.test(id)) return json({ error: 'Mã file không hợp lệ' }, 400);
        if (!FILE_RE.test(dest) || !dest.startsWith('v/')) return json({ error: 'Tên file không hợp lệ' }, 400);
        const r = await fetch(`${apiBase}/files/${id}?alt=media&supportsAllDrives=true&key=${key}`);
        const ct = r.headers.get('content-type') || '', len = +r.headers.get('content-length') || 0;
        if (!r.ok || /json|html|text\//.test(ct)) {                // Drive báo lỗi bằng JSON / trang HTML
          let msg = '';
          try { msg = (await r.json()).error?.message || ''; } catch (e) {}
          return json({ error: `Không lấy được video từ Drive (${r.status}). ${msg}`.trim() }, 502);
        }
        // R2 cần biết trước dung lượng khi ghi dạng luồng; Drive thường có sẵn content-length
        const body = len ? r.body : await r.arrayBuffer();
        const obj = await env.BUCKET.put(dest, body, { httpMetadata: FILE_META(dest) });
        return json({ ok: true, key: dest, size: obj?.size || len });
      }

      // Video gốc từ Drive (cần GOOGLE_API_KEY)
      if (path === '/api/drive/vid') {
        if (!key) return json({ error: 'Chưa đặt GOOGLE_API_KEY trên Cloudflare.' }, 400);
        const id = url.searchParams.get('id') || '';
        if (!DRIVE_ID_RE.test(id)) return json({ error: 'Mã file không hợp lệ' }, 400);
        const r = await fetch(`${apiBase}/files/${id}?alt=media&supportsAllDrives=true&key=${key}`);
        const ct = r.headers.get('content-type') || '';
        if (!r.ok || !(ct.startsWith('video/') || ct.startsWith('application/octet-stream'))) {
          let msg = '';
          try { msg = (await r.json()).error?.message || ''; } catch (e) {}
          return json({ error: `Không lấy được video từ Drive (${r.status}). ${msg}`.trim() }, 502);
        }
        const h = { 'content-type': ct.startsWith('video/') ? ct : 'video/mp4', 'cache-control': 'no-store' };
        if (r.headers.get('content-length')) h['content-length'] = r.headers.get('content-length');
        return new Response(r.body, { headers: h });
      }

      if (path === '/api/drive/img') {
        const id = url.searchParams.get('id') || '';
        if (!DRIVE_ID_RE.test(id)) return json({ error: 'Mã file không hợp lệ' }, 400);
        const isImg = r => r.ok && (r.headers.get('content-type') || '').startsWith('image/');
        const thumbBase = env.DRIVE_THUMB_BASE || 'https://drive.google.com/thumbnail';
        const sources = {
          // bản Google đã thu nhỏ (nhẹ hơn ảnh gốc nhiều lần)
          thumb: () => fetch(`${thumbBase}?id=${id}&sz=w3200`),
          // ảnh gốc
          original: () => key ? fetch(`${apiBase}/files/${id}?alt=media&supportsAllDrives=true&key=${key}`) : null,
        };
        const wantOrig = url.searchParams.get('orig') === '1';
        const order = wantOrig ? ['original', 'thumb'] : ['thumb', 'original'];
        let detail = '';
        for (const name of order) {             // cách đầu không được thì tự thử cách còn lại
          let r = null;
          try { r = await sources[name](); } catch (e) { detail += `${name}: ${e.message}; `; continue; }
          if (!r) continue;
          if (isImg(r)) {
            return new Response(r.body, {
              headers: { 'content-type': r.headers.get('content-type'), 'cache-control': 'no-store', 'x-drive-source': name },
            });
          }
          let msg = '';
          try { const t = await r.text(); msg = (t.match(/"message":\s*"([^"]+)"/) || [])[1] || ''; } catch (e) {}
          detail += `${name}: ${r.status} ${msg}`.trim() + '; ';
        }
        return json({ error: 'Không lấy được ảnh từ Drive (' + detail.trim() + ')' }, 502);
      }
    }

    return json({ error: 'Không tìm thấy' }, 404);
  },
};
