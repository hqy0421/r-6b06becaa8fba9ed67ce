import assert from 'node:assert/strict';
import test from 'node:test';
import { framesPerMs, recordings, synthesize } from '../src/fixtures/catalog.mjs';
import { normalizeGrants } from '../src/consent/ranges.mjs';
import { bleedSlices, nextBleedId, normalizeBleeds, unlicensedBleedSlices } from '../src/consent/bleed.mjs';
import { compile, partition, render } from '../src/audio/mix.mjs';
import { prepareRelease } from '../src/release/wav.mjs';
import { listeningSheet } from '../src/release/listening-sheet.mjs';
import { releaseTimeline } from '../src/playback/timeline.mjs';
import { initialDraft, restoreDrafts, serializeDrafts } from '../src/workspace/drafts.mjs';
import { copyShelf, openCopy } from '../src/workspace/library.mjs';

// 三支恒定电平的麦：m 是被串入的麦，p 是串入者，o 是没有串到的其他麦。
const fixture = {
  id: 'bleed-demo', durationMs: 10000,
  tracks: [
    { id: 'm', name: '麦甲', role: '受访', color: '#9a6131', pitch: 100, speech: [[0, 10000]] },
    { id: 'p', name: '串入者', role: '路人', color: '#3c846e', pitch: 120, speech: [[0, 10000]] },
    { id: 'o', name: '旁观麦', role: '补述', color: '#645bad', pitch: 200, speech: [[0, 10000]] }
  ]
};
const frameCount = fixture.durationMs * framesPerMs;
const stems = {
  m: new Float32Array(frameCount).fill(0.125),
  p: new Float32Array(frameCount).fill(0.25),
  o: new Float32Array(frameCount).fill(0.0625)
};
const grants = normalizeGrants(fixture, { m: [[0, 10000]], p: [[3000, 7000]], o: [[0, 10000]] });
const mark = { id: 'bleed-1', mic: 'm', intruder: 'p', start: 1000, end: 9000 };
const bleeds = [mark];
const cuts = [{ id: 'cut-1', start: 0, end: 10000 }];

function frameAt(ms) { return Math.round(ms * framesPerMs); }
// 与 src/release/wav.mjs 的 16-bit PCM 量化一致：负数乘 32768。
function int16Of(sample) { return Math.round(sample * (sample < 0 ? 32768 : 32767)) || 0; }

test('串声标记校验身份、两支不同声部与录音范围内的毫秒区间', () => {
  assert.deepEqual(normalizeBleeds(fixture, [mark]), [mark]);
  assert.equal(nextBleedId([mark, { id: 'bleed-2' }]), 'bleed-3');
  assert.equal(nextBleedId([]), 'bleed-1');
  for (const bad of [
    [{ ...mark, mic: 'p' }],
    [{ ...mark, mic: 'ghost' }],
    [{ ...mark, intruder: 'ghost' }],
    [{ ...mark, start: 9000, end: 10001 }],
    [{ ...mark, start: 10000, end: 10001 }],
    [{ ...mark, start: -1, end: 1000 }],
    [{ ...mark, start: 1000, end: 1000 }],
    [{ ...mark, start: 1.5, end: 2000 }],
    [{ ...mark, id: 'x-1' }],
    [{ ...mark, id: 'bleed-1' }, { ...mark, id: 'bleed-1', start: 2000, end: 3000 }],
    null, {}
  ]) {
    assert.throws(() => normalizeBleeds(fixture, bad), RangeError);
  }
  assert.throws(() => normalizeBleeds(fixture, Array.from({ length: 33 }, (_, i) =>
    ({ id: 'bleed-' + (i + 1), mic: 'm', intruder: 'p', start: i * 100, end: i * 100 + 50 }))), RangeError);
});

test('标记按串入者许可边界切成小截，只报告未许可截', () => {
  const slices = bleedSlices(grants, mark);
  assert.deepEqual(slices.map(s => [s.start, s.end, s.licensed]), [
    [1000, 3000, false], [3000, 7000, true], [7000, 9000, false]
  ]);
  assert.deepEqual(unlicensedBleedSlices(grants, mark).map(s => [s.start, s.end]),
    [[1000, 3000], [7000, 9000]]);
});

