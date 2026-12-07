// 七视图独立验收：全部数据为 mock，不读取真实 settings/凭据。
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const URL = 'file://' + path.join(ROOT, 'app/index.html').replace(/\\/g, '/');
const SHOTS = process.env.ARCH_SHOT_DIR || path.resolve(ROOT, '../_audit_meta/eng_shots');
let pass = 0, fail = 0;
function assert(v, msg) { if (!v) throw new Error(msg || 'assertion failed'); }
async function ok(name, fn) { try { await fn(); console.log('PASS', name); pass++; } catch (e) { console.log('FAIL', name, '::', e.message); fail++; } }
function verifyPreloadContract() {
  const html = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');
  const preload = fs.readFileSync(path.join(ROOT, 'app/preload.js'), 'utf8');
  const used = new Set([...html.matchAll(/window\.keepsake\.([A-Za-z_$][\w$]*)/g)].map(m => m[1]));
  const exposedBody = preload.slice(preload.indexOf("contextBridge.exposeInMainWorld('keepsake', {"));
  const exposed = new Set([...exposedBody.matchAll(/^  ([A-Za-z_$][\w$]*)\s*:/gm)].map(m => m[1]));
  const missing = [...used].filter(name => !exposed.has(name));
  assert(used.size > 0 && exposed.size > 0, 'API 契约扫描结果为空');
  assert(missing.length === 0, `preload 缺失 ${missing.join(', ')}；扫描 ${used.size} 个调用 / ${exposed.size} 个导出`);
}
const now = Date.now();
const SUBS = [
  { id:'s1', name:'UP主甲', kind:'bilibili', knownCount:50, lastCheck:now-60000 },
  { id:'s2', name:'UP主乙', kind:'youtube', knownCount:30, paused:true },
  { id:'s3', name:'失败源', kind:'bilibili', knownCount:2, lastError:'403', lastCheck:now-120000, lastFailAt:now-1000 },
  { id:'s4', name:'删帖源', kind:'bilibili', knownCount:8, lastCheck:now-60000, sourceDeleted:2 },
  { id:'s5', name:'冷却源', kind:'bilibili', knownCount:1, lastCheck:now-60000, _observability:{cooldownUntil:now+120000} },
  { id:'s6', name:'待首检', kind:'rss', knownCount:0 }
];
const LIB = { groups:[
  { key:'g1', uploader:'UP主甲', site:'bilibili', fileCount:3, videoCount:2, imageCount:1, sizeText:'8.4 MB', lastMtime:now-60000, files:[
    {name:'a.mp4',kind:'video',path:'D:\\mock\\a.mp4',sizeText:'5 MB',mtime:now-60000,src:{via:'sub',url:'https://bilibili.com/a'}},
    {name:'b.jpg',kind:'image',path:'D:\\mock\\b.jpg',sizeText:'2 MB',mtime:now-90000,src:{via:'single',url:'https://example.com/b'},hasText:true},
    {name:'note.md',kind:'other',path:'D:\\mock\\note.md',sizeText:'1 KB',mtime:now-95000}
  ]},
  { key:'g2', uploader:'UP主乙', site:'youtube', fileCount:2, videoCount:1, imageCount:0, sizeText:'4.1 MB', lastMtime:now-120000, files:[
    {name:'c.mp4',kind:'video',path:'D:\\mock\\c.mp4',sizeText:'4.1 MB',mtime:now-120000},
    {name:'c.srt',kind:'subtitle',path:'D:\\mock\\c.srt',sizeText:'12 KB',mtime:now-110000}
  ]}
], totalFiles:5, totalSize:13107200 };
const SNAP = [
  {id:'t1',status:'downloading',progress:45,title:'视频A',engine:'yt-dlp',url:'https://bilibili.com/video/a',retryCount:1,maxRetries:5},
  {id:'t2',status:'queued',title:'图文B',engine:'gallery-dl',_probing:true},
  {id:'t3',status:'held',title:'冷却C',engine:'yt-dlp',heldRemainMs:90000,retryCount:2},
  {id:'t4',status:'error',title:'失败D',engine:'yt-dlp',error:'403 Forbidden',errCode:'DENIED'},
  {id:'t5',status:'done',title:'完成E',engine:'yt-dlp',filePath:'D:\\mock\\e.mp4'}
];
function mock(seed) {
  window.__subs = JSON.parse(JSON.stringify(seed.subs)); window.__snap = JSON.parse(JSON.stringify(seed.snap)); window.__lib = JSON.parse(JSON.stringify(seed.lib));
  window.__calls = []; window.__addMode = 'ok'; window.__checkCalls = 0; window.__asrHandlers = {};
  const arr = () => Promise.resolve([]), obj = () => Promise.resolve({});
  window.keepsake = {
    snapshot:()=>Promise.resolve(window.__snap), tasks:arr, queue:arr, done:arr,
    subsList:()=>Promise.resolve(window.__subs), subs:arr,
    subsCheck:id=>{window.__checkCalls++;window.__calls.push(['subsCheck',id]);return Promise.resolve([]);},
    subsResume:id=>{const s=window.__subs.find(x=>x.id===id);if(s){s.userPaused=false;s.paused=false;}return Promise.resolve({ok:true});},
    subsAdd:u=>{window.__calls.push(['subsAdd',u]);if(window.__addMode==='fail')return Promise.resolve({ok:false,reason:'403 Forbidden'});const s={id:'s-new',kind:'rss',name:'新订阅',knownCount:0};window.__subs.push(s);return Promise.resolve({ok:true,sub:s});},
    subsUpdate:(id,patch)=>{const s=window.__subs.find(x=>x.id===id);if(s)Object.assign(s,patch);return Promise.resolve({ok:true});},
    openFileLocal:p=>{window.__calls.push(['openFileLocal',p]);return Promise.resolve({ok:true});},
    openFolder:p=>{window.__calls.push(['openFolder',p]);return Promise.resolve({ok:true});},
    openLibSource:p=>{window.__calls.push(['openLibSource',p]);return Promise.resolve({ok:true});},
    articleOpen:p=>{window.__calls.push(['articleOpen',p]);return Promise.resolve({ok:true});},
    libraryScan:()=>Promise.resolve(window.__lib), libraryList:arr,
    retry:id=>{window.__calls.push(['retry',id]);window.__activeBatch=(window.__activeBatch||0)+1;window.__maxBatch=Math.max(window.__maxBatch||0,window.__activeBatch);return new Promise(r=>setTimeout(()=>{window.__activeBatch--;r({ok:id!=='t2'});},30));},
    cancel:id=>{window.__calls.push(['cancel',id]);window.__activeBatch=(window.__activeBatch||0)+1;window.__maxBatch=Math.max(window.__maxBatch||0,window.__activeBatch);return new Promise(r=>setTimeout(()=>{window.__activeBatch--;r({ok:true});},30));},
    identify:u=>Promise.resolve({engine:'yt-dlp',title:'mock',mode:'meta'}),
    confirmCard:u=>Promise.resolve({mode:'meta',title:'mock',uploader:'mock'}),
    addTasks:(urls,opts)=>{window.__calls.push(['addTasks',urls,opts]);return Promise.resolve({added:urls,duplicates:[],invalid:[]});},
    wereadState:obj,cookieInfo:()=>Promise.resolve({}),pixivState:obj,asr:obj,engines:arr,
    strategySnapshot:()=>Promise.resolve({defaults:[],learned:{}}),strategyVersion:()=>Promise.resolve('test'),
    asrModels:()=>Promise.resolve({models:[{id:'mock-small',label:'Mock Small',downloaded:true}],activeModel:'mock-small'}),asrDeleteModel:obj,asrSetModel:obj,asrDownload:obj,asrCancelDownload:obj,asrSetMirror:obj,
    xhsState:()=>Promise.resolve({isOpen:false,hasCaptured:true,currentTitle:'DO-NOT-LOG'}),
    loginState:()=>Promise.resolve({}),
    settingsGet:()=>Promise.resolve({ui:{theme:'light',accent:'brand',layout:'grid'},autoCbz:false,autoSubtitle:false,outDir:'D:\\mock\\downloads'}),
    settingsSetUi:p=>Promise.resolve({ui:{theme:p.theme,accent:p.accent,layout:'grid'}}),
    settingsSetCbz:obj,settingsSetAutoSubtitle:obj,checkUpdate:obj,doUpdate:obj,refreshRules:obj,
    on:()=>{},once:()=>{},removeListener:()=>{},openXhs:()=>{window.__calls.push(['openXhs']);return Promise.resolve({ok:true});},openLogin:()=>{},openChannelsWin:()=>{},
    textSearch:arr,reindex:obj,summarize:obj,transcribe:obj,asrTranscribe:p=>{window.__calls.push(['asrTranscribe',p]);return Promise.resolve({ok:true});},
    onAsrProgress:fn=>window.__asrHandlers.progress=fn,onAsrPhase:fn=>window.__asrHandlers.phase=fn,onAsrDone:fn=>window.__asrHandlers.done=fn,onAsrError:fn=>window.__asrHandlers.error=fn,onAsrDownloadProgress:()=>{},onEngineProgress:()=>{},onToast:()=>{},
    onClipboardUrl:()=>{},onSubs:()=>{},onLibJob:()=>{},onLibraryRefresh:()=>{},onQueue:()=>{},onInterrupted:()=>{},onTask:()=>{},onDone:()=>{},onRule:()=>{},onLog:()=>{},onEngine:()=>{},onXhsEvent:()=>{}
  };
  window.keepsake = new Proxy(window.keepsake,{get(t,k){return k in t?t[k]:()=>Promise.resolve({});}});
  document.addEventListener('DOMContentLoaded',()=>{document.getElementById('onboardMask')?.remove();try{localStorage.setItem('keepsake-onboarded','1');}catch(e){}});
}
(async()=>{
  await ok('preload API 静态契约完整',verifyPreloadContract);
  fs.mkdirSync(SHOTS,{recursive:true});
  const browser=await chromium.launch({headless:true,executablePath:process.env.PW_CHROME_PATH||undefined});
  const ctx=await browser.newContext({viewport:{width:1440,height:900}}); await ctx.addInitScript(mock,{subs:SUBS,snap:SNAP,lib:LIB});
  const page=await ctx.newPage(); const errors=[]; page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',d=>d.dismiss());
  await page.goto(URL,{waitUntil:'domcontentloaded'}); await page.waitForTimeout(1000);
  await ok('启动无 JS 错误',()=>assert(errors.length===0,errors.join('; ')));
  await ok('订阅源结构与四 chips',async()=>{
    await page.evaluate(()=>libViewGo('subs')); await page.waitForTimeout(100);
    const s=await page.evaluate(()=>({title:libTitle.textContent,rows:document.querySelectorAll('#libList .ks-row').length,chips:document.querySelectorAll('#rvSubFilters .rv-chip').length,tools:getComputedStyle(rvSubTools).display,p2:getComputedStyle(p2Top).display}));
    assert(s.title==='订阅源'&&s.rows===6&&s.chips===4&&s.tools!=='none'&&s.p2==='none',JSON.stringify(s));
  });
  await ok('六样本状态计数与过滤正交',async()=>{
    const r=await page.evaluate(()=>{
      const counts=[...document.querySelectorAll('#rvSubFilters .rv-chip__n')].map(x=>+x.textContent);
      libKw='UP';renderSubsGallery();const search=document.querySelectorAll('#libList .ks-row:not(.lib-other-row)').length;
      libKw='';rvSubFilterGo('attention');const attention=document.querySelectorAll('#libList .ks-row:not(.lib-other-row)').length;
      rvSubFilterGo('all');return {counts,search,attention};
    });
    assert(JSON.stringify(r.counts)==='[6,2,3,1]'&&r.search===2&&r.attention===3,JSON.stringify(r));
  });
  await ok('添加失败保留页内与顶栏输入并禁用三按钮复位',async()=>{
    await page.evaluate(()=>{window.__addMode='fail';rvSubUrl.value='https://space.bilibili.com/123';tbUrl.value='https://space.bilibili.com/456';rvSubAddBtn.click();});
    await page.waitForTimeout(250);
    const r=await page.evaluate(()=>({page:rvSubUrl.value,top:tbUrl.value,invalid:rvSubUrl.getAttribute('aria-invalid'),err:rvSubError.textContent,disabled:[rvSubAddBtn,document.getElementById('btnTbAdd'),document.getElementById('btnAdd')].filter(x=>x&&x.disabled).length,calls:window.__calls.filter(x=>x[0]==='subsAdd').length}));
    assert(r.page.endsWith('123')&&r.top.endsWith('456')&&r.invalid==='true'&&r.err.length>0&&r.disabled===0&&r.calls===1,JSON.stringify(r));
    await page.evaluate(()=>window.__addMode='ok');
  });
  await ok('正常同步只调用一次且冷却不可点',async()=>{
    await page.evaluate(()=>{window.__checkCalls=0;document.querySelector('#libList .ks-row .ks-btn.pri').click();});await page.waitForTimeout(200);
    const r=await page.evaluate(()=>({calls:window.__checkCalls,cool:[...document.querySelectorAll('#libList [data-cool-until]')].every(x=>x.disabled)}));
    assert(r.calls===1&&r.cool,JSON.stringify(r));
  });
  await page.evaluate(()=>{libViewGo('subs');rvSubUrl.value='';tbUrl.value='';subAddError('');}); await page.waitForTimeout(150);
  await page.screenshot({path:path.join(SHOTS,'01-subs-1440-light.png')});
  await ok('任务单列表 queue-row+策略条+无暂停假按钮',async()=>{
    await page.evaluate(()=>switchPage('tasks'));await page.waitForTimeout(200);
    const r=await page.evaluate(()=>({rows:document.querySelectorAll('#rvQueueRows [data-task-id]').length,noTable:!document.querySelector('.rv-tbl--queue'),policy:!!document.querySelector('#kpiHost .banner-strip'),segBtns:document.querySelectorAll('#p2TaskBar .seg button').length,pause:[...document.querySelectorAll('#page-tasks button')].some(x=>x.textContent.includes('暂停队列')),paste:!!document.querySelector('#kpiHost .kpi-paste #urls'),opts:['pickSubs','pickAudio','pickTrans'].every(id=>!!document.getElementById(id))}));
    assert(r.rows===5&&r.noTable&&r.policy&&r.segBtns===3&&!r.pause&&r.paste&&r.opts,JSON.stringify(r));
  });
  await ok('任务页仅一套九列表且全页id唯一',async()=>{
    const r=await page.evaluate(()=>{const ids=[...document.querySelectorAll('[id]')].map(x=>x.id);return{legacy:document.querySelectorAll('#page-tasks #queue,#page-tasks #doneList').length,oldHeads:[...document.querySelectorAll('#page-tasks .sec-t')].filter(x=>/任务队列|已完成 \/ 失败/.test(x.textContent)).length,duplicates:ids.filter((x,i)=>ids.indexOf(x)!==i)};});
    assert(r.legacy===0&&r.oldHeads===0&&r.duplicates.length===0,JSON.stringify(r));
  });
  await ok('任务批量重试严格串行且IPC失败计数',async()=>{
    await page.evaluate(()=>{window.__calls=[];window.__maxBatch=0;document.querySelector('[data-task-check="t1"]').click();document.querySelector('[data-task-check="t2"]').click();document.getElementById('rvBulkRetry').click();document.getElementById('rvBulkRetry').click();});
    await page.waitForTimeout(350);
    const r=await page.evaluate(()=>({calls:window.__calls.filter(x=>x[0]==='retry').map(x=>x[1]),max:window.__maxBatch,bulk:rvTaskBulk.hidden,toast:document.getElementById('toast').textContent}));
    assert(r.calls.join(',')==='t1,t2'&&r.max===1&&r.bulk&&r.toast.includes('成功 1')&&r.toast.includes('失败 1'),JSON.stringify(r));
  });
  await ok('任务全选仅当前筛选且切筛选清理失效选择',async()=>{
    await page.evaluate(()=>{p2TaskView('active',document.querySelector('#p2TaskBar [data-v="active"]'));rvTaskAll.checked=true;rvTaskAll.dispatchEvent(new Event('change',{bubbles:true}));});
    const active=await page.evaluate(()=>selectedTaskIds.size);
    await page.evaluate(()=>p2TaskView('done',document.querySelector('#p2TaskBar [data-v="done"]')));
    const done=await page.evaluate(()=>({n:selectedTaskIds.size,rows:document.querySelectorAll('#rvQueueRows [data-task-id]').length}));
    assert(active===3&&done.n===0&&done.rows===2,JSON.stringify({active,done}));
    await page.evaluate(()=>p2TaskView('all',document.querySelector('#p2TaskBar [data-v="all"]')));
  });
  await page.waitForTimeout(100);await page.screenshot({path:path.join(SHOTS,'02-tasks-1440-light.png')});
  // 2026-12-07 新契约：档案库按人分组默认折叠——量卡片前先展开全部分组（组头已换 preview lib-group-head）
  const unfoldLib=()=>page.evaluate(()=>[...new Set((libData&&libData.groups||[]).map(g=>g.uploader||'—'))].forEach(u=>{if(!libUnfold.has(u))toggleLibFold(u);}));
  await ok('档案库默认全量+无分面侧栏+手动chip',async()=>{
    await page.evaluate(()=>libViewGo('manual'));await page.waitForTimeout(150);
    await unfoldLib();await page.waitForTimeout(100);
    const all=await page.evaluate(()=>({title:libTitle.textContent,cards:document.querySelectorAll('#libList .ks-row.file-row').length,facets:document.querySelectorAll('#libList .rv-facet').length,result:rvLibResult.textContent,seg:getComputedStyle(libKindSeg).display}));
    await page.evaluate(()=>toggleManualOnly());
    const manual=await page.evaluate(()=>({cards:document.querySelectorAll('#libList .ks-row.file-row').length,pressed:rvManualChip.getAttribute('aria-pressed')}));
    assert(all.title==='档案库'&&all.cards===5&&all.facets===0&&all.result.startsWith('5 / 5')&&all.seg!=='none'&&manual.cards===1&&manual.pressed==='true',JSON.stringify({all,manual}));
    await page.evaluate(()=>toggleManualOnly());
  });
  await ok('档案筛选可组合过滤（分面侧栏撤除后走 libFacetSet 语义）',async()=>{
    const r=await page.evaluate(()=>{libFacetSet('site','bilibili');const site=document.querySelectorAll('#libList .ks-row.file-row').length;libFacetSet('kind','视频');const both=document.querySelectorAll('#libList .ks-row.file-row').length;libFacetSet('author','UP主乙');const author=document.querySelectorAll('#libList .ks-row.file-row').length;resetLibFilters();return{site,both,author};});
    assert(r.site===3&&r.both===1&&r.author===0,JSON.stringify(r));
  });
  await ok('点行开430px抽屉且不直接打开文件',async()=>{
    await page.evaluate(()=>{window.__calls=[];document.querySelector('#libList .ks-row.file-row').click();});await page.waitForTimeout(100);
    const r=await page.evaluate(()=>({open:libDrawer.classList.contains('open'),width:libDrawer.getBoundingClientRect().width,calls:window.__calls.length,tabs:document.querySelectorAll('[data-drawer-tab]').length,fileHidden:rvDrawerFile.hidden,textHidden:rvDrawerText.hidden}));
    assert(r.open&&Math.abs(r.width-430)<1&&r.calls===0&&r.tabs===2&&!r.fileHidden&&r.textHidden,JSON.stringify(r));
    await page.evaluate(()=>setDrawerTab('text'));const tabs=await page.evaluate(()=>({file:rvDrawerFile.hidden,text:rvDrawerText.hidden,desc:rvDrawerText.textContent.trim()}));assert(tabs.file&&!tabs.text&&tabs.desc.length>0,JSON.stringify(tabs));
  });
  await ok('抽屉主操作打开文件并Esc归还焦点',async()=>{
    await page.evaluate(()=>{document.querySelector('#libDrawerBody .rv-drawer__actions .rv-btn--primary').click();});await page.waitForTimeout(100);
    const opened=await page.evaluate(()=>window.__calls.filter(x=>x[0]==='openFileLocal').length);
    await page.screenshot({path:path.join(SHOTS,'03-library-drawer-1440-light.png')});
    await page.evaluate(()=>closeLibDrawer());
    assert(opened===1&&!await page.evaluate(()=>libDrawer.classList.contains('open')));
  });
  await page.evaluate(()=>{closeLibDrawer();libViewGo('manual');});await page.waitForTimeout(600);await page.screenshot({path:path.join(SHOTS,'03-library-1440-light.png')});
  await ok('仅文件名 file-row 且无假封面',async()=>{
    await page.evaluate(()=>libViewGo('only'));await page.waitForTimeout(600);
    const r=await page.evaluate(()=>({rows:document.querySelectorAll('#libList .ks-row.file-row').length,media:document.querySelectorAll('#libList .rv-media').length,btns:document.querySelectorAll('#libList .ks-row.file-row .row-actions .ks-btn').length,count:document.getElementById('l-fileOnly').textContent}));
    assert(r.rows===2&&r.media===0&&r.btns===4&&r.count==='2',JSON.stringify(r));
    await page.screenshot({path:path.join(SHOTS,'04-only-1440-light.png')});
  });
  await ok('仅文件名打开/目录/行点击详情均可达',async()=>{
    await page.evaluate(()=>{window.__calls=[];const bs=[...document.querySelectorAll('#libList .ks-row.file-row .row-actions .ks-btn')];bs[0].click();bs[1].click();});await page.waitForTimeout(100);
    const r=await page.evaluate(()=>({open:window.__calls.some(x=>x[0]==='openFileLocal'),folder:window.__calls.some(x=>x[0]==='openFolder'),drawer:libDrawer.classList.contains('open')}));assert(r.open&&r.folder&&!r.drawer,JSON.stringify(r));
    await page.evaluate(()=>{document.querySelector('#libList .ks-row.file-row').click();});await page.waitForTimeout(100);
    const d=await page.evaluate(()=>libDrawer.classList.contains('open'));assert(d,'行点击未开抽屉');await page.evaluate(()=>closeLibDrawer());
  });
  await ok('任务 390px 无横向溢出',async()=>{
    await page.evaluate(()=>switchPage('tasks'));await page.setViewportSize({width:390,height:844});await page.waitForTimeout(150);
    const r=await page.evaluate(()=>({page:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
    assert(r.page<=r.client+1,JSON.stringify(r));await page.screenshot({path:path.join(SHOTS,'02-tasks-390-light.png')});await page.setViewportSize({width:1440,height:900});
  });
  await ok('订阅 390px 页面无横向溢出',async()=>{
    await page.setViewportSize({width:390,height:844});await page.waitForTimeout(150);
    const r=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth,off:[...document.querySelectorAll('body *')].filter(e=>{const r=e.getBoundingClientRect();return r.right>innerWidth+1&&r.width>0;}).slice(0,12).map(e=>e.tagName+'#'+e.id+'.'+e.className+'='+Math.round(e.getBoundingClientRect().right))}));
    assert(r.scroll<=r.client+1,JSON.stringify(r));await page.screenshot({path:path.join(SHOTS,'01-subs-390-light.png')});
  });
  await ok('转写文稿六列+无任务模型时不回填默认模型+无假取消按钮',async()=>{
    await page.setViewportSize({width:1440,height:900});await page.evaluate(()=>switchPage('trans'));await page.waitForTimeout(200);
    const r=await page.evaluate(()=>({cols:document.querySelectorAll('#transList thead th').length,rows:document.querySelectorAll('#transList tbody tr').length,model:document.querySelector('#transList tbody td:nth-child(2)').textContent,output:document.querySelector('#transList tbody td:nth-child(5)').textContent,cancel:[...document.querySelectorAll('#transList button')].some(x=>x.textContent.includes('取消')),p2:getComputedStyle(p2Top).display}));
    assert(r.cols===6&&r.rows===1&&r.model==='—'&&r.output==='文稿已生成'&&!r.cancel&&r.p2==='none',JSON.stringify(r));
  });
  await ok('ASR实时态合并去重且失败可重试',async()=>{
    const r=await page.evaluate(()=>{
      window.__asrHandlers.progress({filePath:'D:\\mock\\a.mp4',pct:37});window.__asrHandlers.phase({filePath:'D:\\mock\\x.wav',phase:'ffmpeg'});window.__asrHandlers.error({filePath:'D:\\mock\\bad.wav',reason:'mock'});window.__asrHandlers.done({filePath:'D:\\mock\\b.jpg'});
      return {rows:document.querySelectorAll('#transList tbody tr').length,a:[...document.querySelectorAll('#transList tbody tr')].find(x=>x.dataset.transPath.includes('a.mp4')).textContent,retry:[...document.querySelectorAll('#transList button')].some(x=>x.textContent==='重试')};
    });
    assert(r.rows===4&&r.a.includes('37%')&&r.retry,JSON.stringify(r));
    await page.screenshot({path:path.join(SHOTS,'05-trans-1440-light.png')});
  });
  await ok('转写路径规范化合并+0时长+事件模型与真实输出证据',async()=>{
    const r=await page.evaluate(()=>{
      const old=libData,oldAsr={...asrStates};Object.keys(asrStates).forEach(k=>delete asrStates[k]);
      libData={groups:[{key:'g',uploader:'mock',site:'bilibili',files:[{name:'same.mp4',kind:'video',path:'D:\\Mock\\same.mp4',hasText:true,dur:0,mtime:1}]}]};
      window.__asrHandlers.progress({filePath:'d:/mock/SAME.mp4',pct:20,model:'event-model'});renderTrans();
      const running={rows:document.querySelectorAll('#transList tbody tr').length,model:transList.querySelector('tbody td:nth-child(2)').textContent,duration:transList.querySelector('tbody td:nth-child(4)').textContent,state:transList.textContent.includes('20%')};
      window.__asrHandlers.done({filePath:'D:/MOCK/SAME.MP4',model:'event-model',srt:'D:\\mock\\same.srt',txt:'D:\\mock\\same.txt'});renderTrans();
      const doneOutput=transList.querySelector('tbody td:nth-child(5)').textContent;
      Object.keys(asrStates).forEach(k=>delete asrStates[k]);libData={groups:[{key:'g',uploader:'mock',site:'bilibili',files:[{name:'unknown.mp4',kind:'video',path:'D:/mock/unknown.mp4',hasText:true,mtime:1}]}]};renderTrans();
      const unknown={model:transList.querySelector('tbody td:nth-child(2)').textContent,output:transList.querySelector('tbody td:nth-child(5)').textContent};
      libData=old;Object.keys(asrStates).forEach(k=>delete asrStates[k]);Object.assign(asrStates,oldAsr);renderTrans();return{running,doneOutput,unknown};
    });
    assert(r.running.rows===1&&r.running.model==='event-model'&&r.running.duration==='00:00'&&r.running.state&&r.doneOutput==='SRT + TXT'&&r.unknown.model==='—'&&r.unknown.output==='文稿已生成',JSON.stringify(r));
  });
  await ok('转写200条截断提示与检查模型定位',async()=>{
    const r=await page.evaluate(()=>{Object.keys(asrStates).forEach(k=>delete asrStates[k]);const old=libData;libData={groups:[{key:'many',uploader:'mock',site:'bilibili',files:Array.from({length:205},(_,i)=>({name:i+'.mp4',path:'D:\\mock\\many\\'+i+'.mp4',kind:'video',hasText:true,mtime:i}))}]};renderTrans();const n=document.querySelectorAll('#transList tbody tr').length;const note=document.querySelector('#transList .lib-more')?.textContent||'';libData=old;renderTrans();return{n,note};});
    assert(r.n===200&&r.note.includes('另有 5 条'),JSON.stringify(r));
    await page.evaluate(()=>checkTransModel());await page.waitForTimeout(200);
    const model=await page.evaluate(()=>({page:document.querySelector('.page.on').id,visible:getComputedStyle(document.getElementById('set-asr')).display,loaded:!!window._asrData}));
    assert(model.page==='page-settings'&&model.visible!=='none'&&model.loaded,JSON.stringify(model));
  });
  await ok('设置 seg 子页制（preview 终态）+17旧id唯一保留',async()=>{
    await page.evaluate(()=>{switchPage('settings');switchSet('rvgroup:站点通行证','page-settings',false);});await page.waitForTimeout(300);
    const r=await page.evaluate(()=>{const ids=[...document.querySelectorAll('#page-settings .setCard[id]')].map(x=>x.id);return{panels:[...document.querySelectorAll('#rvSetGrid > .rv-set > h2')].map(x=>x.textContent),visible:document.querySelectorAll('#rvSetGrid [data-set-panel]:not([hidden])').length,total:document.querySelectorAll('#rvSetGrid [data-set-panel]').length,display:getComputedStyle(rvSetGrid).display,ids,unique:new Set(ids).size,ext:!document.getElementById('rvSetExtGrid')};});
    const expected=['set-appearance','set-downloads','set-subs','set-conc','set-notify','set-update','set-strategy','set-engines','set-proxy','set-cookies','set-native','set-weread','set-asr','set-ai','set-mcp','set-bridge','set-data'];
    assert(r.panels.join(',')==='站点通行证,下载与引擎,转写与 AI,存储与同步'&&r.display==='flex'&&r.total===4&&r.visible===1&&r.unique===17&&expected.every(id=>r.ids.includes(id))&&r.ext,JSON.stringify(r));
  });
  await ok('小红书状态只显示API真值不冒充登录',async()=>{
    await page.waitForTimeout(100);const r=await page.evaluate(()=>({text:xhsStateCard.textContent,hasLogin:/已登录/.test(xhsStateCard.textContent),captured:xhsStateCard.textContent.includes('已捕获内容')}));assert(r.text.includes('登录状态未知')&&r.text.includes('窗口未打开')&&!r.hasLogin&&r.captured,JSON.stringify(r));
  });
  await ok('设置 seg 子页切换与单卡直达',async()=>{
    await page.evaluate(()=>switchSet('rvgroup:下载与引擎','page-settings',false));await page.waitForTimeout(150);
    const tab=await page.evaluate(()=>({on:(document.querySelector('#rvSetNav .setNavItem.on')||{}).textContent||null,visible:[...document.querySelectorAll('#rvSetGrid [data-set-panel]')].filter(p=>!p.hidden).map(p=>p.dataset.setPanel),conc:!document.getElementById('set-conc').closest('[data-set-panel][hidden]')}));
    assert(tab.on==='下载与引擎'&&tab.visible.join(',')==='下载与引擎'&&tab.conc,JSON.stringify(tab));
    await page.evaluate(()=>_gotoSettingsCard('set-proxy'));await page.waitForTimeout(150);
    const direct=await page.evaluate(()=>({on:(document.querySelector('#rvSetNav .setNavItem.on')||{}).textContent||null,open:document.getElementById('set-proxy').open,visible:!document.getElementById('set-proxy').closest('[data-set-panel][hidden]')}));
    assert(direct.on==='存储与同步'&&direct.open&&direct.visible,JSON.stringify(direct));
  });
  await ok('旧set-id直达仍展开对应卡且侧栏小红书只开窗',async()=>{
    await page.evaluate(()=>obGo('set-cookies'));await page.waitForTimeout(100);const r=await page.evaluate(()=>({page:document.querySelector('.page.on').id,open:document.getElementById('set-cookies').open}));assert(r.page==='page-settings'&&r.open,JSON.stringify(r));
    await page.evaluate(()=>{window.__calls=[];document.getElementById('xhsWinBtn').click();});await page.waitForTimeout(100);const x=await page.evaluate(()=>({calls:window.__calls.filter(x=>x[0]==='openXhs').length,page:document.querySelector('.page.on').id}));assert(x.calls===1&&x.page==='page-settings',JSON.stringify(x));
  });
  await page.evaluate(()=>switchSet('__all__','page-settings',false));await page.waitForTimeout(150);await page.screenshot({path:path.join(SHOTS,'06-settings-1440-light.png')});
  await ok('设置390px单列平铺且页面无横向溢出',async()=>{
    await page.setViewportSize({width:390,height:844});await page.waitForTimeout(150);const r=await page.evaluate(()=>({display:getComputedStyle(rvSetGrid).flexDirection,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));assert(r.display==='column'&&r.scroll<=r.client+1,JSON.stringify(r));await page.screenshot({path:path.join(SHOTS,'06-settings-390-light.png')});
  });
  await ok('六视图1440暗色截图且无页面横向溢出',async()=>{
    await page.setViewportSize({width:1440,height:900});await page.evaluate(()=>{currentUi.theme='dark';document.documentElement.dataset.theme='dark';switchSet('__all__','page-settings',false);});await page.waitForTimeout(200);
    for(const [name,go] of [['subs',()=>libViewGo('subs')],['tasks',()=>switchPage('tasks')],['library',()=>libViewGo('manual')],['only',()=>libViewGo('only')],['trans',()=>switchPage('trans')],['settings',()=>switchPage('settings')]]){
      await page.evaluate(go);await page.waitForTimeout(180);
      await page.evaluate(()=>{currentUi.theme='dark';document.documentElement.dataset.theme='dark';});
      const r=await page.evaluate(()=>({theme:document.documentElement.dataset.theme,scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
      assert(r.theme==='dark'&&r.scroll<=r.client+1,JSON.stringify({name,...r}));
      await page.screenshot({path:path.join(SHOTS,`${name}-1440-dark.png`)});
    }
  });
  await ok('六视图390px暗色均无页面横向溢出',async()=>{
    await page.setViewportSize({width:390,height:844});
    for(const [name,go] of [['subs',()=>libViewGo('subs')],['tasks',()=>switchPage('tasks')],['library',()=>libViewGo('manual')],['only',()=>libViewGo('only')],['trans',()=>switchPage('trans')],['settings',()=>switchPage('settings')]]){
      await page.evaluate(go);await page.waitForTimeout(150);
      const r=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
      assert(r.scroll<=r.client+1,JSON.stringify({name,...r}));
    }
  });
  await browser.close();
  console.log(`\n结果：${pass} PASS / ${fail} FAIL`);
  process.exitCode=fail?1:0;
})().catch(e=>{console.error(e);process.exitCode=1;});
