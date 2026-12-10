const assert=require('assert');const h=require('../app/lib/main_helpers');
assert(h.isAppIndexUrl('file:///app/index.html'));assert(!h.isAppIndexUrl('file:///tmp/evil.html'));assert(!h.isAppIndexUrl('https://x/index.html'));
const d=h.settingsDto({aiKey:'secret',bridgeDeviceKey:'k',notifyRemote:{token:'t'},outDir:'/x'});assert(!d.aiKey&&!d.bridgeDeviceKey&&d.notifyRemote.token==='***'&&d.hasAiKey);
assert(h.cmpVer('0.3.16','0.3.15')>0&&h.cmpVer('v1.0.0','1.0.0')===0);
console.log('main_helpers: 3 passed');
