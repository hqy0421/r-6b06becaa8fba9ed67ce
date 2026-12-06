import { compile } from "../audio/mix.mjs";

export const modeLabels = {
  quiet: "原带无发声", open: "有许可发声", masked: "部分发声被屏蔽", closed: "全部发声被屏蔽",
};

function regionMode(segment) {
  if (!segment.active.length) return "quiet";
  if (!segment.kept.length) return "closed";
  if (segment.blocked.length) return "masked";
  return "open";
}

export function releaseTimeline(recording, draft) {
  const plan = compile(recording, draft.grants, draft.cuts, 'public', draft.bleeds ?? []);
  const table = new Map(recording.tracks.map(track => [track.id, track.name]));
  const byCut = new Map(plan.layout.map(clip => [clip.id, { ...clip, segments: [] }]));
  const bleedKey = hits => [...new Set((hits ?? [])
    .filter(hit => !hit.licensed)
    .map(hit => hit.mic + '|' + hit.intruder))].sort().join(';');
  for (const region of plan.regions) {
    const group = byCut.get(region.cutId);
    const original = group.segments.at(-1);
    const mode = regionMode(region);
    const kept = region.kept.map(id => table.get(id));
    const blocked = region.blocked.map(id => table.get(id));
    const bleed = (region.bleedHits ?? [])
      .filter(hit => !hit.licensed && region.bleedMuted.includes(hit.mic))
      .map(hit => ({ mic: table.get(hit.mic), intruder: table.get(hit.intruder) }));
    const signature = bleedKey(region.bleedHits);
    if (original && original.mode === mode && original.end === region.start &&
        original.kept.join("\0") === kept.join("\0") && original.blocked.join("\0") === blocked.join("\0") &&
        original.bleedSignature === signature) {
      original.end = region.end;
      original.outputEnd = region.outputEnd;
    } else {
      group.segments.push({
        start: region.start, end: region.end, outputStart: region.outputStart, outputEnd: region.outputEnd,
        mode, kept, blocked, bleed, bleedSignature: signature, cutId: region.cutId,
      });
    }
  }
  return { duration: plan.durationMs, cuts: [...byCut.values()] };
}

export function visibleSegments(timeline, selectedCut, selectedStatus) {
  return timeline.cuts.filter(cut => !selectedCut || cut.id === selectedCut)
    .flatMap(cut => cut.segments.filter(segment => !selectedStatus || segment.mode === selectedStatus));
}
