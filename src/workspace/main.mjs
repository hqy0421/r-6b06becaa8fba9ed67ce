import { recordings, synthesize, framesPerMs } from '../fixtures/catalog.mjs';
import { canonicalRanges, parseRange } from '../consent/ranges.mjs';
import { bleedSlices, nextBleedId, normalizeBleeds } from '../consent/bleed.mjs';
import { appendCut, moveCut } from '../edit/cuts.mjs';
import { bookmarkShelf } from '../edit/bookmarks.mjs';
import { compile, coverage, partition, render, waveform } from '../audio/mix.mjs';
import { Player } from '../playback/player.mjs';
import { downloadRelease, prepareRelease } from '../release/wav.mjs';
import { restoreDrafts, serializeDrafts, storageKey } from './drafts.mjs';
import { bookmarkDesk } from './bookmark-desk.mjs';
import { copiesDesk } from './copies-desk.mjs';
import { cueDesk } from './cue-desk.mjs';
import { levelsDesk } from './levels-desk.mjs';
import { copyShelf } from './library.mjs';
import { monitorDesk } from './monitor-desk.mjs';
import { setupOffline } from './offline.mjs';
import { releaseDesk } from './release-desk.mjs';
import { spectrumDesk } from './spectrum-desk.mjs';
import { timelineDesk } from './timeline-desk.mjs';
import { waveDesk } from './wave-desk.mjs';
import { wavDesk } from './wav-desk.mjs';

const byId = id => document.getElementById(id);
const seconds = ms => (ms / 1000).toFixed(3);
const rangeLabel = ([start, end]) => seconds(start) + '–' + seconds(end) + ' 秒';
let recording = recordings[0];
let drafts;
let stems;
let pending = 0;

const player = new Player(
  (elapsed, source) => {
    byId('position').textContent = '播放 ' + seconds(elapsed)
      + ' 秒 · 原带 ' + (source ? seconds(source.sourceMs) + ' 秒' : '—');
  },
  () => stopPlayback('试听结束')
);

function showError(message) {
  byId('error-text').textContent = message;
  byId('error').hidden = !message;
}

function stopPlayback(message = '等待试听') {
  pending += 1;
  player.stop();
  byId('status').textContent = message;
  byId('position').textContent = '原带 · —';
  byId('stop').disabled = true;
}

function showSelection(start, end) {
  byId('clip-start').value = seconds(start);
  byId('clip-end').value = seconds(end);
}

function currentRange(prefix) {
  return parseRange(byId(prefix + '-start').value, byId(prefix + '-end').value, recording.durationMs);
}

function names(ids) {
  return ids.map(id => recording.tracks.find(track => track.id === id).name).join('、');
}

function paintBleedBand(context, mark, scale, top, row) {
  const x = scale * mark.start;
  const bandWidth = Math.max(2, scale * (mark.end - mark.start));
  context.save();
  context.beginPath();
  context.rect(x, top + 1, bandWidth, row - 2);
  context.clip();
  context.fillStyle = 'rgba(190, 122, 44, 0.22)';
  context.fillRect(x, top, bandWidth, row);
  context.strokeStyle = 'rgba(150, 88, 26, 0.5)';
  context.lineWidth = 1;
  for (let hx = x - row; hx < x + bandWidth + row; hx += 7) {
    context.beginPath();
    context.moveTo(hx, top + row);
    context.lineTo(hx + row, top);
    context.stroke();
  }
  context.restore();
  context.strokeStyle = '#a8641f';
  context.lineWidth = 1.2;
  context.strokeRect(x + .5, top + 1.5, Math.max(1, bandWidth - 1), row - 3);
  if (bandWidth > 52) {
    context.font = '600 10px system-ui, sans-serif';
    const label = '串入 ' + mark.intruderName;
    const textWidth = context.measureText(label).width;
    const tagWidth = textWidth + 8;
    const tagX = Math.min(x + 2, x + bandWidth - tagWidth - 2);
    context.fillStyle = 'rgba(255, 250, 240, 0.92)';
    context.fillRect(tagX, top + 2, tagWidth, 13);
    context.fillStyle = '#7a4413';
    context.fillText(label, tagX + 4, top + 12);
  }
}