test('分区在每个小截给出串声命中与被移出的麦，且不改动普通 kept/blocked', () => {
  const regions = partition(fixture, grants, 0, 10000, bleeds);
  const at = (start, end) => regions.find(r => r.start === start && r.end === end);
  assert.deepEqual(at(1000, 3000), {
    start: 1000, end: 3000, active: ['m', 'p', 'o'], kept: ['m', 'o'], blocked: ['p'],
    bleedHits: [{ id: 'bleed-1', mic: 'm', intruder: 'p', licensed: false }],
    bleedMuted: ['m']
  });
  assert.deepEqual(at(3000, 7000).bleedMuted, []);
  assert.deepEqual(at(3000, 7000).bleedHits[0],
    { id: 'bleed-1', mic: 'm', intruder: 'p', licensed: true });
  assert.deepEqual(at(7000, 9000).bleedMuted, ['m']);
  // 标记之外的分区没有命中任何串声标记
  assert.deepEqual(at(0, 1000).bleedHits, []);
  assert.deepEqual(at(0, 1000).bleedMuted, []);
  assert.deepEqual(at(9000, 10000).bleedHits, []);
  assert.deepEqual(at(9000, 10000).bleedMuted, []);
  // 不传 bleeds 时区域形状与旧版本完全一致（无串声附加字段）
  assert.deepEqual(partition(fixture, grants, 0, 10000)[0], {
    start: 0, end: 3000, active: ['m', 'p', 'o'], kept: ['m', 'o'], blocked: ['p']
  });
});

test('发布混音逐帧满足串声规则：仅沾声麦在未许可小截移出，其他麦继续可听', () => {
  const audio = render(compile(fixture, grants, cuts, 'public', bleeds), stems).samples;
  const expectedAt = t => {
    const mAudible = t < 1000 || t >= 9000 || (t >= 3000 && t < 7000);
    const pAudible = t >= 3000 && t < 7000;
    return (mAudible ? 0.125 : 0) + (pAudible ? 0.25 : 0) + 0.0625;
  };
  for (let i = 0; i < frameCount; i += 1) {
    const t = i / framesPerMs; // 16 kHz 下每 16 帧为 1 毫秒
    assert.equal(audio[i], expectedAt(t));
  }
  // 关键边界：半开区间含起点不含终点
  assert.equal(audio[frameAt(999)], 0.1875);
  assert.equal(audio[frameAt(1000)], 0.0625);   // 标记开始且串入者未许可：m 移出
  assert.equal(audio[frameAt(2999)], 0.0625);
  assert.equal(audio[frameAt(3000)], 0.4375);   // 串入者获许可：m 与 p 都在
  assert.equal(audio[frameAt(6999)], 0.4375);
  assert.equal(audio[frameAt(7000)], 0.0625);   // 许可结束：m 再次因串声移出
  assert.equal(audio[frameAt(8999)], 0.0625);
  assert.equal(audio[frameAt(9000)], 0.1875);  // 标记结束：m 恢复
  assert.equal(audio[frameAt(9999)], 0.1875);
});

test('原带试听不受串声标记影响，仍能听见这支麦录到的实况', () => {
  const original = render(compile(fixture, grants, cuts, 'original', bleeds), stems).samples;
  const withoutMarks = render(compile(fixture, grants, cuts, 'original', []), stems).samples;
  assert.deepEqual(original, withoutMarks);
  for (let i = 0; i < frameCount; i += 1) assert.equal(original[i], 0.125 + 0.25 + 0.0625);
  const publicAudio = render(compile(fixture, grants, cuts, 'public', bleeds), stems).samples;
  assert.notDeepEqual(publicAudio, original);
});

