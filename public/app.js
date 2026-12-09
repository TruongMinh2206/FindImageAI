// FindImageAI – logic trang album (chạy trên Cloudflare Worker + R2)
import { clusterFaces as runCluster } from './cluster.js';
import { loadModels, scanFaces, toCanvas, FACE_VERSION, DETECTOR } from './faces.js';
import { scanVideo, openVideo, isVideoFile, videoExt, fmtTime, mergeSegs } from './video.js';
import { parseScript, planVideo, Renderer, fmtT, canvasSize, pickMime, dayOf, WANT_NAME } from './editor.js';
import { GO_GLOBAL_60 } from './kichban-go-global.js';
const $ = s => document.querySelector(s);
const ICON_DL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>';
const ICON_SELFIE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="10" r="3"/><path d="M7 18c1-2.5 3-3.5 5-3.5s4 1 5 3.5"/></svg>';
const PAGE = 120;            // số ảnh hiển thị mỗi lần cuộn
const Q_SCALE = 300;         // lượng tử hoá vector khuôn mặt về Int8
const SAVE_EVERY = 10;       // lưu chỉ mục sau mỗi N ảnh khi thêm ảnh
const MIN_PHOTOS = 2;        // người xuất hiện ít nhất N ảnh mới hiện ra
const MAX_PEOPLE = 400;
const ZIP_MAX = 500;
const MAX_SELFIES = 3;
// Ngưỡng khoảng cách giữa 2 vector SFace: cùng người thường < 0.9, khác người thường > 1.2
const T_VERY = 0.90, T_LIKE = 1.03, T_DEFAULT = 1.03;
const STRICT_T = T_VERY;      // bấm vào một người: chỉ lấy ảnh "Rất giống"           // số ảnh tối đa cho 1 lần tải zip
const PART = 8*1048576;       // video lớn hơn mức này được tải lên R2 theo từng phần (R2 cần mỗi phần ≥ 5 MB)
const PART_PARALLEL = 4;      // số phần gửi cùng lúc

/* ---------------- state ---------------- */
const S = {
  publicUrl:'', hasDrive:false, pw:null, canEdit:false,
  info:{}, photos:[], people:[], cat:null, kind:null, sort:'time', shown:0,
  selfie:null, selfieUrl:null, threshold:T_DEFAULT, matches:new Map(),
  person:null,
  lbList:[], lbIdx:0, busy:false, stop:false, gone:new Set(),
};
const fileUrl = key => key ? (S.publicUrl ? S.publicUrl + '/' + key : '/api/file/' + key) : '';
const byTime = (a,b)=>(a.taken||a.at||0)-(b.taken||b.at||0);
const isVid = p => p?.t==='v';
const vidKey = p => 'v/'+p.id+'.'+p.ext;
const mediaKeys = p => ['p/'+p.id+'.jpg','t/'+p.id+'.jpg',...(isVid(p)?[vidKey(p)]:[])];

/* ---------------- API ---------------- */
async function api(path, opts={}){
  const headers = {...(opts.headers||{})};
  if(S.pw) headers.authorization = 'Bearer ' + S.pw;
  const r = await fetch(path, {...opts, headers});
  if(!r.ok){
    let msg = 'Lỗi ' + r.status;
    try{ msg = (await r.json()).error || msg; }catch(e){}
    const err = new Error(msg); err.status = r.status; throw err;
  }
  return r;
}
// Dữ liệu khuôn mặt nằm riêng trong faces.json (nặng); index.json chỉ còn thông tin nhẹ để trang hiện ngay.
const FACE_FIELDS = ['f','b','q','g','ts','ft'];
const withFaces = p => ({...p, _f: p.v===FACE_VERSION ? (p.f||[]).map(decodeFace) : []});   // vector của bộ AI cũ không dùng được
async function loadIndex({faces=true}={}){
  const d = await (await api('/api/index?t=' + Date.now())).json();
  S.info = d.info || {};
  S.people = d.people || [];
  S.recaps = d.recaps || [];
  S.photos = (d.photos || []).map(withFaces);       // album cũ: khuôn mặt còn nằm trong index.json
  S.photos.sort(byTime);
  S.facesReady = d.photos?.some(p=>p.f) ? Promise.resolve() : loadFaces();
  if(faces) await S.facesReady;
}
async function loadFaces(){
  const F = (await (await api('/api/faces?t=' + Date.now())).json()).faces;
  if(!F) return;
  S.photos = S.photos.map(p => F[p.id] ? withFaces({...p, ...F[p.id]}) : p);
  S.facesVer = (S.facesVer||0) + 1;                  // để các số đếm theo khuôn mặt được tính lại
}
const facesReady = () => S.facesReady || Promise.resolve();
// merge=true (khi đang nhập): đọc bản trên máy chủ, giữ lại ảnh/video tab khác vừa thêm và thông tin album mới nhất
async function saveIndex({merge=false}={}){
  await facesReady();
  if(merge){
    try{
      const d=await (await api('/api/index?t='+Date.now())).json();
      const have=new Set(S.photos.map(p=>p.id));
      const add=(d.photos||[]).filter(p=>!have.has(p.id) && !S.gone.has(p.id));
      if(add.length){
        const F=add.some(p=>p.f) ? {} : ((await (await api('/api/faces?t='+Date.now())).json()).faces||{});
        for(const p of add) S.photos.push(withFaces({...p, ...(F[p.id]||{})}));
      }
      if(d.info) S.info=d.info;
      if(d.recaps) S.recaps=d.recaps;
    }catch(e){ console.warn('Không đọc được bản mới nhất để gộp', e); }
  }
  const now = Date.now(), faces = {}, photos = [];
  for(const {_f, ...p} of S.photos){
    const light = {...p}, fx = {};
    for(const k of FACE_FIELDS) if(k in p){ fx[k] = p[k]; delete light[k]; }
    faces[p.id] = fx; photos.push(light);
  }
  // ghi faces.json trước: khách đọc index.json mới luôn tìm được khuôn mặt tương ứng
  await api('/api/faces', {method:'PUT', headers:{'content-type':'application/json'}, body: JSON.stringify({v:FACE_VERSION, updatedAt:now, faces})});
  const out = { v:FACE_VERSION, updatedAt: now, info: S.info, people: S.people,
    recaps: (S.recaps||[]).map(({_f, ...rest}) => rest), photos };
  await api('/api/index', {method:'PUT', headers:{'content-type':'application/json'}, body: JSON.stringify(out)});
}

/* ---------------- vector khuôn mặt ---------------- */
function encodeFace(desc){
  const q = new Int8Array(128);
  for(let i=0;i<128;i++) q[i] = Math.max(-127, Math.min(127, Math.round(desc[i]*Q_SCALE)));
  let s=''; for(const b of new Uint8Array(q.buffer)) s += String.fromCharCode(b);
  return btoa(s);
}
function decodeFace(b64){
  const s = atob(b64), f = new Float32Array(128);
  for(let i=0;i<128;i++){ const c = s.charCodeAt(i); f[i] = (c>127 ? c-256 : c)/Q_SCALE; }
  return f;
}
function dist(a,b){ let s=0; for(let i=0;i<128;i++){ const d=a[i]-b[i]; s+=d*d; } return Math.sqrt(s); }
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2,10);
const tick = () => new Promise(r=>setTimeout(r,0));

/* ---------------- toast / confirm ---------------- */
let toastT;
function toast(msg, ms=3400){ const t=$('#toast'); t.textContent=msg; t.classList.remove('hidden'); clearTimeout(toastT); toastT=setTimeout(()=>t.classList.add('hidden'),ms); }
function ask(title, text, yes='Đồng ý'){
  return new Promise(res=>{
    $('#cfTitle').textContent=title; $('#cfText').textContent=text; $('#cfYes').textContent=yes;
    const m=$('#confirm'); m.classList.remove('hidden');
    const done=v=>{ m.classList.add('hidden'); $('#cfYes').onclick=$('#cfNo').onclick=null; res(v); };
    $('#cfYes').onclick=()=>done(true); $('#cfNo').onclick=()=>done(false);
  });
}

/* ---------------- ảnh ---------------- */
async function fileToBitmap(file){
  try{ return await createImageBitmap(file,{imageOrientation:'from-image'}); }
  catch(e){
    const url=URL.createObjectURL(file);
    try{ const img=new Image(); img.src=url; await img.decode(); return img; }
    finally{ setTimeout(()=>URL.revokeObjectURL(url),1000); }
  }
}
const canvasBlob=(c,q=.85,type='image/jpeg')=>new Promise(r=>c.toBlob(r,type,q));

/* ---------------- hiển thị ---------------- */
function renderBrand(){
  const i=S.info||{}, logos=(i.logos||[]).slice(0,2).filter(Boolean);
  setFavicon((i.logos||[])[2] || (i.logos||[])[0] || null);
  const mk=(host,withSep)=>{
    host.textContent='';
    logos.forEach((id,k)=>{
      if(k && withSep){ const s=document.createElement('span'); s.className='sep'; host.appendChild(s); }
      const img=document.createElement('img'); img.src=fileUrl('l/'+id+'.png'); img.alt=k?'Logo thương hiệu':'Logo công ty'; host.appendChild(img);
    });
  };
  const b=$('#brand');
  if(logos.length) mk(b,true);
  else { b.textContent=''; if(i.brand){ const t=document.createElement('span'); t.className='txt'; t.textContent=i.brand; b.appendChild(t); } }
  mk($('#footLogos'),false);
  $('#footLogos').classList.toggle('hidden',!logos.length);
  $('#footBrand').textContent = i.brand || i.title || 'Album ảnh';
}
let favId;
async function setFavicon(id){
  if(id===favId) return; favId=id;
  const link=$('#favicon'); if(!id){ link.href='data:,'; return; }
  try{
    const bmp=await createImageBitmap(await (await fetch('/api/file/l/'+id+'.png')).blob());
    const c=document.createElement('canvas'); c.width=c.height=64;
    const k=Math.min(64/bmp.width,64/bmp.height), w=bmp.width*k, hh=bmp.height*k;
    c.getContext('2d').drawImage(bmp,(64-w)/2,(64-hh)/2,w,hh);
    if(favId===id){ link.type='image/png'; link.href=c.toDataURL('image/png'); }
  }catch(e){}
}
function renderInfo(){
  const i=S.info||{};
  $('#title').textContent = i.title ? 'Album '+i.title : (S.canEdit ? 'Album chưa đặt tên' : 'Album ảnh');
  $('#heroSub').textContent = [i.eyebrow, i.date, i.place].filter(Boolean).join(' · ');
  document.title = (i.title ? i.title+' · ' : '') + 'Album ảnh';
  const cover = (i.cover && S.photos.some(p=>p.id===i.cover)) ? i.cover : S.photos[0]?.id;
  $('#hero').classList.toggle('nocover', !cover);
  $('#heroBg').style.backgroundImage = cover ? `url("${fileUrl('p/'+cover+'.jpg')}")` : '';
  renderBrand();
}
// Mỗi người được lọc giống hệt tìm bằng selfie: lấy mặt mẫu rõ nhất của họ rồi so khớp với toàn album
function personDescs(x){
  const out=[]; for(const [pid,i] of (x.r||[])){ const p=S.photos.find(p=>p.id===pid); if(p?._f?.[i]) out.push(p._f[i]); }
  return out;
}
function matchPhotos(descs, th){
  const m=new Map(); if(!descs?.length) return m;
  for(const p of S.photos){
    if(!p._f?.length) continue;
    let best=9; for(const f of p._f) for(const sv of descs){ const d=dist(sv,f); if(d<best) best=d; }
    if(best<=th) m.set(p.id,best);
  }
  return m;
}
// Các đoạn [giây bắt đầu, giây kết thúc] trong video có khuôn mặt khớp
function videoSegs(p, descs, th){
  if(!isVid(p) || !descs?.length) return [];
  const segs=[]; p._f.forEach((f,i)=>{ if(descs.some(d=>dist(d,f)<=th)) segs.push(...(p.ts?.[i]||[])); });
  return mergeSegs(segs);
}
const curTh = () => S.strict?STRICT_T:S.threshold;
let countCache={key:'',m:new Map()};
function personCounts(){
  if(S.people.length && S.people.every(x=>x.n!=null)) return new Map(S.people.map(x=>[x.id,x.n]));   // đếm sẵn lúc gom nhóm
  const key=S.people.length+'|'+S.photos.length+'|'+(S.people[0]?.av||'')+'|'+(S.facesVer||0);
  if(countCache.key!==key){ const m=new Map(); for(const x of S.people) m.set(x.id,matchPhotos(personDescs(x),STRICT_T).size); countCache={key,m}; }
  return countCache.m;
}
function renderPeople(){
  const counts=personCounts();
  const list=S.people.filter(x=>(counts.get(x.id)||0)>=MIN_PHOTOS).sort((a,b)=>counts.get(b.id)-counts.get(a.id));
  $('#peopleStat').classList.toggle('hidden',!list.length); $('#nPeople').textContent=list.length;
  $('#peopleSub').textContent=list.length
    ? `AI đã nhận diện sẵn ${list.length} người trong album. Chạm vào khuôn mặt của bạn để xem ảnh của mình, hoặc tìm bằng ảnh selfie.`
    : 'Tải 1 ảnh selfie để AI lọc ra những ảnh có bạn.';
  const host=$('#faces'); host.textContent='';
  for(const x of list){
    const b=document.createElement('button'); b.className='face'+(S.person===x.id?' on':'');
    const n=counts.get(x.id)||0; b.setAttribute('aria-label',`Xem ${n} ảnh của người này`);
    const av=document.createElement('span'); av.className='av';
    const img=document.createElement('img'); img.loading='lazy'; img.alt=''; img.src=fileUrl(x.av); av.appendChild(img);
    const sm=document.createElement('small'); sm.textContent=n+' ảnh';
    b.append(av,sm); b.onclick=()=>pickPerson(x.id); host.appendChild(b);
  }
}
function openPeople(){ renderPeople(); $('#peopleModal').classList.remove('hidden'); }
const onAct=(name,fn)=>document.querySelectorAll(`[data-act=${name}]`).forEach(b=>b.addEventListener('click',fn));
onAct('people',openPeople); $('#peopleStat').onclick=openPeople;
$('#selfieBtn').onclick=()=>{ $('#peopleModal').classList.add('hidden'); openFace(); };
function toGrid(){ $('#bar').scrollIntoView({behavior:'smooth'}); }
async function pickPerson(id){
  if(!S.photos.some(p=>p._f?.length)){ toast('Đang tải dữ liệu khuôn mặt…',3000); await facesReady(); }
  const x=S.people.find(x=>x.id===id), descs=x?personDescs(x):[];
  if(!descs.length){ toast('Không đọc được khuôn mặt mẫu của người này.'); return; }
  S.person=id; S.strict=true; S.selfie=descs; S.selfieUrl=fileUrl(x.av); S.sort='match'; S.addMode=false; S.included=new Set([id]);
  recompute(); saveSelfie();
  $('#peopleModal').classList.add('hidden'); showChip(); renderGrid(); toGrid();
  if(S.wantVideo){ S.wantVideo=false; openMyVideo(); } else recapHint();
}
const hasFilter = () => !!S.selfie?.length;
function categories(){
  const m=new Map(); for(const p of S.photos) if(p.c) m.set(p.c,(m.get(p.c)||0)+1);
  return [...m.keys()].sort((a,b)=>a.localeCompare(b,'vi',{numeric:true}));
}
function renderChips(){
  const cats=categories(), host=$('#chips'), hasVid=S.photos.some(isVid);
  if(S.cat && !cats.includes(S.cat)) S.cat=null;
  if(!hasVid) S.kind=null;
  $('#chipsrow').classList.toggle('nocats',!cats.length && !hasVid); host.textContent=''; if(!cats.length && !hasVid) return;
  const mk=(label,on,fn)=>{ const b=document.createElement('button'); b.className='chipbtn'+(on?' on':''); b.textContent=label; b.title=label;
    b.onclick=()=>{ fn(); renderChips(); renderGrid(); }; host.appendChild(b); };
  mk('Tất cả',!S.cat&&!S.kind,()=>{ S.cat=null; S.kind=null; });
  if(hasVid){ mk('Ảnh',S.kind==='p',()=>S.kind=S.kind==='p'?null:'p'); mk('Video',S.kind==='v',()=>S.kind=S.kind==='v'?null:'v'); }
  if(cats.length){ const l=document.createElement('span'); l.className='chiplbl'; l.textContent=cats.every(c=>dayOf(c)!=null)?'Theo ngày:':'Team chụp:'; host.appendChild(l); }
  cats.forEach(c=>mk(c,S.cat===c,()=>S.cat=S.cat===c?null:c));
}
function currentList(){
  let list=S.photos;
  if(S.cat) list=list.filter(p=>p.c===S.cat);
  if(S.kind) list=list.filter(p=>isVid(p)===(S.kind==='v'));
  if(S.selfie?.length) list=list.filter(p=>S.matches.has(p.id));
  list=[...list];
  if(S.sort==='new') list.sort((a,b)=>byTime(b,a));
  else if(S.sort==='name') list.sort((a,b)=>(a.name||'').localeCompare(b.name||'','vi',{numeric:true}));
  else if(S.selfie?.length && S.sort==='match'){ const grp=p=>(p._f?.length||0)>3?1:0;   // ảnh cá nhân trước, ảnh tập thể sau
    list.sort((a,b)=>grp(a)-grp(b) || S.matches.get(a.id)-S.matches.get(b.id)); }
  else list.sort(byTime);
  return list;
}
function tile(p, list, idx){
  const d=document.createElement('div'); d.className='tile'; d.tabIndex=0; d.setAttribute('role','button'); d.setAttribute('aria-label','Xem ảnh');
  const img=document.createElement('img'); img.loading='lazy'; img.decoding='async'; img.alt='';
  img.src=fileUrl('t/'+p.id+'.jpg');
  if(p.w&&p.h){ img.width=p.w; img.height=p.h; img.style.aspectRatio=p.w+'/'+p.h; }
  d.appendChild(img);
  if(S.selfie?.length && S.matches.has(p.id)){
    const b=document.createElement('span'); b.className='badge';
    const dd=S.matches.get(p.id); b.textContent= dd<T_VERY?'Rất giống':dd<T_LIKE?'Giống':'Có thể giống';
    d.appendChild(b);
  }
  if(isVid(p)){
    const v=document.createElement('span'); v.className='vbadge'; v.textContent='▶ '+fmtTime(p.dur||0); d.appendChild(v);
    d.setAttribute('aria-label','Xem video');
  }
  const dl=document.createElement('button'); dl.className='dl'; dl.innerHTML=ICON_DL; dl.setAttribute('aria-label',isVid(p)?'Tải video':'Tải ảnh');
  dl.onclick=e=>{ e.stopPropagation(); downloadOne(p); };
  d.appendChild(dl);
  d.onclick=()=>openLB(list,idx);
  d.onkeydown=e=>{ if(e.key==='Enter'&&e.target===d) openLB(list,idx); };
  return d;
}
let gridList=[];
function renderGrid(){
  gridList=currentList(); const list=gridList; renderSort();
  $('#nAll').textContent=S.photos.length.toLocaleString('vi-VN');
  $('#nMine').textContent=list.length;
  $('#grid').textContent=''; S.shown=0; renderMore();
  const empty=$('#empty');
  if(list.length || $('#loadNote').dataset.loading){ empty.classList.add('hidden'); return; }
  empty.classList.remove('hidden'); empty.textContent='';
  const h=document.createElement('h3'), p=document.createElement('p'); empty.append(h,p);
  const btn=(label,cls,fn)=>{ const b=document.createElement('button'); b.className='btn '+cls; b.textContent=label; b.onclick=fn; empty.appendChild(b); };
  if(hasFilter()){ h.textContent='Chưa tìm thấy ảnh nào có bạn'; p.textContent=S.cat?'Không có ảnh của bạn trong mục này. Thử chọn "Tất cả".':'Thử một ảnh selfie khác rõ mặt hơn, hoặc nới độ khớp rộng hơn.'; btn('Tìm lại','primary',openPeople); }
  else if(S.canEdit){ h.textContent='Album đang trống'; p.textContent='Thêm ảnh sự kiện, AI sẽ tự quét và gom nhóm khuôn mặt.'; btn('Thêm ảnh','primary',openAdmin); }
  else { h.textContent='Album chưa có ảnh'; p.textContent='Ảnh sự kiện sẽ xuất hiện ở đây khi ban tổ chức tải lên.'; }
}
function renderMore(){
  const list=gridList; if(S.shown>=list.length) return;
  const frag=document.createDocumentFragment();
  const end=Math.min(list.length, S.shown+PAGE);
  for(let i=S.shown;i<end;i++) frag.appendChild(tile(list[i],list,i));
  S.shown=end; $('#grid').appendChild(frag);
}
new IntersectionObserver(es=>{ if(es.some(e=>e.isIntersecting)) renderMore(); },{rootMargin:'1200px'}).observe($('#sentinel'));
function renderStats(){
  $('#sPhotos').textContent=S.photos.length.toLocaleString('vi-VN');
  $('#sFaces').textContent=S.photos.reduce((s,p)=>s+(p._f?.length||0),0).toLocaleString('vi-VN');
  $('#sPeople').textContent=S.people.length.toLocaleString('vi-VN');
  $('#sSize').textContent=(S.photos.reduce((s,p)=>s+(p.bytes||0),0)/1073741824).toFixed(2)+' GB';
}
function renderAll(){ renderInfo(); renderPeople(); renderChips(); renderGrid(); renderStats(); renderVideoBtn(); if(S.canEdit && !BT.busy) renderBatch(); }
function renderVideoBtn(){ document.querySelectorAll('[data-act=myvideo]').forEach(b=>b.classList.remove('hidden')); }   // luôn hiện để khách biết chỗ xem video của mình