function drawWave(canvas, tracks) {
  const width = Math.round(canvas.clientWidth * (devicePixelRatio || 1));
  if (width <= 0) return;
  canvas.width = width;
  const context = canvas.getContext('2d');
  const row = canvas.height / tracks.length;
  tracks.forEach(({ samples, color, grants, bleeds = [] }, index) => {
    const top = row * index;
    const center = top + row / 2;
    const scale = width / (samples.length / framesPerMs);
    context.fillStyle = '#e0ebde';
    for (const [start, end] of grants) {
      context.fillRect(scale * start, top, scale * (end - start), row);
    }
    for (const mark of bleeds) paintBleedBand(context, mark, scale, top, row);
    context.fillStyle = '#d4d0c3';
    context.fillRect(0, center, width, 1);
    context.fillRect(0, top + row - 1, width, 1);
    context.fillStyle = color;
    waveform(samples, Math.min(400, width)).forEach((peak, column, peaks) => {
      const half = Math.min(row * .46, peak * row * 1.4);
      const stride = width / peaks.length;
      context.fillRect(column * stride, center - half, Math.max(1, stride * .7), 2 * half);
    });
  });
}

function paint() {
  if (!drafts || !stems) return;
  const { grants, cuts, bleeds = [] } = drafts[recording.id];
  const plan = compile(recording, grants, cuts, 'public', bleeds);
  drawWave(byId('lanes'), recording.tracks.map(track => ({
    samples: stems[track.id], color: track.color, grants: grants[track.id],
    bleeds: bleeds.filter(mark => mark.mic === track.id)
      .map(mark => ({ ...mark, intruderName: names([mark.intruder]) }))
  })));
  drawWave(byId('output-wave'), [{ samples: render(plan, stems).samples, color: '#245c49', grants: [] }]);
}

function bleedStatus(mark, grants) {
  const slices = bleedSlices(grants, mark);
  const unlicensed = slices.filter(slice => !slice.licensed);
  if (!unlicensed.length) {
    return { blocked: false, text: '标记全程「' + names([mark.intruder]) + '」都有许可，这支麦保留在发布混音。' };
  }
  const ranges = unlicensed.map(slice => rangeLabel([slice.start, slice.end])).join('、');
  return {
    blocked: true,
    text: '串入者未许可小截 ' + ranges + '：这些截仅把「' + names([mark.mic]) + '」的麦移出发布混音，其他麦不受影响。'
  };
}

function renderBleeds(bleeds, grants) {
  const host = byId('bleeds');
  if (!bleeds.length) {
    host.innerHTML = '<p class="bleed-empty">还没有串声标记。听到一支麦里混进另一个人的声音时，在上方选择这支麦、串入的人和区间。</p>';
    return;
  }
  host.innerHTML = bleeds.map(mark => {
    const micTrack = recording.tracks.find(track => track.id === mark.mic);
    const status = bleedStatus(mark, grants);
    return '<div class="track bleed-mark" data-bleed="' + mark.id + '">'
      + '<strong style="--voice:' + micTrack.color + '">' + names([mark.mic]) + ' 的麦</strong>'
      + '<small>串入 ' + names([mark.intruder]) + '</small>'
      + '<div class="ranges"><button type="button" data-bleed-remove="' + mark.id
      + '" aria-label="移除' + names([mark.mic]) + '麦上的串声标记">'
      + rangeLabel([mark.start, mark.end]) + ' 串声 ×</button></div>'
      + '<p class="bleed-state' + (status.blocked ? ' is-blocked' : ' is-open') + '">' + status.text + '</p>'
      + '</div>';
  }).join('');
}

