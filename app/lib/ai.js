// AI 文稿后处理（BYOK）：任意 OpenAI 兼容接口——OpenAI/DeepSeek/硅基流动/Ollama/LM Studio 通吃
// key 只存本地 settings.json，不经过任何第三方
const netguard = require('./netguard');   // bug hunt P3：重定向带 body/响应上限
const TASKS = {
  summary: {
    sys: '你是内容整理助理。把用户给的文本（视频转写稿、笔记正文或文章正文）总结成结构化内容，用简体中文 Markdown 输出：一级标题为主题，然后「核心要点」列表（每条一句话）、「关键人物/数字」列表（如有）、「一句话总结」。只输出结果，不要解释。',
    user: t => `文字稿：\n${t}`,
  },
  translate: {
    sys: '你是专业字幕翻译。把用户给的内容逐段翻译成简体中文，忠实原意、口语自然。如果有 SRT 时间戳行（00:00:xx --> ...）原样保留不译。只输出译文，不要解释。',
    user: t => t,
  },
  srtTranslate: {
    sys: '你是专业字幕翻译。输入是编号字幕行（每行格式「N|文本」）。把每条逐条翻译成简体中文，忠实原意、口语自然、符合字幕长度习惯。输出必须与输入行数相同、编号相同，每行严格为「N|译文」，禁止输出编号范围之外的任何内容（无解释、无空行、无代码块标记）。',
    user: t => t,
  },
  // V08-02 字幕工作台：逐句校对润色（只改错别字/同音误识别/标点断句，输出同编号行供 diff 审阅）
  srtPolish: {
    sys: '你是严谨的字幕校对员。输入是编号字幕行（每行格式「N|文本」）。逐条修正错别字、同音误识别、标点与断句，保持原意与口语风格，不扩写、不删减信息、不改时间信息。输出必须与输入行数相同、编号相同，每行严格为「N|文本」，禁止输出编号范围之外的任何内容（无解释、无空行、无代码块标记）。',
    user: t => t,
  },
  // V08-05 阅读器 Side 问答：问题在最前（run() 截 24k 从前保留，问题永不被截掉），
  // 随后是带时间戳的一屏字幕节选；要求引用 [mm:ss] 以便点击跳播
  readerOutline: {
    sys: '你是内容编辑。输入是视频按时间切好的若干分段文本（编号. [起–止] 文本）。为每个分段重写标题与摘要：标题≤18字点出主题；摘要≤60字用1-2句概括本段内容；只依据给定文本不编造，简体中文。只输出严格 JSON（不要 markdown 代码块、不要任何解释）：{"items":[{"i":1,"title":"…","summary":"…"}]}',
    user: t => t,
  },
  readerAsk: {
    sys: '你是视频阅读助手。用户先给出「问题」，后面是带时间戳 [mm:ss] 的视频大纲与字幕节选。只依据给出的字幕内容回答，禁止编造；字幕不足以回答时如实说明「字幕中没有提到」。用简体中文回答，先给结论再给依据；引用字幕时在句末标注时间戳如 [12:34]（只能引用给出的时间戳，格式 mm:ss，超过 1 小时用 h:mm:ss）。不要输出与问题无关的内容。',
    user: t => t,
  },
  groupSummary: {
    sys: '你是媒体库资料整理助理。输入是一个 UP 主/图站账号下多篇内容的文字稿（每篇以「## 标题」开头）。输出简体中文 Markdown 结构化总结：一级标题为主题；「内容概览」2-4 句概括这批内容整体讲什么；「各篇要点」列表（每篇一行：**标题** — 一句话要点；无文字稿的略过）；「值得回看」1-3 条推荐及理由。只输出结果，不要解释。',
    user: t => t,
  },
  // 知识库问答（2026-12-27 P1）：问题在前 + 资料在后（run() 截 24k 从前保留，问题永不被截掉）。
  // 强制引用编号 [n]，资料不足时如实说不知道——档案类产品答案必须可溯源。
  kbqa: {
    sys: '你是本地知识库问答助手。只依据「资料」部分回答问题，禁止编造资料外内容；资料不足以回答时如实说明「资料中没有找到」。回答用简体中文，先给结论再给细节；引用资料时在句末标注编号如 [1]、[2]；最后单独一行「依据：」列出用到的资料编号。不要输出与资料无关的建议。',
    user: t => t,
  },
  // 知识笔记（2026-12-27 P2，默认关，用户手动触发）：单内容知识提取 → 存「知识库/<博主>/<标题>.md」
  kbnote: {
    sys: '你是知识整理助理。把给定文字稿整理成一篇知识笔记，简体中文 Markdown，结构固定：一级标题为主题；「要点」列表（3-8 条，每条一句话，保留具体数字/人名/结论）；「关键实体」列表（人物/产品/事件，如有）；「时间线」列表（如有明确时间信息）；「原文出处」一行（引用正文时标注）。忠实原文，不添加推测。只输出笔记内容，不要解释。',
    user: t => t,
  },
  // V08-06 自动标签 + 结构化笔记：一次调用同时产出标签与带引用的结构化笔记。
  // 引用只能使用输入里真实出现的时间戳 [mm:ss] 或段落号 [¶n]（调用方解析时逐条校验，无效引用丢弃）。
  autoStruct: {
    sys: '你是归档整理助理。输入含标题、来源与带引用锚点的原文（转写稿每行以 [mm:ss] 开头，或正文每段以 [¶n] 开头）。请输出严格 JSON（不要 markdown 代码块、不要任何解释）：{"tags":["…"],"summary":"…","points":[{"text":"…","refs":["[mm:ss]"]}],"entities":[{"name":"…","kind":"人物|产品|事件|其他","refs":["[mm:ss]"]}]}。要求：tags 3-8 个简短标签（每个≤12字，不含 #，概括主题便于检索）；summary ≤120 字概括全篇；points 3-8 条关键要点，每条一句话（≤100字）且必须给出至少一个引用；entities 列出关键人物/产品/事件（如有）；refs 只能使用输入中真实出现的锚点（转写稿用 [mm:ss]，正文用 [¶n]），禁止编造引用；只依据给定原文，不推测未提及的内容；全部用简体中文。',
    user: t => t,
  },
};