/* ---------------- thanh công cụ ---------------- */
$('#viewAllBtn').onclick=toGrid;
$('#heroFind').onclick=openPeople;   // nút lớn ngay đầu trang: chọn khuôn mặt hoặc tìm bằng selfie
new IntersectionObserver(es=>{ const away=es[0].intersectionRatio>0.35; $('#dock').classList.toggle('away',away); if(away) $('#sortMenu').classList.add('hidden'); },{threshold:[0,0.35,1]}).observe($('#hero'));
const SORT_NAME={time:'Cũ trước',new:'Mới trước',name:'Tên ảnh',match:'Ảnh cá nhân trước'};
function renderSort(){ document.querySelectorAll('.sortlbl').forEach(e=>e.textContent=SORT_NAME[S.sort]||''); }
onAct('sort',e=>{
  e.stopPropagation(); const m=$('#sortMenu'), r=e.currentTarget.getBoundingClientRect(), wasHidden=m.classList.contains('hidden');
  m.querySelectorAll('button').forEach(b=>b.classList.toggle('on',b.dataset.sort===S.sort));
  m.classList.toggle('hidden',!wasHidden); if(!wasHidden) return;
  if(e.currentTarget.closest('.dock')){ m.style.top=''; m.style.right=''; m.style.left='50%'; m.style.bottom=(innerHeight-r.top+8)+'px'; m.style.transform='translateX(-50%)'; }
  else { m.style.bottom=''; m.style.left=''; m.style.transform=''; m.style.top=(r.bottom+6)+'px'; m.style.right=Math.max(8,innerWidth-r.right)+'px'; }
});
document.querySelectorAll('#sortMenu button').forEach(b=>b.onclick=()=>{ S.sort=b.dataset.sort; $('#sortMenu').classList.add('hidden'); renderGrid(); });
document.addEventListener('click',()=>$('#sortMenu').classList.add('hidden'));
window.addEventListener('scroll',()=>$('#sortMenu').classList.add('hidden'),{passive:true});
const setLayout=on=>{ document.body.classList.toggle('squares',on); document.querySelectorAll('[data-act=layout]').forEach(b=>b.classList.toggle('on',on)); };
onAct('layout',()=>{ const on=!document.body.classList.contains('squares'); setLayout(on); try{ localStorage.setItem('album.squares',on?'1':''); }catch(e){} });
try{ if(localStorage.getItem('album.squares')) setLayout(true); }catch(e){}
onAct('share',async()=>{
  const url=location.origin+location.pathname, title=S.info.title?'Album '+S.info.title:'Album ảnh';
  try{ if(navigator.share){ await navigator.share({title,url}); return; } }catch(e){ if(e.name==='AbortError') return; }
  try{ await navigator.clipboard.writeText(url); toast('Đã sao chép link album'); }catch(e){ toast(url,8000); }
});

/* ---------------- so khớp selfie ---------------- */
function recompute(){ S.matches=matchPhotos(S.selfie,S.strict?STRICT_T:S.threshold); }
const thName = v => v<0.97?'Chặt':v>1.08?'Rộng':'Cân bằng';
$('#th').oninput=e=>{
  S.threshold=+e.target.value; $('#thLabel').textContent=thName(S.threshold);
  recompute(); $('#thCount').textContent=S.matches.size+' ảnh'; renderGrid(); showChip(); saveSelfie();
  $('#showMine').classList.toggle('hidden',!S.matches.size);
};
function saveSelfie(){
  try{
    if(S.selfie?.length) localStorage.setItem('album.selfie3',JSON.stringify({ds:S.selfie.map(d=>Array.from(d)),t:S.threshold,u:S.selfieUrl,s:S.strict?1:0}));
    else localStorage.removeItem('album.selfie3');
  }catch(e){}
}
function restoreSelfie(){
  try{
    const v=JSON.parse(localStorage.getItem('album.selfie3')||'null');
    const ds=(v?.ds||(v?.d?[v.d]:[])).filter(d=>d?.length===128);
    if(ds.length){ S.selfie=ds.map(d=>Float32Array.from(d)); S.threshold=v.t||T_DEFAULT; S.selfieUrl=v.u||null; S.strict=!!v.s; $('#th').value=S.threshold; }
  }catch(e){}
}
function showChip(){
  const chip=$('#selChip'); chip.classList.toggle('hidden',!hasFilter()); if(!hasFilter()) return;
  const rv=myRecap();
  $('#myRecap').classList.toggle('hidden',!rv);
  $('#mkVideo').classList.toggle('hidden',!!rv || !(S.info.templates||[]).length);
  $('#selChipImg').src=S.selfieUrl||'';
  $('#selChipTxt').textContent = S.strict ? 'Ảnh rất giống khuôn mặt đã chọn' : S.person ? 'Ảnh giống bạn, gồm cả ảnh có thể là bạn' : 'Ảnh khớp với selfie của bạn';
  renderAlsoMe();
}
// AI có thể tách 1 người thành vài nhóm (chụp nghiêng, đeo kính, đội mũ…). Gợi ý các khuôn mặt gần giống để khách tự nhận.
function alsoMeList(){
  if(!S.selfie?.length) return [];
  const ds=S.selfie, out=[];
  for(const x of S.people){
    if(S.included?.has(x.id)) continue;
    let m=9; for(const a of personDescs(x)) for(const b of ds){ const d=dist(a,b); if(d<m) m=d; }
    if(m>0.05 && m<1.0) out.push({x,m});        // m≈0: chính là nhóm đang chọn
  }
  return out.sort((a,b)=>a.m-b.m).slice(0,6).map(o=>o.x);
}
function renderAlsoMe(){
  const box=$('#alsoMe'), host=$('#alsoList'); host.textContent='';
  const list=hasFilter()?alsoMeList():[];
  $('#alsoAsk').classList.toggle('hidden',!list.length);
  for(const x of list){
    const b=document.createElement('button'); b.className='also'; b.title='Đây cũng là tôi';
    const img=document.createElement('img'); img.alt='Khuôn mặt gợi ý'; img.loading='lazy'; img.src=fileUrl(x.av); b.appendChild(img);
    const plus=document.createElement('span'); plus.textContent='+'; b.appendChild(plus);
    b.onclick=()=>addAlsoMe(x.id); host.appendChild(b);
  }
  $('#widenBtn').textContent = S.strict ? 'Tìm thêm ảnh có thể là bạn' : 'Chỉ hiện ảnh rất giống';
  box.classList.toggle('hidden',!hasFilter());
}
function addAlsoMe(id){
  const x=S.people.find(x=>x.id===id); if(!x) return;
  S.selfie=[...S.selfie, ...personDescs(x)]; (S.included ||= new Set()).add(id);
  recompute(); saveSelfie(); showChip(); renderGrid();
  toast(`Đã thêm. Đang hiện ${S.matches.size} ảnh của bạn.`);
}
$('#widenBtn').onclick=()=>{
  if(S.strict){ S.strict=false; S.threshold=T_LIKE; } else S.strict=true;
  recompute(); saveSelfie(); showChip(); renderGrid();
  toast(S.strict?'Chỉ hiện ảnh rất giống bạn.':`Đang hiện ${S.matches.size} ảnh, gồm cả ảnh "Có thể giống" — kiểm tra nhãn trên từng ảnh.`,5000);
};
$('#clearSel').onclick=()=>{ S.strict=false; S.person=null; S.included=new Set(); S.selfie=null; S.selfieUrl=null; S.matches.clear(); if(S.sort==='match') S.sort='time'; saveSelfie(); showChip(); renderPeople(); renderGrid(); };

/* ---------------- tìm bằng selfie ---------------- */
function openFace(){
  S.addMode=false;
  $('#faceModal').classList.remove('hidden');
  $('#faceStep1').classList.remove('hidden'); $('#faceStep2').classList.add('hidden');
  loadModels().catch(()=>{});
}
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>{ const m=b.closest('.modal'); if(!canClose(m)){ toast('Đang xử lý, bấm Dừng hoặc chờ xong trước khi đóng.'); return; } m.classList.add('hidden'); onModalClose(m); });
document.querySelectorAll('.modal').forEach(m=>m.addEventListener('click',e=>{ if(e.target===m && m.id!=='confirm' && canClose(m)){ m.classList.add('hidden'); onModalClose(m); } }));
const isImageFile = f => f.type.startsWith('image/');
function wireDrop(el,input,handler,accept=isImageFile){
  input.onchange=()=>{ if(input.files.length) handler([...input.files]); input.value=''; };
  el.addEventListener('dragover',e=>{e.preventDefault(); el.classList.add('over');});
  el.addEventListener('dragleave',()=>el.classList.remove('over'));
  el.addEventListener('drop',e=>{e.preventDefault(); el.classList.remove('over'); const f=[...e.dataTransfer.files].filter(accept); if(f.length) handler(f);});
}
wireDrop($('#selfieDrop'),$('#selfieInput'),files=>runSelfie(files[0]));
$('#retrySelfie').onclick=()=>{ S.addMode=false; $('#faceStep1').classList.remove('hidden'); $('#faceStep2').classList.add('hidden'); };
$('#addSelfie').onclick=()=>{ S.addMode=true; $('#faceStep1').classList.remove('hidden'); $('#faceStep2').classList.add('hidden'); };
$('#showMine').onclick=()=>{ $('#faceModal').classList.add('hidden'); renderGrid(); toGrid(); };

