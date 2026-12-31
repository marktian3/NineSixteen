import { TimelineSegment } from './types';

export interface TimelineSlice {
  segment: TimelineSegment;
  /** Start in edited timeline coordinates */
  timelineStart: number;
  /** End in edited timeline coordinates */
  timelineEnd: number;
  /** Start in original recorded source media */
  sourceStart: number;
  /** End in original recorded source media */
  sourceEnd: number;
}

/**
 * Recomputes contiguous edited timeline coordinates (`startTime..endTime`)
 * from each segment's `sourceStart..sourceEnd` duration.
 */
export function packTimelineSegments(
  segments: TimelineSegment[]
): { segments: TimelineSegment[]; duration: number } {
  let cursor = 0;
  const packed = segments.map((seg) => {
    const dur = Math.max(0.05, seg.sourceEnd - seg.sourceStart);
    const startTime = cursor;
    const endTime = cursor + dur;
    cursor = endTime;
    return {
      ...seg,
      startTime,
      endTime,
    };
  });
  return { segments: packed, duration: cursor };
}

/**
 * Maps an edited timeline timestamp (`0..editedDuration`) to the corresponding
 * timestamp in the original recorded source media.
 */
export function mapTimelineToSource(
  segments: TimelineSegment[],
  timelineSec: number
): { segment: TimelineSegment; sourceTime: number } | null {
  if (segments.length === 0) return null;
  const clamped = Math.max(0, timelineSec);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (clamped <= seg.endTime || i === segments.length - 1) {
      const offset = Math.max(0, Math.min(seg.endTime - seg.startTime, clamped - seg.startTime));
      return {
        segment: seg,
        sourceTime: Math.min(seg.sourceEnd, seg.sourceStart + offset),
      };
    }
  }
  const last = segments[segments.length - 1];
  return { segment: last, sourceTime: last.sourceEnd };
}

/**
 * Returns the ordered source-media slices intersecting `[rangeStart, rangeEnd]`
 * in edited timeline coordinates.
 */
export function collectTimelineSlices(
  segments: TimelineSegment[],
  rangeStart: number,
  rangeEnd: number
): TimelineSlice[] {
  if (segments.length === 0 || rangeEnd <= rangeStart) return [];
  const slices: TimelineSlice[] = [];

  for (const seg of segments) {
    const overlapStart = Math.max(rangeStart, seg.startTime);
    const overlapEnd = Math.min(rangeEnd, seg.endTime);
    if (overlapEnd - overlapStart <= 0.0005) continue;

    const offsetInSeg = overlapStart - seg.startTime;
    const sliceDur = overlapEnd - overlapStart;
    slices.push({
      segment: seg,
      timelineStart: overlapStart,
      timelineEnd: overlapEnd,
      sourceStart: seg.sourceStart + offsetInSeg,
      sourceEnd: Math.min(seg.sourceEnd, seg.sourceStart + offsetInSeg + sliceDur),
    });
  }

  return slices;
}

/**
 * Adjacent segments can only be merged back into one continuous clip if they
 * are contiguous in the original source media (no ripple-deleted gap between them).
 */
export function areSegmentsContiguousInSource(
  left: TimelineSegment,
  right: TimelineSegment
): boolean {
  return Math.abs(left.sourceEnd - right.sourceStart) < 0.05;
}
