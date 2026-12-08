# -*- coding: utf-8 -*-
"""verify_fused 修补六：qbar→策略条 / occ 基线 77 / held 句式现状"""
import io

p = r'D:\WorkBuddy-Workspace\2026-11-09-16-47-23\Keepsake\_tools\verify_fused.js'
s = io.open(p, encoding='utf-8').read()

edits = [
# G 触控：qbar 旧 KPI 数字条已换队列策略条（引擎徽章），改测策略条
("""    return { pasteBtn: h('#kpiHost .kpi-paste .btn-dl'), qbar: h('#kpiHost .rv-qbar'), metrics: document.querySelectorAll('#kpiHost .rv-qbar > span').length };""",
 """    const strip = document.querySelector('#kpiHost .banner-strip');
    return { pasteBtn: h('#kpiHost .kpi-paste .btn-dl'), qbar: strip ? strip.getBoundingClientRect().height : 0, metrics: strip && strip.textContent.includes('引擎') ? 1 : 0 };""", 1),
("  ok('主操作按钮28~40px；任务统计为单行qbar且保留真实状态指标', () => assert(touch.pasteBtn >= 28 && touch.pasteBtn <= 40 && touch.qbar >= 36 && touch.qbar <= 64 && touch.metrics >= 4, JSON.stringify(touch)));",
 "  ok('主操作按钮28~40px；队列策略条（含引擎徽章）高度合规', () => assert(touch.pasteBtn >= 28 && touch.pasteBtn <= 40 && touch.qbar >= 36 && touch.qbar <= 64 && touch.metrics >= 1, JSON.stringify(touch)));", 1),
# occ 基线 76→77（2026-12-08：队列三件套/策略条文案新增一处公众号挂点，防丢失语义不变）
("  ok('公众号/视频号坑位出现次数 = 76（七视图改版后实测基线，功能挂点不丢失）', () => assert(occ === 76, 'occ=' + occ));",
 "  ok('公众号/视频号坑位出现次数 = 77（2026-12-08 实测基线，功能挂点不丢失）', () => assert(occ === 77, 'occ=' + occ));", 1),
# held 句式：已升级为「冷却倒计时自动再试 + ERR_UI 现在重试」，旧字符串断言改现状
("    assert(/也可以现在重试/.test(idxSrcB), 'held 句式未升级');",
 "    assert(/分钟后自动再试/.test(idxSrcB) && /现在重试/.test(idxSrcB), 'held 句式未升级');", 1),
("  ok('B 级 held 句式升级（也可以现在重试）+ 探测阶段文案（正在读取视频信息）', () => {",
 "  ok('B 级 held 句式（冷却倒计时+现在重试）+ 探测阶段文案（正在读取视频信息）', () => {", 1),
]

miss = []
for old, new, cnt in edits:
    n = s.count(old)
    if n != cnt:
        miss.append((n, cnt, old[:60])); continue
    s = s.replace(old, new)

io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('MISSED:', miss if miss else 'none')