test('多条标记与两名串入者叠加时，任一未许可就移出沾声麦', () => {
  const three = [
    mark,
    { id: 'bleed-2', mic: 'm', intruder: 'o', start: 2000, end: 4000 }
  ];
  const narrowGrants = normalizeGrants(fixture, { m: [[0, 10000]], p: [[3000, 7000]], o: [[0, 10000]] });
  const audio = render(compile(fixture, narrowGrants, cuts, 'public', three), stems).samples;
  // [2000,3000)：p 未许可（bleed-1）且 o 虽许可但 m 已被 bleed-1 门控 → m 移出
  assert.equal(audio[frameAt(2500)], 0.0625);
  // [3000,4000)：p 已许可，但 bleed-2 的串入者 o 许可——两条都许可 → m 保留
  assert.equal(audio[frameAt(3500)], 0.4375);
  // [1000,2000)：只有 bleed-1 且 p 未许可 → m 移出
  assert.equal(audio[frameAt(1500)], 0.0625);
  // [4000,7000)：bleed-2 已结束，bleed-1 下 p 许可 → m 保留
  assert.equal(audio[frameAt(5000)], 0.4375);
});

test('补上或撤回许可后，试听渲染与下载 WAV 始终按当前状态一致重算', () => {
  const draftA = { grants, bleeds, cuts };
  const auditionA = render(compile(fixture, grants, cuts, 'public', bleeds), stems).samples;
  const releaseA = prepareRelease(fixture, draftA, stems);
  const viewA = new DataView(releaseA.bytes);
  for (let i = 0; i < auditionA.length; i += 1) {
    assert.equal(viewA.getInt16(44 + i * 2, true), int16Of(auditionA[i]));
  }

  // 补上串入者全程许可：串声门控不再移出任何麦
  const grantedP = normalizeGrants(fixture, { m: [[0, 10000]], p: [[0, 10000]], o: [[0, 10000]] });
  const draftB = { grants: grantedP, bleeds, cuts };
  const auditionB = render(compile(fixture, grantedP, cuts, 'public', bleeds), stems).samples;
  assert.ok(auditionB.every(sample => sample === 0.4375));
  const releaseB = prepareRelease(fixture, draftB, stems);
  const viewB = new DataView(releaseB.bytes);
  for (let i = 0; i < auditionB.length; i += 1) {
    assert.equal(viewB.getInt16(44 + i * 2, true), int16Of(auditionB[i]));
  }

  // 撤回串入者全部许可：标记整段 [1000,9000) 内 m 都被移出
  const noP = normalizeGrants(fixture, { m: [[0, 10000]], p: [], o: [[0, 10000]] });
  const draftC = { grants: noP, bleeds, cuts };
  const auditionC = render(compile(fixture, noP, cuts, 'public', bleeds), stems).samples;
  assert.equal(auditionC[frameAt(5000)], 0.0625);
  assert.equal(auditionC[frameAt(500)], 0.1875);
  assert.equal(auditionC[frameAt(9500)], 0.1875);
  const releaseC = prepareRelease(fixture, draftC, stems);
  const viewC = new DataView(releaseC.bytes);
  for (let i = 0; i < auditionC.length; i += 1) {
    assert.equal(viewC.getInt16(44 + i * 2, true), int16Of(auditionC[i]));
  }
  assert.notDeepEqual(releaseA.bytes, releaseC.bytes);
});

test('串声标记随草稿持久化，旧草稿（无 bleeds 字段）可正常恢复', () => {
  const drafts = restoreDrafts(recordings, null);
  drafts.window.bleeds = [{ id: 'bleed-1', mic: 'qin', intruder: 'zhou', start: 3000, end: 5000 }];
  const raw = serializeDrafts(drafts);
  const restored = restoreDrafts(recordings, raw);
  assert.deepEqual(restored.window.bleeds, drafts.window.bleeds);
  assert.deepEqual(initialDraft(recordings[0]).bleeds, []);

  const legacy = JSON.parse(raw);
  for (const item of Object.values(legacy.drafts)) delete item.bleeds;
  const legacyRestored = restoreDrafts(recordings, JSON.stringify(legacy));
  assert.deepEqual(legacyRestored.window.bleeds, []);

  const broken = JSON.parse(raw);
  broken.drafts.window.bleeds = [{ id: 'bleed-9', mic: 'qin', intruder: 'qin', start: 1000, end: 2000 }];
  assert.throws(() => restoreDrafts(recordings, JSON.stringify(broken)), RangeError);
});

