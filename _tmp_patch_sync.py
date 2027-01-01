import io
p = '_tools/test_v09_sync.js'
s = io.open(p, encoding='utf-8').read()

old5 = """  await t('⑤ 合并：笔记同时间不同内容 → 记冲突且策略可控（local/remote）', () => {
    const l = snapOf({ K: ent({ key: 'K', note: { text: '我的', updated: 100 } }) });
    const r = snapOf({ K: ent({ key: 'K', note: { text: '他的', updated: 100 } }) });
    const pl = sync.mergeSnapshots(l, r, 'local');
    assert.strictEqual(pl.merged.entries.K.note.text, '我的');
    assert.ok(pl.conflicts[0].reason.includes('无法判定'), '原因要说明无法判定: ' + pl.conflicts[0].reason);
    const pr = sync.mergeSnapshots(l, r, 'remote');
    assert.strictEqual(pr.merged.entries.K.note.text, '他的');
    assert.strictEqual(pr.conflicts.length, 1);
  });"""
new5 = """  await t('⑤ 合并：笔记同时间不同内容 → 记冲突且策略可控（merge/local/remote）', () => {
    const l = snapOf({ K: ent({ key: 'K', note: { text: '我的', updated: 100 } }) });
    const r = snapOf({ K: ent({ key: 'K', note: { text: '他的', updated: 100 } }) });
    const pm = sync.mergeSnapshots(l, r, 'merge');
    assert.ok(pm.conflicts[0].reason.includes('无法判定'), 'merge 同时间要说明无法判定: ' + pm.conflicts[0].reason);
    assert.strictEqual(pm.conflicts.length, 1);
    const pl = sync.mergeSnapshots(l, r, 'local');
    assert.strictEqual(pl.merged.entries.K.note.text, '我的');
    assert.ok(pl.conflicts[0].reason.includes('策略'), 'local 策略原因要说明按策略: ' + pl.conflicts[0].reason);
    const pr = sync.mergeSnapshots(l, r, 'remote');
    assert.strictEqual(pr.merged.entries.K.note.text, '他的');
    assert.strictEqual(pr.conflicts.length, 1);
  });"""
assert old5 in s
s = s.replace(old5, new5)

old7 = "    assert.strictEqual(twice.notes.K1.note, '笔记');"
new7 = "    assert.strictEqual((twice.notes.find(n => n.key === 'K1') || {}).note, '笔记');"
assert old7 in s
s = s.replace(old7, new7)

old9 = "    assert.strictEqual(d.notes.K9.note, '远端笔记');"
new9 = "    assert.strictEqual((d.notes.find(n => n.key === 'K9') || {}).note, '远端笔记');"
assert old9 in s
s = s.replace(old9, new9)
io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('PATCH-OK')