function showDraft() {
  const { grants, cuts, bleeds = [] } = drafts[recording.id];
  byId('grants').innerHTML = recording.tracks.map(track => {
    const ranges = grants[track.id].map((range, index) =>
      '<button type="button" data-track="' + track.id + '" data-grant="' + index + '" aria-label="移除'
      + track.name + ' ' + rangeLabel(range) + '许可">' + rangeLabel(range) + ' ×</button>');
    return '<div class="track"><strong style="--voice:' + track.color + '">' + track.name
      + '</strong><small>' + track.role + '</small><div class="ranges">'
      + (ranges.join('') || '<small>未获许可</small>') + '</div></div>';
  }).join('');

  renderBleeds(bleeds, grants);

  byId('regions').innerHTML = partition(recording, grants, 0, recording.durationMs, bleeds).map(region => {
    const label = !region.active.length ? '原带静音' : [
      region.kept.length ? '保留 ' + names(region.kept) : '无可发布声部',
      region.blocked.length ? '屏蔽 ' + names(region.blocked) : ''
    ].filter(Boolean).join(' · ');
    const bleedNotes = (region.bleedHits ?? []).map(hit => hit.licensed
      ? '串声 ' + names([hit.mic]) + ' 沾 ' + names([hit.intruder]) + '（对方已许可，麦保留）'
      : '串声移出 ' + names([hit.mic]) + '（沾到 ' + names([hit.intruder]) + '，对方该截未许可）');
    const detail = bleedNotes.length ? '<br><span class="region-bleed">' + bleedNotes.join('；') + '</span>' : '';
    return '<li><button type="button" data-start="' + region.start + '" data-end="' + region.end
      + '"><span class="region-time">' + rangeLabel([region.start, region.end])
      + '</span><span class="region-status">' + label + detail + '</span></button></li>';
  }).join('');

  const plan = compile(recording, grants, cuts, 'public', bleeds);
  const report = coverage(plan);
  byId('coverage').textContent = cuts.length
    ? '时长 ' + seconds(plan.durationMs) + ' 秒 · 有许可声部 ' + seconds(report.withAudio)
      + ' 秒 · 全部发声声部被屏蔽 ' + seconds(report.silenced) + ' 秒'
    : '从原带选择一段并加入成片。';
  byId('cuts').innerHTML = plan.layout.map((cut, index) =>
    '<li><div class="cut-label"><strong>成片 ' + rangeLabel([cut.outputStart, cut.outputEnd])
    + '</strong><span>原带 ' + rangeLabel([cut.start, cut.end]) + '</span></div>'
    + '<div class="cut-actions" data-cut="' + cut.id + '">'
    + '<button type="button" data-move="-1" ' + (index === 0 ? 'disabled' : '') + '>上移</button>'
    + '<button type="button" data-move="1" ' + (index === cuts.length - 1 ? 'disabled' : '') + '>下移</button>'
    + '<button type="button" data-remove>移除</button></div></li>'
  ).join('');
  byId('save-wav').disabled = !cuts.length;
  byId('play-cut').disabled = !cuts.length;
  paint();
}

function showRecording() {
  stopPlayback();
  byId('recording-title').textContent = recording.title;
  byId('recording-description').textContent = recording.description;
  byId('editor').hidden = !drafts;
  if (!drafts) return;
  byId('grant-track').replaceChildren(...recording.tracks.map(track => new Option(track.name, track.id)));
  byId('grant-form').reset();
  byId('bleed-mic').replaceChildren(...recording.tracks.map(track => new Option(track.name + ' 的麦', track.id)));
  byId('bleed-intruder').replaceChildren(...recording.tracks.map(track => new Option(track.name, track.id)));
  byId('bleed-form').reset();
  if (recording.tracks.length > 1) byId('bleed-intruder').value = recording.tracks[1].id;
  byId('source-end').textContent = seconds(recording.durationMs) + ' 秒';
  showSelection(...recording.defaultCuts[0]);
  stems = synthesize(recording);
  showDraft();
}

