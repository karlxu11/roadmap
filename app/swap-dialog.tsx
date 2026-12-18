"use client";

import { useEffect, useRef, useState } from "react";
import { isNioSwap, type SwapStation } from "./nio";
import { legCacheKey, type CachedLeg } from "./prepare-share-routes";
import { defaultSwapSettings, planSwapOptions, SwapPlanError, validateSwapSettings, type ExcludedSwap, type SwapPlan, type SwapSettings } from "./swap-planner";
import type { RoutePoint } from "./route-projection";

const fields = [
  ["rangeKm", "满电实际续航", "公里", 50, 1500],
  ["start", "出发电量", "%", 1, 100],
  ["reserve", "最低预留", "%", 0, 99],
  ["afterSwap", "换电后电量", "%", 1, 100],
  ["minutes", "每站停留", "分钟", 5, 60],
] as const;

const factorPresets = [
  [100, "夏季高速"],
  [85, "冬季"],
  [90, "满载"],
  [75, "冬季满载"],
] as const;

type SwapOption = Awaited<ReturnType<typeof planSwapOptions>>[number];
type SwapDiagnosis = NonNullable<InstanceType<typeof SwapPlanError>["diagnosis"]>;

function savedSettings(key: string): SwapSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (saved && !validateSwapSettings(saved)) return saved;
  } catch { /* Browser storage may be disabled. */ }
  return defaultSwapSettings;
}

function fetchStations(signal: AbortSignal): Promise<{ points: RoutePoint[] }>;
function fetchStations(signal: AbortSignal, point: RoutePoint): Promise<{ station: SwapStation | null }>;
async function fetchStations(signal: AbortSignal, point?: RoutePoint) {
  const response = await fetch("/api/nio/swap-stations" + (point ? "?location=" + point.join(",") : ""), { signal });
  if (response.status === 503) throw new Error("请在「配置地图」中设置高德 Web 服务 Key，再匹配换电站。");
  if (!response.ok) throw new Error(point ? "高德站点查询失败，请检查地图配置或稍后重试。" : "蔚来加电地图暂时不可用，请稍后重试。");
  return response.json();
}

function change(value: number, unit: string) {
  return `${value > 0 ? "+" : ""}${value} ${unit}`;
}

function percentText(arrival: SwapPlan["arrivals"][number]) {
  const { percent, percentLow, percentHigh } = arrival;
  return Number.isFinite(percentLow) && Number.isFinite(percentHigh)
    ? `${Math.floor(percentLow)}–${Math.floor(percentHigh)}%`
    : `${Math.floor(percent)}%`;
}

function etaText(minutes: number) {
  const total = Math.round(minutes);
  return total >= 60 ? `出发后约 ${Math.floor(total / 60)} 小时 ${total % 60} 分钟` : `出发后约 ${total} 分钟`;
}

