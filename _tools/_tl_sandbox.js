
const STUB = {
  esc: s => String(s),
  engName: e => ({ douyin: '抖音', bili: 'B站' }[e] || e),
  asrStatus: t => (STUB.asrStates[t.filePath] || {}).state === 'running' ? '转写中' : '',
  asrStates: {},
};
const TL_STEPS = ['识别', '探测', '下载', '落盘', '后处理'];
function taskTimeline(t) {
  const st = ['wait', 'wait', 'wait', 'wait', 'wait'];
  const prog = t.progress || 0;
  const asr = t._transcribe ? STUB.asrStates[t.filePath] : null;
  if (t.status === 'done' || t.status === 'partial') {
    st[0] = st[1] = st[2] = st[3] = 'done';
    if (t._transcribe) st[4] = asr ? (asr.state === 'done' ? 'done' : (asr.state === 'error' ? 'fail' : 'now')) : 'now';
    else st[4] = 'skip';
  } else if (t.status === 'error' || t.error) {
    if (t.engine) {
      st[0] = 'done';
      if (prog > 0) { st[1] = 'done'; st[2] = 'fail'; }
      else st[1] = 'fail';
      if (t.filePath) st[3] = 'done';
    } else {
      st[0] = 'fail';
    }
  } else {
    if (t.engine) st[0] = 'done';
    else if (t.status === 'queued') st[0] = 'now';
    if (st[0] === 'done') {
      if (t._probing && prog <= 0) st[1] = 'now';
      else if (prog > 0 || t._probing === false) st[1] = 'done';
    }
    if (st[1] === 'done') {
      if (prog >= 100) st[2] = 'done';
      else if (t.status === 'downloading') st[2] = 'now';
    }
    if (st[2] === 'done' && t.filePath) st[3] = 'done';
    if (st[3] === 'done' && t._transcribe) {
      st[4] = asr ? (asr.state === 'done' ? 'done' : (asr.state === 'error' ? 'fail' : 'now')) : 'now';
    } else if (st[3] === 'done' && !t._transcribe) st[4] = 'skip';
  }
  return `<div class="tl">${TL_STEPS.map((lb, i) => {
    const cls = st[i];
    let em = '';
    if (i === 0 && cls === 'done' && t.engine) em = `<em>${STUB.esc(STUB.engName(t.engine))}</em>`;
    else if (i === 4 && t._transcribe && asr && (cls === 'now' || cls === 'fail')) em = `<em>${STUB.esc(STUB.asrStatus(t)) || (cls === 'now' ? '待转写' : '失败')}</em>`;
    return `<span class="tl-s ${cls}"><i class="tl-d"></i><b>${lb}</b>${em}</span>${i < TL_STEPS.length - 1 ? `<i class="tl-l ${cls === 'done' ? 'on' : ''}"></i>` : ''}`;
  }).join('')}</div>`;
}
module.exports = { taskTimeline, STUB };