async function runSelfie(file){
  $('#faceStep1').classList.add('hidden');
  const s2=$('#faceStep2'); s2.classList.remove('hidden','done');
  $('#scanActions').classList.add('hidden'); $('#sliderWrap').classList.add('hidden');
  const msg=$('#scanMsg'); msg.textContent='Đang đọc ảnh…';
  const say=(main,sub)=>{ msg.textContent=main; if(sub){ const s=document.createElement('small'); s.textContent=sub; msg.appendChild(s); } };
  try{
    const bmp=await fileToBitmap(file);
    const c=toCanvas(bmp,1024);
    $('#selfiePreview').src=toCanvas(c,200).toDataURL('image/jpeg',.8);
    await loadModels(t=>msg.textContent=t);
    msg.textContent='Đang nhận diện khuôn mặt…';
    const dets=await scanFaces(bmp,false);           // mặt to nhất đứng đầu
    await facesReady();
    if(!dets.length){
      s2.classList.add('done');
      say('Không thấy khuôn mặt nào trong ảnh','Hãy dùng ảnh chụp thẳng, đủ sáng, mặt chiếm phần lớn khung hình.');
      $('#scanActions').classList.remove('hidden'); $('#showMine').classList.add('hidden'); $('#addSelfie').classList.add('hidden'); return;
    }
    const best={descriptor:dets[0].d}, bb=dets[0].b.map(v=>v/1000), bw=bb[2]*c.width, bh=bb[3]*c.height, side=Math.max(bw,bh)*1.8;
    const fc=document.createElement('canvas'); fc.width=fc.height=200;
    const fx=fc.getContext('2d'); fx.fillStyle='#e9f1fc'; fx.fillRect(0,0,200,200);
    fx.drawImage(c,bb[0]*c.width+bw/2-side/2,bb[1]*c.height+bh/2-side/2,side,side,0,0,200,200);
    S.selfieUrl=fc.toDataURL('image/jpeg',.8); $('#selfiePreview').src=S.selfieUrl;
    if(S.addMode && S.selfie?.length && S.selfie.length<MAX_SELFIES) S.selfie=[...S.selfie,best.descriptor]; else S.selfie=[best.descriptor];
    S.addMode=false; S.person=null; S.strict=false; S.sort='match';
    msg.textContent='Đang so khớp với '+S.photos.length.toLocaleString('vi-VN')+' ảnh…';
    await new Promise(r=>setTimeout(r,300));
    recompute(); saveSelfie(); showChip(); renderPeople(); s2.classList.add('done');
    if(S.wantVideo && S.matches.size){ S.wantVideo=false; $('#faceModal').classList.add('hidden'); openMyVideo(); } else recapHint();
    const n=S.matches.size;
    if(n){ msg.textContent='Tìm thấy '; const em=document.createElement('em'); em.textContent=n+' ảnh'; msg.append(em,' có bạn');
      const s=document.createElement('small'); s.textContent=(S.selfie.length>1?`Đang dùng ${S.selfie.length} ảnh selfie. `:'')+(dets.length>1?'Ảnh có nhiều người, AI chọn khuôn mặt lớn nhất. ':'')+'Thiếu ảnh? Thêm selfie góc khác hoặc kéo thanh bên dưới.'; msg.appendChild(s); }
    else say('Chưa tìm thấy ảnh nào khớp','Thử nới độ khớp rộng hơn hoặc dùng ảnh selfie khác.');
    $('#scanActions').classList.remove('hidden'); $('#showMine').classList.toggle('hidden',!n); $('#addSelfie').classList.toggle('hidden',S.selfie.length>=MAX_SELFIES);
    $('#sliderWrap').classList.remove('hidden'); $('#thLabel').textContent=thName(S.threshold); $('#thCount').textContent=n+' ảnh';
    renderGrid();
  }catch(e){
    console.error(e); s2.classList.add('done');
    say('Không chạy được AI trên trình duyệt này','Hãy thử Chrome hoặc Safari bản mới, hoặc dùng máy tính.');
    $('#scanActions').classList.remove('hidden'); $('#showMine').classList.add('hidden');
  }
}

/* ---------------- tải ảnh về ---------------- */
const fname = p => ((p.name||p.id).replace(/\.[^.]+$/,'').replace(/[^\w\-]+/g,'_').slice(0,80) || p.id) + (isVid(p)?'.'+p.ext:'.jpg');
async function fetchPhoto(p){ const r=await fetch('/api/file/'+(isVid(p)?vidKey(p):'p/'+p.id+'.jpg')); if(!r.ok) throw new Error('HTTP '+r.status); return await r.blob(); }
function saveBlob(blob, name){
  const u=URL.createObjectURL(blob); const a=document.createElement('a'); a.href=u; a.download=name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(u),4000);
}
async function downloadOne(p){
  if(isVid(p)){   // video có thể nặng: để trình duyệt tải thẳng, khỏi giữ cả file trong bộ nhớ
    const a=document.createElement('a'); a.href='/api/file/'+vidKey(p); a.download=fname(p);
    document.body.appendChild(a); a.click(); a.remove(); return;
  }
  try{ saveBlob(await fetchPhoto(p), fname(p)); }
  catch(e){ toast('Không tải được ảnh: '+e.message); }
}
let zipping=false;
const zipLabel=t=>document.querySelectorAll('.ziplbl').forEach(e=>e.textContent=t);
onAct('zip',async()=>{
  if(zipping) return;
  const list=currentList(); if(!list.length) return;
  if(list.length>ZIP_MAX){ toast(`Đang có ${list.length.toLocaleString('vi-VN')} ảnh, quá nhiều để tải một lần. Hãy bấm "Tìm người" để lọc ảnh của bạn rồi tải.`,6000); return; }
  if(!await ask('Tải ảnh về máy?',`Tải ${list.length} ảnh đang hiển thị thành 1 file .zip.`,'Tải về')) return;
  if(!window.JSZip){ toast('Không tải được thư viện nén zip.'); return; }
  zipping=true;
  try{
    const zip=new JSZip(); let i=0;
    for(const p of list){ i++; zipLabel(`${i}/${list.length}`); zip.file(String(i).padStart(3,'0')+'_'+fname(p), await fetchPhoto(p)); }
    zipLabel('Đang nén');
    saveBlob(await zip.generateAsync({type:'blob'}), ((S.info.title||'album').replace(/[^\w\-]+/g,'_'))+(hasFilter()?'_anh-cua-toi':'')+'.zip');
  }catch(e){ toast('Không tạo được file zip: '+e.message); }
  zipping=false; zipLabel('Tải ảnh');
});

/* ---------------- xem ảnh toàn màn hình ---------------- */
function openLB(list,idx){ S.lbList=list; S.lbIdx=idx; $('#lb').classList.remove('hidden'); document.body.style.overflow='hidden'; showLB(); }
function stopLBVideo(){ const v=$('#lbVid'); v.pause(); v.removeAttribute('src'); v.load(); }
function closeLB(){ stopLBVideo(); $('#lb').classList.add('hidden'); document.body.style.overflow=''; }
function showLB(){
  const p=S.lbList[S.lbIdx]; if(!p){ closeLB(); return; }
  const img=$('#lbImg'), vid=$('#lbVid'), segHost=$('#lbSegs'), video=isVid(p);
  img.classList.toggle('hidden',video); vid.classList.toggle('hidden',!video); segHost.textContent=''; segHost.classList.add('hidden');
  stopLBVideo();
  if(video){
    vid.poster=fileUrl('t/'+p.id+'.jpg'); vid.src=fileUrl(vidKey(p));
    // đang lọc theo khuôn mặt: liệt kê các đoạn có người đó, bấm để tua tới
    const segs=hasFilter()?videoSegs(p,S.selfie,curTh()):[];
    if(segs.length){
      const lbl=document.createElement('span'); lbl.textContent='Bạn xuất hiện:'; segHost.appendChild(lbl);
      for(const [a,b] of segs){
        const btn=document.createElement('button'); btn.className='seg'; btn.textContent=fmtTime(a)+'–'+fmtTime(b);
        btn.onclick=()=>{ vid.currentTime=a; vid.play().catch(()=>{}); }; segHost.appendChild(btn);
      }
      segHost.classList.remove('hidden');
      vid.addEventListener('loadedmetadata',()=>{ if(S.lbList[S.lbIdx]===p) vid.currentTime=segs[0][0]; },{once:true});
    }
  } else {
    img.src=fileUrl('t/'+p.id+'.jpg');
    const full=new Image(); full.src=fileUrl('p/'+p.id+'.jpg'); full.onload=()=>{ if(S.lbList[S.lbIdx]===p) img.src=full.src; };
  }
  $('#lbDlLbl').textContent=video?'Tải video':'Tải ảnh';
  $('#lbCount').textContent=(S.lbIdx+1)+' / '+S.lbList.length;
  $('#lbCover').classList.toggle('hidden',!S.canEdit); $('#lbDelete').classList.toggle('hidden',!S.canEdit);
}
const step=d=>{ S.lbIdx=(S.lbIdx+d+S.lbList.length)%S.lbList.length; showLB(); };
$('#lbPrev').onclick=()=>step(-1); $('#lbNext').onclick=()=>step(1); $('#lbClose').onclick=closeLB;
$('#lbDownload').onclick=()=>downloadOne(S.lbList[S.lbIdx]);
document.addEventListener('keydown',e=>{
  if(!$('#lb').classList.contains('hidden')){ if(e.key==='Escape') closeLB(); if(e.key==='ArrowLeft') step(-1); if(e.key==='ArrowRight') step(1); return; }
  if(e.key==='Escape') document.querySelectorAll('.modal:not(.hidden)').forEach(m=>{ if(m.id!=='confirm' && canClose(m)){ m.classList.add('hidden'); onModalClose(m); } });
});
let tx=null; $('#lb').addEventListener('touchstart',e=>{
  // chạm vào thanh điều khiển video (tua, âm lượng) thì không tính là vuốt sang ảnh khác
  const v=$('#lbVid'); if(e.target===v && e.touches[0].clientY>v.getBoundingClientRect().bottom-70){ tx=null; return; }
  tx=e.touches[0].clientX;
},{passive:true});
$('#lb').addEventListener('touchend',e=>{ if(tx==null) return; const dx=e.changedTouches[0].clientX-tx; if(Math.abs(dx)>50) step(dx<0?1:-1); tx=null; });
$('#lbCover').onclick=async()=>{
  const p=S.lbList[S.lbIdx]; const old=S.info.cover; S.info={...S.info,cover:p.id};
  try{ await saveIndex(); renderInfo(); toast('Đã đặt làm ảnh bìa'); }catch(e){ S.info.cover=old; toast('Lỗi: '+e.message); }
};
$('#lbDelete').onclick=async()=>{
  const p=S.lbList[S.lbIdx];
  const what=isVid(p)?'video':'ảnh';
  if(!await ask(`Xoá ${what} này?`,`${what[0].toUpperCase()+what.slice(1)} sẽ bị xoá vĩnh viễn khỏi album, khách không thấy nữa.`,'Xoá')) return;
  try{
    S.photos=S.photos.filter(x=>x.id!==p.id); S.gone.add(p.id);
    if(S.info.cover===p.id) delete S.info.cover;
    await saveIndex();
    for(const k of mediaKeys(p)) try{ await api('/api/file/'+k,{method:'DELETE'}); }catch(e){}
    const at=S.lbList.indexOf(p); if(at>=0) S.lbList.splice(at,1); if(S.lbIdx>=S.lbList.length) S.lbIdx=0;
    recompute(); renderAll(); showLB(); toast('Đã xoá ảnh');
  }catch(e){ toast('Không xoá được: '+e.message); }
};

/* ---------------- đăng nhập quản trị ---------------- */
function setAdmin(on){
  S.canEdit=on;
  $('#adminBtn').classList.toggle('hidden',!on);
  $('#loginLink').classList.toggle('hidden',on); $('#logoutLink').classList.toggle('hidden',!on);
  renderAll();
}
$('#loginLink').onclick=()=>{ $('#loginModal').classList.remove('hidden'); $('#pw').value=''; $('#loginLog').textContent=''; setTimeout(()=>$('#pw').focus(),50); };
$('#logoutLink').onclick=()=>{ S.pw=null; try{ sessionStorage.removeItem('album.pw'); }catch(e){} setAdmin(false); };
$('#loginForm').onsubmit=async e=>{
  e.preventDefault();
  const pw=$('#pw').value; if(!pw) return;
  $('#loginLog').textContent='Đang kiểm tra…';
  if(await tryLogin(pw)){ $('#loginModal').classList.add('hidden'); toast('Đã đăng nhập quản trị'); }
  else $('#loginLog').textContent='Sai mật khẩu';
};
async function tryLogin(pw){
  const prev=S.pw; S.pw=pw;
  try{ await api('/api/auth',{method:'POST'}); try{ sessionStorage.setItem('album.pw',pw); }catch(e){} setAdmin(true); return true; }
  catch(e){ S.pw=prev; return false; }
}

/* ---------------- quản lý album ---------------- */
function openAdmin(){
  const i=S.info||{};
  $('#fTitle').value=i.title||''; $('#fDate').value=i.date||''; $('#fPlace').value=i.place||'';
  $('#fEyebrow').value=i.eyebrow||''; $('#fBrand').value=i.brand||'';
  $('#driveHint').classList.toggle('hidden',S.hasDrive);
  renderStats(); renderLogoSlots(); renderTemplates(); renderBatch(); $('#adminModal').classList.remove('hidden');
  loadTeams();
  const old=S.photos.filter(p=>p.v!==FACE_VERSION).length;
  if(old) $('#clusterLog').textContent=`Có ${old.toLocaleString('vi-VN')} ảnh được quét bằng bộ AI cũ nên chưa tìm được theo khuôn mặt. Bấm "Quét lại khuôn mặt cho ảnh đã có" để chuyển sang bộ AI mới.`;
}
$('#adminBtn').onclick=openAdmin;
$('#saveInfo').onclick=async()=>{
  const old=S.info;
  S.info={...S.info,title:$('#fTitle').value.trim(),date:$('#fDate').value.trim(),place:$('#fPlace').value.trim(),eyebrow:$('#fEyebrow').value.trim(),brand:$('#fBrand').value.trim()};
  $('#infoLog').textContent='Đang lưu…';
  try{ await saveIndex(); $('#infoLog').textContent='Đã lưu'; renderInfo(); }
  catch(e){ S.info=old; $('#infoLog').textContent='Lỗi: '+e.message; }
};

/* logo */
const LOGO_HINT=['Logo 1 (VD: LB Global)','Logo 2 (VD: DERMAXILIC)','Biểu tượng tab'];
function renderLogoSlots(){
  const logos=S.info.logos||[];
  [0,1,2].forEach(k=>{
    const pv=$('#logoPv'+k); pv.textContent='';
    if(logos[k]){ const img=document.createElement('img'); img.src=fileUrl('l/'+logos[k]+'.png'); img.alt=''; pv.appendChild(img); }
    else pv.textContent=LOGO_HINT[k];
  });
}
async function setLogo(k, id){
  const logos=[...(S.info.logos||[])]; while(logos.length<3) logos.push(null);
  const old=logos[k]; logos[k]=id;
  const prev=S.info; S.info={...S.info,logos};
  try{ await saveIndex(); }catch(e){ S.info=prev; throw e; }
  if(old) api('/api/file/l/'+old+'.png',{method:'DELETE'}).catch(()=>{});
  renderBrand(); renderLogoSlots();
}
document.querySelectorAll('[data-logo]').forEach(inp=>inp.onchange=async()=>{
  const f=inp.files[0], k=+inp.dataset.logo; inp.value=''; if(!f) return;
  try{
    const bmp=await fileToBitmap(f);
    const blob=await canvasBlob(toCanvas(bmp,800),undefined,'image/png');
    const id=newId();
    await api('/api/file/l/'+id+'.png',{method:'PUT',headers:{'content-type':'image/png'},body:blob});
    await setLogo(k,id); toast('Đã cập nhật logo');
  }catch(e){ toast('Không tải được logo: '+e.message); }
});
document.querySelectorAll('[data-logo-del]').forEach(b=>b.onclick=async()=>{
  const k=+b.dataset.logoDel; if(!(S.info.logos||[])[k]) return;
  try{ await setLogo(k,null); toast('Đã gỡ logo'); }catch(e){ toast('Lỗi: '+e.message); }
});