// 3.4 AI 接口 https-only（http 仅 localhost 本地模型如 Ollama/LM Studio）
function validateAiUrl(u) {
  if (!u) return { ok: false, reason: '未填写接口地址' };
  try {
    const x = new URL(String(u).trim());
    if (x.protocol === 'https:') return { ok: true };
    if (x.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(x.hostname)) return { ok: true, localHttp: true };
    return { ok: false, reason: 'AI 接口必须使用 https（http 仅允许 localhost 本地模型），避免 API Key 明文传输' };
  } catch (e) { return { ok: false, reason: '接口地址格式错误' }; }
}
let CFG = { url: '', key: '', model: '' };
function configure(c) { CFG = { ...CFG, ...c }; }
// V08-06：本地 Ollama/LM Studio（localhost http）无需 API Key——key 为空也视为就绪；云端接口仍要求 key。
function ready() {
  const vu = validateAiUrl(CFG.url);
  return !!(CFG.url && CFG.model && vu.ok && (String(CFG.key || '').trim() || vu.localHttp));
}
function _reportUsage(info) {
  try { const h = CFG && CFG.onUsage; if (typeof h === 'function') h(info); } catch (e) {}
}

// P3 AI 请求无超时：接口挂死时 fetch 永不返回，摘要/翻译任务无限期悬挂。
// run 默认 120s（长文稿生成慢）、fetchModels 每候选 15s。opts 注入点供单测。
// P2 夜审计：旧实现响应头一到就 clearTimeout，正文读取（res.json/text）
// 在超时之外——接口半挂（发头+半截 body 后停滞）无限悬挂，堵死串行
// 摘要链。现 consume(res, signal) 回调在同一 deadline 内读完正文；
// deadline 用 Promise.race 兜底，即使正文 promise 不响应 abort 也按时
// 拒绝（真实 fetch 的 abort 会同时中断 body 读取，race 是第二道闸）。
// 无 consume 时只覆盖响应头（兼容旧签名），内部调用方必须传 consume。
async function fetchWithTimeout(url, opts, timeoutMs, fetchImpl, consume) {
  const ctl = new AbortController();
  const timeoutErr = () => {
    const e = new Error('AI 接口请求超时（' + Math.round(timeoutMs / 1000) + ' 秒无响应），请检查接口地址/网络后重试');
    e.code = 'KS_AI_TIMEOUT';
    return e;
  };
  let timer = null;
  const deadline = new Promise((_, rej) => {
    timer = setTimeout(() => { try { ctl.abort(); } catch (e) {} rej(timeoutErr()); }, timeoutMs);
  });
  const work = (async () => {
    // P3：手动重定向只跟同源——跨域 307/308 曾把 Authorization 与请求体
    // （用户文稿）带到跳转目标。跨域 3xx 原样返回，调用方按 !ok 判失败。
    const res = await netguard.fetchManualRedirect(fetchImpl || fetch, url,
      { ...opts, signal: ctl.signal }, { sameOriginOnly: true });
    return typeof consume === 'function' ? consume(res, ctl.signal) : res;
  })();
  work.catch(() => {});   // deadline 先赢时 work 的迟到拒绝不产生 unhandled rejection
  try { return await Promise.race([work, deadline]); }
  catch (e) {
    if (e && e.code === 'KS_AI_TIMEOUT') throw e;
    if (ctl.signal.aborted && e && (e.name === 'AbortError' || /abort/i.test(String(e.message || ''))))
      throw timeoutErr();
    throw e;
  } finally { clearTimeout(timer); }
}

