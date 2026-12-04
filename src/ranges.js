// 物理地址 / 页帧号(PFN) 与半开区间 [start, end) 工具。
// 所有坐标既可以是字节地址，也可以是 PFN；调用方需保持同一坐标系。

export class CxlScenarioError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'CxlScenarioError';
    if (details !== undefined) this.details = details;
  }
}

export function parseAddress(value, field = 'address') {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new CxlScenarioError(`字段 ${field} 必须是非负安全整数地址，收到 ${String(value)}`);
    }
    return value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    let parsed;
    if (/^0x[0-9a-fA-F]+$/.test(text)) {
      parsed = Number.parseInt(text, 16);
    } else if (/^\d+$/.test(text)) {
      parsed = Number.parseInt(text, 10);
    } else {
      throw new CxlScenarioError(`字段 ${field} 地址格式无效: ${value}（支持十进制或 0x 十六进制）`);
    }
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new CxlScenarioError(`字段 ${field} 地址超出安全整数范围: ${value}`);
    }
    return parsed;
  }
  throw new CxlScenarioError(`字段 ${field} 必须是数字或字符串形式的地址`);
}

export function formatAddress(address) {
  return `0x${address.toString(16).toUpperCase().padStart(8, '0')}`;
}

// 把任意 [start,end) 字节范围规范化为页对齐的 PFN 半开区间，
// 未对齐端点会向外取整到覆盖的页面。
export function normalizePageRange(raw, pageSize, field) {
  if (!raw || typeof raw !== 'object') {
    throw new CxlScenarioError(`字段 ${field} 必须是 { start, end } 范围对象`);
  }
  const start = parseAddress(raw.start, `${field}.start`);
  const end = parseAddress(raw.end, `${field}.end`);
  if (end <= start) {
    throw new CxlScenarioError(`字段 ${field} 的 end 必须大于 start: ${formatAddress(start)} -> ${formatAddress(end)}`);
  }
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new CxlScenarioError('pageSize 必须是正整数');
  }
  const pfnStart = Math.floor(start / pageSize);
  const pfnEnd = Math.ceil(end / pageSize);
  return {
    start: pfnStart * pageSize,
    end: pfnEnd * pageSize,
    pfnStart,
    pfnEnd,
    pages: pfnEnd - pfnStart,
    rawStart: start,
    rawEnd: end,
    aligned: start === pfnStart * pageSize && end === pfnEnd * pageSize,
  };
}

export function intersectRanges(a, b) {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return end > start ? { start, end } : null;
}

// 合并相交或相邻的半开区间，返回 [{ start, end }]（输入坐标系）。
export function mergeIntervals(intervals) {
  const sorted = intervals
    .map((interval) => [interval.start, interval.end])
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last.end) {
      last.end = Math.max(last.end, end);
    } else {
      merged.push({ start, end });
    }
  }
  return merged;
}

// 从 base 区间中挖去 cuts 覆盖的部分，返回剩余片段。
export function subtractIntervals(base, cuts) {
  let pieces = [{ start: base.start, end: base.end }];
  for (const cut of mergeIntervals(cuts)) {
    const next = [];
    for (const piece of pieces) {
      if (cut.end <= piece.start || cut.start >= piece.end) {
        next.push(piece);
        continue;
      }
      if (cut.start > piece.start) {
        next.push({ start: piece.start, end: Math.min(cut.start, piece.end) });
      }
      if (cut.end < piece.end) {
        next.push({ start: Math.max(cut.end, piece.start), end: piece.end });
      }
    }
    pieces = next.filter((piece) => piece.end > piece.start);
  }
  return pieces;
}

function sameStringList(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * 扫描线分段：把一组带原因的半开区间切成原子段，
 * 每段携带该坐标上所有活跃原因与来源引用。
 * 输入坐标统一为 PFN（整数），输出也是 PFN 坐标。
 */
export function segmentReasoned(items) {
  const events = [];
  items.forEach((item, index) => {
    if (!item || item.end <= item.start) return;
    const key = item.key ?? `${item.reason ?? 'range'}#${index}`;
    events.push({ x: item.start, delta: 1, key, reason: item.reason, ref: item.ref });
    events.push({ x: item.end, delta: -1, key });
  });
  events.sort((a, b) => a.x - b.x);

  const groups = new Map();
  for (const event of events) {
    if (!groups.has(event.x)) groups.set(event.x, []);
    groups.get(event.x).push(event);
  }

  const active = new Map();
  const segments = [];
  let cursor = null;
  for (const x of [...groups.keys()].sort((a, b) => a - b)) {
    if (cursor !== null && x > cursor && active.size > 0) {
      const reasons = [...new Set([...active.values()].map((entry) => entry.reason).filter(Boolean))].sort();
      const refs = [...new Set([...active.values()].map((entry) => entry.ref).filter((ref) => ref !== undefined && ref !== null))].sort();
      segments.push({ start: cursor, end: x, reasons, refs });
    }
    for (const event of groups.get(x)) {
      if (event.delta > 0) {
        active.set(event.key, { reason: event.reason, ref: event.ref });
      } else {
        active.delete(event.key);
      }
    }
    cursor = x;
  }

  // 合并相邻且原因集合完全相同的段，让报告更易读。
  const merged = [];
  for (const segment of segments) {
    const last = merged[merged.length - 1];
    if (last && last.end === segment.start && sameStringList(last.reasons, segment.reasons)) {
      last.end = segment.end;
      for (const ref of segment.refs) if (!last.refs.includes(ref)) last.refs.push(ref);
      last.refs.sort();
    } else {
      merged.push({ ...segment, reasons: [...segment.reasons], refs: [...segment.refs] });
    }
  }
  return merged;
}

export function pfnSegmentsToByteSegments(segments, pageSize) {
  return segments.map((segment) => ({
    start: segment.start * pageSize,
    end: segment.end * pageSize,
    pages: segment.end - segment.start,
    reasons: [...segment.reasons],
    refs: [...segment.refs],
  }));
}

export function byteRangeOf(range) {
  return { start: range.start, end: range.end, pages: range.pages ?? (range.end - range.start) };
}