/* thêm ảnh: từ máy tính hoặc Google Drive */
const isMediaFile = f => isImageFile(f) || isVideoFile(f);
wireDrop($('#photoDrop'),$('#photoInput'),files=>ingest(fromFiles(files)),isMediaFile);
$('#folderInput').onchange=e=>{ const f=[...e.target.files]; e.target.value=''; if(f.length) ingest(fromFiles(f)); };
$('#stopUpload').onclick=()=>{ S.stop=true; $('#upLog').textContent='Đang dừng sau ảnh hiện tại…'; };
window.addEventListener('beforeunload',e=>{ if(S.busy){ e.preventDefault(); e.returnValue=''; } });
const COMMON_RE=/chung|common/i;
const fromFiles = files => files.filter(isMediaFile).map(f=>{ const parts=(f.webkitRelativePath||'').split('/');
  return {name:f.name,size:f.size,taken:f.lastModified||0,cat:parts.length>2?parts[1]:'',cm:parts.slice(1,-1).some(x=>COMMON_RE.test(x)),vid:isVideoFile(f),mime:f.type,blob:async()=>f}; });

/* thư mục Drive của từng team: lưu riêng cho quản trị (admin.json), khách không thấy link */
const driveId = v => (v.match(/folders\/([A-Za-z0-9_-]{10,})/) || v.match(/[?&]id=([A-Za-z0-9_-]{10,})/) || v.match(/^([A-Za-z0-9_-]{20,})$/) || [])[1];
async function loadTeams(){ try{ const c=await (await api('/api/admin-config')).json(); S.teams=c.teams||[]; S.names=c.names||{}; }catch(e){ S.teams=S.teams||[]; } renderTeams(); renderBatch(); }
async function saveTeams(){ await api('/api/admin-config',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({teams:S.teams,names:S.names||{}})}); }
function renderTeams(){
  const host=$('#teamList'); host.textContent='';
  const teams=S.teams||[];
  $('#driveBtn').classList.toggle('hidden',!teams.length);
  for(const t of teams){
    const mine=S.photos.filter(p=>p.c===t.name), nv=mine.filter(isVid).length;
    const row=document.createElement('div'); row.className='teamitem';
    const info=document.createElement('div'); const b=document.createElement('b'); b.textContent=t.name||'(không tên – dùng tên thư mục con)';
    const sm=document.createElement('small'); sm.textContent=`${(mine.length-nv).toLocaleString('vi-VN')} ảnh · ${nv} video · `;
    const lk=document.createElement('a'); lk.href='https://drive.google.com/drive/folders/'+t.id; lk.target='_blank'; lk.rel='noopener';
    lk.textContent='mở thư mục Drive …'+t.id.slice(-8); lk.title='Mở đúng thư mục Drive mà dòng này đang lấy ảnh, video'; sm.appendChild(lk); info.append(b,sm);
    const imp=document.createElement('button'); imp.className='btn'; imp.textContent='Nhập'; imp.onclick=()=>importDrive([t]);
    const del=document.createElement('button'); del.className='btn danger'; del.textContent='Bỏ';
    del.onclick=async()=>{ if(!await ask('Bỏ thư mục này?',`Ngừng lấy ảnh từ thư mục của "${t.name}". Ảnh đã nhập vẫn giữ nguyên trong album.`,'Bỏ')) return;
      S.teams=S.teams.filter(x=>x!==t); try{ await saveTeams(); }catch(e){ toast('Lỗi: '+e.message); } renderTeams(); };
    row.append(info,imp,del); host.appendChild(row);
  }
}
$('#addTeam').onclick=async()=>{
  if(S.busy){ toast('Đang xử lý, chờ xong lượt này.'); return; }
  if(!S.hasDrive){ toast('Chưa đặt GOOGLE_API_KEY trên Cloudflare.'); return; }
  const name=$('#teamName').value.trim(), id=driveId($('#driveUrl').value.trim());
  if(!id){ toast('Hãy dán link thư mục Google Drive.'); return; }
  let t=(S.teams||[]).find(x=>x.id===id);
  if(t) t.name=name||t.name; else { t={name,id}; S.teams=[...(S.teams||[]),t]; }
  try{ await saveTeams(); }catch(e){ toast('Không lưu được: '+e.message); return; }
  $('#teamName').value=''; $('#driveUrl').value=''; renderTeams();
  importDrive([t]);
};
$('#driveBtn').onclick=()=>importDrive(S.teams||[]);

// Đọc hết ảnh/video trong các thư mục (kể cả thư mục con) rồi nhập; ảnh/video đã có thì chỉ gắn lại tên team
// Đọc hết ảnh/video trong các thư mục Drive (kể cả thư mục con); mỗi file kèm tên thư mục (cat) và cờ "cảnh chung" (cm)
async function listDriveFiles(teams, onMsg){
  const files=[];
  for(const t of teams){
    const queue=[{id:t.id,cat:t.name||'',cm:false}], seen=new Set([t.id]);
    while(queue.length){
      const {id:folder,cat,cm}=queue.shift(); let token=null;
      do{
        onMsg?.(`Đang đọc thư mục Drive${t.name?' của '+t.name:''}… (${files.length})`);
        const d=await (await api('/api/drive/list?folder='+folder+(token?'&pageToken='+encodeURIComponent(token):''))).json();
        for(const f of d.files) files.push({...f,cat,cm});
        for(const sub of d.folders) if(!seen.has(sub.id)){ seen.add(sub.id); queue.push({id:sub.id,cat:cat||sub.name,cm:cm||COMMON_RE.test(sub.name)}); }
        token=d.next;
      }while(token);
    }
  }
  return files;
}
async function importDrive(teams){
  if(S.busy){ toast('Đang xử lý, chờ xong lượt này.'); return; }
  if(!S.hasDrive){ toast('Chưa đặt GOOGLE_API_KEY trên Cloudflare.'); return; }
  if(!teams.length) return;
  const log=$('#upLog'), btns=[$('#driveBtn'),$('#addTeam')]; btns.forEach(b=>b.disabled=true);
  try{
    const files=await listDriveFiles(teams, t=>log.textContent=t);
    if(!files.length){ log.textContent='Không thấy ảnh, video nào. Kiểm tra thư mục đã để "Bất kỳ ai có đường liên kết" chưa.'; return; }
    btns.forEach(b=>b.disabled=false); const orig=$('#origChk').checked;
    await ingest(files.map(f=>{ const vid=isVideoFile(f);
      return {name:f.name,size:+f.size||0,taken:Date.parse(f.modifiedTime)||0,cat:f.cat,cm:f.cm,vid,mime:f.mimeType,driveId:f.id,
        blob:async()=>await (await api(vid?'/api/drive/vid?id='+f.id:'/api/drive/img?id='+f.id+(orig?'&orig=1':''))).blob()}; }));
  }catch(e){ log.textContent='Không đọc được Drive: '+e.message; }
  finally{ btns.forEach(b=>b.disabled=false); renderTeams(); }
}

const putJpg=(key,blob)=>api('/api/file/'+key,{method:'PUT',headers:{'content-type':'image/jpeg'},body:blob});
async function addPhoto(src, blob, deep){
  const bmp=await fileToBitmap(blob);
  const res=await scanFaces(bmp,deep);
  const bigC=toCanvas(bmp,2048), big=await canvasBlob(bigC,.86);
  const thC=toCanvas(bmp,720), th=await canvasBlob(thC,.8);
  bmp.close?.();
  const id=newId();
  await putJpg('p/'+id+'.jpg',big); await putJpg('t/'+id+'.jpg',th);
  return { id, name:src.name, osize:src.size, w:thC.width, h:thC.height, bytes:big.size+th.size,
    at:Date.now(), taken:src.taken||0,
    f:res.map(r=>encodeFace(r.d)), b:res.map(r=>r.b), q:res.map(r=>r.q), g:res.map(()=>0), v:FACE_VERSION, det:DETECTOR };
}
// Ghi kết quả quét video vào bản ghi: mỗi "vệt" khuôn mặt là 1 mặt, kèm các đoạn thời gian xuất hiện
function applyVideoScan(rec, s){
  Object.assign(rec,{ dur:s.dur, f:s.faces.map(x=>encodeFace(x.d)), b:s.faces.map(x=>x.b), q:s.faces.map(x=>x.q),
    g:s.faces.map(()=>0), ts:s.faces.map(x=>x.ts), ft:s.faces.map(x=>x.ft), v:FACE_VERSION, det:DETECTOR });
  return rec;
}
// Khoảng cách giữa 2 khung hình được quét trong video (giây); nhớ lựa chọn trên máy quản trị
const vidStep = () => +$('#vidStep').value || 1;
try{ const v=localStorage.getItem('album.vidStep'); if(v) $('#vidStep').value=v; }catch(e){}
$('#vidStep').onchange=()=>{ try{ localStorage.setItem('album.vidStep',$('#vidStep').value); }catch(e){} };
try{ const v=localStorage.getItem('album.importKind'); if(v) $('#importKind').value=v; }catch(e){}
$('#importKind').onchange=()=>{ try{ localStorage.setItem('album.importKind',$('#importKind').value); }catch(e){} };
async function addVideo(src, blob, onMsg){
  const id=newId(), ext=videoExt(src.name,src.mime||blob.type), key='v/'+id+'.'+ext;
  // tải lên ngay từ đầu, chạy song song với lúc AI quét mặt (mạng tải lên thường là khâu chậm nhất)
  let scanTxt='đang quét khuôn mặt…', upTxt='bắt đầu tải lên…';
  const show=()=>onMsg(`${scanTxt} · ${upTxt}`);
  const ctl={xhrs:new Set(), aborted:false};
  const up=putVideo(key, blob, i=>{ upTxt=upText(i); show(); }, ctl); up.catch(()=>{});
  show();
  let s;
  try{
    // video: quét nhanh (không chia ô); mặt trong clip thường đủ to
    s=await scanVideo(blob,{deep:false,step:vidStep(),shouldStop:()=>S.stop,onProgress:(k,n)=>{ scanTxt=`quét khung hình ${k}/${n}`; show(); }});
  }catch(e){ ctl.aborted=true; ctl.xhrs.forEach(x=>x.abort()); up.then(()=>api('/api/file/'+key,{method:'DELETE'}),()=>{}).catch(()=>{}); throw e; }
  scanTxt='quét xong'; show();
  const big=await canvasBlob(toCanvas(s.poster,2048),.86), thC=toCanvas(s.poster,720), th=await canvasBlob(thC,.8);
  const rec=applyVideoScan({ id, t:'v', ext, name:src.name, osize:src.size, w:thC.width, h:thC.height,
    bytes:blob.size+big.size+th.size, at:Date.now(), taken:src.taken||0 }, s);
  await up;
  await putJpg('p/'+id+'.jpg',big); await putJpg('t/'+id+'.jpg',th);
  return rec;
}
const MB = n => (n/1048576).toFixed(n<10485760?1:0);
const fmtSec = t => t>90 ? Math.round(t/60)+' phút' : Math.max(1,Math.round(t))+' giây';
const upText = ({sent,total,bps}) => sent>=total ? `đã tải lên ${MB(total)} MB` :
  `đang tải lên ${Math.floor(sent/total*100)}% (${MB(sent)}/${MB(total)} MB${bps>0?` · ${MB(bps)} MB/s · còn khoảng ${fmtSec((total-sent)/bps)}`:''})`;