async function run(taskId, text, opts = {}) {
  const task = TASKS[taskId];
  if (!task) throw new Error('未知任务类型');
  const vu = validateAiUrl(CFG.url);
  if (!vu.ok) throw new Error(vu.reason);
  if (!ready()) throw new Error('请先在设置里填 AI 接口地址 / API Key / 模型名');
  const sysText = typeof task.sys === 'function' ? task.sys() : task.sys;
  const userText = task.user(String(text).slice(0, 24000));   // 防超长：截 24k 字符
  const body = JSON.stringify({
    model: CFG.model,
    messages: [
      { role: 'system', content: sysText },
      { role: 'user', content: userText },
    ],
    temperature: 0.4,
  });
  const started = Date.now();
  const model = String(CFG.model || '');
  const apiKey = String(CFG.key || '').trim();
  let j;
  try {
    // 正文（错误 text / 成功 json）都在同一 deadline 内读完，半挂不堵链
    j = await fetchWithTimeout(CFG.url.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}) },
      body,
    }, opts.timeoutMs || 120000, opts.fetchImpl, async res => {
      // P3 响应上限：错误体 64KB、成功体 8MB 限读（旧 res.text()/json() 无上限）
      if (!res.ok) {
        const { text } = await netguard.readBodyCapped(res, 64 * 1024).catch(() => ({ text: '' }));
        throw new Error('AI 接口 ' + res.status + ': ' + text.slice(0, 200));
      }
      const { text, truncated } = await netguard.readBodyCapped(res, 8 * 1024 * 1024);
      if (truncated) throw new Error('AI 接口响应过大（>8MB），已中止');
      return JSON.parse(text);
    });
  } catch (e) {
    _reportUsage({ task: taskId, model, ok: false, ms: Date.now() - started, error: String((e && e.message) || e).slice(0, 200) });
    throw e;
  }
  const out = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (!out) {
    _reportUsage({ task: taskId, model, ok: false, ms: Date.now() - started, error: 'AI 返回为空' });
    throw new Error('AI 返回为空');
  }
  // V08-06：成本/调用次数可见——优先接口返回的 usage（OpenAI 兼容 prompt_tokens/completion_tokens；
  // 本地 Ollama 用 prompt_eval_count/eval_count），缺省按字符数粗估（est: true）。
  const u = (j && j.usage) || {};
  let pt = Number(u.prompt_tokens !== undefined ? u.prompt_tokens : u.prompt_eval_count);
  let ct = Number(u.completion_tokens !== undefined ? u.completion_tokens : u.eval_count);
  let est = false;
  if (!Number.isFinite(pt) || pt < 0) { pt = Math.ceil((sysText.length + userText.length) / 4); est = true; }
  if (!Number.isFinite(ct) || ct < 0) { ct = Math.ceil(String(out).length / 4); est = true; }
  _reportUsage({ task: taskId, model, ok: true, ms: Date.now() - started, promptTokens: pt, completionTokens: ct, est });
  return out;
}

