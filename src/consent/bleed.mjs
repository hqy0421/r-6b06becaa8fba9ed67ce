import { covers, validRange } from './ranges.mjs';

// 一条串声标记只描述一支被串入的麦（mic）与一个串入者（intruder），
// 区间为毫秒整数、含起点不含终点，与许可区间约定一致。
export const maxBleedMarks = 32;

export function normalizeBleeds(recording, bleeds) {
  if (!Array.isArray(bleeds) || bleeds.length > maxBleedMarks) {
    throw new RangeError('串声标记数量或格式无效。');
  }
  const trackIds = new Set(recording.tracks.map(track => track.id));
  const seen = new Set();
  return bleeds.map(mark => {
    if (!mark || typeof mark !== 'object' || Array.isArray(mark)) {
      throw new RangeError('串声标记无效。');
    }
    const { id, mic, intruder, start, end } = mark;
    if (typeof id !== 'string' || !/^bleed-\d+$/.test(id) || seen.has(id)) {
      throw new RangeError('串声标记的身份无效或重复。');
    }
    seen.add(id);
    if (!trackIds.has(mic) || !trackIds.has(intruder) || mic === intruder) {
      throw new RangeError('串声标记需要选择一支沾串声的麦和另一个串入的人。');
    }
    if (!validRange([start, end], recording.durationMs)) {
      throw new RangeError('串声区间须在录音范围内，结束须晚于开始（精确到毫秒）。');
    }
    return { id, mic, intruder, start, end };
  });
}

export function nextBleedId(bleeds) {
  const occupied = new Set((bleeds ?? []).map(mark => mark.id));
  let suffix = 1;
  while (occupied.has('bleed-' + suffix)) suffix += 1;
  return 'bleed-' + suffix;
}

export function markRange(mark) {
  return [[mark.start, mark.end]];
}

// 把一条标记按串入者的许可边界切成恒定许可状态的小截。
// 每截返回 { start, end, licensed }，licensed 表示该时刻串入者是否有许可。
export function bleedSlices(grants, mark) {
  const edges = new Set([mark.start, mark.end]);
  for (const [first, last] of grants?.[mark.intruder] ?? []) {
    if (mark.start < first && first < mark.end) edges.add(first);
    if (mark.start < last && last < mark.end) edges.add(last);
  }
  const times = [...edges].sort((a, b) => a - b);
  return times.slice(0, -1).map((start, index) => {
    const end = times[index + 1];
    return { start, end, licensed: covers(grants?.[mark.intruder] ?? [], start) };
  });
}

export function unlicensedBleedSlices(grants, mark) {
  return bleedSlices(grants, mark).filter(slice => !slice.licensed);
}

// 时刻 timeMs 落在哪些标记上（按被串麦筛选）。
export function coveringBleeds(bleeds, micId, timeMs) {
  return (bleeds ?? []).filter(mark => mark.mic === micId && covers(markRange(mark), timeMs));
}

// 发布混音中，时刻 timeMs 必须移出的麦：
// 只要某条覆盖该时刻的串声标记的串入者此刻没有许可，沾声的麦就被移出。
// 麦自身的许可由分区的 kept 判定另行叠加，这里只负责串声规则。
export function bleedMutedMics(bleeds, grants, timeMs) {
  const muted = new Set();
  for (const mark of bleeds ?? []) {
    if (covers(markRange(mark), timeMs) && !covers(grants?.[mark.intruder] ?? [], timeMs)) {
      muted.add(mark.mic);
    }
  }
  return [...muted];
}
