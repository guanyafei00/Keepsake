// 引擎路径统一解析（审查第三批 P1-10）：所有 spawn 点共用同一优先级——
// userData/engines（首启下载/自更新/手动导入的可写落点，升级重装不丢）优先，
// 随包 resources/bin（安装目录，可能只读如 Program Files）只作回退。
// 此前 queue 有 pick()、subs/asr/identify/main 各自直拼安装目录，win 首启下载
// 落安装目录必失败且各解析点不一致。whisper 在 whisper/ 子目录，用 pickRel。
'use strict';
const fs = require('fs');
const path = require('path');

function createResolver({ enginesDir, bundledDir } = {}) {
  let engines = enginesDir || null;
  let bundled = bundledDir || null;
  return {
    configure(next = {}) {
      if (next.enginesDir !== undefined) engines = next.enginesDir || null;
      if (next.bundledDir !== undefined) bundled = next.bundledDir || null;
      if (next.binDir !== undefined) bundled = next.binDir || null;   // 旧 configure 字段名兼容
    },
    dirs() { return { enginesDir: engines, bundledDir: bundled }; },
    // name 为平台化文件名（如 win 的 ffmpeg.exe）；两处都缺时返回 engines 落点
    // （报错信息指向可写目录，且 ensureEngines 装完后同路径即生效）
    pick(name) {
      if (engines) { const p = path.join(engines, name); if (fs.existsSync(p)) return p; }
      if (bundled) { const p = path.join(bundled, name); if (fs.existsSync(p)) return p; }
      return path.join(engines || bundled || '', name);
    },
    pickRel(parts) {
      const rel = Array.isArray(parts) ? path.join(...parts) : String(parts);
      if (engines) { const p = path.join(engines, rel); if (fs.existsSync(p)) return p; }
      if (bundled) { const p = path.join(bundled, rel); if (fs.existsSync(p)) return p; }
      return path.join(engines || bundled || '', rel);
    },
    exists(name) { return fs.existsSync(this.pick(name)); },
  };
}

module.exports = { createResolver };