// PUT có báo tiến độ từng byte (fetch không có), tự gắn mật khẩu quản trị
function xhrPut(url, body, {type, onBytes, ctl}={}){
  return new Promise((ok,no)=>{
    if(ctl?.aborted) return no(new Error('Đã huỷ'));
    const x=new XMLHttpRequest(); x.open('PUT',url);
    if(S.pw) x.setRequestHeader('authorization','Bearer '+S.pw);
    if(type) x.setRequestHeader('content-type',type);
    x.upload.onprogress=e=>onBytes?.(e.loaded);
    x.onload=()=>{ ctl?.xhrs.delete(x);
      if(x.status>=200 && x.status<300){ try{ ok(JSON.parse(x.responseText||'{}')); }catch(e){ ok({}); } return; }
      let msg='Lỗi '+x.status; try{ msg=JSON.parse(x.responseText).error||msg; }catch(e){}
      const err=new Error(msg); err.status=x.status; no(err); };
    x.onerror=()=>{ ctl?.xhrs.delete(x); no(new Error('Mất kết nối khi tải lên')); };
    x.onabort=()=>{ ctl?.xhrs.delete(x); no(new Error('Đã huỷ')); };
    ctl?.xhrs.add(x); x.send(body);
  });
}
const DRIVE_PART = 16*1048576;    // mỗi lần máy chủ chép 16 MB từ Drive sang R2
const DRIVE_PARALLEL = 5, DRIVE_PART_TIMEOUT = 120;   // số phần chép cùng lúc; giây chờ tối đa mỗi phần
// Chép video Drive sang R2 theo từng phần: mỗi phần là 1 yêu cầu ngắn, có hạn chờ và tự thử lại
async function driveCopyChunked(src, key, onMsg){
  const total=src.size, n=Math.ceil(total/DRIVE_PART), t0=Date.now(), done=new Map();
  const q0='key='+encodeURIComponent(key);
  const {uploadId}=await (await api('/api/mpu/create?'+q0,{method:'POST'})).json();
  const q=q0+'&uploadId='+encodeURIComponent(uploadId)+'&id='+encodeURIComponent(src.driveId);
  const show=()=>{ const sent=[...done.values()].reduce((x,y)=>x+y,0), sec=(Date.now()-t0)/1000, bps=sec>3?sent/sec:0;
    onMsg(`đang chép từ Drive ${Math.floor(sent/total*100)}% (${MB(sent)}/${MB(total)} MB${bps?` · ${MB(bps)} MB/s · còn khoảng ${fmtSec((total-sent)/bps)}`:''})`); };
  const tick=setInterval(show,1000); show();
  const parts=new Array(n); let next=0;
  try{
    const copyPart=async i=>{
      const start=i*DRIVE_PART, end=Math.min(total,start+DRIVE_PART)-1;
      for(let tries=0;;tries++){
        if(S.stop) throw new Error('Đã dừng');
        const ctl=new AbortController(), tm=setTimeout(()=>ctl.abort(),DRIVE_PART_TIMEOUT*1000);
        try{
          parts[i]=await (await api(`/api/drive/copypart?${q}&n=${i+1}&start=${start}&end=${end}`,{method:'POST',signal:ctl.signal})).json();
          done.set(i,end-start+1); return;
        }catch(e){
          if(e.status===401 || /từng phần/.test(e.message)) throw e;
          if(tries>=3) throw new Error(ctl.signal.aborted?`phần ${i+1}/${n} chép quá ${DRIVE_PART_TIMEOUT} giây`:e.message);
          await new Promise(ok=>setTimeout(ok,2000*(tries+1)));       // nghỉ rồi thử lại riêng phần này
        }finally{ clearTimeout(tm); }
      }
    };
    await Promise.all(Array.from({length:Math.min(DRIVE_PARALLEL,n)},async()=>{ while(next<n) await copyPart(next++); }));
    await api('/api/mpu/complete?'+q0+'&uploadId='+encodeURIComponent(uploadId),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({parts})});
    return total;
  }catch(e){ api('/api/mpu/abort?'+q0+'&uploadId='+encodeURIComponent(uploadId),{method:'POST'}).catch(()=>{}); throw e; }
  finally{ clearInterval(tick); }
}
// Bước 1 (máy chủ Cloudflare): chép video từ Drive sang R2. Trả về {id, ext, key, size, sec} hoặc null nếu phải tải qua máy.
async function driveCopy(src, onMsg){
  const id=newId(), ext=videoExt(src.name,src.mime), key='v/'+id+'.'+ext, t0=Date.now();
  let size;
  if(src.size>0){
    try{ size=await driveCopyChunked(src, key, onMsg); }
    catch(e){
      if(e.status===401 || S.stop) throw e;
      if(!/từng phần/.test(e.message)) throw new Error('Không chép được từ Drive: '+e.message);
      src={...src, size:0};                                           // Drive không cho tải từng đoạn: chép cả file
    }
  }
  if(!(src.size>0) && !size){
    // Drive không cho biết dung lượng: chép cả file 1 lần như cũ
    const ctl=new AbortController(), timer=setInterval(()=>{
      const sec=Math.round((Date.now()-t0)/1000); onMsg(`đang chép từ Drive sang kho lưu trữ · ${sec} giây`);
      if(sec>=600 || S.stop) ctl.abort();
    },1000);
    try{ size=(await (await api(`/api/drive/copy?id=${encodeURIComponent(src.driveId)}&key=${encodeURIComponent(key)}`,{method:'POST',signal:ctl.signal})).json()).size; }
    catch(e){ if(e.status===401) throw e; if(S.stop) throw new Error('Đã dừng'); console.warn('Không chép thẳng được, chuyển sang tải qua máy', e); return null; }
    finally{ clearInterval(timer); }
  }
  return {id, ext, key, size, sec:Math.round((Date.now()-t0)/1000)};
}
// Bước 2 (trình duyệt): đọc video từ R2 để quét mặt, lưu ảnh đại diện. copyP là lời hứa của bước 1 (có thể đã chạy trước).
async function addVideoDrive(src, onMsg, copyP){
  const c=await (copyP||driveCopy(src,onMsg)); if(!c) return null;
  const {id, ext, key, size}=c, t1=Date.now();
  try{
    const s=await scanVideo('/api/file/'+key,{deep:false,step:vidStep(),shouldStop:()=>S.stop,onProgress:(k,n)=>onMsg(`quét khung hình ${k}/${n}`)});
    const big=await canvasBlob(toCanvas(s.poster,2048),.86), thC=toCanvas(s.poster,720), th=await canvasBlob(thC,.8);
    const rec=applyVideoScan({ id, t:'v', ext, name:src.name, osize:src.size, w:thC.width, h:thC.height,
      bytes:(size||src.size)+big.size+th.size, at:Date.now(), taken:src.taken||0 }, s);
    await putJpg('p/'+id+'.jpg',big); await putJpg('t/'+id+'.jpg',th);
    rec.tm={c:c.sec, s:Math.round((Date.now()-t1)/1000)};          // giây chép / giây quét, để đo xem chậm ở bước nào
    return rec;
  }catch(e){ api('/api/file/'+key,{method:'DELETE'}).catch(()=>{}); throw e; }
}
async function putVideo(key, blob, onProg, ctl){
  const type=blob.type||'video/mp4', total=blob.size, t0=performance.now();
  const loaded=new Map();
  const report=()=>{ const sent=[...loaded.values()].reduce((a,b)=>a+b,0), sec=(performance.now()-t0)/1000;
    onProg?.({sent:Math.min(sent,total), total, bps: sec>2 ? sent/sec : 0}); };
  const tick=setInterval(report,1000);
  try{
    if(total<=PART){ await xhrPut('/api/file/'+key, blob, {type, ctl, onBytes:b=>{ loaded.set(0,b); report(); }}); loaded.set(0,total); report(); return; }
    const {uploadId}=await (await api('/api/mpu/create?key='+encodeURIComponent(key),{method:'POST'})).json();
    const q='key='+encodeURIComponent(key)+'&uploadId='+encodeURIComponent(uploadId);
    try{
      const n=Math.ceil(total/PART), parts=new Array(n); let next=0;
      const sendPart=async i=>{
        for(let tries=0;;){
          try{ parts[i]=await xhrPut(`/api/mpu/part?${q}&n=${i+1}`, blob.slice(i*PART,(i+1)*PART), {ctl, onBytes:b=>{ loaded.set(i,b); report(); }}); break; }
          catch(e){ loaded.set(i,0); if(++tries>=3 || e.status===401 || ctl?.aborted) throw e; await new Promise(ok=>setTimeout(ok,1500*tries)); }
        }
        loaded.set(i,Math.min(PART,total-i*PART)); report();
      };
      await Promise.all(Array.from({length:Math.min(PART_PARALLEL,n)},async()=>{ while(next<n) await sendPart(next++); }));
      await api('/api/mpu/complete?'+q,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({parts})});
    }catch(e){ api('/api/mpu/abort?'+q,{method:'POST'}).catch(()=>{}); throw e; }
  } finally { clearInterval(tick); }
}

// Chỉ cho 1 tab nhập tại một thời điểm (2 tab cùng nhập sẽ tạo bản trùng)
const TAB_ID = Math.random().toString(36).slice(2);
let lockTimer = null;
function otherTabImporting(){
  try{ const l=JSON.parse(localStorage.getItem('album.importLock')||'null'); return l && l.tab!==TAB_ID && Date.now()-l.at<20000; }catch(e){ return false; }
}
function lockImport(){
  const beat=()=>{ try{ localStorage.setItem('album.importLock',JSON.stringify({tab:TAB_ID,at:Date.now()})); }catch(e){} };
  beat(); clearInterval(lockTimer); lockTimer=setInterval(beat,5000);
}
function unlockImport(){
  clearInterval(lockTimer); lockTimer=null;
  try{ const l=JSON.parse(localStorage.getItem('album.importLock')||'null'); if(l?.tab===TAB_ID) localStorage.removeItem('album.importLock'); }catch(e){}
}
window.addEventListener('pagehide',()=>{ if(lockTimer) unlockImport(); });
async function ingest(sources){
  if(S.busy){ toast('Đang xử lý, chờ xong lượt này.'); return; }
  if(!S.canEdit){ toast('Hãy đăng nhập quản trị trước.'); return; }
  const log=$('#upLog'), bar=$('#upBar');
  try{ await loadIndex(); }catch(e){ toast('Không đọc được album: '+e.message); return; }  // lấy bản mới nhất trước khi thêm
  // máy ảnh lưu cả JPG lẫn RAW cho cùng 1 kiểu: có JPG thì bỏ RAW (nặng gấp ~6 lần, cùng nội dung)
  const RAW_RE=/\.(raf|cr2|cr3|nef|arw|dng|orf|rw2|pef|srw)$/i, stem=n=>n.replace(/\.[^.]+$/,'').toLowerCase();
  const jpgs=new Set(sources.filter(s=>!s.vid && !RAW_RE.test(s.name)).map(s=>stem(s.name)));
  const nRaw=sources.length; sources=sources.filter(s=>!RAW_RE.test(s.name) || !jpgs.has(stem(s.name)));
  const rawNote=nRaw>sources.length?` Bỏ qua ${nRaw-sources.length} file RAW đã có bản JPG.`:'';
  const kind=$('#importKind').value, all=sources.length;
  if(kind!=='all') sources=sources.filter(s=>kind==='v'?s.vid:!s.vid);
  const kindNote = kind==='p' ? ` (đang chọn chỉ nhập ảnh, bỏ qua ${all-sources.length} video)` : kind==='v' ? ` (đang chọn chỉ nhập video, bỏ qua ${all-sources.length} ảnh)` : '';
  if(!sources.length){ log.textContent='Không có file nào để nhập'+kindNote+'.'; return; }
  const existing=new Map(S.photos.map(p=>[p.name+'|'+p.osize,p]));
  const todo=sources.filter(s=>!existing.has(s.name+'|'+s.size));
  const skipped=sources.length-todo.length;
  // ảnh/video đã có: chỉ gắn tên team theo thư mục đang nhập, không quét lại
  let retag=0;
  for(const src of sources){ const p=existing.get(src.name+'|'+src.size); if(p && ((src.cat && p.c!==src.cat) || (!!src.cm!==!!p.cm))){ if(src.cat) p.c=src.cat; if(src.cm) p.cm=1; else delete p.cm; retag++; } }
  if(retag){ try{ await saveIndex(); renderAll(); }catch(e){ toast('Không lưu được tên team: '+e.message); } }
  if(!todo.length){ log.textContent=`Tất cả ${sources.length} ảnh/video này đã có trong album.${retag?` Đã gắn tên team cho ${retag} ảnh/video.`:''}${kindNote}${rawNote}`; return; }
  if(otherTabImporting()){ log.textContent='Đang có một tab khác nhập ảnh/video vào album này. Hãy để tab đó chạy xong (hoặc đóng nó) rồi bấm lại, tránh bị nhập trùng.'; return; }
  lockImport();
  S.busy=true; S.stop=false; $('#stopUpload').classList.remove('hidden'); bar.style.width='0';
  let done=0, faces=0, fails=0, pending=0, lastErr=''; const t0=Date.now(), deep=$('#deepChk').checked;
  try{ await loadModels(t=>log.textContent=t); }
  catch(e){ log.textContent='Không tải được mô hình AI: '+e.message; S.busy=false; unlockImport(); $('#stopUpload').classList.add('hidden'); return; }
  const direct = src => src.vid && src.driveId;              // video Drive: máy chủ chép thẳng, không tải về máy
  // chép trước video Drive kế tiếp (việc của máy chủ) trong lúc trình duyệt quét video hiện tại
  let cur=-1; const copies=[];
  const startCopy=i=>{
    if(i>=todo.length || !direct(todo[i]) || S.stop) return null;
    if(!copies[i]){ const head=`${i+1}/${todo.length}`;
      copies[i]=driveCopy(todo[i], t=>{ if(cur===i) log.textContent=`Video ${head} (${todo[i].name}): ${t}`; });
      copies[i].catch(()=>{}); }
    return copies[i];
  };
  const blobs=[]; const getBlob=i=>{ if(i>=todo.length || direct(todo[i])) return null; if(!blobs[i]){ blobs[i]=todo[i].blob(); blobs[i].catch(()=>{}); } return blobs[i]; };
  for(let i=0;i<todo.length;i++){
    if(S.stop) break;
    const src=todo[i];
    try{
      cur=i; const cp=startCopy(i);
      const bp=getBlob(i); getBlob(i+1); getBlob(i+2);          // tải trước 2 ảnh kế tiếp
      const head=`${done+1}/${todo.length}`, vmsg=t=>log.textContent=`Video ${head} (${src.name}): ${t}`;
      let rec=null;
      if(direct(src)){ for(let k=i+1;k<todo.length;k++) if(direct(todo[k])){ startCopy(k); break; }   // chép sẵn video kế tiếp
        rec=await addVideoDrive(src,vmsg,cp); }
      if(!rec){ const blob=await (bp||src.blob()); blobs[i]=null; rec=src.vid ? await addVideo(src,blob,vmsg) : await addPhoto(src,blob,deep); }
      if(src.cat) rec.c=src.cat;
      if(src.cm) rec.cm=1;
      rec._f=rec.f.map(decodeFace);
      S.photos.push(rec); faces+=rec.f.length; pending++;
      if(pending>=SAVE_EVERY || src.vid){ await saveIndex({merge:true}); pending=0; }     // video tốn công: lưu ngay để dừng giữa chừng không mất
    }catch(e){
      if(S.stop) break;                                  // bấm Dừng giữa lúc quét video
      console.error(src.name,e); fails++; lastErr=e.message;
      if(fails>=15 && fails===done+1){ lastErr+=' — dừng vì ảnh nào cũng lỗi'; done++; break; }   // lỗi hàng loạt: dừng sớm, khỏi chạy vô ích
      if(e.status===401){ toast('Phiên quản trị hết hạn, đăng nhập lại.'); break; }
    }
    done++;
    const eta=Math.round((Date.now()-t0)/done*(todo.length-done)/1000);
    bar.style.width=(done/todo.length*100)+'%';
    log.textContent=`Đã xử lý ${done}/${todo.length} ảnh · ${faces} khuôn mặt${fails?` · ${fails} lỗi (${lastErr})`:''}${done<todo.length?` · còn khoảng ${eta>90?Math.round(eta/60)+' phút':eta+' giây'}`:''}`;
    if(done%25===0){ S.photos.sort(byTime); renderAll(); }
  }
  try{ if(pending) await saveIndex({merge:true}); }catch(e){ toast('Lưu danh sách ảnh bị lỗi: '+e.message); }
  const saved=new Set(S.photos.map(p=>p.id));
  copies.forEach(cp=>cp?.then(c=>{ if(c && !saved.has(c.id)) api('/api/file/'+c.key,{method:'DELETE'}).catch(()=>{}); },()=>{}));
  S.photos.sort(byTime);
  const nVid=S.photos.filter(p=>isVid(p)&&p.at>=t0).length, nImg=done-fails-nVid;
  const summary=`${[nImg?nImg+' ảnh':'',nVid?nVid+' video':''].filter(Boolean).join(' và ')||'0 ảnh'} mới, ${faces} khuôn mặt${skipped?`, bỏ qua ${skipped} ảnh đã có`:''}${fails?`, ${fails} ảnh lỗi (${lastErr})`:''}${retag?`, gắn tên team cho ${retag} ảnh/video đã có`:''}`;
  try{ if(done-fails>0) await clusterFaces(t=>log.textContent=t); }catch(e){ console.error(e); toast('Gom nhóm khuôn mặt bị lỗi: '+e.message); }
  S.busy=false; unlockImport(); $('#stopUpload').classList.add('hidden');
  recompute(); renderAll();
  log.textContent=`Xong: ${summary}. Đã gom được ${S.people.length} người.${kindNote}${rawNote}`;
  toast('Thêm ảnh xong');
}