test('剪辑副本保存与恢复串声标记，副本库往返不丢失', () => {
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const shelf = copyShelf(storage, recordings);
  const draft = initialDraft(recordings[0]);
  draft.bleeds = [{ id: 'bleed-1', mic: 'qin', intruder: 'zhou', start: 3500, end: 4800 }];
  const record = shelf.save({
    title: '串声核对副本', by: '编辑', recording: recordings[0].id,
    timestamp: '2026-12-06T00:00:00Z', draft, remark: '',
  });
  const listed = shelf.list(recordings[0].id)[0];
  assert.deepEqual(listed.draft.bleeds, draft.bleeds);
  const copyText = JSON.stringify({ format: 'foldtone-draft-copy', version: 1, copy: record });
  assert.deepEqual(openCopy(recordings[0], copyText).draft.bleeds, draft.bleeds);
});

test('发布时间线与出片审阅单列出串声移出的麦、串入者和未许可小截', () => {
  const draft = { grants, bleeds, cuts };
  const timeline = releaseTimeline(fixture, draft);
  const segments = timeline.cuts[0].segments;
  const blockedByBleed = segments.filter(segment => (segment.bleed ?? []).length);
  assert.ok(blockedByBleed.length >= 2);
  assert.ok(blockedByBleed.some(segment => segment.bleed.some(pair =>
    pair.mic === '麦甲' && pair.intruder === '串入者')));
  const sheet = listeningSheet(fixture, draft, []);
  assert.match(sheet, /串声标记/);
  assert.match(sheet, /麦甲 的麦/);
  assert.match(sheet, /1\.000 秒 – 3\.000 秒/);
  assert.match(sheet, /7\.000 秒 – 9\.000 秒/);
  // 审阅单对 HTML 特殊字符仍转义
  assert.doesNotMatch(sheet, /<script/);
});

test('两个合成项目加入真实串声标记后：原带混音逐样本不变，发布混音在未许可小截移除该麦', () => {
  for (const recording of recordings) {
    const stemsMap = synthesize(recording);
    const base = initialDraft(recording);
    const markOnFirstOverlap = {
      id: 'bleed-1',
      mic: recording.tracks[0].id,
      intruder: recording.tracks[1].id,
      start: 3000,
      end: 5000
    };
    const marked = { ...base, bleeds: [markOnFirstOverlap] };
    const originalPlain = render(compile(recording, base.grants, base.cuts, 'original', []), stemsMap);
    const originalMarked = render(compile(recording, base.grants, base.cuts, 'original', marked.bleeds), stemsMap);
    assert.deepEqual(originalMarked.samples, originalPlain.samples, recording.id + ' 原带校对必须保持实况');

    const publicPlain = render(compile(recording, base.grants, base.cuts, 'public', []), stemsMap);
    const publicMarked = render(compile(recording, base.grants, base.cuts, 'public', marked.bleeds), stemsMap);
    assert.notDeepEqual(publicMarked.samples, publicPlain.samples, recording.id + ' 标记应改变发布混音');

    const release = prepareRelease(recording, marked, stemsMap);
    const view = new DataView(release.bytes);
    for (let i = 0; i < publicMarked.samples.length; i += 1) {
      assert.equal(view.getInt16(44 + i * 2, true), int16Of(publicMarked.samples[i]));
    }
  }

  // 木窗项目的具体时刻：3200ms 处阿芹的麦被老周串声且老周许可从 3500 才开始
  const windowRec = recordings[0];
  const windowStems = synthesize(windowRec);
  const base = initialDraft(windowRec);
  const marked = { ...base, bleeds: [{ id: 'bleed-1', mic: 'qin', intruder: 'zhou', start: 3000, end: 5000 }] };
  const publicMarked = render(compile(windowRec, base.grants, base.cuts, 'public', marked.bleeds), windowStems);
  const frame = frameAt(3200);
  assert.equal(publicMarked.samples[frame], 0);
  const publicPlain = render(compile(windowRec, base.grants, base.cuts, 'public', []), windowStems);
  assert.ok(Math.abs(publicPlain.samples[frame]) > 0);
});