function commit(draft) {
  stopPlayback('草稿已更改');
  drafts = { ...drafts, [recording.id]: draft };
  try {
    localStorage.setItem(storageKey, serializeDrafts(drafts));
  } catch {
    showError('浏览器未能保存草稿。更改仍可试听和导出，关闭页面前请保留所需成片。');
  }
  showDraft();
}

function attempt(action) {
  return event => {
    event.preventDefault();
    try {
      showError('');
      action(event);
    } catch (error) {
      showError(error.message);
    }
  };
}

async function listen(cuts, mode, label) {
  stopPlayback(label + ' · 准备播放');
  const epoch = pending;
  byId('stop').disabled = false;
  try {
    const draft = drafts[recording.id];
    const audio = render(compile(recording, draft.grants, cuts, mode, draft.bleeds ?? []), stems);
    const started = await player.play(audio);
    if (epoch !== pending) return;
    if (started) byId('status').textContent = label + ' · 播放中';
    else stopPlayback();
  } catch {
    if (epoch === pending) {
      stopPlayback('试听未启动');
      showError('浏览器未能启动声音。请保持此页面在前台并再次点击试听。');
    }
  }
}

byId('recording').replaceChildren(...recordings.map(item => new Option(item.title, item.id)));
byId('recording').addEventListener('change', () => {
  recording = recordings.find(item => item.id === byId('recording').value);
  showRecording();
});
byId('grant-form').addEventListener('submit', attempt(() => {
  const draft = drafts[recording.id];
  const track = byId('grant-track').value;
  const range = currentRange('grant');
  const ranges = canonicalRanges([...draft.grants[track], range], recording.durationMs);
  commit({ ...draft, grants: { ...draft.grants, [track]: ranges } });
}));
byId('grants').addEventListener('click', attempt(event => {
  const button = event.target.closest('[data-grant]');
  if (!button) return;
  const draft = drafts[recording.id];
  const { track, grant } = button.dataset;
  const ranges = draft.grants[track].filter((_, index) => index !== Number(grant));
  commit({ ...draft, grants: { ...draft.grants, [track]: ranges } });
}));
byId('bleed-mic').addEventListener('change', () => {
  const mic = byId('bleed-mic').value;
  const intruder = byId('bleed-intruder');
  if (intruder.value === mic) {
    intruder.value = recording.tracks.find(track => track.id !== mic)?.id ?? '';
  }
});
byId('bleed-form').addEventListener('submit', attempt(() => {
  const draft = drafts[recording.id];
  const mic = byId('bleed-mic').value;
  const intruder = byId('bleed-intruder').value;
  const range = currentRange('bleed');
  const mark = { id: nextBleedId(draft.bleeds ?? []), mic, intruder, start: range[0], end: range[1] };
  const bleeds = normalizeBleeds(recording, [...(draft.bleeds ?? []), mark]);
  byId('bleed-start').value = '';
  byId('bleed-end').value = '';
  commit({ ...draft, bleeds });
}));
byId('bleeds').addEventListener('click', attempt(event => {
  const button = event.target.closest('[data-bleed-remove]');
  if (!button) return;
  const draft = drafts[recording.id];
  const bleeds = normalizeBleeds(recording,
    (draft.bleeds ?? []).filter(mark => mark.id !== button.dataset.bleedRemove));
  commit({ ...draft, bleeds });
}));
byId('regions').addEventListener('click', event => {
  const button = event.target.closest('[data-start]');
  if (button) showSelection(Number(button.dataset.start), Number(button.dataset.end));
});
byId('source-form').addEventListener('submit', attempt(() => {
  const draft = drafts[recording.id];
  const cuts = appendCut(draft.cuts, currentRange('clip'), recording.durationMs);
  commit({ ...draft, cuts });
}));
for (const [id, mode, label] of [
  ['listen-original', 'original', '内部原声'],
  ['listen-public', 'public', '发布试听']
]) {
  byId(id).addEventListener('click', attempt(() => {
    const [start, end] = currentRange('clip');
    listen([{ id: 'preview', start, end }], mode, label);
  }));
}
byId('cuts').addEventListener('click', attempt(event => {
  const button = event.target.closest('button');
  if (!button) return;
  const { cut } = button.parentElement.dataset;
  const draft = drafts[recording.id];
  const cuts = button.hasAttribute('data-remove')
    ? draft.cuts.filter(item => item.id !== cut) : moveCut(draft.cuts, cut, Number(button.dataset.move));
  commit({ ...draft, cuts });
}));
byId('stop').addEventListener('click', () => stopPlayback('试听已停止'));
byId('play-cut').addEventListener('click', attempt(() => listen(drafts[recording.id].cuts, 'public', '成片试听')));
byId('save-wav').addEventListener('click', attempt(() => {
  downloadRelease(prepareRelease(recording, drafts[recording.id], stems));
}));
byId('reset').addEventListener('click', attempt(() => {
  const defaults = restoreDrafts(recordings, null);
  localStorage.setItem(storageKey, serializeDrafts(defaults));
  drafts = defaults;
  byId('reset').hidden = true;
  showRecording();
}));