/* ---------------- gom nhóm khuôn mặt ---------------- */
async function clusterFaces(onMsg){
  onMsg?.('Đang gom nhóm khuôn mặt…');
  const faces=[];
  for(const p of S.photos){
    p.g=new Array(p._f.length).fill(0);
    p._f.forEach((d,i)=>faces.push({p,i,d,q:p.q?.[i]??0,pid:p.id}));     // ảnh quét kiểu cũ (không rõ cỡ mặt) không dùng để lập nhóm
  }
  const {labels,reps,tops}=await runCluster(faces,{minPhotos:MIN_PHOTOS,maxPeople:MAX_PEOPLE,
    onProgress:f=>onMsg?.(`Đang gom nhóm khuôn mặt… ${Math.round(f*100)}%`)});
  labels.forEach((l,k)=>{ if(l) faces[k].p.g[faces[k].i]=l; });
  const oldAv=new Set(S.people.map(x=>x.av));
  const people=[];
  for(let k=0;k<reps.length;k++){
    const rep=faces[reps[k]], av=`f/${rep.p.id}-${rep.i}.jpg`;
    if(!oldAv.has(av)){
      onMsg?.(`Đang tạo ảnh đại diện ${k+1}/${reps.length}…`);
      try{ await makeAvatar(rep,av); }catch(e){ console.warn('avatar',e); }
    }
    people.push({id:k+1,av,r:tops[k].map(n=>[faces[n].p.id,faces[n].i])});
  }
  const keep=new Set(people.map(x=>x.av));
  S.people=people;
  for(const x of people) x.n=matchPhotos(personDescs(x),STRICT_T).size;   // đếm sẵn để khách mở trang không phải tính
  await saveIndex();
  for(const av of oldAv) if(!keep.has(av)) api('/api/file/'+av,{method:'DELETE'}).catch(()=>{});
  if(S.person && !people.some(x=>x.id===S.person)) S.person=null;
}
async function makeAvatar(face, key){
  let bmp;
  if(isVid(face.p)){   // mặt trong video: lấy đúng khung hình rõ nhất của người đó
    const vid=await openVideo('/api/file/'+vidKey(face.p));
    try{ await vid.seek(face.p.ft?.[face.i]||0); bmp=vid.frame(); } finally{ vid.close(); }
  } else bmp=await createImageBitmap(await (await fetch('/api/file/p/'+face.p.id+'.jpg')).blob());
  const b=face.p.b[face.i].map(v=>v/1000);
  const w=b[2]*bmp.width, h=b[3]*bmp.height, cx=b[0]*bmp.width+w/2, cy=b[1]*bmp.height+h/2;
  const side=Math.max(w,h)*1.7;
  const c=document.createElement('canvas'); c.width=c.height=160;
  const ctx=c.getContext('2d'); ctx.fillStyle='#e9f1fc'; ctx.fillRect(0,0,160,160);
  ctx.drawImage(bmp,cx-side/2,cy-side/2-h*0.05,side,side,0,0,160,160);
  bmp.close?.();
  await api('/api/file/'+key,{method:'PUT',headers:{'content-type':'image/jpeg'},body:await canvasBlob(c,.85)});
}
// File bị nhập 2 lần (cùng tên + cùng dung lượng): giữ 1 bản (ưu tiên bản mang tên thư mục đang dùng), xoá các bản thừa
$('#dedupeBtn').onclick=async()=>{
  if(S.busy){ toast('Đang xử lý, chờ xong lượt này.'); return; }
  if(otherTabImporting()){ toast('Đang có tab khác nhập ảnh/video. Chờ tab đó xong rồi làm.',5000); return; }
  const log=$('#clusterLog');
  try{ await loadIndex(); }catch(e){ log.textContent='Lỗi: '+e.message; return; }
  const names=new Set((S.teams||[]).map(t=>t.name).filter(Boolean)), groups=new Map();
  for(const p of S.photos){ const k=p.name+'|'+p.osize; groups.set(k,(groups.get(k)||[]).concat(p)); }
  const extra=[];
  for(const g of groups.values()){
    if(g.length<2) continue;
    const keep=g.find(p=>names.has(p.c)) || g.find(p=>dayOf(p.c||'')!=null) || g.find(p=>p.f?.length) || g[0];   // ưu tiên bản mang tên thư mục đang dùng / nhãn "Ngày N"
    extra.push(...g.filter(p=>p!==keep));
  }
  if(!extra.length){ log.textContent='Không có file nào bị nhập trùng.'; return; }
  const gb=extra.reduce((a,p)=>a+(p.bytes||0),0)/1073741824;
  if(!await ask('Xoá file bị nhập trùng?',`Tìm thấy ${extra.length} bản thừa (${gb.toFixed(2)} GB). Mỗi file giữ lại 1 bản, bản thừa bị xoá khỏi album và kho lưu trữ.`,'Xoá bản thừa')) return;
  S.busy=true; $('#dedupeBtn').disabled=true;
  try{
    const drop=new Set(extra.map(p=>p.id));
    S.photos=S.photos.filter(p=>!drop.has(p.id)); drop.forEach(id=>S.gone.add(id));
    if(drop.has(S.info.cover)) delete S.info.cover;
    await saveIndex();
    let n=0; for(const p of extra){ for(const k of mediaKeys(p)) await api('/api/file/'+k,{method:'DELETE'}).catch(()=>{}); log.textContent=`Đang xoá file thừa… ${++n}/${extra.length}`; }
    await clusterFaces(t=>log.textContent=t);
    log.textContent=`Đã xoá ${extra.length} bản thừa (${gb.toFixed(2)} GB). Đã gom lại được ${S.people.length} người.`;
  }catch(e){ log.textContent='Lỗi: '+e.message; }
  S.busy=false; $('#dedupeBtn').disabled=false; recompute(); renderAll(); renderTeams();
};
$('#clusterBtn').onclick=async()=>{
  if(S.busy){ toast('Đang xử lý, chờ xong lượt này.'); return; }
  const log=$('#clusterLog'); S.busy=true; $('#clusterBtn').disabled=true;
  try{ await loadIndex(); await clusterFaces(t=>log.textContent=t); log.textContent=`Đã gom được ${S.people.length} người.`; }
  catch(e){ log.textContent='Lỗi: '+e.message; }
  S.busy=false; $('#clusterBtn').disabled=false; renderAll();
};

$('#stopRescan').onclick=()=>{ S.stop=true; };

// Nhiều khách chỉ được QUAY video cá nhân, không được chụp ảnh: trích khung hình rõ mặt nhất của từng người
// trong mỗi video thành ảnh (video 4K nên ảnh rất nét), khách lọc mặt là thấy như ảnh thường.
const SNAP_Q = 140, SNAP_MAX = 4;      // chỉ lấy mặt to (px trên khung 1920); tối đa 4 ảnh mỗi video
$('#snapBtn').onclick=async()=>{
  if(S.busy){ toast('Đang xử lý, chờ xong lượt này.'); return; }
  if(otherTabImporting()){ toast('Đang có tab khác nhập ảnh/video. Chờ tab đó xong rồi làm.',5000); return; }
  const log=$('#clusterLog');
  try{ await loadIndex(); }catch(e){ log.textContent='Lỗi: '+e.message; return; }
  const vids=S.photos.filter(p=>isVid(p) && !p.snap && p.v===FACE_VERSION);
  if(!vids.length){ log.textContent='Tất cả video đã được tạo ảnh rồi.'; return; }
  // mỗi khuôn mặt to trong video: lấy khung hình rõ nhất; các thời điểm gần nhau (< 1,5 giây) chỉ lấy 1 ảnh
  const plan=vids.map(p=>{ const ts=[];
    (p.q||[]).map((q,i)=>({q,t:p.ft?.[i]})).filter(x=>x.q>=SNAP_Q && x.t!=null).sort((a,b)=>b.q-a.q)
      .forEach(x=>{ if(ts.length<SNAP_MAX && ts.every(t=>Math.abs(t-x.t)>1.5)) ts.push(x.t); });
    return {p, ts:ts.sort((a,b)=>a-b)}; });
  const total=plan.reduce((a,x)=>a+x.ts.length,0);
  if(!total){ vids.forEach(p=>p.snap=1); try{ await saveIndex({merge:true}); }catch(e){} log.textContent='Các video còn lại không có khuôn mặt đủ to để tạo ảnh.'; return; }
  if(!await ask('Tạo ảnh cá nhân từ video?',`Trích khoảng ${total} ảnh rõ mặt từ ${vids.length} video (mỗi khuôn mặt to lấy khung hình rõ nhất). Giữ tab mở, mất khoảng ${Math.max(1,Math.ceil(total*4/60))} phút. Dừng giữa chừng thì lần sau chạy tiếp.`,'Bắt đầu')) return;
  S.busy=true; S.stop=false; lockImport(); $('#stopRescan').classList.remove('hidden'); $('#snapBtn').disabled=true;
  let made=0, done=0, pending=0, fails=0;
  try{
    await loadModels(t=>log.textContent=t);
    for(const {p,ts} of plan){
      if(S.stop) break;
      if(ts.length){
        let vid=null;
        try{
          vid=await openVideo('/api/file/'+vidKey(p));
          for(const t of ts){
            if(S.stop) break;
            await vid.seek(t); const c=vid.frame(4096);
            const res=await scanFaces(c,false); if(!res.length) continue;
            const big=await canvasBlob(toCanvas(c,2048),.88), thC=toCanvas(c,720), th=await canvasBlob(thC,.8);
            const id=newId(); await putJpg('p/'+id+'.jpg',big); await putJpg('t/'+id+'.jpg',th);
            const rec={ id, name:`${p.name.replace(/\.[^.]+$/,'')} · ảnh ${fmtTime(t)}.jpg`, osize:Math.round(t*10), w:thC.width, h:thC.height,
              bytes:big.size+th.size, at:Date.now(), taken:(p.taken||0)+Math.round(t*1000), from:p.id,
              f:res.map(r=>encodeFace(r.d)), b:res.map(r=>r.b), q:res.map(r=>r.q), g:res.map(()=>0), v:FACE_VERSION, det:DETECTOR };
            if(p.c) rec.c=p.c; if(p.cm) rec.cm=1; rec._f=rec.f.map(decodeFace);
            S.photos.push(rec); made++; pending++;
          }
        }catch(e){ if(S.stop) break; console.warn('Không tạo được ảnh từ', p.name, e); fails++; }
        finally{ vid?.close(); }
      }
      if(S.stop) break;
      p.snap=1; done++;
      if(pending>=10 || done%10===0){ await saveIndex({merge:true}); pending=0; }
      log.textContent=`Đã xử lý ${done}/${vids.length} video · tạo được ${made} ảnh${fails?` · ${fails} video lỗi`:''}`;
    }
    await saveIndex({merge:true});
    if(made) await clusterFaces(t=>log.textContent=t);
    log.textContent=`${S.stop?'Đã dừng. ':''}Đã tạo ${made} ảnh cá nhân từ ${done} video${fails?` (${fails} video không đọc được)`:''}. Đang có ${S.people.length} người.`;
  }catch(e){ log.textContent='Lỗi: '+e.message; }
  S.busy=false; unlockImport(); $('#stopRescan').classList.add('hidden'); $('#snapBtn').disabled=false; recompute(); renderAll();
};
// Quét lại khuôn mặt bằng bộ tìm mặt mới (YuNet): bắt được nhiều mặt nhỏ trong ảnh đoàn hơn hẳn bộ cũ.
// Ảnh lấy lại từ Drive (bản 3200 px như lúc nhập; bản lưu trên web chỉ 2048 px); không có trên Drive thì dùng bản lưu.
$('#rescanBtn').onclick=async()=>{
  if(S.busy){ toast('Đang xử lý, chờ xong lượt này.'); return; }
  if(otherTabImporting()){ toast('Đang có tab khác nhập ảnh/video. Chờ tab đó xong rồi làm.',5000); return; }
  const log=$('#clusterLog');
  try{ await loadIndex(); }catch(e){ log.textContent='Lỗi: '+e.message; return; }
  const todo=S.photos.filter(p=>p.det!==DETECTOR || p.v!==FACE_VERSION).sort((a,b)=>isVid(a)-isVid(b));   // ảnh trước, video sau
  if(!todo.length){ log.textContent='Tất cả ảnh, video đã được quét bằng bộ AI mới rồi.'; return; }
  const nv=todo.filter(isVid).length;
  if(!await ask('Quét lại khuôn mặt bằng AI mới?',`Quét lại ${todo.length-nv} ảnh và ${nv} video bằng bộ tìm mặt mới (bắt được nhiều mặt nhỏ trong ảnh đoàn hơn hẳn). Ảnh được lấy lại từ Drive. Mất khoảng ${Math.max(1,Math.round(((todo.length-nv)*5+nv*8)/60))} phút, cần giữ tab mở. Dừng giữa chừng thì lần sau chạy tiếp; ảnh chưa quét lại vẫn tìm được như cũ.`,'Bắt đầu')) return;
  S.busy=true; S.stop=false; lockImport(); $('#stopRescan').classList.remove('hidden'); $('#rescanBtn').disabled=true;
  let done=0, pending=0, fails=0, more=0; const t0=Date.now();
  try{
    // tìm lại file gốc trên Drive theo tên + dung lượng
    const drive=new Map();
    if(S.hasDrive && (S.teams||[]).length){ try{ for(const f of await listDriveFiles(S.teams, t=>log.textContent=t)) drive.set(f.name+'|'+(+f.size||0), f.id); }catch(e){ console.warn('Không đọc được Drive, dùng ảnh đã lưu', e); } }
    await loadModels(t=>log.textContent=t);
    for(const p of todo){
      if(S.stop) break;
      try{
        const before=p.f?.length||0;
        if(isVid(p)){
          applyVideoScan(p, await scanVideo('/api/file/'+vidKey(p),{step:vidStep(),shouldStop:()=>S.stop})); p.det=DETECTOR;
        } else {
          const id=!p.from && drive.get(p.name+'|'+p.osize);
          const blob=id ? await (await api('/api/drive/img?id='+id)).blob() : await (await fetch('/api/file/p/'+p.id+'.jpg')).blob();
          const bmp=await fileToBitmap(blob); const res=await scanFaces(bmp,true); bmp.close?.();
          Object.assign(p,{ f:res.map(r=>encodeFace(r.d)), b:res.map(r=>r.b), q:res.map(r=>r.q), g:res.map(()=>0), v:FACE_VERSION, det:DETECTOR });
        }
        p._f=p.f.map(decodeFace); more+=Math.max(0,p.f.length-before);
        if(++pending>=SAVE_EVERY){ await saveIndex({merge:true}); pending=0; }
      }catch(e){ if(S.stop) break; console.error(p.name,e); fails++; if(e.status===401) break; }
      done++; const eta=Math.round((Date.now()-t0)/done*(todo.length-done)/1000);
      log.textContent=`Đã quét lại ${done}/${todo.length} · thêm ${more} khuôn mặt${fails?` · ${fails} lỗi`:''} · còn khoảng ${eta>90?Math.round(eta/60)+' phút':eta+' giây'}`;
    }
    if(pending) await saveIndex({merge:true});
    await clusterFaces(t=>log.textContent=t);
    log.textContent=`${S.stop?'Đã dừng. ':''}Đã quét lại ${done-fails} ảnh/video, tìm thêm ${more} khuôn mặt. Gom được ${S.people.length} người.`;
  }catch(e){ log.textContent='Lỗi: '+e.message; }
  S.busy=false; unlockImport(); $('#stopRescan').classList.add('hidden'); $('#rescanBtn').disabled=false; recompute(); renderAll();
};

$('#purgeBtn').onclick=async()=>{
  if(S.busy){ toast('Đang xử lý, chờ xong lượt này.'); return; }
  const log=$('#purgeLog');
  try{ await loadIndex(); }catch(e){ log.textContent='Lỗi: '+e.message; return; }
  const n=S.photos.length;
  if(!await ask('Xoá hết ảnh trong album?',`Toàn bộ ${n.toLocaleString('vi-VN')} ảnh cùng dữ liệu khuôn mặt sẽ bị xoá vĩnh viễn, không khôi phục được. Logo được giữ lại.`,'Xoá hết')) return;
  if(!await ask('Bạn chắc chắn chứ?','Khách đang xem album sẽ không còn thấy ảnh nào. Bấm "Xoá vĩnh viễn" để tiếp tục.','Xoá vĩnh viễn')) return;
  S.busy=true; $('#purgeBtn').disabled=true;
  try{
    log.textContent='Đang xoá danh sách ảnh…';
    S.photos=[]; S.people=[]; S.recaps=[]; S.person=null; S.cat=null; S.matches.clear();
    S.info={logos:S.info.logos||[], brand:S.info.brand||'', templates:S.info.templates||[]};
    await saveIndex(); renderAll(); showChip();
    let total=0;
    for(;;){
      const d=await (await api('/api/purge',{method:'POST'})).json();
      total+=d.deleted; log.textContent=`Đang xoá file ảnh… ${total.toLocaleString('vi-VN')} file`;
      if(d.done) break;
    }
    log.textContent=`Đã xoá xong ${n.toLocaleString('vi-VN')} ảnh. Album đang trống, hãy đặt tên sự kiện mới và thêm ảnh.`;
    $('#fTitle').value=''; $('#fDate').value=''; $('#fPlace').value=''; $('#fEyebrow').value=''; $('#upLog').textContent=''; $('#upBar').style.width='0';
    toast('Đã xoá hết ảnh');
  }catch(e){ log.textContent='Bị lỗi giữa chừng: '+e.message+'. Bấm lại nút để xoá tiếp.'; }
  S.busy=false; $('#purgeBtn').disabled=false; renderAll();
};