export function SwapDialog({ stops, day, storageKey, getRoute, onClose, onApply }: {
  stops: SwapStation[];
  day: number;
  storageKey: string;
  getRoute: (from: SwapStation, to: SwapStation) => Promise<CachedLeg | null>;
  onClose: () => void;
  onApply: (plan: SwapPlan, minutes: number, routes: Map<string, CachedLeg>) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const routes = useRef(new Map<string, CachedLeg>());
  const matches = useRef(new Map<string, SwapStation | null>());
  const [settings, setSettings] = useState(() => savedSettings(storageKey));
  const [options, setOptions] = useState<SwapOption[]>([]);
  const [selectedId, setSelectedId] = useState<SwapOption["id"] | null>(null);
  const [diagnosis, setDiagnosis] = useState<SwapDiagnosis | null>(null);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [excluded, setExcluded] = useState<ExcludedSwap[]>([]);
  const plan: SwapPlan | null = options.find(option => option.id === selectedId)?.plan ?? options[0]?.plan ?? null;
  const existing = stops.slice(1, -1).filter(s => isNioSwap(s.name)).length;
  const issue = validateSwapSettings(settings);
  const factor = settings.factor ?? 100;
  const effectiveRangeKm = settings.rangeKm * factor / 100;
  const firstKm = effectiveRangeKm * (settings.start - settings.reserve) / 100;
  const nextKm = effectiveRangeKm * (settings.afterSwap - settings.reserve) / 100;

  function clearResult() {
    setOptions([]);
    setSelectedId(null);
    setDiagnosis(null);
    setError("");
    setExcluded([]);
  }

  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => {
      active.current?.abort();
      modal?.close();
    };
  }, []);

  async function calculate(skip: ExcludedSwap[] = [], effective: SwapSettings = settings) {
    if (validateSwapSettings(effective) || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setError("");
    setDiagnosis(null);
    setOptions([]);
    setExcluded(skip);
    setProgress("正在读取当天的驾驶路线…");
    try {
      try { localStorage.setItem(storageKey, JSON.stringify(effective)); } catch { /* Optional preference. */ }
      const result = await planSwapOptions(stops, effective, {
        async route(from, to) {
          signal.throwIfAborted();
          const key = legCacheKey(from, to);
          const leg = routes.current.get(key) ?? await getRoute(from, to);
          signal.throwIfAborted();
          if (!leg || typeof leg.distance !== "number" || !Number.isFinite(leg.distance) || leg.distance < 0
            || typeof leg.duration !== "number" || !Number.isFinite(leg.duration) || leg.duration < 0)
            throw new Error(`无法计算「${from.name}」到「${to.name}」的路线，请检查高德配置后重试。`);
          routes.current.set(key, leg);
          return { distance: leg.distance, duration: leg.duration, path: leg.path };
        },
        async points() {
          signal.throwIfAborted();
          setProgress("正在从蔚来加电地图筛选沿途换电站…");
          const data = await fetchStations(signal);
          return data.points;
        },
        async match(point) {
          signal.throwIfAborted();
          setProgress("正在用高德核对站点、绕行里程和到站电量…");
          const key = point.join(",");
          if (!matches.current.has(key)) {
            const data = await fetchStations(signal, point);
            matches.current.set(key, data.station);
          }
          return matches.current.get(key) ?? null;
        },
      }, skip);
      if (!signal.aborted) {
        if (!result.length) throw new Error("未找到可行的换电方案，请调整设置后重试。");
        setOptions(result);
        // Keep the option being viewed across 换一站/全部重算 when it still exists.
        setSelectedId(current => result.some(option => option.id === current) ? current : result[0].id);
      }
    } catch (err) {
      if (!signal.aborted) {
        setError(err instanceof Error && !(err instanceof TypeError) ? err.message : "地图服务连接失败，请稍后重试。");
        const found = err instanceof SwapPlanError ? err.diagnosis
          : (err as { diagnosis?: SwapDiagnosis } | null)?.diagnosis;
        setDiagnosis(found ?? null);
      }
    } finally {
      if (!signal.aborted) setProgress("");
      active.current = null;
    }
  }

  function applyRemedy(patch: SwapDiagnosis["remedies"][number]["patch"]) {
    const merged = { ...settings, ...patch };
    setSettings(merged);
    // Preserve 换一站 exclusions so a remedy does not resurrect a rejected station.
    void calculate(excluded, merged);
  }

  return (
    <dialog ref={dialog} className="modal-card swap-dialog" aria-labelledby="swap-title" onCancel={onClose}>
      <div className="modal-head">
        <div>
          <div className="eyebrow">DAY {String(day).padStart(2, "0")} / NIO POWER</div>
          <h2 id="swap-title">蔚来换电规划</h2>
        </div>
        <button className="modal-close" type="button" onClick={onClose} aria-label="关闭换电规划">×</button>
      </div>
      <div className="swap-body">
        <p className="swap-trip">{stops[0].name} → {stops.at(-1)?.name}</p>
        <p>请按实际路况填写续航。{existing ? `当天已有 ${existing} 个蔚来换电站，按到站换电计算，保留原停留时间。` : "途中的普通充电站不计入补能。"}</p>
        <fieldset className="swap-fields" disabled={Boolean(progress)}>
          {fields.map(([key, label, unit, min, max]) => (
            <label key={key}>{label}
              <span><input type="number" aria-label={label} inputMode="numeric" min={min} max={max} required
                value={Number.isNaN(settings[key]) ? "" : settings[key]}
                onChange={e => {
                  setSettings({ ...settings, [key]: e.currentTarget.valueAsNumber });
                  clearResult();
                }} />{unit}</span>
            </label>
          ))}
        </fieldset>
        <fieldset className="swap-fields swap-extra-fields" disabled={Boolean(progress)}>
          <label>能耗系数
            <span><select aria-label="能耗系数" value={factor}
              onChange={e => {
                setSettings({ ...settings, factor: Number(e.currentTarget.value) });
                clearResult();
              }}>
              {factorPresets.map(([value, label]) => (
                <option key={value} value={value}>{label} {value}%</option>
              ))}
              {!factorPresets.some(([value]) => value === factor) &&
                <option value={factor}>自定义 {factor}%</option>}
            </select></span>
          </label>
          <label>出发时间（可选）
            <span><input type="time" aria-label="出发时间" value={settings.departure ?? ""}
              onChange={e => {
                setSettings({ ...settings, departure: e.currentTarget.value || undefined });
                clearResult();
              }} /></span>
          </label>
        </fieldset>
        {issue ? <p className="swap-warning" role="alert">{issue}</p> :
          <div className="swap-range">{factor !== 100 && <>按能耗系数 {factor}% 折算，</>}预留 {settings.reserve}% 后，首段可行驶约 <b>{Math.floor(firstKm)} 公里</b>，换电后约 <b>{Math.floor(nextKm)} 公里</b>。</div>}
        <div role="status">{progress && <p><span className="service-loading-dot" /> {progress}</p>}</div>
        {error && <p className="swap-warning" role="alert">{error}</p>}
        {diagnosis && <div className="swap-diagnosis">
          <strong>还差约 {Number(diagnosis.gapKm.toFixed(1))} 公里</strong>
          {diagnosis.remedies.length > 0 && <>
            <p>可以试试以下调整，点按后按新设置重新规划：</p>
            <div className="swap-remedies">
              {diagnosis.remedies.map((remedy, i) => (
                <button key={i} type="button" disabled={Boolean(progress)}
                  onClick={() => applyRemedy(remedy.patch)}>{remedy.label}</button>
              ))}
            </div>
          </>}
        </div>}
        {options.length > 1 && <div className="swap-options" role="tablist" aria-label="换电方案">
          {options.map(option => (
            <button key={option.id} type="button" role="tab"
              aria-selected={option.plan === plan}
              className={option.plan === plan ? "swap-option active" : "swap-option"}
              onClick={() => setSelectedId(option.id)}>
              <strong>{option.label}</strong>
              <small>{option.plan.additions.length} 次换电 · 绕行 {change(Number((option.plan.distanceChange / 1000).toFixed(1)), "公里")} · 最低电量 {Math.floor(option.plan.minPercent ?? Math.min(...option.plan.arrivals.map(a => a.percent)))}%</small>
            </button>
          ))}
        </div>}
        {plan && <>
          <div className="swap-summary" role="status">
            <strong>{plan.additions.length ? `建议增加 ${plan.additions.length} 个换电站` : "无需新增换电站"} · 预计抵达终点剩余 {percentText(plan.arrivals.at(-1)!)} · 最低电量 {Math.floor(plan.minPercent ?? Math.min(...plan.arrivals.map(a => a.percent)))}%</strong>
            <span>当天 {(plan.distance / 1000).toFixed(1)} 公里{plan.additions.length > 0 &&
              ` · 较原路线 ${change(Number((plan.distanceChange / 1000).toFixed(1)), "公里")} · 含停留 ${change(Math.round(plan.timeChange / 60), "分钟")}`}</span>
          </div>
          <ol className="swap-list" aria-label="沿途换电站和终点">
            {plan.arrivals.map((arrival, i) => {
              const { station, distance, addition } = arrival;
              return (
              <li key={i}>
                <div>
                  <strong><span>{addition ? "新增" : i === plan.arrivals.length - 1 ? "终点" : "已有"}</span>{station.name}</strong>
                  {addition && stops.length > 2 && <small>插在「{stops[addition.after].name}」和「{stops[addition.after + 1].name}」之间</small>}
                  {addition && <small>{station.area}</small>}
                  <small>本段 {(distance / 1000).toFixed(1)} 公里 · 预计到达电量 <b>{percentText(arrival)}</b>
                    {arrival.clock ? <> · 预计 <b>{arrival.clock}</b> 到达</>
                      : Number.isFinite(arrival.etaMinutes) && <> · {etaText(arrival.etaMinutes)}</>}</small>
                </div>
                {addition && <button type="button" onClick={() => void calculate([...excluded, { name: addition.station.name, point: addition.point, station: [addition.station.lng, addition.station.lat] }])}>换一站</button>}
              </li>
              );
            })}
          </ol>
        </>}
        <p className="swap-foot">候选站来自<a href="https://www.nio.cn/official-map" target="_blank" rel="noreferrer">蔚来加电地图 ↗</a>，用高德核对位置和行驶距离。电量按里程估算，出发前请在蔚来 App 确认服务区方向、营业状态及可用电池。</p>
      </div>
      <div className="modal-actions">
        <button type="button" className="ghost-button" onClick={onClose}>{progress ? "取消规划" : "关闭"}</button>
        {(!plan || excluded.length > 0) && <button type="button" className={plan ? "ghost-button" : "primary-button"}
          disabled={!!issue || !!progress} onClick={() => void calculate()}>{progress ? "规划中…" : excluded.length ? "全部重算" : error ? "重新规划" : "生成方案"}</button>}
        {plan && plan.additions.length > 0 && <button className="primary-button" type="button"
          onClick={() => onApply(plan, settings.minutes, routes.current)}>加入当天行程</button>}
      </div>
    </dialog>
  );
}