// 拉取模型列表：GET {base}/models（OpenAI 兼容格式），失败再试 {base}/v1/models
// 解析 OpenAI 格式 { data:[{id:'gpt-4o'}, ...] } → 返回 id 字符串数组（Ollama/LM Studio 的 {name} 也兼容）
// 空数组表示接口正常但无模型（调用方据此回退手动输入）；任何异常抛带人话的 Error
async function fetchModels(baseUrl, apiKey, opts = {}) {
  if (!baseUrl) throw new Error('拉取失败：未填写接口地址（aiUrl）');
  const vu2 = validateAiUrl(baseUrl);
  if (!vu2.ok) throw new Error('拉取失败：' + vu2.reason);
  const base = String(baseUrl).trim().replace(/\/+$/, '');
  const candidates = [base + '/models', base + '/v1/models'];
  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const url = candidates[i];
    try {
      // 正文读取同在 deadline 内：半挂 body 不无限悬挂；非 200 不读 body
      // 直接 cancel 释放连接（不 await，cancel 本身也可能停滞）
      const got = await fetchWithTimeout(url, {
        method: 'GET',
        headers: String(apiKey || '').trim() ? { Authorization: 'Bearer ' + String(apiKey || '').trim() } : {},
      }, opts.timeoutMs || 15000, opts.fetchImpl, async (res, signal) => {
        if (!res.ok) {
          try { if (res.body && res.body.cancel) res.body.cancel().catch(() => {}); } catch (e) {}
          return { ok: false, status: res.status, json: null };
        }
        let json = null;
        try {
          const { text, truncated } = await netguard.readBodyCapped(res, 4 * 1024 * 1024);   // P3 响应上限
          json = truncated ? null : JSON.parse(text);
        }
        catch (e) { if (signal.aborted) throw e; json = null; }   // 超时中断不吞成结构错误
        return { ok: true, status: res.status, json };
      });
      if (!got.ok) {
        lastErr = new Error('拉取失败：接口返回 HTTP ' + got.status);
        continue;   // 非 200 试下一个候选
      }
      const j = got.json;
      const data = j && Array.isArray(j.data) ? j.data : null;
      if (!data) {
        // 200 但结构不是 OpenAI 的 { data:[...] } —— 试下一个候选；都失败则报人话错误
        lastErr = new Error('拉取失败：该地址未返回模型列表（可能不是 OpenAI 兼容的 /models 接口）');
        continue;
      }
      const ids = [];
      for (const m of data) {
        if (m && typeof m.id === 'string' && m.id) ids.push(m.id);
        else if (m && typeof m.name === 'string' && m.name) ids.push(m.name);
      }
      return ids;   // 可能为空数组 —— 调用方据此回退手动输入
    } catch (e) {
      if (e && typeof e.message === 'string' && e.message.indexOf('拉取失败') === 0) throw e;  // 已封装的人话错误直接上抛
      // fetch failed 只有一层壳，真因（TLS 握手失败/连接被拒/超时）在 cause 里——透出可定位
      // （2026-12-17 真机：端点 8317 是明文 http 服务，https 握手 EPROTO 报 fetch failed 用户无从判断）
      const cause = e && e.cause ? String(e.cause.code || e.cause.message || '') : '';
      lastErr = new Error('拉取失败：请求出错（' + (e ? e.message : '未知') + (cause ? '：' + cause.slice(0, 80) : '') + '）');
      continue;
    }
  }
  throw lastErr || new Error('拉取失败：未知错误');
}

module.exports = { configure, ready, run, TASKS, fetchModels, validateAiUrl, fetchWithTimeout, getModel: () => String(CFG.model || '') };