/* ---------------- tư liệu cho bộ dựng video ---------------- */
const mediaDay = p => dayOf(p.c||'', p.name||'');
const logoKeys = () => (S.info.logos||[]).slice(0,2).filter(Boolean).map(id=>'l/'+id+'.png');
// Ảnh + video có mặt 1 người (theo các vector mặt mẫu), giống nhất trước; kèm khung mặt để canh khung dọc
function mediaFor(descs, th){
  const out=[];
  if(!descs?.length) return out;
  for(const p of S.photos){
    let best=9, bi=-1;
    (p._f||[]).forEach((f,i)=>{ for(const d of descs){ const x=dist(d,f); if(x<best){ best=x; bi=i; } } });
    if(best>th) continue;
    const base={id:p.id, thumb:'t/'+p.id+'.jpg', box:p.b?.[bi], d:best, q:p.q?.[bi]||0, day:mediaDay(p), name:p.name||''};
    if(isVid(p)) out.push({...base, kind:'v', key:vidKey(p), dur:p.dur, segs:videoSegs(p,descs,th), ft:p.ft?.[bi]});
    else out.push({...base, kind:'p', key:'p/'+p.id+'.jpg'});
  }
  return out.sort((a,b)=>a.d-b.d);
}
// Toàn bộ tư liệu của album (để lấy cảnh chung: biển hiệu, kho, đoàn…)
const allMedia = () => S.photos.map(p=>({id:p.id, kind:isVid(p)?'v':'p', key:isVid(p)?vidKey(p):'p/'+p.id+'.jpg', thumb:'t/'+p.id+'.jpg',
  dur:p.dur, day:mediaDay(p), faces:p.f?.length||0, cm:!!p.cm, name:p.name||''}));

/* ---------------- mẫu dựng video: nhạc + kịch bản (quản trị) ---------------- */
const AUDIO_RE=/\.(mp3|m4a|aac|wav|ogg)$/i;
const RATIO_NAME={'9:16':'dọc 9:16','16:9':'ngang 16:9','1:1':'vuông 1:1'};
function renderTemplates(){
  const host=$('#tplAdminList'); host.textContent='';
  for(const t of S.info.templates||[]){
    const row=document.createElement('div'); row.className='teamitem';
    const info=document.createElement('div'); const b=document.createElement('b'); b.textContent=t.name;
    const sm=document.createElement('small'); sm.textContent=`${(t.segs||t.scenes).length} đoạn · ${t.scenes.length} cảnh · ${fmtT(t.dur)} · ${RATIO_NAME[t.ratio]||t.ratio} · ${t.musicName||'nhạc'}`; info.append(b,sm);
    const del=document.createElement('button'); del.className='btn danger'; del.textContent='Xoá';
    del.onclick=async()=>{
      if(!await ask('Xoá mẫu này?',`Không dựng được video theo mẫu "${t.name}" nữa.`,'Xoá')) return;
      const old=S.info; S.info={...S.info,templates:(S.info.templates||[]).filter(x=>x.id!==t.id)};
      try{ await saveIndex(); if(t.music) api('/api/file/'+t.music,{method:'DELETE'}).catch(()=>{}); }catch(e){ S.info=old; toast('Lỗi: '+e.message); }
      renderTemplates(); renderBatch(); showChip();
    };
    row.append(info,del); host.appendChild(row);
  }
}
function checkScript(){
  const r=parseScript($('#tplScript').value), el=$('#tplLog'), pv=$('#tplPreview'); pv.textContent='';
  if(r.errors.length){ el.textContent='Kịch bản có lỗi: '+r.errors.slice(0,4).join(' · '); return r; }
  const n=w=>r.scenes.filter(s=>s.want===w).length;
  el.textContent=`Đọc được ${r.segs.length} đoạn, ${r.scenes.length} cảnh, dài ${fmtT(r.dur)}: ${n('me')} cảnh có mặt khách, ${n('common')} cảnh chung${n('end')?', 1 thẻ kết':''}.`;
  r.segs.forEach((g,si)=>{   // xem trước từng đoạn để admin soát
    const d=document.createElement('div'); d.className='segrow';
    const b=document.createElement('b'); b.textContent=`${fmtT(g.s)}–${fmtT(g.e)} · ${g.label}`;
    const sm=document.createElement('small');
    sm.textContent=r.scenes.filter(s=>s.seg===si).map(s=>`${WANT_NAME[s.want]}: ${s.desc||'tự chọn'} (${(s.e-s.s).toFixed(1)}s)`).join('  →  ');
    const tx=r.texts.find(x=>x.s>=g.s&&x.s<g.e); d.append(b,sm);
    if(tx){ const c=document.createElement('small'); c.className='tx'; c.textContent='Chữ: '+tx.text.replace(/\n/g,' / '); d.appendChild(c); }
    pv.appendChild(d);
  });
  return r;
}
$('#tplCheck').onclick=checkScript;
$('#tplPreset').onclick=()=>{ $('#tplScript').value=GO_GLOBAL_60; if(!$('#tplName').value.trim()) $('#tplName').value='Recap GO GLOBAL 60 giây'; $('#tplRatio').value='9:16'; checkScript(); };
// Chọn file Excel: đọc bằng SheetJS rồi dán cả sheet vào ô kịch bản (bộ đọc tự tìm bảng có cột Timecode)
let xlsxLib=null;
const loadXlsx=()=>xlsxLib||(xlsxLib=new Promise((ok,no)=>{ const s=document.createElement('script');
  s.src='https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js'; s.onload=()=>ok(window.XLSX); s.onerror=()=>{ xlsxLib=null; no(new Error('Không tải được bộ đọc Excel')); }; document.head.appendChild(s); }));
$('#tplFile').onchange=async e=>{
  const f=e.target.files[0]; e.target.value=''; if(!f) return;
  const log=$('#tplLog');
  try{
    let text;
    if(/\.(xlsx|xlsm|xls|ods)$/i.test(f.name)){
      log.textContent='Đang đọc file Excel…';
      const X=await loadXlsx(), wb=X.read(await f.arrayBuffer(),{type:'array'});
      const sheets=wb.SheetNames.map(n=>X.utils.sheet_to_csv(wb.Sheets[n],{FS:'\t',blankrows:false}));
      text=sheets.find(t=>parseScript(t).scenes.length)||sheets[0]||'';
    } else text=await f.text();
    $('#tplScript').value=text;
    if(!$('#tplName').value.trim()) $('#tplName').value=f.name.replace(/\.[^.]+$/,'');
    checkScript();
  }catch(err){ log.textContent='Không đọc được file: '+err.message; }
};
const audioDur=file=>new Promise(ok=>{ const a=new Audio(), u=URL.createObjectURL(file); a.preload='metadata';
  a.onloadedmetadata=()=>{ ok(a.duration); URL.revokeObjectURL(u); }; a.onerror=()=>{ ok(NaN); URL.revokeObjectURL(u); }; a.src=u; });
$('#tplSave').onclick=async()=>{
  const name=$('#tplName').value.trim(), file=$('#tplMusic').files[0], log=$('#tplLog');
  if(!name){ toast('Hãy đặt tên cho mẫu.'); return; }
  const r=checkScript(); if(r.errors.length || !r.scenes.length) return;
  if(!file && !await ask('Lưu mẫu không có nhạc?','Chưa chọn file nhạc nên video dựng theo mẫu này sẽ không có tiếng. Muốn có nhạc thì bấm Huỷ, chọn file mp3 ở ô "Nhạc nền" rồi lưu lại.','Lưu không nhạc')) return;
  let md=0;
  if(file){ md=await audioDur(file); if(!(md>0)){ log.textContent='Trình duyệt không đọc được file nhạc này. Hãy dùng mp3 hoặc m4a.'; return; } }
  const ext=file?((file.name.match(AUDIO_RE)||[])[1]||(/mp4|aac/.test(file.type)?'m4a':'mp3')).toLowerCase():'';
  const id=newId(), key=file?`a/${id}.${ext}`:'', btn=$('#tplSave'); btn.disabled=true;
  try{
    if(file){ log.textContent='Đang tải nhạc lên…'; await api('/api/file/'+key,{method:'PUT',headers:{'content-type':file.type||'audio/mpeg'},body:file}); }
    const tpl={id,name,ratio:$('#tplRatio').value,music:key,musicName:file?file.name:'không nhạc',scenes:r.scenes,texts:r.texts,segs:r.segs,dur:r.dur};
    const old=S.info; S.info={...S.info,templates:[...(S.info.templates||[]),tpl]};
    try{ await saveIndex(); }catch(e){ S.info=old; if(key) api('/api/file/'+key,{method:'DELETE'}).catch(()=>{}); throw e; }
    $('#tplName').value=''; $('#tplScript').value=''; $('#tplMusic').value=''; $('#tplPreview').textContent='';
    log.textContent=`Đã lưu mẫu "${name}". Kéo xuống mục "Dựng video cho từng khách" để dựng.`+(file&&md<r.dur-0.5?` Lưu ý: nhạc chỉ dài ${fmtT(md)}, ngắn hơn kịch bản (${fmtT(r.dur)}), đoạn cuối sẽ không có nhạc.`:'');
    renderTemplates(); renderBatch(); showChip();
  }catch(e){ log.textContent='Không lưu được: '+e.message; }
  btn.disabled=false;
};