function goToSelection(start, end) {
  showSelection(start, end);
  byId('source').scrollIntoView({ block: 'start' });
  byId('clip-start').focus({ preventScroll: true });
}

function cutContext() {
  try {
    return currentRange('clip');
  } catch {
    return recording.defaultCuts[0];
  }
}

const desk = byId('workshop');
const notebooks = () => bookmarkShelf(localStorage, recordings);
function currentDraft() {
  return drafts[recording.id];
}
const workbenches = {
  'tool-bookmarks': () => bookmarkDesk(desk, recording, notebooks(), cutContext(), goToSelection),
  'tool-copies': () => copiesDesk(desk, recording, currentDraft(), copyShelf(localStorage, recordings), commit),
  'tool-cues': () => cueDesk(desk, recording, currentDraft(), cutContext(), goToSelection),
  'tool-levels': () => levelsDesk(desk, recording, currentDraft(), stems),
  'tool-release': () => releaseDesk(desk, recording, currentDraft(), notebooks(), goToSelection),
  'tool-wave': () => waveDesk(desk, recording, currentDraft(), stems, cutContext(), goToSelection, (start, end, mode) => {
    listen([{ id: 'zoom-preview', start, end }], mode, mode === 'original' ? '内部原声' : '发布试听');
  }),
  'tool-monitor': () => monitorDesk(desk),
  'tool-wav': () => wavDesk(desk),
  'tool-spectrum': () => spectrumDesk(desk, recording, currentDraft(), stems, cutContext()),
  'tool-timeline': () => timelineDesk(desk, recording, currentDraft(), goToSelection),
};
for (const [id, action] of Object.entries(workbenches)) {
  byId(id).addEventListener('click', attempt(() => {
    if (!drafts || desk.open) return;
    stopPlayback();
    action();
    desk.showModal();
  }));
}
window.addEventListener('resize', paint);

try {
  drafts = restoreDrafts(recordings, localStorage.getItem(storageKey));
} catch {
  showError('草稿无法读取。可用合成示例重新开始，原浏览器草稿会被覆盖。');
  byId('reset').hidden = false;
}
showRecording();
setupOffline(byId('offline-status'), byId('offline-update'), () => {
  try {
    if (!drafts) return false;
    localStorage.setItem(storageKey, serializeDrafts(drafts));
    return true;
  } catch {
    showError('草稿保存失败。请保留所需的剪辑副本后再更新。');
    return false;
  }
});
