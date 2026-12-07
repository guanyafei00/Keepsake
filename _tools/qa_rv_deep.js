// qa-ui independent deep QA. Mock-only; never imports or invokes verify_fused/verify_rv.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const URL = 'file://' + path.join(ROOT, 'app/index.html').replace(/\\/g, '/');
const SHOTS = path.resolve(ROOT, '../_audit_meta/qa_shots');
const now = Date.now();
const subs = [
  { id:'ok', name:'正常作者', kind:'bilibili', knownCount:9, lastCheck:now-60000 },
  { id:'pause', name:'暂停作者', kind:'bilibili', knownCount:2, paused:true },
  { id:'fail', name:'失败作者', kind:'bilibili', knownCount:2, lastCheck:now-120000, lastFailAt:now-1000, lastError:'403' },
  { id:'gone', name:'删帖作者', kind:'bilibili', knownCount:7, lastCheck:now-60000, sourceDeleted:1 },
  { id:'cool', name:'冷却作者', kind:'bilibili', knownCount:1, lastCheck:now-60000, _observability:{cooldownUntil:now+120000} },
  { id:'new', name:'待首检', kind:'rss', knownCount:0 }
];
const longName = '超长标题'.repeat(30) + '.mp4';
const lib = { totalFiles:6, totalSize:6000000, groups:[
  { key:'g1', uploader:'正常作者', site:'bilibili', fileCount:4, videoCount:1, imageCount:1, sizeText:'5 MB', lastMtime:now-1000, files:[
    { name:longName, kind:'video', path:'D:\\mock\\'+longName, sizeText:'4 MB', mtime:now-1000, hasText:true, src:{via:'sub',url:'https://bilibili.com/a'}, srcSnap:{dur:0} },
    { name:'manual.jpg', kind:'image', path:'D:\\mock\\manual.jpg', sizeText:'1 MB', mtime:now-2000, src:{via:'single',url:'https://example.com/a'} },
    { name:'legacy.srt', kind:'subtitle', path:'D:\\mock\\legacy.srt', sizeText:'1 KB', mtime:now-3000 },
    { name:'article.md', kind:'article', path:'D:\\mock\\article.md', sizeText:'2 KB', mtime:now-4000, src:{via:'sub'} }
  ]},
  { key:'g2', uploader:'无来源作者', site:'youtube', fileCount:2, videoCount:1, imageCount:0, sizeText:'1 MB', lastMtime:now-5000, files:[
    { name:'plain.mp4', path:'D:\\mock\\plain.mp4', kind:'video', sizeText:'1 MB', mtime:now-5000 },
    { name:'notes.txt', path:'D:\\mock\\notes.txt', kind:'other', sizeText:'1 KB', mtime:now-6000 }
  ]}
]};
const snap = [
  { id:'t1', status:'downloading', progress:45, title:'下载中', engine:'yt-dlp', url:'https://bilibili.com/video/a', retryCount:1, maxRetries:5 },
  { id:'t2', status:'queued', title:'探测中', engine:'yt-dlp', _probing:true },
  { id:'t3', status:'held', title:'限流中', engine:'yt-dlp', heldRemainMs:90000 },
  { id:'t4', status:'error', title:'失败任务', engine:'yt-dlp', error:'403 Forbidden' },
  { id:'t5', status:'done', title:'完成任务', engine:'yt-dlp', filePath:'D:\\mock\\done.mp4' }
];
function installMock(seed) {
  window.__subs = JSON.parse(JSON.stringify(seed.subs)); window.__lib = JSON.parse(JSON.stringify(seed.lib)); window.__snap = JSON.parse(JSON.stringify(seed.snap));
  window.__seedSubs = JSON.parse(JSON.stringify(seed.subs));   // 原始种子副本：subsAdd 污染 __subs 后可复原（chips 计数测试用）
  window.__calls=[]; window.__events={}; window.__addFail=false; window.__xhs={isOpen:false,hasCaptured:true}; window.__xhsFail=false; window.__batchActive=0; window.__batchMax=0;
  const arr=()=>Promise.resolve([]), obj=()=>Promise.resolve({});
  window.keepsake={
    snapshot:()=>Promise.resolve(window.__snap), tasks:arr, queue:arr, done:arr, subsList:()=>Promise.resolve(window.__subs), subs:arr,
    subsCheck:id=>{window.__calls.push(['subsCheck',id]);return Promise.resolve([]);},
    subsResume:id=>{const s=window.__subs.find(x=>x.id===id);if(s){s.userPaused=false;s.paused=false;}window.__calls.push(['subsResume',id]);return Promise.resolve({ok:true});},
    subsAdd:u=>{window.__calls.push(['subsAdd',u]);if(window.__addFail)return Promise.resolve({ok:false,reason:'403 Forbidden'});const s={id:'added',name:'新订阅',kind:'rss',knownCount:0};window.__subs.push(s);return Promise.resolve({ok:true,sub:s});},
    subsUpdate:(id,p)=>{const s=window.__subs.find(x=>x.id===id);if(s)Object.assign(s,p);return Promise.resolve({ok:true});},
    libraryScan:()=>Promise.resolve(window.__lib), libraryList:arr,
    retry:id=>{window.__calls.push(['retry',id]);window.__batchActive++;window.__batchMax=Math.max(window.__batchMax,window.__batchActive);return new Promise(r=>setTimeout(()=>{window.__batchActive--;r({ok:id!=='t2'});},25));},
    cancel:id=>{window.__calls.push(['cancel',id]);window.__batchActive++;window.__batchMax=Math.max(window.__batchMax,window.__batchActive);return new Promise(r=>setTimeout(()=>{window.__batchActive--;r({ok:true});},25));},
    identify:u=>Promise.resolve({engine:'yt-dlp',title:'mock',mode:'meta'}), confirmCard:u=>Promise.resolve({mode:'meta',title:'mock'}),
    addTasks:(urls,opts)=>{window.__calls.push(['addTasks',urls,opts]);return Promise.resolve({added:urls,duplicates:[],invalid:[]});},
    openFileLocal:p=>{window.__calls.push(['openFileLocal',p]);return Promise.resolve({ok:true});},
    openFolder:p=>{window.__calls.push(['openFolder',p]);return Promise.resolve({ok:true});},
    openLibSource:p=>{window.__calls.push(['openLibSource',p]);return Promise.resolve({ok:true});},
    articleOpen:p=>{window.__calls.push(['articleOpen',p]);return Promise.resolve({ok:true});},
    xhsState:()=>window.__xhsFail?Promise.reject(new Error('mock unavailable')):Promise.resolve(window.__xhs),
    openXhs:()=>{window.__calls.push(['openXhs']);return Promise.resolve({ok:true});},
    asrModels:()=>Promise.resolve({models:[{id:'default-model',label:'默认模型',downloaded:true}],activeModel:'default-model'}),
    asrTranscribe:p=>{window.__calls.push(['asrTranscribe',p]);return Promise.resolve({ok:true});},
    settingsGet:()=>Promise.resolve({ui:{theme:'light',accent:'brand',layout:'grid'},autoCbz:false,autoSubtitle:false,outDir:'D:\\mock\\downloads'}),
    settingsSetUi:p=>Promise.resolve({ui:{theme:p.theme,accent:p.accent,layout:'grid'}}),
    wereadState:obj,cookieInfo:obj,pixivState:obj,asr:obj,engines:arr,strategySnapshot:()=>Promise.resolve({defaults:[],learned:{}}),strategyVersion:()=>Promise.resolve('test'),
    loginState:obj,textSearch:arr,reindex:obj,summarize:obj,transcribe:obj,checkUpdate:arr,doUpdate:obj,refreshRules:obj,asrDeleteModel:obj,asrSetModel:obj,asrDownload:obj,asrCancelDownload:obj,asrSetMirror:obj,settingsSetCbz:obj,settingsSetAutoSubtitle:obj,
    on:()=>{},once:()=>{},removeListener:()=>{},openLogin:()=>{},openChannelsWin:()=>{},onAsrDownloadProgress:()=>{},onEngineProgress:()=>{},onToast:()=>{},onClipboardUrl:()=>{},onSubs:()=>{},onLibJob:()=>{},onLibraryRefresh:()=>{},onQueue:()=>{},onInterrupted:()=>{},onTask:()=>{},onDone:()=>{},onRule:()=>{},onLog:()=>{},onEngine:()=>{},onXhsEvent:()=>{}
  };
  window.keepsake=new Proxy(window.keepsake,{get(t,k){return k in t?t[k]:()=>Promise.resolve({});}});
  for(const [api,key] of [['onAsrProgress','progress'],['onAsrPhase','phase'],['onAsrDone','done'],['onAsrError','error'],['onXhsEvent','xhs'],['onQueue','queue']]) window.keepsake[api]=fn=>{window.__events[key]=fn;};
  document.addEventListener('DOMContentLoaded',()=>{document.getElementById('onboardMask')?.remove();try{localStorage.setItem('keepsake-onboarded','1');}catch(e){}});
}
let pass=0,fail=0; const failures=[];
async function check(name,fn){try{await fn();console.log('PASS',name);pass++;}catch(e){console.log('FAIL',name,'::',e.message);fail++;failures.push({name,error:e.message});}}
function assert(v,msg){if(!v)throw new Error(msg||'assertion failed');}
function eq(a,b,msg){assert(JSON.stringify(a)===JSON.stringify(b),`${msg||''} expected=${JSON.stringify(b)} actual=${JSON.stringify(a)}`);}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  fs.mkdirSync(SHOTS,{recursive:true});
  const browser=await chromium.launch({headless:true,executablePath:process.env.PW_CHROME_PATH||undefined});
  const ctx=await browser.newContext({viewport:{width:1440,height:900}});await ctx.addInitScript(installMock,{subs,lib,snap});
  let page=await ctx.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.stack||e.message));page.on('dialog',d=>d.dismiss());
  await page.goto(URL,{waitUntil:'domcontentloaded'});await page.waitForTimeout(800);
  await check('独立启动无运行时异常',async()=>eq(errors,[],'pageerror'));
  await check('侧栏五工作区顺序与小红书脚部入口',async()=>{const order=await page.evaluate(()=>[...document.querySelectorAll('.side-item[data-view]')].map(n=>n.dataset.view));eq(order,['guard','subs','tasks','library','system']);const hasBtn=await page.evaluate(()=>!!document.getElementById('xhsWinBtn'));assert(hasBtn,'xhsWinBtn missing');});
  await check('小红书按钮一次IPC且不切页',async()=>{await page.evaluate(()=>switchPage('settings'));await page.evaluate(()=>document.getElementById('xhsWinBtn').click());await page.waitForTimeout(80);const r=await page.evaluate(()=>({calls:window.__calls.filter(x=>x[0]==='openXhs').length,page:document.querySelector('.page.on').id}));eq(r,{calls:1,page:'page-settings'});});
  await page.evaluate(()=>libViewGo('subs'));await page.waitForTimeout(100);
  await check('订阅四chips计数与六样本过滤',async()=>{const r=await page.evaluate(()=>{window.__subs=JSON.parse(JSON.stringify(window.__seedSubs));subsItems=JSON.parse(JSON.stringify(window.__seedSubs));const counts=[...document.querySelectorAll('#rvSubFilters .rv-chip__n')].map(x=>+x.textContent);const out={counts,filtered:{}};for(const k of ['all','ok','attention','paused']){rvSubFilterGo(k);out.filtered[k]=document.querySelectorAll('#libList .ks-row:not(.lib-other-row)').length;}rvSubFilterGo('all');return out;});eq(r.counts,[6,2,3,1]);eq(r.filtered,{all:6,ok:2,attention:3,paused:1});});
  await check('订阅搜索与状态chip正交',async()=>{const r=await page.evaluate(()=>{window.__subs=JSON.parse(JSON.stringify(window.__seedSubs));subsItems=JSON.parse(JSON.stringify(window.__seedSubs));rvSubFilterGo('ok');libKw='正常';renderSubsGallery();const n=document.querySelectorAll('#libList .ks-row:not(.lib-other-row)').length;libKw='';rvSubFilterGo('all');return n;});eq(r,1);});
  await check('订阅页内添加失败保留双输入且IPC一次',async()=>{await page.evaluate(()=>{window.__addFail=true;window.__calls=[];rvSubUrl.value='https://space.bilibili.com/123';tbUrl.value='https://space.bilibili.com/456';rvSubAddBtn.click();});await page.waitForTimeout(150);const r=await page.evaluate(()=>({page:rvSubUrl.value,top:tbUrl.value,invalid:rvSubUrl.getAttribute('aria-invalid'),error:rvSubError.hidden,calls:window.__calls.filter(x=>x[0]==='subsAdd').length,busy:[rvSubAddBtn,document.getElementById('btnTbAdd'),document.getElementById('btnAdd')].filter(x=>x&&x.disabled).length}));assert(r.page.endsWith('/123')&&r.top.endsWith('/456')&&r.invalid==='true'&&!r.error&&r.calls===1&&r.busy===0,JSON.stringify(r));});
  await check('订阅立即同步只触发一次',async()=>{await page.evaluate(()=>{window.__addFail=false;window.__calls=[];rvSubFilterGo('all');const b=[...document.querySelectorAll('#libList .ks-row .ks-btn.pri')].find(b=>b.textContent==='同步');if(!b)throw new Error('无同步主按钮');b.click();});await page.waitForTimeout(120);const r=await page.evaluate(()=>window.__calls.filter(x=>x[0]==='subsCheck'));eq(r.length,1);});
  await check('订阅空态含原因与下一步',async()=>{const r=await page.evaluate(()=>{const old=subsItems;subsItems=[];renderSubsGallery();const text=libList.textContent;const action=!!libList.querySelector('.rv-state button');subsItems=old;renderSubsGallery();return {text,action};});assert(r.text.includes('先连接一个来源')&&r.action,JSON.stringify(r));});
  await page.evaluate(()=>switchPage('tasks'));await page.waitForTimeout(150);
  await check('任务 queue-row 单列表且无暂停队列假按钮',async()=>{const r=await page.evaluate(()=>({rows:document.querySelectorAll('#rvQueueRows [data-task-id]').length,noTable:!document.querySelector('.rv-tbl--queue'),pause:[...document.querySelectorAll('#page-tasks button')].some(b=>b.textContent.includes('暂停队列'))}));eq(r,{rows:5,noTable:true,pause:false});});
  await check('任务页无旧卡墙重复区块',async()=>{const r=await page.evaluate(()=>({legacy:document.querySelectorAll('#page-tasks #queue,#page-tasks #doneList').length,oldHeads:[...document.querySelectorAll('#page-tasks .sec-t')].filter(x=>/任务队列|已完成 \/ 失败/.test(x.textContent)).length}));eq(r,{legacy:0,oldHeads:0});});
  await check('任务全选仅当前筛选且切筛选清理',async()=>{const r=await page.evaluate(()=>{p2TaskView('active',document.querySelector('#p2TaskBar [data-v="active"]'));toggleAllTasks(true);const active=[...selectedTaskIds].sort();p2TaskView('done',document.querySelector('#p2TaskBar [data-v="done"]'));return{active,after:[...selectedTaskIds],rows:document.querySelectorAll('#rvQueueRows [data-task-id]').length};});eq(r.active,['t1','t2','t3']);eq(r.after,[]);eq(r.rows,2);});
  await check('任务批量串行防连点且ok:false计失败',async()=>{await page.evaluate(()=>{p2TaskView('all',document.querySelector('#p2TaskBar [data-v="all"]'));selectedTaskIds.add('t1');selectedTaskIds.add('t2');syncTaskSelection();window.__calls=[];window.__batchMax=0;rvBulkRetry.click();rvBulkRetry.click();});await page.waitForTimeout(200);const r=await page.evaluate(()=>({ids:window.__calls.filter(x=>x[0]==='retry').map(x=>x[1]),max:window.__batchMax,toast:document.getElementById('toast').textContent}));eq(r.ids,['t1','t2']);eq(r.max,1);assert(r.toast.includes('成功 1')&&r.toast.includes('失败 1'),r.toast);});
  await check('任务批量取消串行',async()=>{await page.evaluate(()=>{selectedTaskIds.add('t1');selectedTaskIds.add('t3');syncTaskSelection();window.__calls=[];window.__batchMax=0;rvBulkCancel.click();rvBulkCancel.click();});await page.waitForTimeout(200);const r=await page.evaluate(()=>({ids:window.__calls.filter(x=>x[0]==='cancel').map(x=>x[1]),max:window.__batchMax}));eq(r,{ids:['t1','t3'],max:1});});
  await check('任务空态有粘贴与订阅动作',async()=>{const r=await page.evaluate(()=>{const old=items;items=[];render();const t=rvQueueRows.textContent;const actions=rvQueueRows.querySelectorAll('button').length;items=old;render();return{t,actions};});assert(r.t.includes('队列空空如也')&&r.actions===2,JSON.stringify(r));});
  await check('任务密集表：撤每行时间线子行（2026-12-06 原型化）',async()=>{const r=await page.evaluate(()=>({rows:document.querySelectorAll('#rvQueueRows [data-task-id]').length,tls:document.querySelectorAll('#rvQueueRows .tl').length}));assert(r.rows>=5&&r.tls===0,JSON.stringify(r));});
  await check('任务held说明并入meta且有立即重试按钮',async()=>{await page.evaluate(()=>{window.__calls=[];const row=document.querySelector('#rvQueueRows [data-task-id="t3"]');if(!row.querySelector('.row-meta').textContent.includes('站点限流冷却'))throw new Error('meta 无冷却说明');const rb=[...row.querySelectorAll('.row-actions button')].find(b=>b.textContent==='重试');if(!rb)throw new Error('held 行无重试按钮');rb.click();});await page.waitForTimeout(80);const r=await page.evaluate(()=>window.__calls.filter(x=>x[0]==='retry').map(x=>x[1]));eq(r,['t3']);});
  await check('任务探测态显示读取提示（无时间线）',async()=>{const r=await page.evaluate(()=>{const old=items;items=items.map(t=>t.id==='t2'?{...t,status:'downloading'}:t);render();const row=document.querySelector('#rvQueueRows [data-task-id="t2"]');const out={note:row.querySelector('.row-meta').textContent,tls:document.querySelectorAll('#rvQueueRows .tl').length};items=old;render();return out;});assert(r.note.includes('正在读取视频信息')&&r.tls===0,JSON.stringify(r));});
  await check('任务错误码文案与未知错误回落均可达',async()=>{const r=await page.evaluate(()=>{const old=items;items=[{id:'known',status:'error',title:'已知错误',engine:'yt-dlp',error:'NET',errCode:'NET'},{id:'unknown',status:'error',title:'未知错误',engine:'yt-dlp',error:'mock strange failure',errCode:'NO_SUCH_CODE'}];render();const known=document.querySelector('#rvQueueRows [data-task-id="known"]').querySelector('.row-meta').textContent;const unknown=document.querySelector('#rvQueueRows [data-task-id="unknown"]').querySelector('.row-meta').textContent;items=old;render();return{known,unknown,fallback:translateError('mock strange failure')};});assert(r.known.includes('网络连不上')&&r.unknown.includes(r.fallback),JSON.stringify(r));});
  await check('任务文件/CBZ/分组文件夹动作IPC正确',async()=>{const r=await page.evaluate(()=>{const old=items,oldGrouped=_taskGrouped;window.__calls=[];items=items.map(t=>t.id==='t5'?{...t,cbz:'D:\\mock\\done.cbz'}:t);render();document.querySelector('#rvQueueRows [data-task-id="t5"] button[aria-label="打开文件位置"]').click();document.querySelector('#rvQueueRows [data-task-id="t5"] button[aria-label="打开漫画册文件夹"]').click();_taskGrouped=true;_openGroups.add('rv|粘贴的任务');render();document.querySelector('#rvQueueRows > .ks-row .row-actions button').click();const calls=window.__calls.filter(x=>x[0]==='openFolder').map(x=>x[1]);items=old;_taskGrouped=oldGrouped;render();return calls;});assert(r.includes('D:\\mock\\done.mp4')&&r.includes('D:\\mock\\done.cbz')&&r.includes('D:\\mock'),JSON.stringify(r));});
  await page.evaluate(()=>libViewGo('manual'));await page.waitForTimeout(150);
  // 2026-12-07 新契约：按人分组默认折叠——量卡片前先展开全部分组（组头已换 preview lib-group-head）
  const unfoldAll=()=>page.evaluate(()=>[...new Set((libData&&libData.groups||[]).map(g=>g.uploader||'—'))].forEach(u=>{if(!libUnfold.has(u))toggleLibFold(u);}));
  await check('档案库默认全量且老文件不误标手动',async()=>{await unfoldAll();const r=await page.evaluate(()=>({cards:document.querySelectorAll('#libList .ks-row.file-row').length,title:libTitle.textContent,count:rvLibResult.textContent}));eq(r.cards,6);eq(r.title,'档案库');assert(r.count.startsWith('6 / 6'),r.count);});
  await check('档案1440行列表布满容器宽度',async()=>{const r=await page.evaluate(()=>{const list=document.querySelector('#libList .lib-group .lib-files');const row=list.querySelector('.ks-row.file-row');return{listW:list.getBoundingClientRect().width,rowW:row.getBoundingClientRect().width,rows:list.querySelectorAll('.ks-row.file-row').length};});assert(r.rows>0&&Math.abs(r.listW-r.rowW)<2&&r.listW>1000,JSON.stringify(r));});
  await check('档案仅手动chip过滤正确',async()=>{const r=await page.evaluate(()=>{toggleManualOnly();const names=[...document.querySelectorAll('#libList .ks-row.file-row .row-title')].map(x=>x.textContent);toggleManualOnly();return names;});eq(r,['manual']);});
  await check('档案长标题省略且title保留全文',async()=>{const r=await page.evaluate(()=>{const t=[...document.querySelectorAll('#libList .ks-row.file-row .row-title')].find(x=>x.textContent.includes('超长标题'));return{txt:t.textContent.length,title:t.title.length,ellipsis:getComputedStyle(t).textOverflow};});assert(r.txt>50&&r.title>100&&r.ellipsis==='ellipsis',JSON.stringify(r));});
  await check('点行仅开430px抽屉且Esc关闭归还焦点',async()=>{const r=await page.evaluate(()=>{window.__calls=[];const card=document.querySelector('#libList .ks-row.file-row');card.focus();card.click();return{open:libDrawer.classList.contains('open'),width:libDrawer.getBoundingClientRect().width,calls:window.__calls.length};});assert(r.open&&Math.abs(r.width-430)<1&&r.calls===0,JSON.stringify(r));await page.keyboard.press('Escape');const closed=await page.evaluate(()=>({open:libDrawer.classList.contains('open'),focus:document.activeElement.classList.contains('file-row')}));eq(closed,{open:false,focus:true});});
  await check('抽屉打开文件IPC正确且遮罩关闭',async()=>{await page.evaluate(()=>{window.__calls=[];document.querySelector('#libList .ks-row.file-row').click();document.querySelector('#libDrawerBody .rv-drawer__actions .rv-btn--primary').click();});await page.waitForTimeout(60);const r=await page.evaluate(()=>window.__calls.filter(x=>x[0]==='openFileLocal'));eq(r.length,1);assert(r[0][1].endsWith('.mp4'));await page.evaluate(()=>libDrawerScrim.click());assert(!await page.evaluate(()=>libDrawer.classList.contains('open')));});
  await check('档案400条截断提示',async()=>{const r=await page.evaluate(()=>{const old=libData;libData={groups:[{key:'many',uploader:'mock',site:'bilibili',files:Array.from({length:405},(_,i)=>({name:i+'.mp4',kind:'video',path:'D:/mock/'+i+'.mp4',mtime:i}))}]};renderLibrary();toggleLibFold('mock');const n=document.querySelectorAll('#libList .ks-row.file-row').length;const note=document.querySelector('#libList .lib-more')?.textContent||'';libData=old;renderLibrary();return{n,note};});eq(r.n,400);assert(r.note.includes('另有 5 条'),r.note);});
  await page.evaluate(()=>libViewGo('only'));await page.waitForTimeout(100);
  await check('仅文件名 file-row 且仅非video/image/article',async()=>{const r=await page.evaluate(()=>({rows:document.querySelectorAll('#libList .ks-row.file-row').length,names:[...document.querySelectorAll('#libList .ks-row.file-row .row-title')].map(x=>x.textContent),media:document.querySelectorAll('#libList .rv-media').length,count:document.getElementById('l-fileOnly').textContent}));eq(r.rows,2);eq(r.names,['legacy','notes']);eq(r.media,0);eq(r.count,'2');});
  await check('仅文件名打开/目录/行点击详情三动作IPC正确',async()=>{await page.evaluate(()=>{window.__calls=[];const bs=[...document.querySelectorAll('#libList .ks-row.file-row .row-actions .ks-btn')];bs[0].click();bs[1].click();});await page.waitForTimeout(80);const r=await page.evaluate(()=>window.__calls.map(x=>x[0]));assert(r.includes('openFileLocal')&&r.includes('openFolder')&&!await page.evaluate(()=>libDrawer.classList.contains('open')),JSON.stringify(r));await page.evaluate(()=>{document.querySelector('#libList .ks-row.file-row').click();});await page.waitForTimeout(80);assert(await page.evaluate(()=>libDrawer.classList.contains('open')),'行点击未开抽屉');await page.evaluate(()=>closeLibDrawer());});
  await page.evaluate(()=>switchPage('trans'));await page.waitForTimeout(100);
  await check('转写六列且后台done/progress即时更新',async()=>{const r=await page.evaluate(()=>{window.__events.done({filePath:'D:\\mock\\plain.mp4'});window.__events.progress({filePath:'D:\\mock\\running.wav',pct:37,model:'event-model'});return{cols:document.querySelectorAll('#transList thead th').length,rows:document.querySelectorAll('#transList tbody tr').length,has37:transList.textContent.includes('37%'),done:transList.textContent.includes('完成')};});eq(r.cols,6);assert(r.rows===3&&r.has37&&r.done,JSON.stringify(r));});
  await check('转写路径规范化去重',async()=>{const r=await page.evaluate(()=>{const old=libData;const oldAsr={...asrStates};Object.keys(asrStates).forEach(k=>delete asrStates[k]);libData={groups:[{key:'g',uploader:'a',site:'b',files:[{name:'same.mp4',kind:'video',path:'D:\\Mock\\same.mp4',hasText:true,mtime:1}]}]};asrStates['d:/mock/SAME.mp4']={state:'running',pct:20};renderTrans();const n=document.querySelectorAll('#transList tbody tr').length;libData=old;Object.keys(asrStates).forEach(k=>delete asrStates[k]);Object.assign(asrStates,oldAsr);renderTrans();return n;});eq(r,1);});
  await check('转写显式0时长显示00:00',async()=>{const r=await page.evaluate(()=>{libData={groups:[{key:'z',uploader:'a',site:'b',files:[{name:'zero.mp4',kind:'video',path:'D:/mock/zero.mp4',hasText:true,dur:0,mtime:1}]}]};renderTrans();const text=transList.textContent;libData=window.__lib;renderTrans();return text.includes('00:00');});assert(r,'0 duration rendered as unknown');});
  await check('转写模型只显示任务真实记录',async()=>{const r=await page.evaluate(()=>{libData={groups:[{key:'z',uploader:'a',site:'b',files:[{name:'nomodel.mp4',kind:'video',path:'D:/mock/nomodel.mp4',hasText:true,mtime:1}]}]};renderTrans();const model=transList.querySelector('tbody td:nth-child(2)').textContent;libData=window.__lib;renderTrans();return model;});eq(r,'—');});
  await check('转写输出只显示真实扫描字段',async()=>{const r=await page.evaluate(()=>{const old=libData;const oldAsr={...asrStates};Object.keys(asrStates).forEach(k=>delete asrStates[k]);libData={groups:[{key:'z',uploader:'a',site:'b',files:[{name:'unknown-sidecars.mp4',kind:'video',path:'D:/mock/unknown-sidecars.mp4',hasText:true,mtime:1}]}]};renderTrans();const output=transList.querySelector('tbody td:nth-child(5)').textContent;libData=old;Object.assign(asrStates,oldAsr);renderTrans();return output;});eq(r,'文稿已生成');});
  await check('转写无假取消或插队按钮',async()=>{const r=await page.evaluate(()=>[...document.querySelectorAll('#transList button')].some(b=>/取消|插队|提前/.test(b.textContent)));eq(r,false);});
  await check('转写200条截断提示',async()=>{const r=await page.evaluate(()=>{const old=libData;Object.keys(asrStates).forEach(k=>delete asrStates[k]);libData={groups:[{key:'many',uploader:'a',site:'b',files:Array.from({length:205},(_,i)=>({name:i+'.mp4',kind:'video',path:'D:/mock/m/'+i+'.mp4',hasText:true,mtime:i}))}]};renderTrans();const n=document.querySelectorAll('#transList tbody tr').length;const note=document.querySelector('#transList .lib-more')?.textContent||'';libData=old;renderTrans();return{n,note};});eq(r.n,200);assert(r.note.includes('另有 5 条'),r.note);});
  await page.evaluate(()=>{switchPage('settings');switchSet('rvgroup:站点通行证','page-settings',false);});await page.waitForTimeout(250);
  const setIds=['set-appearance','set-downloads','set-subs','set-conc','set-notify','set-update','set-strategy','set-engines','set-proxy','set-cookies','set-native','set-weread','set-asr','set-ai','set-mcp','set-bridge','set-data'];
  await check('设置17旧id唯一且seg子页制单列平铺',async()=>{const r=await page.evaluate(ids=>{const found=ids.map(id=>document.querySelectorAll('#'+id).length);return{found,panels:document.querySelectorAll('#rvSetGrid > .rv-set').length,visible:document.querySelectorAll('#rvSetGrid [data-set-panel]:not([hidden])').length,display:getComputedStyle(rvSetGrid).display,noSearch:!document.getElementById('rvSetSearch')};},setIds);eq(r.found,Array(17).fill(1));eq(r.panels,4);eq(r.visible,1);eq(r.display,'flex');assert(r.noSearch,'搜索框应已撤除');});
  await check('switchSet后旧控件可见',async()=>{const r=await page.evaluate(ids=>ids.map(id=>{switchSet(id,'page-settings',false);const e=document.getElementById(id);const rect=e.getBoundingClientRect();return{id,open:!e.hidden,details:!!e.closest('details:not([open])'),width:rect.width,height:rect.height};}),setIds);for(const x of r)assert(x.open&&!x.details&&x.width>0&&x.height>0,JSON.stringify(x));});
  await check('设置seg子页切换与单卡直达定位',async()=>{const r=await page.evaluate(()=>['set-proxy','set-asr','set-notify'].map(id=>{switchSet(id,'page-settings',false);const e=document.getElementById(id);const panel=e.closest('[data-set-panel]');return{id,on:(document.querySelector('#rvSetNav .setNavItem.on')||{}).textContent||null,open:e.open,visible:panel&&!panel.hidden&&e.getBoundingClientRect().width>0};}));for(const x of r)assert(x.visible&&x.on,JSON.stringify(x));await page.evaluate(()=>switchSet('rvgroup:站点通行证','page-settings',false));});
  await check('设置seg默认亮第一段且主题强调色控件在位',async()=>{const r=await page.evaluate(()=>({on:(document.querySelector('#rvSetNav .setNavItem.on')||{}).textContent||null,tabs:[...document.querySelectorAll('#rvSetNav .setNavItem')].length,theme:!!document.getElementById('uiThemeSel'),accent:!!document.getElementById('uiAccentSel')}));eq(r.on,'站点通行证');eq(r.tabs,4);assert(r.theme&&r.accent,JSON.stringify(r));});
  await check('设置凭据控件不回显真实值', async () => {
    const r = await page.evaluate(() => {
      return [...document.querySelectorAll('#page-settings input')]
        .filter(i => /cookie|token|key|secret/i.test(i.id + ' ' + i.name + ' ' + i.type))
        .map(i => ({ id:i.id, type:i.type, value:i.value }));
    });
    assert(r.every(x => x.type === 'password' || x.value === ''), JSON.stringify(r));
  });
  await check('小红书hasCaptured不冒充登录',async()=>{await page.evaluate(()=>loadXhsState());const text=await page.evaluate(()=>xhsStateCard.textContent);assert(!/已登录/.test(text)&&/登录状态未知/.test(text)&&/已捕获内容/.test(text),text);});
  await check('小红书无登录字段与IPC失败均显示未知',async()=>{const r=await page.evaluate(async()=>{window.__xhs={isOpen:false};await loadXhsState();const a=xhsStateCard.textContent;window.__xhsFail=true;await loadXhsState();const b=xhsStateCard.textContent;window.__xhsFail=false;window.__xhs={isOpen:false,hasCaptured:true};return{a,b};});assert(/未知/.test(r.a)&&/未知/.test(r.b),JSON.stringify(r));});
  await check('无硬编码原型白底与全局table/button通配',async()=>{const html=fs.readFileSync(path.join(ROOT,'app/index.html'),'utf8');const rvCss=html.slice(html.indexOf('RV 七视图'),html.indexOf('RV 七视图')+24000);assert(!/(^|\n)\s*(table|button)\s*\{/.test(rvCss),'global table/button wildcard');const whites=[...rvCss.matchAll(/background(?:-color)?\s*:\s*(#fff(?:fff)?|white)\b/gi)].map(x=>x[0]);eq(whites,[]);});
  await check('全页无重复id',async()=>{const r=await page.evaluate(()=>{const ids=[...document.querySelectorAll('[id]')].map(x=>x.id);return ids.filter((x,i)=>ids.indexOf(x)!==i);});eq(r,[]);});
  await check('七视图无启用空壳按钮',async()=>{const r=await page.evaluate(()=>{const out=[];for(const id of ['page-tasks','page-lib','page-trans','page-settings']){for(const b of document.querySelectorAll('#'+id+' button')){if(b.disabled)continue;const h=b.getAttribute('onclick')||'';const delegated=b.closest('#rvSubFilters,#libKindSeg,#rvSetNav,.setNavInner')||b.id==='rvTaskGroupBtn';if(!h.trim()&&!delegated)out.push(id+':'+b.textContent.trim().slice(0,30));}}return out;});eq(r,[]);});
  // Fresh context for visual evidence: no test-mutated drawer, filters, toast or ASR state.
  await ctx.close();
  const vctx=await browser.newContext({viewport:{width:1440,height:900}});await vctx.addInitScript(installMock,{subs,lib,snap});
  page=await vctx.newPage();page.on('pageerror',e=>errors.push(e.stack||e.message));page.on('dialog',d=>d.dismiss());
  await page.goto(URL,{waitUntil:'domcontentloaded'});await page.waitForTimeout(800);
  // Independent visual matrix: light/dark × 1440/390; 320 overflow pass for all views.
  const views=[['subs',()=>libViewGo('subs')],['tasks',()=>switchPage('tasks')],['library',()=>libViewGo('manual')],['only',()=>libViewGo('only')],['trans',()=>switchPage('trans')],['settings',()=>switchPage('settings')]];
  for(const theme of ['light','dark'])for(const width of [1440,390]){
    await page.setViewportSize({width,height:900});
    for(const [name,go] of views){
      await page.evaluate(t=>{currentUi.theme=t;document.documentElement.dataset.theme=t;switchSet('rvgroup:站点通行证','page-settings',false);},theme);
      await page.evaluate(go);await page.waitForTimeout(120);
      const r=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,heads:document.querySelectorAll('.page.on .rv-vhead,.page.on .lib-head.rv-vhead').length,p2:getComputedStyle(p2Top).display}));
      await check(`${name} ${theme} ${width}px无横向溢出且单页头`,async()=>{assert(r.scroll<=r.client+1,JSON.stringify(r));assert(r.heads===0&&r.p2==='none',JSON.stringify(r));});
      await page.screenshot({path:path.join(SHOTS,`${name}-${width}-${theme}.png`)});
    }
  }
  for(const [name,go] of views){await page.setViewportSize({width:320,height:800});await page.evaluate(go);await page.waitForTimeout(80);const r=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));await check(`${name} 320px无body横向溢出`,async()=>assert(r.scroll<=r.client+1,JSON.stringify(r)));}
  await page.setViewportSize({width:390,height:844});
  await check('320/390 无溢出；转写表格滚动仅容器内',async()=>{const r=await page.evaluate(()=>{const out={};for(const [name,go] of [['tasks',()=>switchPage('tasks')],['only',()=>libViewGo('only')],['trans',()=>switchPage('trans')]]){go();const w=document.querySelector('.page.on .rv-tbl-wrap');out[name]={body:document.documentElement.scrollWidth<=document.documentElement.clientWidth+1,container:!w||w.scrollWidth>w.clientWidth};}return out;});for(const [k,v]of Object.entries(r))assert(v.body,k+JSON.stringify(v));assert(r.trans.container,'trans 表格应容器内滚动');});
  await check('最终运行无pageerror',async()=>eq(errors,[],'pageerror'));
  await browser.close();
  console.log(`\nQA DEEP RESULT: ${pass} PASS / ${fail} FAIL`);process.exitCode=fail?1:0;
})().catch(e=>{console.error('FATAL',e);process.exitCode=2;});