/* ---------------- dựng video chung cho khách và quản trị ---------------- */
let actx=null;
function ensureAudio(){   // phải tạo ngay trong lúc bấm nút, trình duyệt mới cho phát tiếng
  if(!actx){ const AC=window.AudioContext||window.webkitAudioContext; actx=new AC(); }
  actx.resume().catch(()=>{});
  return actx;
}
const safeName = s => String(s||'').replace(/[\\/:*?"<>|]+/g,'').replace(/\s+/g,'_').slice(0,80);
function placeholder(cv, ratio, text){
  const [w,h]=canvasSize(ratio,true); cv.width=w; cv.height=h; cv.style.aspectRatio=w+'/'+h;
  const g=cv.getContext('2d'); g.fillStyle='#10225C'; g.fillRect(0,0,w,h);
  g.fillStyle='rgba(255,255,255,.8)'; g.font=`600 ${Math.round(Math.min(w,h)*0.05)}px "Be Vietnam Pro",sans-serif`; g.textAlign='center';
  g.fillText(text,w/2,h/2);
}
const planNote = p => (p.dropped.length?` Chưa có tư liệu nên bỏ qua: ${p.dropped.join('; ')}.`:'')+` Video dài ${fmtT(p.dur)}.`;

/* ---------------- khách tự dựng video của mình ---------------- */
const ED={tpl:null, mine:[], plan:null, over:new Map(), sel:-1, r:null, busy:false, exporting:false};
const edLog=t=>$('#edLog').textContent=t;
function resetRenderer(){ ED.r?.destroy(); ED.r=null; $('#edBar').style.width='0'; }
function openEditor(){
  const tpls=S.info.templates||[]; if(!tpls.length) return;
  ED.mine=mediaFor(S.selfie,curTh());
  if(!ED.mine.length){ toast('Chưa có ảnh, video nào của bạn để dựng.'); return; }
  $('#editModal').classList.remove('hidden');
  pickTpl(tpls.find(t=>t.id===ED.tpl?.id) || tpls[0]);
}
function replan(){
  resetRenderer();
  ED.plan=planVideo(ED.tpl,ED.mine,allMedia(),{name:$('#edName').value.trim()});
  for(const [i,as] of ED.over) if(ED.plan.assign[i] && !ED.plan.assign[i].end) ED.plan.assign[i]=as;   // giữ các cảnh khách đã tự đổi
}
function pickTpl(t){
  ED.tpl=t; ED.sel=-1; ED.over=new Map(); replan();
  const host=$('#tplPick'); host.textContent='';
  for(const x of S.info.templates||[]){
    const b=document.createElement('button'); b.className='chipbtn'+(x===t?' on':''); b.textContent=`♪ ${x.name}`;
    b.onclick=()=>{ if(!ED.busy) pickTpl(x); }; host.appendChild(b);
  }
  placeholder($('#edCanvas'),t.ratio,'Bấm "Xem trước"');
  const nv=ED.mine.filter(m=>m.kind==='v').length;
  edLog(`AI tìm thấy ${ED.mine.length-nv} ảnh và ${nv} video có bạn, đã xếp vào ${ED.plan.mineUsed} cảnh.`+planNote(ED.plan)+' Chạm vào cảnh để đổi.');
  renderScenes(); $('#edPick').classList.add('hidden');
}
$('#edName').oninput=()=>{ if(!ED.busy && ED.tpl){ replan(); } };
function renderScenes(){
  const host=$('#edScenes'); host.textContent='';
  ED.plan.scenes.forEach((sc,i)=>{
    const as=ED.plan.assign[i];
    const b=document.createElement('button'); b.className='scene'+(ED.sel===i?' on':'');
    const img=document.createElement('img'); img.alt=''; img.loading='lazy'; if(as?.m) img.src=fileUrl(as.m.thumb);
    const tx=document.createElement('span');
    const t1=document.createElement('b'); t1.textContent=`${fmtT(sc.s)}–${fmtT(sc.e)} · ${WANT_NAME[sc.want]}`;
    const t2=document.createElement('small'); t2.textContent=as?.end?'Logo + chữ kết':(sc.desc||(as.m.kind==='v'?'Video':'Ảnh'));
    tx.append(t1,t2); b.append(img,tx);
    b.onclick=()=>{ if(ED.busy||as?.end) return; ED.sel=ED.sel===i?-1:i; renderScenes(); renderPicker(); };
    host.appendChild(b);
  });
}
function renderPicker(){
  const box=$('#edPick'), grid=$('#edPickGrid'); grid.textContent='';
  box.classList.toggle('hidden',ED.sel<0); if(ED.sel<0) return;
  const sc=ED.plan.scenes[ED.sel];
  // cảnh có mặt khách: chọn trong ảnh/video của khách; cảnh chung: chọn trong tư liệu cùng ngày
  const list=sc.want==='me' ? ED.mine : allMedia().filter(m=>sc.day==null||m.day===sc.day);
  $('#edPickTitle').textContent=`Chọn ${sc.want==='me'?'ảnh/video có bạn':'cảnh chung'} cho đoạn ${fmtT(sc.s)}–${fmtT(sc.e)}`;
  for(const m of list){
    const b=document.createElement('button'); b.className='pk'+(ED.plan.assign[ED.sel]?.m?.id===m.id?' on':'');
    const img=document.createElement('img'); img.alt=''; img.loading='lazy'; img.src=fileUrl(m.thumb); b.appendChild(img);
    if(m.kind==='v'){ const s=document.createElement('span'); s.textContent='▶ '+fmtTime(m.dur||0); b.appendChild(s); }
    b.onclick=()=>{ const as={m, a:m.kind==='v'?(m.segs?.[0]?.[0]??Math.min(1,(m.dur||0)*0.1)):undefined};
      ED.plan.assign[ED.sel]=as; ED.over.set(ED.sel,as); resetRenderer(); renderScenes(); renderPicker(); };
    grid.appendChild(b);
  }
}
async function getRenderer(){
  if(ED.r) return ED.r;
  const r=new Renderer($('#edCanvas'),ED.plan,{src:k=>'/api/file/'+k, audioCtx:actx, small:matchMedia('(pointer:coarse)').matches, logos:logoKeys()});
  await r.prepare(edLog); ED.r=r; return r;
}
function edButtons(){
  $('#edPlay').textContent=ED.r?.running&&!ED.exporting?'Dừng':'Xem trước';
  $('#edExport').disabled=ED.busy; $('#edPlay').disabled=ED.exporting;
}
$('#edPlay').onclick=async()=>{
  if(ED.r?.running){ ED.r.stop(); return; }
  if(ED.busy) return;
  ensureAudio(); ED.busy=true; edButtons();
  try{
    const r=await getRenderer(); edLog('Đang phát xem trước…');
    const p=r.play({onProgress:f=>$('#edBar').style.width=(f*100)+'%'}); edButtons(); await p;
    edLog('Ưng rồi thì bấm "Xuất video" để tải về.');
  }catch(e){ console.error(e); edLog('Không phát được: '+e.message); }
  ED.busy=false; edButtons();
};
$('#edExport').onclick=async()=>{
  if(ED.busy) return;
  if(!pickMime()){ edLog('Trình duyệt này không xuất được video. Hãy dùng Chrome, Edge hoặc Safari bản mới.'); return; }
  ensureAudio(); ED.busy=true; ED.exporting=true; edButtons();
  try{
    const r=await getRenderer();
    edLog(`Đang xuất video (mất khoảng ${Math.ceil(ED.plan.dur)} giây). Giữ màn hình mở, đừng chuyển tab.`);
    const blob=await r.play({record:true,onProgress:f=>$('#edBar').style.width=(f*100)+'%'});
    if(blob){
      const ext=blob.type.includes('mp4')?'mp4':'webm';
      const name=safeName(($('#edName').value.trim()||S.info.title||'video')+'_'+ED.tpl.name)+'.'+ext;
      saveBlob(blob,name);
      edLog(`Xong! Đã tải về ${name} (${(blob.size/1048576).toFixed(1)} MB).`+(ext==='webm'?' Trình duyệt này chỉ xuất được dạng .webm; muốn .mp4 hãy dùng Chrome bản mới hoặc Safari.':''));
    } else edLog('Đã dừng xuất video.');
  }catch(e){ console.error(e); edLog('Không xuất được video: '+e.message); }
  ED.busy=false; ED.exporting=false; edButtons();
};
$('#mkVideo').onclick=openEditor;

/* ---------------- quản trị: dựng video cho từng người đã gom nhóm ---------------- */
const BT={busy:false, stop:false, r:null};
const btLog=t=>$('#batchLog').textContent=t;
function personMedia(x){ return mediaFor(personDescs(x),STRICT_T); }
function renderBatch(){
  const sel=$('#batchTpl'), tpls=S.info.templates||[], keep=sel.value; sel.textContent='';
  for(const t of tpls){ const o=document.createElement('option'); o.value=t.id; o.textContent=`${t.name} · ${fmtT(t.dur)}`; sel.appendChild(o); }
  if(tpls.some(t=>t.id===keep)) sel.value=keep;
  const nPeople=S.people.length;
  $('#batchWrap').classList.toggle('hidden',!tpls.length || !nPeople);
  const st=$('#batchSteps'); st.textContent='';
  const step=(ok,title,detail,btnLabel,fn)=>{
    const d=document.createElement('div'); d.className='bstep'+(ok?' ok':'');
    const b=document.createElement('b'); b.textContent=(ok?'✓ ':'○ ')+title;
    const sm=document.createElement('small'); sm.textContent=detail; d.append(b,sm);
    if(!ok && btnLabel){ const x=document.createElement('button'); x.className='btn'; x.textContent=btnLabel; x.onclick=fn; d.appendChild(x); }
    st.appendChild(d);
  };
  step(tpls.length>0,'Bước 1 · Có mẫu kịch bản',
    tpls.length?`${tpls.length} mẫu: ${tpls.map(t=>t.name).join(', ')}`:'Ở mục "Dựng video theo kịch bản" phía trên: bấm "Dùng kịch bản GO GLOBAL 60 giây", chọn nhạc, bấm "Lưu mẫu".',
    'Lên mục tạo mẫu',()=>{ $('#tplPreset').scrollIntoView({behavior:'smooth',block:'center'}); });
  step(nPeople>0,'Bước 2 · AI đã gom nhóm khuôn mặt',
    nPeople?`${nPeople} người.`:(S.photos.length?'Album có ảnh/video nhưng chưa gom nhóm (hoặc chưa ai xuất hiện từ 2 ảnh/video trở lên).':'Album chưa có ảnh/video. Nhập từ Drive ở mục "Thêm ảnh & video".'),
    S.photos.length?'Gom nhóm ngay':'',()=>$('#clusterBtn').click());
  st.classList.toggle('hidden',tpls.length>0 && nPeople>0);
  const host=$('#batchList'); host.textContent='';
  const counts=personCounts();
  const people=S.people.filter(x=>(counts.get(x.id)||0)>=1).sort((a,b)=>(counts.get(b.id)||0)-(counts.get(a.id)||0));
  $('#batchHint').textContent=people.length?`${people.length} người đã được AI gom nhóm. Đặt tên hiển thị (Sales xác nhận) rồi bấm Dựng.`:'Chưa có người nào được gom nhóm. Thêm ảnh/video rồi bấm "Gom nhóm lại".';
  for(const x of people){
    const m=personMedia(x), nv=m.filter(v=>v.kind==='v').length, days=[...new Set(m.map(v=>v.day).filter(d=>d!=null))].sort();
    const row=document.createElement('div'); row.className='teamitem person';
    const av=document.createElement('img'); av.alt=''; av.loading='lazy'; av.src=fileUrl(x.av);
    const info=document.createElement('div');
    const inp=document.createElement('input'); inp.placeholder='Tên hiển thị của khách'; inp.value=S.names?.[x.av]||'';
    inp.onchange=()=>{ S.names={...(S.names||{}),[x.av]:inp.value.trim()}; saveTeams().catch(e=>toast('Không lưu được tên: '+e.message)); };
    const sm=document.createElement('small'); sm.textContent=`${nv} video · ${m.length-nv} ảnh`+(days.length?` · Ngày ${days.join(', ')}`:'');
    info.append(inp,sm);
    const rc=(S.recaps||[]).find(r=>r.av===x.av);
    if(rc){   // đã có video trên web: xem lại / tải
      const st=document.createElement('small'); st.className='rcok';
      st.textContent=`✓ Đã có video ${fmtT(rc.dur||0)} · ${new Date(rc.at).toLocaleString('vi-VN',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})} · `;
      const a=document.createElement('a'); a.href=fileUrl(rc.key); a.target='_blank'; a.rel='noopener'; a.textContent='Xem';
      st.appendChild(a); info.appendChild(st);
    }
    const b=document.createElement('button'); b.className='btn'; b.textContent=rc?'Dựng lại':'Dựng'; b.onclick=()=>runBatch([x]);
    row.append(av,info,b); host.appendChild(row);
  }
}
async function buildPerson(x, tpl, head){
  const mine=personMedia(x), name=S.names?.[x.av]||'';
  if(!mine.length) throw new Error('chưa có ảnh/video nào của người này');
  const plan=planVideo(tpl,mine,allMedia(),{name});
  if(!plan.mineUsed) throw new Error('không có cảnh nào có mặt người này');
  const cv=$('#batchCanvas'); cv.classList.remove('hidden');
  const r=BT.r=new Renderer(cv,plan,{src:k=>'/api/file/'+k, audioCtx:actx, logos:logoKeys()});
  try{
    await r.prepare(t=>btLog(`${head}: ${t}`));
    btLog(`${head}: đang xuất video ${fmtT(plan.dur)}…`+planNote(plan));
    const blob=await r.play({record:true,onProgress:f=>$('#batchBar').style.width=(f*100)+'%'});
    if(!blob) return false;
    const ext=blob.type.includes('mp4')?'mp4':'webm';
    if($('#batchDl').checked) saveBlob(blob,safeName(name||('Khach-'+x.id))+'_GO-GLOBAL_RECAP.'+ext);
    const key='v/rc'+newId()+'.'+ext;
    await putVideo(key,blob,i=>btLog(`${head}: đăng video lên web · ${upText(i)}`));
    const old=(S.recaps||[]).filter(rc=>rc.av===x.av);
    S.recaps=[...(S.recaps||[]).filter(rc=>rc.av!==x.av),
      {key, av:x.av, f:personDescs(x).slice(0,6).map(encodeFace), name, dur:Math.round(plan.dur*10)/10, at:Date.now(), tpl:tpl.name, bytes:blob.size}];
    try{ await saveIndex(); }catch(e){ S.recaps=S.recaps.filter(rc=>rc.key!==key).concat(old); api('/api/file/'+key,{method:'DELETE'}).catch(()=>{}); throw e; }
    for(const rc of old) api('/api/file/'+rc.key,{method:'DELETE'}).catch(()=>{});
    return true;
  } finally { r.destroy(); BT.r=null; }
}
async function runBatch(list){
  if(BT.busy||S.busy){ toast('Đang xử lý, chờ xong lượt này.'); return; }
  const tpl=(S.info.templates||[]).find(t=>t.id===$('#batchTpl').value); if(!tpl){ toast('Chưa có mẫu kịch bản nào.'); return; }
  if(!pickMime()){ btLog('Trình duyệt này không xuất được video. Hãy dùng Chrome hoặc Edge bản mới.'); return; }
  ensureAudio(); BT.busy=true; BT.stop=false; $('#batchStop').classList.remove('hidden'); $('#batchAll').disabled=true;
  let ok=0; const fails=[];
  for(let i=0;i<list.length && !BT.stop;i++){
    const x=list[i], head=`${i+1}/${list.length} · ${S.names?.[x.av]||'Người '+x.id}`;
    try{ if(await buildPerson(x,tpl,head)) ok++; }catch(e){ console.error(e); fails.push(`${S.names?.[x.av]||'Người '+x.id}: ${e.message}`); }
  }
  BT.busy=false; $('#batchStop').classList.add('hidden'); $('#batchAll').disabled=false; $('#batchBar').style.width='0';
  btLog(`${BT.stop?'Đã dừng. ':''}Đã dựng xong ${ok}/${list.length} video.`+(fails.length?` Không dựng được: ${fails.join(' · ')}`:''));
}
$('#batchAll').onclick=()=>{
  const counts=personCounts();
  runBatch(S.people.filter(x=>(counts.get(x.id)||0)>=1).sort((a,b)=>(counts.get(b.id)||0)-(counts.get(a.id)||0)));
};
$('#batchStop').onclick=()=>{ BT.stop=true; BT.r?.stop(); btLog('Đang dừng…'); };

document.addEventListener('visibilitychange',()=>{
  if(!document.hidden) return;
  if(ED.exporting){ ED.r?.stop(); toast('Đã dừng xuất video vì bạn rời khỏi trang. Hãy xuất lại và giữ màn hình mở.',6000); }
  if(BT.busy){ BT.stop=true; BT.r?.stop(); toast('Đã dừng dựng video vì tab bị ẩn. Giữ tab mở trên màn hình khi dựng.',6000); }
});
// đóng / mở cửa sổ: khi đang xuất video thì không cho đóng
const canClose=m=>!(m.id==='adminModal'&&(S.busy||BT.busy)) && !(m.id==='editModal'&&ED.exporting);
function onModalClose(m){
  if(m.id==='peopleModal'||m.id==='faceModal') S.wantVideo=false;
  if(m.id==='editModal'){ resetRenderer(); ED.busy=false; edButtons(); }
  if(m.id==='recapModal'){ const v=$('#rcVid'); v.pause(); v.removeAttribute('src'); v.load(); }
}

/* ---------------- khách xem video recap admin đã dựng cho mình ---------------- */
const RECAP_T = 0.95;          // mặt đang lọc phải rất giống mặt của video recap mới hiện ra
function myRecap(){
  if(!S.selfie?.length || !S.recaps?.length) return null;
  let best=null, bd=9;
  for(const r of S.recaps){
    r._f ||= (r.f||[]).map(decodeFace);
    for(const f of r._f) for(const d of S.selfie){ const x=dist(d,f); if(x<bd){ bd=x; best=r; } }
  }
  return bd<=RECAP_T ? best : null;
}
function recapHint(){ if(myRecap()) toast('Bạn có video hành trình riêng. Bấm "▶ Video của bạn" để xem.',5000); }
function openRecap(){
  const r=myRecap(); if(!r) return;
  const v=$('#rcVid'); v.src=fileUrl(r.key);
  $('#rcTitle').textContent=r.name?`Video hành trình của ${r.name}`:'Video hành trình của bạn';
  const dl=$('#rcDl'); dl.href='/api/file/'+r.key; dl.download=safeName(r.name||'video')+'_GO-GLOBAL.'+r.key.split('.').pop();
  $('#recapModal').classList.remove('hidden');
  v.play().catch(()=>{});
}
$('#myRecap').onclick=openRecap;
// Nút "Video của tôi": đã chọn mặt thì mở video recap (nếu admin đã dựng) hoặc trình tự dựng; chưa chọn thì mời chọn mặt trước
function openMyVideo(){ if(myRecap()) openRecap(); else if((S.info.templates||[]).length) openEditor(); else toast('Ban tổ chức chưa dựng video cho bạn. Hãy quay lại sau nhé.',5000); }
onAct('myvideo',()=>{
  if(hasFilter()){ openMyVideo(); return; }
  S.wantVideo=true; openPeople();
  toast('Chạm vào khuôn mặt của bạn (hoặc tìm bằng ảnh selfie) để xem video của bạn.',6000);
});
$('#rcShare').onclick=async()=>{
  const r=myRecap(); if(!r) return;
  try{   // chia sẻ thẳng file video (điện thoại), không được thì chia sẻ link
    const blob=await (await fetch('/api/file/'+r.key)).blob();
    const file=new File([blob],safeName(r.name||'video')+'_GO-GLOBAL.'+r.key.split('.').pop(),{type:blob.type});
    if(navigator.canShare?.({files:[file]})){ await navigator.share({files:[file],title:S.info.title||'Video hành trình'}); return; }
  }catch(e){ if(e.name==='AbortError') return; }
  const u=fileUrl(r.key), url=u.startsWith('http')?u:location.origin+u;
  try{ if(navigator.share){ await navigator.share({url,title:'Video hành trình'}); return; } }catch(e){ if(e.name==='AbortError') return; }
  try{ await navigator.clipboard.writeText(url); toast('Đã sao chép link video'); }catch(e){ toast(url,8000); }
};

/* ---------------- khởi động ---------------- */
(async()=>{
  restoreSelfie();
  const note=$('#loadNote'); note.dataset.loading='1'; renderAll();
  try{
    const cfg=await (await fetch('/api/config')).json();
    S.publicUrl=cfg.publicUrl||''; S.hasDrive=!!cfg.hasDrive;
    await loadIndex({faces:false});
    delete note.dataset.loading; note.textContent='';
  }catch(e){
    delete note.dataset.loading; note.textContent='Không tải được album: '+e.message;
  }
  renderAll();
  let pw=null; try{ pw=sessionStorage.getItem('album.pw'); }catch(e){}
  if(pw) await tryLogin(pw);
  // khách đã chọn mặt từ lần trước: chờ dữ liệu khuôn mặt rồi mới lọc (tránh báo nhầm "không có ảnh")
  if(S.selfie?.length){ note.dataset.loading='1'; note.textContent='Đang tải dữ liệu khuôn mặt…'; }
  try{ await facesReady(); }catch(e){ console.warn('Không tải được dữ liệu khuôn mặt', e); }
  delete note.dataset.loading; note.textContent='';
  recompute(); showChip(); renderAll();
})();
