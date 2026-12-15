/* 塔羅個案簿（好友版）：本機儲存、照片與手動備份
   - 文字資料存在 localStorage（fz-case- 開頭），介面跟原本的雲端資料庫一樣（collection/doc/onSnapshot）
   - 牌面照片縮小後存在 IndexedDB（fz-case-photos）
   - 備份：匯出 JSON（含照片）；匯入先預覽、只新增沒有的資料、不覆蓋，匯入前自動留快照可還原 */
(function(){
  const P='fz-case-', COLS=['clients','publics','sessions','meta'], UNDO=P+'undo';
  const APP='zhixin-case-book-friend', VER=1;
  const clone=v=>JSON.parse(JSON.stringify(v));
  const isObj=v=>v&&typeof v==='object'&&!Array.isArray(v);
  const quota=()=>{const e=new Error('儲存空間已滿，這筆沒有存進去。可以先匯出備份，再刪掉一些舊資料或照片。');e.code='quota_exceeded';return e};

  /* ===== 文字資料 ===== */
  const cache={}, listeners={};
  const read=n=>{try{const v=JSON.parse(localStorage.getItem(P+n)||'{}');return isObj(v)?v:{}}catch(e){return {}}};
  const get=n=>cache[n]||(cache[n]=read(n));
  const snap=n=>{const m=get(n),ids=Object.keys(m);return {size:ids.length,metadata:{fromCache:false},docs:ids.map(id=>({id,exists:true,data:()=>clone(m[id])}))}};
  const emit=n=>(listeners[n]||[]).forEach(cb=>{try{cb(snap(n))}catch(e){console.error(e)}});
  const write=(n,m)=>{try{localStorage.setItem(P+n,JSON.stringify(m))}catch(e){throw quota()}cache[n]=m;emit(n)};
  let DBI=null;
  function db(){
    if(DBI)return DBI;
    const t=P+'test';localStorage.setItem(t,'1');localStorage.removeItem(t);
    DBI={collection:n=>({
      doc:id=>({
        set:async d=>{const m=Object.assign({},get(n));m[id]=clone(d);write(n,m)},
        update:async d=>{const m=Object.assign({},get(n));if(!m[id]){const e=new Error('找不到這筆資料');e.code='not-found';throw e}m[id]=Object.assign({},m[id],clone(d));write(n,m)},
        delete:async()=>{const m=Object.assign({},get(n));delete m[id];write(n,m)}
      }),
      onSnapshot:cb=>{(listeners[n]=listeners[n]||[]).push(cb);setTimeout(()=>cb(snap(n)),0);return()=>{listeners[n]=(listeners[n]||[]).filter(x=>x!==cb)}}
    })};
    return DBI;
  }

  /* ===== 照片（IndexedDB） ===== */
  let IDBP=null;const URLS=new Map();
  function idb(){return IDBP||(IDBP=new Promise((res,rej)=>{const r=indexedDB.open('fz-case-photos',1);r.onupgradeneeded=()=>r.result.createObjectStore('p');r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)}))}
  function req(mode,fn){return idb().then(d=>new Promise((res,rej)=>{const t=d.transaction('p',mode),s=t.objectStore('p');let out;const r=fn(s);if(r)r.onsuccess=()=>{out=r.result};t.oncomplete=()=>res(out);t.onerror=t.onabort=()=>rej(t.error||quota())}))}
  const putPhoto=(id,blob)=>req('readwrite',s=>s.put(blob,id)).then(()=>{if(!URLS.has(id))URLS.set(id,URL.createObjectURL(blob))});
  const delPhoto=id=>req('readwrite',s=>s.delete(id)).then(()=>{const u=URLS.get(id);if(u)URL.revokeObjectURL(u);URLS.delete(id)});
  const allPhotos=()=>idb().then(d=>new Promise((res,rej)=>{const out=[],t=d.transaction('p','readonly'),c=t.objectStore('p').openCursor();c.onsuccess=()=>{const k=c.result;if(k){out.push({id:k.key,blob:k.value});k.continue()}};t.oncomplete=()=>res(out);t.onerror=()=>rej(t.error)}));
  function shrink(file){return new Promise((res,rej)=>{
    if(!/^image\//.test(file.type||'')){rej(new Error('只能上傳圖片'));return}
    const u=URL.createObjectURL(file),img=new Image();
    img.onload=()=>{const M=1600,k=Math.min(1,M/Math.max(img.naturalWidth,img.naturalHeight)),w=Math.round(img.naturalWidth*k),h=Math.round(img.naturalHeight*k);
      const c=document.createElement('canvas');c.width=w;c.height=h;c.getContext('2d').drawImage(img,0,0,w,h);URL.revokeObjectURL(u);
      c.toBlob(b=>b?res(b):rej(new Error('照片處理失敗')),'image/jpeg',.82)};
    img.onerror=()=>{URL.revokeObjectURL(u);rej(new Error('這個格式的照片讀不出來，請換成 JPG 或 PNG'))};
    img.src=u})}
  const uid=()=>'ph'+Date.now().toString(36)+Math.random().toString(36).slice(2,8);
  const assets={upload:async f=>{const b=await shrink(f),id=uid();try{await putPhoto(id,b)}catch(e){throw quota()}return {id}}};
  let ASSETS_OK=false;
  const ready=allPhotos().then(list=>{list.forEach(p=>URLS.set(p.id,URL.createObjectURL(p.blob)));ASSETS_OK=true}).catch(()=>{ASSETS_OK=false});
  const photoURL=id=>URLS.get(id)||'';
  const usedIds=sessMap=>{const u=new Set();Object.values(sessMap||{}).forEach(s=>(s&&s.photos||[]).forEach(p=>u.add(p)));return u};
  async function cleanPhotos(){ // 刪掉沒有任何紀錄用到的照片（取消編輯時留下的）
    if(!ASSETS_OK)return;const u=usedIds(get('sessions'));
    try{const un=JSON.parse(localStorage.getItem(UNDO)||'null');if(un&&un.keys&&un.keys[P+'sessions'])usedIds(JSON.parse(un.keys[P+'sessions'])).forEach(x=>u.add(x))}catch(e){}
    for(const id of [...URLS.keys()])if(!u.has(id))try{await delPhoto(id)}catch(e){}
  }

  /* ===== 備份 ===== */
  const esc=s=>String(s==null?'':s).replace(/[&<>"]/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]));
  const pad=n=>String(n).padStart(2,'0');
  const stamp=t=>{const d=new Date(t);return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+pad(d.getHours())+':'+pad(d.getMinutes())};
  const blob2url=b=>new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(r.result);r.onerror=()=>rej(r.error);r.readAsDataURL(b)});
  const url2blob=u=>fetch(u).then(r=>r.blob());
  const LBL={clients:['個案','位'],publics:['大眾占卜','則'],sessions:['占卜紀錄','筆']};
  let PEND=null;

  function panelHTML(){return `<div class="panel fs" id="bkPanel"><h3>💾 備份與還原</h3>
    <p class="hint">個案、占卜紀錄、大眾占卜和照片都只存在<b>這台裝置的這個瀏覽器</b>裡。換手機、換電腦或清除瀏覽資料前，請先匯出備份檔，自己保存好。</p>
    <div class="row"><button type="button" class="btn sm pri" id="bkExp">⬇️ 匯出備份檔</button><label class="btn sm">⬆️ 從備份檔匯入…<input type="file" id="bkFile" accept=".json,application/json" hidden></label></div>
    <p class="hint" id="bkCount"></p><div id="bkPrev"></div><div id="bkUndo"></div><p class="hint" id="bkMsg" role="status"></p></div>`}
  const $=id=>document.getElementById(id);
  const msg=t=>{const m=$('bkMsg');if(m)m.textContent=t||''};
  function counts(){const e=$('bkCount');if(!e)return;e.textContent=`目前這個瀏覽器裡：個案 ${Object.values(get('clients')).filter(c=>!c.self).length} 位、占卜紀錄 ${Object.keys(get('sessions')).length} 筆、大眾占卜 ${Object.keys(get('publics')).length} 則、照片 ${URLS.size} 張。`}
  function drawUndo(){const e=$('bkUndo');if(!e)return;let u=null;try{u=JSON.parse(localStorage.getItem(UNDO)||'null')}catch(x){}
    e.innerHTML=u&&u.time?`<p class="hint">上次匯入前的資料已自動保留（${esc(stamp(u.time))}）。</p><div class="row"><button type="button" class="btn sm ghost" id="bkUndoBtn">↩️ 還原到那次匯入前</button></div>`:''}
  async function doExport(){
    msg('準備中…');
    const photos={};
    if(ASSETS_OK){const list=await allPhotos();for(const p of list)photos[p.id]=await blob2url(p.blob)}
    const o={app:APP,version:VER,exportedAt:new Date().toISOString(),data:{},photos};COLS.forEach(n=>o.data[n]=get(n));
    const b=new Blob([JSON.stringify(o)],{type:'application/json'}),d=new Date();
    const name=`塔羅個案簿備份-${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
    const a=document.createElement('a');a.href=URL.createObjectURL(b);a.download=name;document.body.appendChild(a);a.click();
    setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},1500);
    msg('已匯出：'+name+'（裡面有個案的私人資料，請放在安全的地方，不要傳給別人）');
  }
  function validate(o){
    if(!isObj(o)||o.app!==APP||!isObj(o.data))throw new Error('這不是「塔羅個案簿」的備份檔。');
    if(typeof o.version!=='number'||o.version>VER)throw new Error('這個備份檔的版本比較新，請先更新個案簿再匯入。');
    const d={};COLS.forEach(n=>{d[n]={};const m=o.data[n];if(isObj(m))Object.keys(m).forEach(id=>{if(isObj(m[id]))d[n][id]=m[id]})});
    const ph={};if(isObj(o.photos))Object.keys(o.photos).forEach(id=>{const v=o.photos[id];if(typeof v==='string'&&/^data:image\//.test(v))ph[id]=v});
    return {d,ph,exportedAt:o.exportedAt};
  }
  function plan(inc){
    const add={};['clients','publics','sessions'].forEach(n=>{const cur=get(n);add[n]=Object.keys(inc.d[n]).filter(id=>!(id in cur))});
    const curSet=get('meta').settings||{},incSet=inc.d.meta.settings||{};
    const uni=k=>[...new Set([].concat(curSet[k]||[],incSet[k]||[]))];
    const newSet=Object.assign({},incSet,curSet,{places:uni('places'),channels:uni('channels')});delete newSet.pin;if(curSet.pin)newSet.pin=curSet.pin;
    const need=new Set();add.sessions.forEach(id=>(inc.d.sessions[id].photos||[]).forEach(p=>need.add(p)));
    const phAdd=[...need].filter(id=>inc.ph[id]&&!URLS.has(id));
    return {inc,add,newSet,phAdd};
  }
  function drawPrev(P){
    const rows=['clients','sessions','publics'].map(n=>{const tot=Object.keys(P.inc.d[n]).filter(id=>!(n==='clients'&&P.inc.d[n][id].self)).length,a=P.add[n].filter(id=>!(n==='clients'&&P.inc.d[n][id].self)).length;return `<tr><td>${LBL[n][0]}</td><td>${a} ${LBL[n][1]}</td><td>${tot-a} ${LBL[n][1]}</td></tr>`}).join('');
    const none=!P.add.clients.length&&!P.add.sessions.length&&!P.add.publics.length;
    $('bkPrev').innerHTML=`<p><b>匯入預覽</b>${P.inc.exportedAt?`（備份時間 ${esc(stamp(P.inc.exportedAt))}）`:''}</p>
    <table style="border-collapse:collapse;width:100%;font-size:.88rem"><tr><th style="text-align:left"></th><th style="text-align:left">會新增</th><th style="text-align:left">已存在、略過</th></tr>${rows}<tr><td>照片</td><td colspan="2">${P.phAdd.length} 張</td></tr></table>
    <p class="hint">只會加入這個瀏覽器裡還沒有的資料，不會改寫或刪除現有的個案和紀錄；「我自己」的資料保留現有的。常用地點和認識管道會合併，封面密碼不會被改。匯入前會自動保留一份目前的資料，之後可以還原。</p>
    <div class="row"><button type="button" class="btn sm pri" id="bkDo"${none?' disabled':''}>確認匯入</button><button type="button" class="btn sm ghost" id="bkCancel">取消</button></div>`;
  }
  function pick(file){
    if(!file)return;if(file.size>200*1024*1024){msg('檔案太大，不像是個案簿的備份檔。');return}
    const r=new FileReader();
    r.onload=()=>{try{PEND=plan(validate(JSON.parse(String(r.result))));drawPrev(PEND);msg('請確認預覽內容，再按「確認匯入」。')}catch(e){PEND=null;$('bkPrev').innerHTML='';msg(e&&e.message&&!/JSON/.test(e.message)?e.message:'讀不懂這個檔案，請確認是 .json 備份檔。')}};
    r.onerror=()=>msg('讀取檔案失敗，請再試一次。');r.readAsText(file);
  }
  const restoreKeys=keys=>Object.keys(keys).forEach(k=>{try{keys[k]==null?localStorage.removeItem(k):localStorage.setItem(k,keys[k])}catch(e){}});
  async function doImport(){
    if(!PEND)return;const Pn=PEND;$('bkDo').disabled=true;msg('匯入中…');
    const keys={};COLS.forEach(n=>keys[P+n]=localStorage.getItem(P+n));
    const added=[];
    try{localStorage.setItem(UNDO,JSON.stringify({time:Date.now(),keys,photos:Pn.phAdd}))}catch(e){msg('儲存空間不夠留匯入前的備份，這次沒有匯入。請先匯出備份、刪掉一些舊資料再試。');return}
    try{
      for(const id of Pn.phAdd){await putPhoto(id,await url2blob(Pn.inc.ph[id]));added.push(id)}
      ['clients','publics','sessions'].forEach(n=>{const m=Object.assign({},get(n));Pn.add[n].forEach(id=>m[id]=Pn.inc.d[n][id]);localStorage.setItem(P+n,JSON.stringify(m))});
      const meta=Object.assign({},get('meta'),{settings:Pn.newSet});localStorage.setItem(P+'meta',JSON.stringify(meta));
    }catch(e){
      restoreKeys(keys);for(const id of added)try{await delPhoto(id)}catch(x){}localStorage.removeItem(UNDO);
      msg('儲存空間不夠，這次沒有匯入任何資料。');return;
    }
    msg('匯入完成，重新載入…');setTimeout(()=>location.reload(),400);
  }
  async function doUndo(){
    let u=null;try{u=JSON.parse(localStorage.getItem(UNDO)||'null')}catch(e){}if(!u||!u.keys)return;
    if(!confirm('要把個案、紀錄和設定還原到 '+stamp(u.time)+' 匯入前的樣子嗎？那次匯入之後新增或修改的內容也會一起回到當時。'))return;
    restoreKeys(u.keys);for(const id of (u.photos||[]))try{await delPhoto(id)}catch(e){}
    localStorage.removeItem(UNDO);msg('已還原，重新載入…');setTimeout(()=>location.reload(),400);
  }
  function bind(){
    const root=$('bkPanel');if(!root)return;PEND=null;counts();drawUndo();
    root.addEventListener('click',e=>{const id=e.target.id;
      if(id==='bkExp')doExport().catch(()=>msg('匯出失敗，請再試一次。'));
      else if(id==='bkDo')doImport();
      else if(id==='bkCancel'){PEND=null;$('bkPrev').innerHTML='';msg('')}
      else if(id==='bkUndoBtn')doUndo()});
    $('bkFile').addEventListener('change',e=>{pick(e.target.files&&e.target.files[0]);e.target.value=''});
  }

  window.FZ={db,assets,ready,photoURL,cleanPhotos,assetsOK:()=>ASSETS_OK,backupHTML:panelHTML,bindBackup:bind};
})();
