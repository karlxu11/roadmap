export type PrintMetric = { distance: number; duration: number };
type RouteMetric = { distance?: number; duration?: number };
export type PrintLeg<TStop extends { id: string }> = { from: TStop; to: TStop; key: string };

function hasPrintMetric(metric: RouteMetric | undefined | null): metric is PrintMetric {
  return Boolean(metric && typeof metric.distance === "number" && typeof metric.duration === "number"
    && Number.isFinite(metric.distance) && Number.isFinite(metric.duration)
    && metric.distance >= 0 && metric.duration >= 0);
}

export function collectPrintLegs<TStop extends { id: string }>(
  roadbook: { days: Array<{ stops: TStop[] }> },
  keyForLeg: (from: TStop, to: TStop) => string,
): PrintLeg<TStop>[] {
  return roadbook.days.flatMap((day) => day.stops.slice(0, -1).map((from, index) => {
    const to = day.stops[index + 1];
    return { from, to, key: keyForLeg(from, to) };
  }));
}

export function readPrintMetrics<TStop extends { id: string }>(
  legs: PrintLeg<TStop>[],
  cachedLegs: Record<string, RouteMetric>,
  sharedLegs?: Record<string, RouteMetric> | null,
): Record<string, PrintMetric> {
  return Object.fromEntries(legs.flatMap(({ from, key }) => {
    // 分享快照独立于浏览器缓存，也不需要访问地图服务。
    const metric = sharedLegs ? sharedLegs[from.id] : cachedLegs[key];
    return hasPrintMetric(metric) ? [[key, { distance: metric.distance, duration: metric.duration }]] : [];
  }));
}

export async function preparePrintMetrics<TStop extends { id: string }, TMetric extends RouteMetric>({
  legs, cachedLegs, sharedLegs, isFresh, requestLeg, concurrency = 4, onProgress,
}: {
  legs: PrintLeg<TStop>[];
  cachedLegs: Record<string, TMetric>;
  sharedLegs?: Record<string, RouteMetric> | null;
  isFresh: (metric: TMetric | undefined) => boolean;
  requestLeg: (leg: PrintLeg<TStop>) => Promise<TMetric | null>;
  concurrency?: number;
  onProgress?: (completed: number, total: number) => void;
}) {
  const uniqueLegs = [...new Map(legs.map((leg) => [leg.key, leg])).values()];
  const metrics = readPrintMetrics(legs, cachedLegs, sharedLegs);
  if (sharedLegs) {
    return { metrics, missingCount: uniqueLegs.filter(({ key }) => !metrics[key]).length };
  }

  const missingLegs = uniqueLegs.filter(({ key }) => !metrics[key] || !isFresh(cachedLegs[key]));
  // 过期指标不能作为本次计算成功的结果。
  missingLegs.forEach(({ key }) => { delete metrics[key]; });
  let completed = uniqueLegs.length - missingLegs.length;
  let nextIndex = 0;
  onProgress?.(completed, uniqueLegs.length);
  const worker = async () => {
    while (nextIndex < missingLegs.length) {
      const leg = missingLegs[nextIndex++];
      try {
        const metric = await requestLeg(leg);
        if (hasPrintMetric(metric)) metrics[leg.key] = { distance: metric.distance, duration: metric.duration };
      } catch {
        // 保留已完成的路段，让下一次导出只重试缺失部分。
      }
      onProgress?.(++completed, uniqueLegs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), missingLegs.length) }, worker));
  return { metrics, missingCount: uniqueLegs.filter(({ key }) => !metrics[key]).length };
}
