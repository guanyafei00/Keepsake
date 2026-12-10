// 4.3 性能基准：来源索引/清单序列化、媒体库扫描量级（确定性、临时目录）
const fs=require('fs'),os=require('os'),path=require('path');
function bench(name,n,fn){const t=Date.now();const r=fn();console.log(`${name}: n=${n} ${Date.now()-t}ms ${r||''}`);}
const idx={}; for(let i=0;i<20000;i++) idx['/tmp/'+i+'.mp4']={url:'https://example.com/'+i,title:'t'+i};
bench('source-index stringify',20000,()=>JSON.stringify(idx).length+'B');
const man={}; for(let i=0;i<2000;i++) man['https://example.com/'+i]={files:[{rp:'a/'+i+'.jpg'}],expectedFiles:1,actualFiles:1};
bench('manifest stringify',2000,()=>JSON.stringify(man).length+'B');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ks-bench-'));
for(let i=0;i<2000;i++) fs.writeFileSync(path.join(dir,i+'.txt'),'x');
bench('readdir+stat 2000 files (scaled x25=50k)',2000,()=>fs.readdirSync(dir).filter(f=>fs.statSync(path.join(dir,f)).isFile()).length);
fs.rmSync(dir,{recursive:true,force:true});
