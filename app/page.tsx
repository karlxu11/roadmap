"use client";
/* eslint-disable jsx-a11y/no-autofocus -- the note editor opens for immediate keyboard entry. */

import { startTransition, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import { AdminRoadbookLibrary } from "./admin-roadbook-library";
import { AdminMapRepairButton } from "./admin-map-repair-button";
import { daxinganlingDays, initialDays as importedDays, tibetDays } from "./roadbook-data";
import { resolveHydratedRoadbooks, resolveSuccessfulSaveDuringBaselineMigration, resolveUseCloudAfterBaselineMigration } from "./merge-roadbooks";
import { failedRoute, nextRouteRetry, restoreRouteRetry, routeCanRun, type RouteRetry } from "./route-retry";
import { joinRecordedSegments, hasDrawableRoutePath, normalizeRoutePath, projectRoutePaths } from "./route-path";
import { inlineShareUrl, publishShare } from "./share-url";
import { fillMissingShareRoutes, hasDetailedSharePath, isNavigableShareStop, shareRouteCoverage } from "./share-routes";
import { cachedRoadbookMap, editorDayPaths, hydrateRecordedMap, legCacheKey, mergeCachedLeg, planShareRoutes, recordedDayPaths, routeCacheKey, sampleRoutePath, totalRecordedMetric, type CachedLeg } from "./prepare-share-routes";
import { mergeShareHistory, renewalDurations, shareAvailability, shareManagementRows, type CloudShareLink, type RenewalDuration, type ShareLink } from "./share-management";
import { SwapDialog } from "./swap-dialog";
import { isNioSwap, swapRouteUrl, type SwapStation } from "./nio";
import { insertSwaps, type SwapPlan } from "./swap-planner";
import { normalizedStayMinutes } from "./stay-time";
import { collectPrintLegs, preparePrintMetrics, readPrintMetrics, type PrintMetric } from "./print-metrics";

type StopKind = "出发" | "途经" | "住宿" | "景点" | "换电";

type Stop = {
  id: string;
  name: string;
  area: string;
  kind: StopKind;
  lat: number;
  lng: number;
  duration: string;
  stayMinutes?: number;
  note?: string;
};
type Coordinates = Pick<Stop, "lng" | "lat">;
type MapMarkerStop = Stop & { mapLabel?: string };

type DayPlan = {
  id: string;
  date: string;
  title: string;
  subtitle: string;
  stops: Stop[];
};

type Roadbook = {
  id: string;
  title: string;
  description: string;
  region: string;
  updated: string;
  startDate?: string;
  nioSwapPlanning?: true;
  days: DayPlan[];
};
type PrintPayload = { roadbook: Roadbook; metrics: Record<string, PrintMetric> };
type ShareHistoryState = "loading" | "ready" | "error";

type SharedLegMetric = { distance?: number; duration?: number; tolls?: number };
type RouteCoverage = ReturnType<typeof shareRouteCoverage>;

function missingMapData({ missingLegs, missingPaths, missingTolls }: RouteCoverage) {
  return [
    missingLegs && `${missingLegs} 个路段的里程或时间`,
    missingPaths && `${missingPaths} 天的路线轨迹`,
    missingTolls && `${missingTolls} 个路段的高速费`,
  ].filter(Boolean).join("、");
}

type SharedSnapshot = {
  version: 1;
  roadbook: Roadbook;
  legs: Record<string, SharedLegMetric>;
  paths?: Record<string, Array<[number, number]>>;
  createdAt: string;
};

type ReadOnlyRoadbook = Pick<SharedSnapshot, "roadbook" | "legs" | "paths">;

type PartialRenewal = { token: string; scope: string; snapshot: SharedSnapshot; message: string };
type RenewalResult = string | PartialRenewal | null;

type SearchLocation = { lng?: number; lat?: number; getLng?: () => number; getLat?: () => number };
type SearchResult = { id: string; name: string; address: string; location?: { lng: number; lat: number }; type: string; distance?: number };
type AMapWebSearchPoi = { id?: string; name?: string; address?: string; location?: string; type?: string; pname?: string; cityname?: string; adname?: string; distance?: number | string };
type AMapWebSearchPayload = { status?: string; info?: string; pois?: AMapWebSearchPoi[] };
type RouteServiceArea = { id?: string; name: string; address: string; type: string; lng: number; lat: number; distanceFromStart: number; distanceToRoute: number };
type ServiceAreaLegState = { status: "loading" } | { status: "ready"; highway: boolean; items: RouteServiceArea[] } | { status: "error" };
type ServiceAreaPayload = { status?: string; info?: string; highway?: boolean; serviceAreas?: RouteServiceArea[] };
type AppUser = { id: string; username: string; displayName: string };
type AdminReader = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; id: string; username: string };
type AdminUserSummary = {
  id: string;
  username: string;
  createdAt: string;
  amap: { jsKey: string; securityCode: string; webKey: string };
};

type AMapInstance = {
  Map: new (container: HTMLElement, options: Record<string, unknown>) => AMapMap;
  LngLat: new (lng: number, lat: number) => unknown;
  Marker: new (options: Record<string, unknown>) => AMapMarker;
  Polyline: new (options: Record<string, unknown>) => AMapPolyline;
  Driving: new (options: Record<string, unknown>) => AMapDriving;
  PlaceSearch: new (options: Record<string, unknown>) => AMapPlaceSearch;
};

type AMapMap = {
  add: (items: unknown[]) => void;
  remove: (items: unknown[]) => void;
  setFitView: (items?: unknown[]) => void;
  setCenter: (center: unknown) => void;
  destroy: () => void;
};

type AMapMarker = { setMap: (map: AMapMap | null) => void };
type AMapPolyline = { setMap: (map: AMapMap | null) => void };
type AMapRoutePoint = { getLng?: () => number; getLat?: () => number; lng?: number; lat?: number };
type AMapDrivingRoute = { distance?: number; time?: number; tolls?: number; steps?: Array<{ path?: AMapRoutePoint[] }> };
type AMapDriving = {
  search: (origin: unknown, destination: unknown, options: Record<string, unknown>, callback: (status: string, result: { routes?: AMapDrivingRoute[] } | string) => void) => void;
  clear: () => void;
};
type AMapPlaceSearch = {
  setCity?: (city: string) => void;
  setCityLimit?: (cityLimit: boolean) => void;
  search: (keyword: string, callback: (status: string, result: { poiList?: { pois?: Array<{ id?: string; name: string; address?: string; location?: SearchLocation; type?: string }> } }) => void) => void;
};

declare global {
  interface Window {
    AMap?: AMapInstance;
    _AMapSecurityConfig?: { securityJsCode?: string };
  }
}

const initialDays: DayPlan[] = importedDays as unknown as DayPlan[];
const importedTibetDays: DayPlan[] = tibetDays as unknown as DayPlan[];

const ROADBOOK_LIBRARY_KEY = "roadbook-library-v1";
const ROADBOOK_DRAFT_META_KEY = "roadbook-library-v1-draft";
const ROADBOOK_SYNCED_KEY = "roadbook-library-v1-synced";
const ACTIVE_ROADBOOK_KEY = "roadbook-last-active-v1";
const LEGACY_ROADBOOK_KEY = "roadbook-days-v2";
const ROUTE_CACHE_KEY = "roadbook-route-cache-v1";
const ROUTE_CACHE_TTL = 24 * 60 * 60 * 1000;
const ROUTE_REQUEST_CONCURRENCY = 4;
const ROUTE_CACHE_PATH_MAX_POINTS = 240;
const ROUTE_CACHE_SAVE_DELAY = 750;
const ROADBOOK_LOCAL_SAVE_DELAY = 350;
const BACKGROUND_ROUTE_DELAY = 4000;
const DEFAULT_EDITOR_WIDTH = 67;
const SEARCH_CACHE_TTL = 10 * 60 * 1000;
const SHARE_QUERY_KEY = "share";
// Fully navigate between the private reader and the editable workspace.
const ADMIN_LIBRARY_URL = "/?adminLibrary=1";
const SHARE_LINKS_KEY = "roadbook-share-links-v1";
const SHARE_LINK_TTL = 30 * 24 * 60 * 60 * 1000;

function RoadbookMark({ print = false }: { print?: boolean }) {
  const size = print ? 42 : 38;
  // eslint-disable-next-line @next/next/no-img-element -- serve the static SVG directly from Workers Assets.
  return <img className={print ? "print-mark" : "brand-mark"} src="/favicon.svg?v=roam-note-1" width={size} height={size} alt={print ? "路书" : ""} aria-hidden={print ? undefined : true} />;
}

function scopedStorageKey(key: string, scope = "legacy") {
  return scope === "legacy" ? key : `${key}:${scope}`;
}

type RouteCache = { legs: Record<string, CachedLeg>; paths: Record<string, Array<[number, number]>>; errors: Record<string, RouteRetry> };
type RouteApiPayload = { status?: string; info?: string; route?: { distance?: number; duration?: number; tolls?: number | null; path?: Array<[number, number]> } };
type RoadbookDraftMeta = { dirty: boolean; updatedAt: number };

// 高德偶尔会返回完整的距离/时长，但不返回 tolls。用 null 记录这种结果，
// 否则每次刷新都会把同一路段误判为未缓存并再次请求。

async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

function loadRouteCache(storageScope = "legacy"): RouteCache {
  if (typeof window === "undefined") return { legs: {}, paths: {}, errors: {} };
  try {
    const now = Date.now();
    const parsed = JSON.parse(window.localStorage.getItem(scopedStorageKey(ROUTE_CACHE_KEY, storageScope)) ?? "null") as Partial<RouteCache> | null;
    const legs = Object.fromEntries(Object.entries(parsed?.legs ?? {}).flatMap(([key, value]) => {
      if (!value || typeof value !== "object") return [];
      const candidate = value as Partial<CachedLeg>;
      if (typeof candidate.cachedAt !== "number" || !Number.isFinite(candidate.cachedAt)
        || now - candidate.cachedAt >= ROUTE_CACHE_TTL
        || typeof candidate.distance !== "number" || !Number.isFinite(candidate.distance)
        || typeof candidate.duration !== "number" || !Number.isFinite(candidate.duration)) return [];
      const tolls = typeof candidate.tolls === "number" && Number.isFinite(candidate.tolls) ? candidate.tolls : null;
      const path = sampleRoutePath(normalizeRoutePath(candidate.path), ROUTE_CACHE_PATH_MAX_POINTS);
      return [[key, { distance: candidate.distance, duration: candidate.duration, tolls, path: path.length >= 2 ? path : undefined, cachedAt: candidate.cachedAt } satisfies CachedLeg]];
    }));
    const paths = Object.fromEntries(Object.entries(parsed?.paths ?? {}).flatMap(([key, value]) => {
      if (!Array.isArray(value) || value.length < 2) return [];
      const path = sampleRoutePath(normalizeRoutePath(value), ROUTE_CACHE_PATH_MAX_POINTS);
      return path.length >= 2 ? [[key, path]] : [];
    }));
    const errors = Object.fromEntries(Object.entries(parsed?.errors ?? {}).flatMap(([key, value]) => {
      const retry = restoreRouteRetry(value, now);
      return retry ? [[key, retry]] : [];
    }));
    return { legs, paths, errors };
  } catch {
    return { legs: {}, paths: {}, errors: {} };
  }
}

function saveRouteCache(cache: RouteCache, storageScope = "legacy") {
  const compactLegs = Object.fromEntries(Object.entries(cache.legs).map(([key, leg]) => [key, {
    distance: leg.distance,
    duration: leg.duration,
    tolls: leg.tolls,
    path: leg.path?.length ? sampleRoutePath(leg.path, ROUTE_CACHE_PATH_MAX_POINTS) : undefined,
    cachedAt: leg.cachedAt,
  }]));
  const compactPaths = Object.fromEntries(Object.entries(cache.paths).map(([key, path]) => [key, sampleRoutePath(path, ROUTE_CACHE_PATH_MAX_POINTS)]));
  const compactCache: RouteCache = { legs: compactLegs, paths: compactPaths, errors: cache.errors };
  try {
    window.localStorage.setItem(scopedStorageKey(ROUTE_CACHE_KEY, storageScope), JSON.stringify(compactCache));
  } catch {
    // 轨迹点可能让 localStorage 超限；清掉旧的大对象后只保留指标，避免刷新后全部重算。
    try {
      window.localStorage.removeItem(scopedStorageKey(ROUTE_CACHE_KEY, storageScope));
      const metricsOnly = {
        legs: Object.fromEntries(Object.entries(compactLegs).map(([key, leg]) => [key, { distance: leg.distance, duration: leg.duration, tolls: leg.tolls, cachedAt: leg.cachedAt }])),
        paths: {},
        errors: cache.errors,
      } satisfies RouteCache;
      window.localStorage.setItem(scopedStorageKey(ROUTE_CACHE_KEY, storageScope), JSON.stringify(metricsOnly));
    } catch {
      // Route data is only a disposable optimization cache.
    }
  }
}

function isFreshCachedLeg(leg: CachedLeg | undefined, now = Date.now()) {
  return Boolean(
    leg
    && Number.isFinite(leg.cachedAt)
    && (leg.recorded || now - leg.cachedAt < ROUTE_CACHE_TTL)
    && Number.isFinite(leg.distance)
    && Number.isFinite(leg.duration),
  );
}

function displayCachedLeg(leg: CachedLeg) {
  return {
    distance: leg.distance,
    duration: leg.duration,
    tolls: typeof leg.tolls === "number" ? leg.tolls : undefined,
  };
}

function routePathFromResult(route?: AMapDrivingRoute) {
  return route?.steps?.flatMap((step) => step.path ?? []).map((point) => {
    const lng = typeof point.getLng === "function" ? point.getLng() : point.lng;
    const lat = typeof point.getLat === "function" ? point.getLat() : point.lat;
    return typeof lng === "number" && typeof lat === "number" ? [lng, lat] as [number, number] : null;
  }).filter((point): point is [number, number] => point !== null) ?? [];
}

class ManualRouteFailure extends Error {}

async function fetchRouteLeg(stop: Coordinates, destination: Coordinates, includePath: boolean) {
  const requestWithJsApi = () => new Promise<CachedLeg | null>((resolve) => {
    if (!window.AMap?.Driving) {
      resolve(null);
      return;
    }
    const driving = new window.AMap.Driving({ policy: 0 });
    const timeout = window.setTimeout(() => {
      driving.clear();
      resolve(null);
    }, 12000);
    try {
      // 普通路线只取基础字段；分享准备阶段才请求完整路径。
      driving.search(new window.AMap.LngLat(stop.lng, stop.lat), new window.AMap.LngLat(destination.lng, destination.lat), { extensions: includePath ? "all" : "base" }, (status, result) => {
        window.clearTimeout(timeout);
        const route = typeof result === "object" ? result.routes?.[0] : undefined;
        const path = includePath ? sampleRoutePath(routePathFromResult(route), ROUTE_CACHE_PATH_MAX_POINTS) : [];
        resolve(status === "complete" && route && Number.isFinite(route.distance) && Number.isFinite(route.time)
          ? { distance: route.distance, duration: route.time, tolls: typeof route.tolls === "number" && Number.isFinite(route.tolls) ? route.tolls : null, path: path.length >= 2 ? path : undefined, cachedAt: Date.now() }
          : null);
      });
    } catch {
      window.clearTimeout(timeout);
      resolve(null);
    }
  });

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 12000);
  try {
    const params = new URLSearchParams({
      origin: `${stop.lng.toFixed(6)},${stop.lat.toFixed(6)}`,
      destination: `${destination.lng.toFixed(6)},${destination.lat.toFixed(6)}`,
      policy: "0",
      includePath: includePath ? "1" : "0",
    });
    const response = await fetch(`/api/amap/route?${params.toString()}`, { headers: { Accept: "application/json" }, signal: controller.signal });
    if (!response.ok) {
      const error = await response.json().catch(() => ({})) as { info?: string };
      const permanent = (response.status >= 400 && response.status < 500 && ![404, 408, 429].includes(response.status))
        || /web service key is not configured|invalid_user_key|userkey_plat_nomatch|insufficient_privileges|invalid_params|out_of_service/i.test(error.info ?? "");
      if (permanent && response.status < 500) throw new ManualRouteFailure();
      const fallback = await requestWithJsApi();
      if (!fallback && permanent && !window.AMap?.Driving) throw new ManualRouteFailure();
      return fallback;
    }
    const payload = await response.json() as RouteApiPayload;
    if (payload.status !== "1" || !payload.route || typeof payload.route.distance !== "number" || typeof payload.route.duration !== "number") return null;
    const metric = {
      distance: payload.route.distance,
      duration: payload.route.duration,
      tolls: typeof payload.route.tolls === "number" ? payload.route.tolls : null,
      path: includePath ? sampleRoutePath(normalizeRoutePath(payload.route.path), ROUTE_CACHE_PATH_MAX_POINTS) : [],
      cachedAt: Date.now(),
    };
    if (includePath && !hasDrawableRoutePath(metric.path)) return await requestWithJsApi() ?? metric;
    return metric;
  } catch (error) {
    if (error instanceof ManualRouteFailure) throw error;
    return null;
  } finally {
    window.clearTimeout(timeout);
  }
}

function requestRouteLeg(stop: Coordinates, destination: Coordinates, key: string, pendingLegs: Map<string, Promise<CachedLeg | null>>, errors: RouteCache["errors"], includePath = false) {
  const pendingKey = `${key}|path:${includePath ? "1" : "0"}`;
  const pending = pendingLegs.get(pendingKey);
  if (pending) return pending;
  const promise = fetchRouteLeg(stop, destination, includePath).then((metric) => {
    if (metric && (!includePath || hasDrawableRoutePath(metric.path))) delete errors[key];
    else errors[key] = failedRoute(errors[key], true);
    return metric;
  }, (error: unknown) => {
    errors[key] = failedRoute(errors[key], !(error instanceof ManualRouteFailure));
    return null;
  });
  pendingLegs.set(pendingKey, promise);
  void promise.finally(() => {
    if (pendingLegs.get(pendingKey) === promise) pendingLegs.delete(pendingKey);
  });
  return promise;
}

function decodeShareSnapshot(value: string): SharedSnapshot | null {
  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<SharedSnapshot>;
    if (parsed.version !== 1 || !parsed.roadbook || !Array.isArray(parsed.roadbook.days) || !parsed.legs || typeof parsed.legs !== "object") return null;
    return parsed as SharedSnapshot;
  } catch {
    return null;
  }
}

async function loadShareSnapshot() {
  if (typeof window === "undefined") return null;
  const encoded = new URLSearchParams(window.location.search).get(SHARE_QUERY_KEY);
  if (!encoded) return null;
  const inline = decodeShareSnapshot(encoded);
  if (inline) return inline;
  try {
    const response = await fetch(`/api/shares?token=${encodeURIComponent(encoded)}`, { headers: { Accept: "application/json" }, cache: "no-store" });
    if (!response.ok) return null;
    const payload = await response.json() as { snapshot?: SharedSnapshot };
    return payload.snapshot ?? null;
  } catch {
    return null;
  }
}

function hasShareQuery() {
  return typeof window !== "undefined" && new URLSearchParams(window.location.search).has(SHARE_QUERY_KEY);
}

function isCloudShareReference(value: string) {
  const aliasLength = [...value].length;
  return /^[A-Za-z0-9_-]{16,64}$/.test(value) || (aliasLength >= 2 && aliasLength <= 32 && /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(value));
}

function defaultRoadbook(): Roadbook {
  return {
    id: "roadbook-69defbdbf04061086bd0cf71",
    title: "五一伊犁",
    description: "从深圳出发，穿越河西走廊，游览赛里木湖、库尔德宁与那拉提草原后返程",
    region: "深圳 → 伊犁 → 深圳",
    updated: "已从高德路书导入",
    startDate: "2026-04-29",
    days: initialDays,
  };
}

function tibetRoadbook(): Roadbook {
  return {
    id: "roadbook-amap-686f74ae52f2600e6d48cbdd",
    title: "西藏",
    description: "从深圳出发，沿318国道进藏，串联拉萨、山南、日喀则、林芝与昌都后返程",
    region: "深圳 → 西藏 → 深圳",
    updated: "已从高德路书导入",
    startDate: "2025-09-20",
    days: importedTibetDays,
  };
}

function daxinganlingRoadbook(): Roadbook {
  return {
    id: "roadbook-amap-6a6ac8888244b107b7cfb234",
    title: "2026中秋国庆大兴安岭",
    description: "从深圳出发，经洛阳、乌兰察布、锡林郭勒、赤峰、阿尔山与呼伦贝尔后返程",
    region: "深圳 → 大兴安岭 → 深圳",
    updated: "已从高德路书导入",
    startDate: "2026-09-19",
    days: daxinganlingDays as unknown as DayPlan[],
  };
}

function parseMonthDay(value: string) {
  const match = value.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  return match ? { month: Number(match[1]), day: Number(match[2]) } : null;
}

function parseCalendarDate(value?: string) {
  const match = value?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

function formatCalendarDate(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function getRoadbookStartDate(roadbook: Roadbook) {
  const configured = parseCalendarDate(roadbook.startDate);
  if (configured) return configured;
  const first = parseMonthDay(roadbook.days[0]?.date ?? "");
  const titleYear = Number(roadbook.title.match(/20\d{2}/)?.[0] ?? new Date().getFullYear());
  return first ? new Date(titleYear, first.month - 1, first.day) : new Date();
}

function normalizeSearchLocation(location?: SearchLocation | string) {
  if (typeof location === "string") {
    const [lng, lat] = location.split(",").map(Number);
    return Number.isFinite(lng) && Number.isFinite(lat) ? { lng, lat } : undefined;
  }
  if (!location) return undefined;
  const lng = typeof location.getLng === "function" ? location.getLng() : location.lng;
  const lat = typeof location.getLat === "function" ? location.getLat() : location.lat;
  return typeof lng === "number" && Number.isFinite(lng) && typeof lat === "number" && Number.isFinite(lat) ? { lng, lat } : undefined;
}

function searchContextStop(day: DayPlan) {
  return [...day.stops].reverse().find((stop) => stop.area !== "点击右侧搜索添加" && !stop.name.startsWith("添加一个")) ?? day.stops.at(-1);
}

function isRoutePlaceholder(stop: Stop) {
  return stop.area === "点击右侧搜索添加" || stop.name.startsWith("添加一个");
}

function fallbackDay(): DayPlan {
  return { id: uid("day"), date: "待安排", title: "第一天", subtitle: "先把想去的地方放进来", stops: [] };
}

function normalizeStoredStop(value: unknown): Stop | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<Stop>;
  const lat = typeof raw.lat === "number" ? raw.lat : Number(raw.lat);
  const lng = typeof raw.lng === "number" ? raw.lng : Number(raw.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const kind: StopKind = raw.kind === "出发" || raw.kind === "途经" || raw.kind === "住宿" || raw.kind === "景点" || raw.kind === "换电" ? raw.kind : "景点";
  const stayMinutes = normalizedStayMinutes(raw.stayMinutes, kind === "换电");
  return {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id : uid("stop"),
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name : "未命名地点",
    area: typeof raw.area === "string" ? raw.area : "已添加地点",
    kind,
    lat,
    lng,
    duration: typeof raw.duration === "string" && raw.duration.trim() ? raw.duration : "待安排",
    ...(stayMinutes ? { stayMinutes } : {}),
    ...(typeof raw.note === "string" && raw.note.trim() ? { note: raw.note } : {}),
  };
}

function normalizeStoredDay(value: unknown, index: number): DayPlan | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<DayPlan>;
  const stops = Array.isArray(raw.stops) ? raw.stops.map(normalizeStoredStop).filter((stop): stop is Stop => Boolean(stop)) : [];
  const migratedStops = stops.length === 1 && stops[0].name === "添加出发点" && stops[0].area === "点击“添加地点”搜索" ? [] : stops;
  return {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id : uid("day"),
    date: typeof raw.date === "string" && raw.date.trim() ? raw.date : "待安排",
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : `第 ${index + 1} 天`,
    subtitle: typeof raw.subtitle === "string" ? raw.subtitle : "先把想去的地方放进来",
    stops: migratedStops,
  };
}

function normalizeStoredRoadbook(value: unknown): Roadbook | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<Roadbook>;
  const days = Array.isArray(raw.days) ? raw.days.map(normalizeStoredDay).filter((day): day is DayPlan => Boolean(day)) : [];
  return {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id : uid("roadbook"),
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : "未命名路书",
    description: typeof raw.description === "string" ? raw.description : "一段新的旅程",
    region: typeof raw.region === "string" ? raw.region : "自定义行程",
    updated: typeof raw.updated === "string" ? raw.updated : "刚刚更新",
    ...(raw.nioSwapPlanning === true ? { nioSwapPlanning: true } : {}),
    ...(typeof raw.startDate === "string" ? { startDate: raw.startDate } : {}),
    days: days.length ? days : [fallbackDay()],
  };
}

function normalizeStoredRoadbooks(value: unknown): Roadbook[] {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeStoredRoadbook).filter((roadbook): roadbook is Roadbook => Boolean(roadbook));
}

async function fetchAdminRoadbook(params: URLSearchParams, signal: AbortSignal): Promise<{ owner: { id: string; username: string }; snapshot: ReadOnlyRoadbook } | { error: string }> {
  const ownerId = params.get("ownerId");
  const roadbookId = params.get("adminRoadbook");
  if (!ownerId || !roadbookId) return { error: "路书地址不完整，请返回列表重新选择。" };
  const query = new URLSearchParams({ ownerId, roadbookId });
  const response = await fetch(`/api/admin/roadbooks?${query}`, { headers: { Accept: "application/json" }, cache: "no-store", signal });
  if (response.status === 401 || response.status === 403) return { error: "请使用管理员账号登录后查看。" };
  if (response.status === 404) return { error: "这条路书已不存在，请返回列表刷新。" };
  if (!response.ok) return { error: "暂时无法读取路书，请稍后重试。" };
  const data = await response.json() as { owner?: { id: string; username: string }; roadbook?: unknown } & Partial<Pick<SharedSnapshot, "legs" | "paths">>;
  const [roadbook] = normalizeRoadbookDates([data.roadbook]);
  if (data.owner?.id !== ownerId || !data.owner.username || roadbook?.id !== roadbookId) return { error: "路书数据不完整，请返回列表刷新。" };
  return { owner: data.owner, snapshot: { roadbook, legs: data.legs ?? {}, paths: data.paths } };
}

function searchCityHint(stop?: Stop) {
  if (!stop) return "";
  return stop.area.split("·")[0]?.trim() ?? "";
}

function formatMonthDay(date: Date) {
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function normalizeDayDates(days: DayPlan[]) {
  if (!days.length) return days;
  const first = parseMonthDay(days[0].date) ?? { month: 9, day: 19 };
  // 只需要计算月日顺延，不依赖真实年份；使用闰年避免跨月时出现日期异常。
  const base = new Date(2024, first.month - 1, first.day);
  return days.map((day, index) => {
    const date = new Date(base);
    date.setDate(base.getDate() + index);
    return { ...day, date: formatMonthDay(date) };
  });
}

function normalizeRoadbookDates(roadbooks: unknown) {
  return normalizeStoredRoadbooks(roadbooks).map((roadbook) => {
    const startDate = getRoadbookStartDate(roadbook);
    return {
      ...roadbook,
      startDate: formatCalendarDate(startDate),
      days: roadbook.days.map((day, index) => {
        const date = new Date(startDate);
        date.setDate(startDate.getDate() + index);
        return { ...day, date: formatMonthDay(date) };
      }),
    };
  });
}

function ensureImportedRoadbook(roadbooks: Roadbook[]) {
  const imported = defaultRoadbook();
  const tibet = tibetRoadbook();
  const daxinganling = daxinganlingRoadbook();
  const existingIds = new Set(roadbooks.map((roadbook) => roadbook.id));
  const additions = [daxinganling, tibet, imported].filter((roadbook) => !existingIds.has(roadbook.id));
  return { roadbooks: [...additions, ...roadbooks], added: additions.length > 0 };
}

function loadRoadbooks(storageScope = "legacy"): Roadbook[] {
  if (typeof window === "undefined") return [defaultRoadbook()];
  const libraryKey = scopedStorageKey(ROADBOOK_LIBRARY_KEY, storageScope);
  const draftMetaKey = scopedStorageKey(ROADBOOK_DRAFT_META_KEY, storageScope);
  const legacyKey = storageScope === "legacy" ? LEGACY_ROADBOOK_KEY : scopedStorageKey(LEGACY_ROADBOOK_KEY, storageScope);
  const savedLibrary = window.localStorage.getItem(libraryKey);
  if (savedLibrary) {
    try {
      const parsed = normalizeStoredRoadbooks(JSON.parse(savedLibrary));
      if (parsed.length) {
        return normalizeRoadbookDates(storageScope === "legacy" ? ensureImportedRoadbook(parsed).roadbooks : parsed);
      }
    } catch {
      window.localStorage.removeItem(libraryKey);
      window.localStorage.removeItem(draftMetaKey);
    }
  }
  const legacy = storageScope === "legacy" ? window.localStorage.getItem(legacyKey) : null;
  if (legacy) {
    try {
      const parsed = JSON.parse(legacy);
      const days = Array.isArray(parsed) ? parsed.map(normalizeStoredDay).filter((day): day is DayPlan => Boolean(day)) : [];
      if (days.length) return [{ ...defaultRoadbook(), days: normalizeDayDates(days) }];
    } catch {
      window.localStorage.removeItem(LEGACY_ROADBOOK_KEY);
    }
  }
  return storageScope === "legacy"
    ? normalizeRoadbookDates(ensureImportedRoadbook([defaultRoadbook()]).roadbooks)
    : [makeFirstRoadbook()];
}

function loadRoadbookDraftMeta(storageScope = "legacy"): RoadbookDraftMeta {
  if (typeof window === "undefined") return { dirty: false, updatedAt: 0 };
  try {
    const parsed = JSON.parse(window.localStorage.getItem(scopedStorageKey(ROADBOOK_DRAFT_META_KEY, storageScope)) ?? "null") as Partial<RoadbookDraftMeta> | null;
    return {
      dirty: parsed?.dirty === true,
      updatedAt: typeof parsed?.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
    };
  } catch {
    window.localStorage.removeItem(scopedStorageKey(ROADBOOK_DRAFT_META_KEY, storageScope));
    return { dirty: false, updatedAt: 0 };
  }
}

function preferredRoadbookId(roadbooks: Roadbook[], storageScope = "legacy") {
  if (typeof window === "undefined") return roadbooks[0]?.id ?? "";
  const savedId = window.localStorage.getItem(scopedStorageKey(ACTIVE_ROADBOOK_KEY, storageScope));
  return roadbooks.some((roadbook) => roadbook.id === savedId) ? savedId! : roadbooks[0]?.id ?? "";
}

function rememberActiveRoadbook(id: string, storageScope = "legacy") {
  if (typeof window === "undefined" || !id) return;
  try {
    window.localStorage.setItem(scopedStorageKey(ACTIVE_ROADBOOK_KEY, storageScope), id);
  } catch {
    // 当前路书只是设备偏好；存储不可用时仍可正常编辑。
  }
}

function loadSyncedRoadbooks(storageScope = "legacy"): Roadbook[] {
  if (typeof window === "undefined") return [];
  try {
    const saved = window.localStorage.getItem(scopedStorageKey(ROADBOOK_SYNCED_KEY, storageScope));
    return saved ? normalizeStoredRoadbooks(JSON.parse(saved)) : [];
  } catch {
    return [];
  }
}

function saveSyncedRoadbooks(roadbooks: Roadbook[], storageScope = "legacy") {
  try {
    window.localStorage.setItem(scopedStorageKey(ROADBOOK_SYNCED_KEY, storageScope), JSON.stringify(roadbooks));
    return true;
  } catch {
    return false;
  }
}

function saveRoadbooks(roadbooks: Roadbook[], dirty = true, storageScope = "legacy") {
  try {
    window.localStorage.setItem(scopedStorageKey(ROADBOOK_LIBRARY_KEY, storageScope), JSON.stringify(roadbooks));
    window.localStorage.setItem(scopedStorageKey(ROADBOOK_DRAFT_META_KEY, storageScope), JSON.stringify({ dirty, updatedAt: Date.now() } satisfies RoadbookDraftMeta));
    if (!dirty) saveSyncedRoadbooks(roadbooks, storageScope);
    return true;
  } catch {
    return false;
  }
}

function loadLocalShareLinks(storageScope = "legacy"): ShareLink[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(scopedStorageKey(SHARE_LINKS_KEY, storageScope)) ?? "[]") as ShareLink[];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item.url === "string" && typeof item.roadbookTitle === "string");
  } catch {
    return [];
  }
}

function saveLocalShareLinks(links: ShareLink[], storageScope = "legacy") {
  try {
    window.localStorage.setItem(scopedStorageKey(SHARE_LINKS_KEY, storageScope), JSON.stringify(links));
  } catch {
    // Share management is a convenience cache; the cloud index remains authoritative when configured.
  }
}

async function fetchRemoteRoadbooks(storageScope = "legacy") {
  const response = await fetch("/api/roadbooks", { headers: { Accept: "application/json" }, cache: "no-store" });
  if (!response.ok) throw new Error(`roadbook-storage-${response.status}`);
  const payload = await response.json() as { roadbooks?: unknown };
  if (!Array.isArray(payload.roadbooks)) return null;
  const normalized = normalizeRoadbookDates(payload.roadbooks);
  if (!normalized.length) return storageScope === "legacy" ? { roadbooks: [makeFirstRoadbook()], added: true } : null;
  if (storageScope !== "legacy") return { roadbooks: normalized, added: false };
  const seeded = ensureImportedRoadbook(normalized);
  return { roadbooks: seeded.roadbooks, added: seeded.added };
}

async function saveRemoteRoadbooks(roadbooks: Roadbook[], map?: ReturnType<typeof cachedRoadbookMap>, deletedId?: string) {
  const query = deletedId?.startsWith("roadbook-copy-") ? "?" + new URLSearchParams({ deletedCopy: deletedId }) : "";
  const response = await fetch("/api/roadbooks" + query, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(map ? { roadbooks, map } : roadbooks),
  });
  return response.ok;
}

function makeNewRoadbook(title: string, description: string): Roadbook {
  const startDate = new Date();
  const firstDay: DayPlan = {
    id: uid("day"),
    date: formatMonthDay(startDate),
    title: "新的第一天",
    subtitle: "先把想去的地方放进来",
    stops: [],
  };
  return {
    id: uid("roadbook"),
    title: title.trim() || "未命名路书",
    description: description.trim() || "一段新的旅程",
    region: "自定义行程",
    updated: "刚刚创建",
    nioSwapPlanning: true,
    startDate: formatCalendarDate(startDate),
    days: [firstDay],
  };
}

function makeFirstRoadbook() {
  return makeNewRoadbook("我的第一条路书", "开始规划你的旅程");
}

function makeCopiedRoadbook(source: Roadbook, title: string): Roadbook {
  return {
    ...source,
    id: uid("roadbook"),
    title: title.trim() || `${source.title} 副本`,
    updated: "刚刚复制",
    // 路段缓存以坐标为 key，因此保留地点坐标即可让副本直接复用已有的高德结果；
    // 但编辑界面使用 day/stop id 管理状态，副本必须拥有独立的 id。
    days: source.days.map((day) => ({
      ...day,
      id: uid("day"),
      stops: day.stops.map((stop) => ({ ...stop, id: uid("stop") })),
    })),
  };
}

function makeImportedRoadbook(source: Roadbook, title: string): Roadbook {
  return {
    ...makeCopiedRoadbook(source, title.trim() || source.title || "未命名路书"),
    updated: "刚刚从分享导入",
  };
}

async function fetchShareSnapshot(link: ShareLink) {
  if (link.token && (link.storage === "cloud" || isCloudShareReference(link.token))) {
    const response = await fetch(`/api/shares?token=${encodeURIComponent(link.token)}`, { headers: { Accept: "application/json" }, cache: "no-store" });
    if (!response.ok) return null;
    const payload = await response.json() as { snapshot?: SharedSnapshot };
    return payload.snapshot ?? null;
  }
  try {
    const encoded = new URL(link.url, typeof window === "undefined" ? "https://example.invalid" : window.location.origin).searchParams.get(SHARE_QUERY_KEY) ?? "";
    return encoded ? decodeShareSnapshot(encoded) : null;
  } catch {
    return null;
  }
}

function cacheImportedShareSnapshot(roadbook: Roadbook, snapshot: SharedSnapshot, cache: RouteCache) {
  hydrateRecordedMap(snapshot, cache);
  cacheRoadbookPaths(roadbook, cache);
}

function cacheRoadbookPaths(roadbook: Roadbook, cache: RouteCache) {
  roadbook.days.forEach((day) => {
    if (day.stops.length < 2) return;
    const key = routeCacheKey(day.stops);
    if (hasDetailedSharePath(cache.paths[key], day.stops)) return;
    const path = joinRecordedSegments(day.stops.slice(0, -1).map((stop, index) => cache.legs[legCacheKey(stop, day.stops[index + 1])]?.path));
    if (hasDetailedSharePath(path, day.stops)) cache.paths[key] = path;
  });
}

function loadSavedSettings(storageScope = "legacy") {
  if (typeof window === "undefined") return { jsKey: "", securityCode: "", webKey: "" };
  const saved = window.localStorage.getItem(scopedStorageKey("roadbook-amap-settings", storageScope));
  if (!saved) return { jsKey: "", securityCode: "", webKey: "" };
  try {
    return JSON.parse(saved) as { jsKey: string; securityCode: string; webKey: string };
  } catch {
    return { jsKey: "", securityCode: "", webKey: "" };
  }
}

function uid(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function makeInsertedDay(): DayPlan {
  return {
    id: uid("day"),
    date: "待安排",
    title: "留白的一天",
    subtitle: "放慢脚步，给旅程留一点弹性",
    stops: [],
  };
}

function formatDistance(meters?: number) {
  if (typeof meters !== "number" || !Number.isFinite(meters)) return "待计算";
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} 公里` : `${Math.round(meters)} 米`;
}

function formatKilometers(meters?: number) {
  if (typeof meters !== "number" || !Number.isFinite(meters)) return "待计算";
  return `${(meters / 1000).toFixed(1)} 公里`;
}

function formatSearchResultMeta(result: SearchResult) {
  const parts = [result.address, result.type];
  if (typeof result.distance === "number" && Number.isFinite(result.distance)) {
    parts.push(`距行程参考点 ${formatDistance(result.distance)}`);
  }
  return parts.join(" · ");
}

const STAY_OPTIONS = [
  { minutes: 0, label: "不停留" },
  { minutes: 30, label: "30 分钟" },
  { minutes: 60, label: "1 小时" },
  { minutes: 90, label: "1.5 小时" },
  { minutes: 120, label: "2 小时" },
  { minutes: 150, label: "2.5 小时" },
  { minutes: 180, label: "3 小时" },
  { minutes: 240, label: "4 小时" },
  { minutes: 300, label: "5 小时" },
  { minutes: 360, label: "6 小时" },
] as const;

function stopStayMinutes(stop: Stop) {
  return stop.kind === "出发" ? 0 : normalizedStayMinutes(stop.stayMinutes, stop.kind === "换电");
}

const SWAP_STAY_OPTIONS = [
  STAY_OPTIONS[0],
  ...[5, 10, 15, 20].map(minutes => ({ minutes, label: formatStayLabel(minutes) })),
  ...STAY_OPTIONS.slice(1),
];

function stayOptionsFor(stop: Stop) {
  const minutes = stopStayMinutes(stop);
  const options = stop.kind === "换电" ? SWAP_STAY_OPTIONS : STAY_OPTIONS;
  if (options.some((option) => option.minutes === minutes)) return options;
  return [...options, { minutes, label: formatStayLabel(minutes) }];
}

function formatStayLabel(minutes: number) {
  if (minutes <= 0) return "不停留";
  return formatDuration(minutes * 60);
}

function formatDuration(seconds?: number) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "待计算";
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `${hours} 小时 ${remainder} 分钟` : `${hours} 小时`;
}

function formatTolls(tolls?: number) {
  if (typeof tolls !== "number" || !Number.isFinite(tolls)) return "待获取";
  return `${tolls.toFixed(2)} 元`;
}

function formatRecordedLeg({ distance, duration, tolls }: SharedLegMetric) {
  return [
    distance === undefined ? "里程未记录" : `约 ${formatDistance(distance)}`,
    duration === undefined ? "驾驶时间未记录" : formatDuration(duration),
    tolls === undefined ? "高速费未记录" : `高速费 ${formatTolls(tolls)}`,
  ].join(" · ");
}

function extractClock(value: string) {
  return value.match(/\b\d{1,2}:\d{2}\b/)?.[0] ?? "09:00";
}

function addDurationToClock(clock: string, seconds: number) {
  const [hours, minutes] = clock.split(":").map(Number);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return "";
  const totalMinutes = (hours * 60 + minutes + Math.round(seconds / 60)) % (24 * 60);
  return `${String(Math.floor(totalMinutes / 60)).padStart(2, "0")}:${String(totalMinutes % 60).padStart(2, "0")}`;
}

function amapNavigationUrl(stops: Stop[]) {
  const swapUrl = swapRouteUrl(stops);
  if (swapUrl) return swapUrl;
  if (stops.length < 2) return "https://www.amap.com/";
  const start = stops[0];
  const end = stops.at(-1)!;
  const url = new URL("https://uri.amap.com/navigation");
  url.searchParams.set("from", `${start.lng},${start.lat},${start.name}`);
  url.searchParams.set("to", `${end.lng},${end.lat},${end.name}`);
  const firstWaypoint = stops[1];
  if (stops.length > 2 && firstWaypoint) {
    url.searchParams.set("via", `${firstWaypoint.lng},${firstWaypoint.lat},${firstWaypoint.name}`);
  }
  url.searchParams.set("mode", "car");
  url.searchParams.set("policy", "1");
  return url.toString();
}

function amapMobileNavigationUrl(stops: Stop[]) {
  if (stops.length < 2 || typeof navigator === "undefined") return null;
  const userAgent = navigator.userAgent;
  const isIOS = /iPhone|iPad|iPod/i.test(userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(userAgent);
  if (!isIOS && !isAndroid) return null;

  const start = stops[0];
  const end = stops.at(-1)!;
  const waypoints = stops.slice(1, -1);
  const url = new URL(isIOS ? "iosamap://path" : "amapuri://route/plan/");
  url.searchParams.set("sourceApplication", "roadbook");
  url.searchParams.set("sid", "");
  url.searchParams.set("slat", String(start.lat));
  url.searchParams.set("slon", String(start.lng));
  url.searchParams.set("sname", start.name);
  url.searchParams.set("did", "");
  url.searchParams.set("dlat", String(end.lat));
  url.searchParams.set("dlon", String(end.lng));
  url.searchParams.set("dname", end.name);
  url.searchParams.set("dev", "0");
  url.searchParams.set("t", "0");
  url.searchParams.set("m", "4");
  if (waypoints.length) {
    url.searchParams.set("vian", String(waypoints.length));
    url.searchParams.set("vialons", waypoints.map((stop) => stop.lng).join("|"));
    url.searchParams.set("vialats", waypoints.map((stop) => stop.lat).join("|"));
    url.searchParams.set("vianames", waypoints.map((stop) => stop.name).join("|"));
  }
  return url.toString();
}

function navigateWithAmapApp(event: ReactMouseEvent<HTMLAnchorElement>, stops: Stop[]) {
  const url = amapMobileNavigationUrl(stops);
  if (!url) return;
  event.preventDefault();
  window.location.href = url;
}

function amapStopNavigationUrl(stop: Stop) {
  return `https://uri.amap.com/navigation?to=${stop.lng},${stop.lat},${encodeURIComponent(stop.name)}&mode=car&policy=1`;
}

export default function Home() {
  const [roadbooks, setRoadbooksState] = useState<Roadbook[]>(() => [defaultRoadbook()]);
  const [activeRoadbookId, setActiveRoadbookId] = useState(() => defaultRoadbook().id);
  const [authUser, setAuthUser] = useState<AppUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authFailed, setAuthFailed] = useState(false);
  const activeRoadbook = roadbooks.find((roadbook) => roadbook.id === activeRoadbookId) ?? roadbooks[0];
  const starterTrip = activeRoadbook;
  const days = activeRoadbook.days;
  const [sharedSnapshot, setSharedSnapshot] = useState<ReadOnlyRoadbook | null>(null);
  const [adminReader, setAdminReader] = useState<AdminReader | null>(null);
  const [shareLoadError, setShareLoadError] = useState(false);
  const readOnly = Boolean(sharedSnapshot || adminReader);
  const [shareMapMode, setShareMapMode] = useState<"overview" | "day">("overview");
  const [selectedDayId, setSelectedDayId] = useState(() => defaultRoadbook().days[0].id);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [showAdminUsers, setShowAdminUsers] = useState(false);
  const [showAdminLibrary, setShowAdminLibrary] = useState(false);
  const [adminUsers, setAdminUsers] = useState<AdminUserSummary[]>([]);
  const [isLoadingAdminUsers, setIsLoadingAdminUsers] = useState(false);
  const [adminUsersError, setAdminUsersError] = useState("");
  const [deletingAdminUserId, setDeletingAdminUserId] = useState<string | null>(null);
  const [showSwapPlanner, setShowSwapPlanner] = useState(false);
  const [showAddPlace, setShowAddPlace] = useState(false);
  const [editingStopId, setEditingStopId] = useState<string | null>(null);
  const [showLibrary, setShowLibrary] = useState(false);
  const [showCopyRoadbook, setShowCopyRoadbook] = useState(false);
  const [showShareManager, setShowShareManager] = useState(false);
  const [shareLinks, setShareLinks] = useState<ShareLink[]>([]);
  const [shareHistoryState, setShareHistoryState] = useState<ShareHistoryState>("ready");
  const shareHistoryRequest = useRef(0);
  const [renewingShareToken, setRenewingShareToken] = useState<string | null>(null);
  const [repairingShareToken, setRepairingShareToken] = useState<string | null>(null);
  const [importingShareKey, setImportingShareKey] = useState<string | null>(null);
  const [showCumulativeTolls, setShowCumulativeTolls] = useState(false);
  const [editorMapMode, setEditorMapMode] = useState<"overview" | "day">("day");
  const [editingNoteStopId, setEditingNoteStopId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [showToast, setShowToast] = useState("");
  const [showBaselineMigration, setShowBaselineMigration] = useState(false);
  const pendingCloudRoadbooksRef = useRef<Roadbook[] | null>(null);
  const [isPreparingShare, setIsPreparingShare] = useState(false);
  const [storageStatus, setStorageStatus] = useState<"loading" | "remote" | "saving" | "local" | "unavailable">("loading");
  const [amapLoaded, setAmapLoaded] = useState(false);
  const [mapReady, setMapReady] = useState(false);
  const [mapError, setMapError] = useState("");
  const [legMetrics, setLegMetrics] = useState<Record<string, { status: "loading" | "ready" | "error"; distance?: number; duration?: number; tolls?: number }>>({});
  const [serviceAreaLegs, setServiceAreaLegs] = useState<Record<string, ServiceAreaLegState>>({});
  const [activeServiceAreaLeg, setActiveServiceAreaLeg] = useState<string | null>(null);
  const [routeCacheLegs, setRouteCacheLegs] = useState<Record<string, CachedLeg>>({});
  const [routeCacheVersion, setRouteCacheVersion] = useState(0);
  const [ownerMapRead, setOwnerMapRead] = useState<{ key: string; status: "ready" | "draft" | "error" } | null>(null);
  const [ownerMapAttempt, setOwnerMapAttempt] = useState(0);
  const hydratedMapsRef = useRef(new Set<string>());
  const listedCloudBooksRef = useRef<Set<string> | null>(null);
  const [routeRetryVersion, setRouteRetryVersion] = useState(0);
  const [settings, setSettings] = useState({ jsKey: "", securityCode: "", webKey: "" });
  const [editorWidth, setEditorWidth] = useState(DEFAULT_EDITOR_WIDTH);
  const [isResizing, setIsResizing] = useState(false);
  const [printPayload, setPrintPayload] = useState<PrintPayload | null>(null);
  const [printProgress, setPrintProgress] = useState<{ completed: number; total: number } | null>(null);
  const preparingPrintRef = useRef(false);
  const printPayloadRef = useRef<PrintPayload | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const mapContainer = useRef<HTMLDivElement>(null);
  const mapRef = useRef<AMapMap | null>(null);
  const markersRef = useRef<AMapMarker[]>([]);
  const routeLinesRef = useRef<AMapPolyline[]>([]);
  const routeCacheRef = useRef<RouteCache>({ legs: {}, paths: {}, errors: {} });
  const pendingLegsRef = useRef(new Map<string, Promise<CachedLeg | null>>());
  const pendingServiceAreasRef = useRef(new Map<string, Promise<void>>());
  const routeCacheSaveHandleRef = useRef<{ kind: "idle" | "timeout"; id: number } | null>(null);
  const localRoadbookSaveTimerRef = useRef<number | null>(null);
  const pendingLocalRoadbooksRef = useRef<Roadbook[] | null>(null);
  const localDraftDirtyRef = useRef(false);
  const localDraftRevisionRef = useRef(0);
  const placeSearchRef = useRef<AMapPlaceSearch | null>(null);
  const searchCacheRef = useRef(new Map<string, { results: SearchResult[]; cachedAt: number }>());
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchRequestIdRef = useRef(0);
  const searchDebounceRef = useRef<number | null>(null);

  const storageScope = authUser?.id ?? "legacy";
  const storageScopeRef = useRef(storageScope);
  useEffect(() => {
    storageScopeRef.current = storageScope;
  }, [storageScope]);

  const bookId = activeRoadbook.id;
  const ownerMapKey = authReady && authUser && !readOnly && !showAdminLibrary && storageStatus !== "loading" ? JSON.stringify([storageScope, bookId]) : "";
  const ownerMapReady = readOnly || !authUser || (ownerMapRead?.key === ownerMapKey && ownerMapRead.status !== "error");
  const ownerMapError = ownerMapRead?.key === ownerMapKey && ownerMapRead.status === "error";

  const selectedDay = days.find((day) => day.id === selectedDayId) ?? days[0];
  const selectedDayIndex = Math.max(days.findIndex((day) => day.id === selectedDayId), 0);
  const isShareOverview = readOnly && shareMapMode === "overview";
  const isRoadbookOverview = isShareOverview || (!readOnly && editorMapMode === "overview");
  const overviewStops = useMemo(() => days.flatMap((day) => day.stops), [days]);
  const overviewNavigationStops = overviewStops.length > 1 ? [overviewStops[0], overviewStops.at(-1)!] : overviewStops;
  const mapNavigationStops = isRoadbookOverview ? overviewNavigationStops : selectedDay.stops;
  const overviewMapMarkers = useMemo(() => days.flatMap((day, index) => {
    const departure = day.stops[0];
    const finalStop = day.stops.at(-1);
    if (!departure) return [];
    const start = { ...departure, mapLabel: `D${index + 1}` };
    return index === days.length - 1 && finalStop && finalStop.id !== departure.id
      ? [start, { ...finalStop, mapLabel: "终点" }]
      : [start];
  }), [days]);
  const overviewDayPaths = useMemo(() => days.map((day) => {
    if (day.stops.length < 2) return [];
    if (adminReader) return recordedDayPaths(day.stops, sharedSnapshot?.paths);
    if (readOnly) {
      const path = sharedSnapshot?.paths?.[routeCacheKey(day.stops)];
      return hasDetailedSharePath(path, day.stops) ? [path] : [];
    }
    return editorDayPaths(day.stops, routeCacheRef.current.paths, routeCacheLegs);
  }), [adminReader, days, readOnly, routeCacheLegs, sharedSnapshot]);
  const roadbookOverviewPaths = useMemo(() => overviewDayPaths.flat(), [overviewDayPaths]);
  const missingPathDays = days.filter((day, index) => day.stops.length >= 2
    && !hasDetailedSharePath(overviewDayPaths[index][0], day.stops)
    && overviewDayPaths[index].length !== day.stops.length - 1).length;
  const mapStops = isRoadbookOverview ? overviewStops : selectedDay.stops;
  const mapMarkerStops: MapMarkerStop[] = isRoadbookOverview ? overviewMapMarkers : selectedDay.stops;
  const mapRoutePaths = useMemo(() => {
    if (isRoadbookOverview) return roadbookOverviewPaths;
    if (adminReader) return recordedDayPaths(selectedDay.stops, sharedSnapshot?.paths);
    if (!readOnly) return editorDayPaths(selectedDay.stops, routeCacheRef.current.paths, routeCacheLegs);
    if (!sharedSnapshot) return [];
    const path = sharedSnapshot.paths?.[routeCacheKey(selectedDay.stops)];
    return hasDetailedSharePath(path, selectedDay.stops) ? [path] : [];
  }, [adminReader, isRoadbookOverview, readOnly, roadbookOverviewPaths, routeCacheLegs, selectedDay.stops, sharedSnapshot]);
  const sharedMapProjection = useMemo(() => projectRoutePaths(mapRoutePaths, mapMarkerStops, mapStops), [mapMarkerStops, mapRoutePaths, mapStops]);
  const mapMarkerDependencyKey = useMemo(() => mapMarkerStops.map((stop) => `${stop.id}:${stop.lng.toFixed(6)},${stop.lat.toFixed(6)}`).join("|"), [mapMarkerStops]);
  const deferredMapMarkerDependencyKey = useDeferredValue(mapMarkerDependencyKey);
  const totalStops = useMemo(() => days.reduce((sum, day) => sum + day.stops.length, 0), [days]);
  const selectedDayRouteDependencyKey = useMemo(() => `${selectedDay.id}:${selectedDay.stops.map((stop) => `${stop.id}:${stop.lng.toFixed(6)},${stop.lat.toFixed(6)}`).join("|")}`, [selectedDay]);
  const routePlanDependencyKey = useMemo(() => days.map((day) => `${day.id}:${day.stops.map((stop) => `${stop.id}:${stop.lng.toFixed(6)},${stop.lat.toFixed(6)}`).join("|")}`).join("||"), [days]);
  const deferredSelectedDayRouteDependencyKey = useDeferredValue(selectedDayRouteDependencyKey);
  const deferredRoutePlanDependencyKey = useDeferredValue(routePlanDependencyKey);
  const displayLegMetrics = useMemo(() => {
    if (!sharedSnapshot) return legMetrics;
    return Object.fromEntries(Object.entries(sharedSnapshot.legs).map(([stopId, metric]) => [stopId, { status: "ready" as const, ...metric }])) as typeof legMetrics;
  }, [legMetrics, sharedSnapshot]);
  const dayDistanceSummaries = useMemo(() => {
    const cacheRevision = routeCacheVersion;
    return days.map((day) => {
      const metrics = day.stops.slice(0, -1).map((stop, index) => {
        const displayed = displayLegMetrics[stop.id];
        if (displayed?.status === "ready" && typeof displayed.distance === "number") return displayed;
        if (sharedSnapshot) return undefined;
        return routeCacheLegs[legCacheKey(stop, day.stops[index + 1])];
      });
      const complete = metrics.every((metric) => metric && typeof metric.distance === "number");
      return {
        dayId: day.id,
        complete,
        distance: complete ? metrics.reduce((sum, metric) => sum + (metric?.distance ?? 0), 0) : undefined,
        cacheRevision,
      };
    });
  }, [days, displayLegMetrics, routeCacheLegs, routeCacheVersion, sharedSnapshot]);
  const dayDistanceById = useMemo(() => Object.fromEntries(dayDistanceSummaries.map((summary) => [summary.dayId, summary])), [dayDistanceSummaries]);
  const roadbookDistanceSummary = useMemo(() => {
    const complete = dayDistanceSummaries.every((summary) => summary.complete);
    return {
      complete,
      distance: complete ? dayDistanceSummaries.reduce((sum, summary) => sum + (summary.distance ?? 0), 0) : undefined,
    };
  }, [dayDistanceSummaries]);
  const cumulativeDistanceSummary = useMemo(() => {
    const summaries = dayDistanceSummaries.slice(0, selectedDayIndex + 1);
    const complete = summaries.every((summary) => summary.complete);
    return {
      complete,
      distance: complete ? summaries.reduce((sum, summary) => sum + (summary.distance ?? 0), 0) : undefined,
    };
  }, [dayDistanceSummaries, selectedDayIndex]);
  const routeSummary = useMemo(() => {
    if (selectedDay.stops.length < 2) return null;
    const legs = selectedDay.stops.slice(0, -1).map((stop) => {
      const metric = displayLegMetrics[stop.id];
      return metric?.status === "ready" ? metric : undefined;
    });
    return {
      distance: totalRecordedMetric(legs, "distance"),
      duration: totalRecordedMetric(legs, "duration"),
      tolls: totalRecordedMetric(legs, "tolls"),
    };
  }, [displayLegMetrics, selectedDay.stops]);
  const selectedDayHasRouteError = !readOnly && selectedDay.stops.slice(0, -1).some((stop) => displayLegMetrics[stop.id]?.status === "error");
  const allRoadbookTolls = useMemo(() => {
    const cachedLegs = days.flatMap((day) => day.stops.slice(0, -1).map((stop, index) => sharedSnapshot
      ? sharedSnapshot.legs[stop.id]
      : routeCacheLegs[legCacheKey(stop, day.stops[index + 1])]));
    const complete = cachedLegs.length > 0 && cachedLegs.every((leg) => leg && typeof leg.tolls === "number");
    return {
      complete,
      amount: complete ? cachedLegs.reduce((sum, leg) => sum + (leg?.tolls ?? 0), 0) : undefined,
      cacheVersion: routeCacheVersion,
    };
  }, [days, routeCacheLegs, routeCacheVersion, sharedSnapshot]);
  const cumulativeTollDays = useMemo(() => {
    const cacheRevision = routeCacheVersion;
    return days.slice(0, selectedDayIndex + 1).map((day) => {
      const metrics = day.stops.slice(0, -1).map((stop, index) => {
        if (sharedSnapshot) return sharedSnapshot.legs[stop.id];
        const current = day.id === selectedDay.id ? displayLegMetrics[stop.id] : undefined;
        if (current?.status === "ready") return current;
        return routeCacheLegs[legCacheKey(stop, day.stops[index + 1])];
      });
      const complete = metrics.every((metric) => metric && typeof metric.tolls === "number");
      return {
        day,
        complete,
        amount: complete ? metrics.reduce((sum, metric) => sum + (metric?.tolls ?? 0), 0) : undefined,
        cacheRevision,
      };
    });
  }, [days, displayLegMetrics, routeCacheLegs, routeCacheVersion, selectedDay, selectedDayIndex, sharedSnapshot]);
  const cumulativeTollsComplete = cumulativeTollDays.every(({ complete }) => complete);
  const cumulativeTollsAmount = cumulativeTollsComplete ? cumulativeTollDays.reduce((sum, item) => sum + (item.amount ?? 0), 0) : undefined;
  const routeDistance = routeSummary?.distance !== undefined ? formatDistance(routeSummary.distance) : selectedDay.stops.length < 2 ? "待规划" : readOnly ? "未记录" : selectedDayHasRouteError ? "正在重试…" : mapReady ? "正在计算" : "待规划";
  const routeDuration = routeSummary?.duration !== undefined ? formatDuration(routeSummary.duration) : selectedDay.stops.length < 2 ? "待规划" : readOnly ? "未记录" : selectedDayHasRouteError ? "正在重试…" : mapReady ? "正在计算" : "待规划";
  const departureStop = selectedDay.stops.find((stop) => stop.kind === "出发");
  const departureTime = departureStop ? extractClock(departureStop.duration) : "09:00";
  const stopSchedule = useMemo(() => {
    let elapsedSeconds = 0;
    let canCalculate = true;
    const arrivalTimes = selectedDay.stops.map(() => "");
    const leaveTimes = selectedDay.stops.map(() => "");
    if (selectedDay.stops[0]) leaveTimes[0] = departureTime;
    selectedDay.stops.slice(0, -1).forEach((stop, index) => {
      if (index > 0) {
        const staySeconds = stopStayMinutes(stop) * 60;
        if (arrivalTimes[index]) leaveTimes[index] = addDurationToClock(arrivalTimes[index], staySeconds);
        if (canCalculate) elapsedSeconds += staySeconds;
      }
      const metric = displayLegMetrics[stop.id];
      if (!canCalculate || metric?.status !== "ready" || typeof metric.duration !== "number") {
        canCalculate = false;
        return;
      }
      elapsedSeconds += metric.duration;
      arrivalTimes[index + 1] = addDurationToClock(departureTime, elapsedSeconds);
    });
    const lastIndex = selectedDay.stops.length - 1;
    if (lastIndex >= 0 && arrivalTimes[lastIndex]) {
      leaveTimes[lastIndex] = addDurationToClock(arrivalTimes[lastIndex], stopStayMinutes(selectedDay.stops[lastIndex]) * 60);
    }
    return { arrivalTimes, leaveTimes };
  }, [departureTime, displayLegMetrics, selectedDay.stops]);
  const stopArrivalTimes = stopSchedule.arrivalTimes;
  const stopLeaveTimes = stopSchedule.leaveTimes;
  const dayStaySeconds = selectedDay.stops.reduce((sum, stop) => sum + stopStayMinutes(stop) * 60, 0);
  const lastArrivalTime = selectedDay.stops.length === 1 ? departureTime : stopArrivalTimes[selectedDay.stops.length - 1];
  const dayEndTime = lastArrivalTime
    ? addDurationToClock(lastArrivalTime, stopStayMinutes(selectedDay.stops[selectedDay.stops.length - 1]) * 60)
    : "";
  const selectedDayCalendarDate = new Date(getRoadbookStartDate(starterTrip));
  selectedDayCalendarDate.setDate(selectedDayCalendarDate.getDate() + selectedDayIndex);
  const selectedDayDateValue = formatCalendarDate(selectedDayCalendarDate);

  const cancelPendingLocalRoadbookSave = useCallback(() => {
    if (localRoadbookSaveTimerRef.current !== null) window.clearTimeout(localRoadbookSaveTimerRef.current);
    localRoadbookSaveTimerRef.current = null;
    pendingLocalRoadbooksRef.current = null;
  }, []);

  const flushScheduledRoadbookSave = useCallback(() => {
    const pending = pendingLocalRoadbooksRef.current;
    cancelPendingLocalRoadbookSave();
    if (pending && !saveRoadbooks(pending, true, storageScopeRef.current)) setStorageStatus("unavailable");
  }, [cancelPendingLocalRoadbookSave]);

  function scheduleLocalRoadbookSave(next: Roadbook[]) {
    pendingLocalRoadbooksRef.current = next;
    if (localRoadbookSaveTimerRef.current !== null) window.clearTimeout(localRoadbookSaveTimerRef.current);
    localRoadbookSaveTimerRef.current = window.setTimeout(() => {
      localRoadbookSaveTimerRef.current = null;
      const pending = pendingLocalRoadbooksRef.current;
      pendingLocalRoadbooksRef.current = null;
      if (pending && !saveRoadbooks(pending, true, storageScopeRef.current)) setStorageStatus("unavailable");
    }, ROADBOOK_LOCAL_SAVE_DELAY);
  }

  function setRoadbooks(updater: Roadbook[] | ((current: Roadbook[]) => Roadbook[])) {
    if (readOnly) return;
    localDraftDirtyRef.current = true;
    localDraftRevisionRef.current += 1;
    setStorageStatus((current) => current === "loading" ? current : "local");
    setRoadbooksState((current) => {
      const next = typeof updater === "function" ? updater(current) : updater;
      scheduleLocalRoadbookSave(next);
      return next;
    });
  }

  function flushScheduledRouteCacheSave() {
    const handle = routeCacheSaveHandleRef.current;
    if (!handle) return;
    if (handle.kind === "idle") window.cancelIdleCallback(handle.id);
    else window.clearTimeout(handle.id);
    routeCacheSaveHandleRef.current = null;
    saveRouteCache(routeCacheRef.current, storageScopeRef.current);
  }

  function scheduleRouteCacheSave() {
    if (routeCacheSaveHandleRef.current) return;
    const persist = () => {
      routeCacheSaveHandleRef.current = null;
      saveRouteCache(routeCacheRef.current, storageScopeRef.current);
    };
    if (typeof window.requestIdleCallback === "function") {
      routeCacheSaveHandleRef.current = {
        kind: "idle",
        id: window.requestIdleCallback(persist, { timeout: 2500 }),
      };
      return;
    }
    routeCacheSaveHandleRef.current = { kind: "timeout", id: window.setTimeout(persist, ROUTE_CACHE_SAVE_DELAY) };
  }

  useEffect(() => {
    // The admin detail endpoint authenticates this view. Skip the editor's
    // account hydration, draft storage and map settings throughout its lifetime.
    const params = new URLSearchParams(window.location.search);
    if (params.has("adminRoadbook")) {
      const controller = new AbortController();
      queueMicrotask(() => { if (!controller.signal.aborted) setAdminReader({ status: "loading" }); });
      void fetchAdminRoadbook(params, controller.signal).then((result) => {
        if (controller.signal.aborted) return;
        if ("error" in result) {
          setAdminReader({ status: "error", message: result.error });
          return;
        }
        const { owner, snapshot } = result;
        const { roadbook } = snapshot;
        setSharedSnapshot(snapshot);
        setRoadbooksState([roadbook]);
        setActiveRoadbookId(roadbook.id);
        setSelectedDayId(roadbook.days[0].id);
        setShareMapMode("day");
        setStorageStatus("remote");
        setAdminReader({ status: "ready", ...owner });
      }).catch(() => {
        if (!controller.signal.aborted) setAdminReader({ status: "error", message: "请检查网络后重试。" });
      });
      return () => controller.abort();
    }
    if (hasShareQuery()) {
      queueMicrotask(() => setAuthReady(true));
      return;
    }
    let cancelled = false;
    fetch("/api/auth/me", { headers: { Accept: "application/json" }, cache: "no-store" })
      .then(async (response) => {
        // The legacy, single-library Worker has no account endpoint.
        if (response.status === 404) return null;
        if (!response.ok) throw new Error("account_unavailable");
        const payload = await response.json() as { user?: AppUser };
        if (!payload.user?.id || !payload.user.username) throw new Error("invalid_account");
        return payload.user;
      })
      .then((user) => {
        if (cancelled) return;
        setAuthUser(user);
        if (user?.username === "admin" && new URLSearchParams(window.location.search).get("adminLibrary") === "1") setShowAdminLibrary(true);
        setAuthReady(true);
      })
      .catch(() => {
        if (!cancelled) setAuthFailed(true);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!authReady) return;
    if (hasShareQuery()) {
      void loadShareSnapshot().then((snapshot) => {
        if (cancelled) return;
        if (!snapshot) {
          setStorageStatus("unavailable");
          setShareLoadError(true);
          return;
        }
        setSharedSnapshot(snapshot);
        setRoadbooksState([snapshot.roadbook]);
        setActiveRoadbookId(snapshot.roadbook.id);
        setSelectedDayId(snapshot.roadbook.days[0]?.id ?? "");
        setStorageStatus("local");
      });
      return () => { cancelled = true; };
    }
    const localRoadbooks = loadRoadbooks(storageScope);
    const localDraft = loadRoadbookDraftMeta(storageScope);
    localDraftDirtyRef.current = localDraft.dirty;
    queueMicrotask(() => {
      if (cancelled) return;
      const preferredId = preferredRoadbookId(localRoadbooks, storageScope);
      const preferredRoadbook = localRoadbooks.find((roadbook) => roadbook.id === preferredId) ?? localRoadbooks[0];
      setRoadbooksState(localRoadbooks);
      setActiveRoadbookId(preferredRoadbook.id);
      setSelectedDayId(preferredRoadbook.days[0]?.id ?? "");
    });
    fetchRemoteRoadbooks(storageScope).then(async (remotePayload) => {
      if (cancelled) return;
      listedCloudBooksRef.current = new Set(remotePayload?.roadbooks.map(book => book.id));
      if (remotePayload) {
        const remoteRoadbooks = remotePayload.roadbooks;
        // 本机未保存草稿不再挡住云端。用“上次已观察的云端快照”区分新增和删除；
        // 请求返回时先落盘再读最新本机草稿，避免拉取期间的编辑被旧闭包盖掉。
        flushScheduledRoadbookSave();
        const latestLocalRoadbooks = loadRoadbooks(storageScope);
        const previousSynced = loadSyncedRoadbooks(storageScope);
        const baseline = previousSynced.length ? previousSynced : undefined;
        const hydrated = resolveHydratedRoadbooks(localDraftDirtyRef.current, latestLocalRoadbooks, remoteRoadbooks, baseline);
        const nextRoadbooks = hydrated.roadbooks;
        const keepLocalDraft = hydrated.keepLocalDraft;
        pendingCloudRoadbooksRef.current = hydrated.needsBaselineMigration ? remoteRoadbooks : null;
        setShowBaselineMigration(hydrated.needsBaselineMigration);
        if (!hydrated.needsBaselineMigration) saveSyncedRoadbooks(remoteRoadbooks, storageScope);
        const preferredId = preferredRoadbookId(nextRoadbooks, storageScope);
        const preferredRoadbook = nextRoadbooks.find((roadbook) => roadbook.id === preferredId) ?? nextRoadbooks[0];
        setRoadbooksState(nextRoadbooks);
        saveRoadbooks(nextRoadbooks, keepLocalDraft, storageScope);
        localDraftDirtyRef.current = keepLocalDraft;
        setActiveRoadbookId(preferredRoadbook.id);
        setSelectedDayId(preferredRoadbook.days[0]?.id ?? "");
        setStorageStatus(keepLocalDraft ? "local" : "remote");
        if (remotePayload.added) void saveRemoteRoadbooks(nextRoadbooks);
        return;
      }
      // An account with no cloud books keeps its local draft until the user saves.
      if (storageScope !== "legacy" || localDraftDirtyRef.current) {
        setStorageStatus("local");
        return;
      }
      saveRoadbooks(localRoadbooks, false, storageScope);
      const seeded = await saveRemoteRoadbooks(localRoadbooks);
      if (cancelled) return;
      if (seeded) {
        saveRoadbooks(localRoadbooks, false, storageScope);
        localDraftDirtyRef.current = false;
      }
      setStorageStatus(seeded ? "remote" : "unavailable");
    }).catch(() => {
      if (!cancelled) setStorageStatus(localDraftDirtyRef.current ? "local" : "unavailable");
    });
    return () => { cancelled = true; };
  }, [authReady, storageScope, flushScheduledRoadbookSave]);

  useEffect(() => {
    if (!authReady) return;
    queueMicrotask(() => {
      setSettings(loadSavedSettings(storageScope));
      const cache = loadRouteCache(storageScope);
      routeCacheRef.current = cache;
      setRouteCacheLegs(cache.legs);
      setRouteCacheVersion((version) => version + 1);
    });
  }, [authReady, storageScope]);

  useEffect(() => {
    if (!ownerMapKey) return;
    const controller = new AbortController();
    async function readMap() {
      if (!hydratedMapsRef.current.has(ownerMapKey)) {
        const query = new URLSearchParams({ roadbookId: bookId });
        const response = await fetch(`/api/roadbooks/map?${query}`, { cache: "no-store", signal: controller.signal });
        const data = await response.json() as ReadOnlyRoadbook & { error?: string };
        if (controller.signal.aborted) return;
        if (response.status === 404 && data?.error === "roadbook_not_found") {
          if (hydratedMapsRef.current.has(ownerMapKey)) {
            setOwnerMapRead({ key: ownerMapKey, status: "ready" });
            return;
          }
          if (listedCloudBooksRef.current && !listedCloudBooksRef.current.has(bookId)) {
            setOwnerMapRead({ key: ownerMapKey, status: "draft" });
            return;
          }
        }
        if (!response.ok || data?.roadbook?.id !== bookId || !Array.isArray(data.roadbook.days)
          || !data.legs || typeof data.legs !== "object" || Array.isArray(data.legs)) throw new Error("invalid_map");
        hydrateRecordedMap(data, routeCacheRef.current);
        scheduleRouteCacheSave();
        hydratedMapsRef.current.add(ownerMapKey);
        setRouteCacheLegs({ ...routeCacheRef.current.legs });
        setRouteCacheVersion(version => version + 1);
      }
      if (!controller.signal.aborted) setOwnerMapRead({ key: ownerMapKey, status: "ready" });
    }
    void readMap().catch(() => {
      if (!controller.signal.aborted) setOwnerMapRead({ key: ownerMapKey, status: "error" });
    });
    return () => controller.abort();
  }, [bookId, ownerMapKey, ownerMapAttempt]);

  useEffect(() => {
    if (!ownerMapError) return;
    const retry = () => setOwnerMapAttempt(attempt => attempt + 1);
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [ownerMapError]);

  // A completed batch can be checkpointed without saving the owner's draft.
  // The Worker also checks that the itinerary still matches the stored book.
  function persistCalculatedMap(roadbook: Roadbook, cache: RouteCache) {
    if (!ownerMapKey || !hydratedMapsRef.current.has(ownerMapKey)) return;
    const map = cachedRoadbookMap(roadbook, cache);
    if (!map) return;
    const layout = { id: roadbook.id, days: roadbook.days.map(day => ({
      stops: day.stops.map(stop => isNavigableShareStop(stop) ? { id: stop.id, lng: stop.lng, lat: stop.lat } : null),
    })) };
    const query = new URLSearchParams({ roadbookId: roadbook.id });
    void fetch(`/api/roadbooks/map?${query}`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roadbook: layout, legs: map.legs, paths: map.paths }),
    }).then(async response => {
      // An edited or deleted draft will be handled by the ordinary book save.
      if (response.status === 404 || response.status === 409) return;
      if (!response.ok) throw new Error("map_save_failed");
      const saved = await response.json() as ReadOnlyRoadbook;
      if (cache === routeCacheRef.current && storageScope === storageScopeRef.current && saved.roadbook?.id === roadbook.id) {
        hydrateRecordedMap(saved, cache);
        setRouteCacheLegs({ ...cache.legs });
      }
    }).catch(() => {
      if (cache === routeCacheRef.current) flash("路线已保存在本机。点击「保存路书」可重新同步到云端。");
    });
  }

  useEffect(() => {
    const handleBeforePrint = () => {
      const payload = printPayloadRef.current ?? {
        roadbook: activeRoadbook,
        metrics: readPrintMetrics(collectPrintLegs(activeRoadbook, legCacheKey), routeCacheRef.current.legs, sharedSnapshot?.legs),
      };
      flushSync(() => setPrintPayload(payload));
    };
    const handleAfterPrint = () => {
      printPayloadRef.current = null;
      setPrintPayload(null);
    };
    const handlePrintShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "p") {
        event.preventDefault();
        void exportPdf();
      }
    };
    window.addEventListener("beforeprint", handleBeforePrint);
    window.addEventListener("afterprint", handleAfterPrint);
    window.addEventListener("keydown", handlePrintShortcut);
    return () => {
      window.removeEventListener("beforeprint", handleBeforePrint);
      window.removeEventListener("afterprint", handleAfterPrint);
      window.removeEventListener("keydown", handlePrintShortcut);
    };
  // 快捷键始终使用当前路书与分享快照；缓存和准备状态通过 ref 读取。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRoadbook, sharedSnapshot, storageStatus, ownerMapReady]);

  useEffect(() => {
    const handlePageHide = () => {
      flushScheduledRoadbookSave();
      flushScheduledRouteCacheSave();
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      flushScheduledRoadbookSave();
      flushScheduledRouteCacheSave();
      markersRef.current.forEach((marker) => marker.setMap(null));
      routeLinesRef.current.forEach(line => line.setMap(null));
      mapRef.current?.destroy();
      mapRef.current = null;
    };
  }, [flushScheduledRoadbookSave]);

  useEffect(() => () => {
    if (searchDebounceRef.current !== null) window.clearTimeout(searchDebounceRef.current);
    searchAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    queueMicrotask(() => {
      setServiceAreaLegs({});
      setActiveServiceAreaLeg(null);
    });
  }, [selectedDayRouteDependencyKey]);

  useEffect(() => {
    if (!authReady) return;
    const controller = new AbortController();
    fetch("/api/amap-config", { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<{ jsKey?: string; securityCode?: string; webKey?: string }> : null)
      .then((remote) => {
        if (!remote || controller.signal.aborted) return;
        setSettings((current) => ({
          jsKey: remote.jsKey ?? current.jsKey,
          securityCode: remote.securityCode ?? current.securityCode,
          webKey: remote.webKey ?? current.webKey,
        }));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [authReady, storageScope]);

  useEffect(() => {
    if (!settings.jsKey || !mapContainer.current) return;
    window._AMapSecurityConfig = { securityJsCode: settings.securityCode };
    const existing = document.querySelector<HTMLScriptElement>('script[data-amap="roadbook"]');
    if (existing) {
      if (window.AMap) queueMicrotask(() => setAmapLoaded(true));
      else existing.addEventListener("load", () => setAmapLoaded(true), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.dataset.amap = "roadbook";
    script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(settings.jsKey)}&plugin=AMap.PlaceSearch,AMap.Driving`;
    script.async = true;
    script.onload = () => setAmapLoaded(true);
    script.onerror = () => setMapError("高德地图加载失败，请检查 JS API Key 和安全密钥。 ");
    document.head.appendChild(script);
  }, [settings.jsKey, settings.securityCode]);

  useEffect(() => {
    if (storageStatus === "loading" || !amapLoaded || !window.AMap || !mapContainer.current) return;
    const AMap = window.AMap;
    // AMap marker construction and setFitView can be expensive. Moving them to the
    // next frame lets React close the add-place modal and paint the new day first.
    const frame = window.requestAnimationFrame(() => {
      try {
        if (!mapRef.current) {
          mapRef.current = new AMap.Map(mapContainer.current!, {
            zoom: 7,
            center: [102.3, 30.05],
            resizeEnable: true,
          });
          placeSearchRef.current = new AMap.PlaceSearch({ pageSize: 20, pageIndex: 1, city: "全国", citylimit: false, extensions: "all" });
        }
        const map = mapRef.current;
        if (!map) throw new Error("AMap.Map 未创建");
        const nextMarkers = mapMarkerStops.map((stop, index) => new AMap.Marker({
          map,
          position: [stop.lng, stop.lat],
          title: stop.name,
          label: isRoadbookOverview
            ? { content: `<span class="amap-overview-day">${stop.mapLabel ?? `D${index + 1}`}</span>`, direction: "top" }
            : { content: `<span class="amap-label">${index + 1}. ${stop.name}</span>`, direction: "top" },
        }));
        markersRef.current.forEach((marker) => marker.setMap(null));
        markersRef.current = nextMarkers;
        map.setFitView(nextMarkers);
        setMapReady(true);
      } catch (error) {
        setMapReady(false);
        setMapError(`高德地图初始化失败：${error instanceof Error ? error.message : "请检查 JS API Key 和安全密钥"}`);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  // 地点顺序或坐标变化时才重建标记；路线指标更新不应反复重建整张地图。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amapLoaded, isRoadbookOverview, storageStatus, deferredMapMarkerDependencyKey]);

  useEffect(() => {
    // The map instance is created in the marker effect's animation frame. On a
    // refreshed share page this effect can otherwise run first, return, and never
    // draw the snapshot paths. Waiting for mapReady makes the first completed map
    // initialization reliably trigger a route render.
    if (storageStatus === "loading" || !amapLoaded || !mapReady || !window.AMap || !mapRef.current) return;
    const map = mapRef.current;
    const frame = window.requestAnimationFrame(() => {
      routeLinesRef.current.forEach(line => line.setMap(null));
      routeLinesRef.current = mapRoutePaths.map((path, index) => {
        const strokeColor = isRoadbookOverview ? (index % 2 ? "#5a78df" : "#3559d9") : "#dc6b3f";
        const line = new window.AMap!.Polyline({ path, strokeColor, strokeWeight: 5, strokeOpacity: 0.82, lineJoin: "round" });
        line.setMap(map);
        return line;
      });
      if (routeLinesRef.current.length) map.setFitView([...markersRef.current, ...routeLinesRef.current]);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [amapLoaded, isRoadbookOverview, mapReady, mapRoutePaths, storageStatus]);

  useEffect(() => {
    function retryAfterReconnect() {
      const errors = routeCacheRef.current.errors;
      const temporary = Object.keys(errors).filter((key) => errors[key].retryable);
      if (temporary.length) {
        temporary.forEach((key) => { delete errors[key]; });
        setRouteRetryVersion((version) => version + 1);
      }
    }
    window.addEventListener("online", retryAfterReconnect);
    return () => window.removeEventListener("online", retryAfterReconnect);
  }, []);

  useEffect(() => {
    if (amapLoaded) {
      // The SDK can become available after a request without a Web service key.
      for (const [key, error] of Object.entries(routeCacheRef.current.errors)) {
        if (!error.retryable) delete routeCacheRef.current.errors[key];
      }
    }
  }, [amapLoaded]);

  useEffect(() => {
    if (readOnly || hasShareQuery() || storageStatus === "loading") {
      queueMicrotask(() => setLegMetrics({}));
      return;
    }
    let cancelled = false;
    let retryTimer: number | null = null;
    const now = Date.now();
    const initialMetrics = Object.fromEntries(selectedDay.stops.slice(0, -1).map((stop, index) => {
      const destination = selectedDay.stops[index + 1];
      const key = legCacheKey(stop, destination);
      const cached = routeCacheRef.current.legs[key];
      const fresh = isFreshCachedLeg(cached, now);
      const canRun = routeCanRun(routeCacheRef.current.errors[key], now);
      return [stop.id, isRoutePlaceholder(stop) || isRoutePlaceholder(destination) ? { status: "error" as const } : fresh ? { status: "ready" as const, ...displayCachedLeg(cached) } : !canRun ? { status: "error" as const } : { status: "loading" as const }];
    }));
    setLegMetrics(initialMetrics);

    if (!ownerMapReady) return;
    const cache = routeCacheRef.current;
    const missing = (at: number) => planShareRoutes([selectedDay], { legs: {} }, key => {
      const leg = cache.legs[key];
      return isFreshCachedLeg(leg, at) ? leg : undefined;
    }, cache.paths, { joinPaths: joinRecordedSegments, includePathsForPartialDays: true }).requests;
    const scheduleNextRetry = () => {
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      const scheduledAt = Date.now();
      const retryAt = nextRouteRetry(missing(scheduledAt)
        .map(({ key }) => routeCacheRef.current.errors[key]), scheduledAt);
      if (retryAt === null) return;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (!cancelled) setRouteRetryVersion((version) => version + 1);
      }, Math.max(0, retryAt - Date.now()));
    };
    const missingLegs = missing(now).filter(({ key }) => routeCanRun(cache.errors[key], now));
    if (!missingLegs.length) scheduleNextRetry();
    if (missingLegs.length) {
      void mapWithConcurrency(missingLegs, ROUTE_REQUEST_CONCURRENCY, async ({ from, to, key, includePath }) => ({
        key,
        metric: cancelled ? null : await requestRouteLeg(from, to, key, pendingLegsRef.current, cache.errors, includePath),
      })).then((entries) => {
        if (cancelled) return;
        entries.forEach(({ key, metric }) => {
          if (metric) routeCacheRef.current.legs[key] = mergeCachedLeg(routeCacheRef.current.legs[key], metric);
        });
        scheduleRouteCacheSave();
        if (entries.some(entry => entry.metric)) persistCalculatedMap(activeRoadbook, cache);
        scheduleNextRetry();
        startTransition(() => {
          setRouteCacheLegs({ ...routeCacheRef.current.legs });
          setRouteCacheVersion((version) => version + 1);
          setLegMetrics(Object.fromEntries(selectedDay.stops.slice(0, -1).map((from, i) => {
            const cached = cache.legs[legCacheKey(from, selectedDay.stops[i + 1])];
            return [from.id, isFreshCachedLeg(cached) ? { status: "ready" as const, ...displayCachedLeg(cached) } : { status: "error" as const }];
          })));
        });
      });
    }
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  // 当前天单独计算，不再被整本路书的预热队列拖住。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amapLoaded, readOnly, ownerMapKey, ownerMapReady, deferredSelectedDayRouteDependencyKey, routeRetryVersion, storageStatus]);

  useEffect(() => {
    if (readOnly || !ownerMapReady || hasShareQuery() || !isRoadbookOverview || storageStatus === "loading") return;
    let cancelled = false;
    let startTimer: number | null = null;
    let retryTimer: number | null = null;
    const backgroundLegs = days.flatMap((day) => day.id === selectedDay.id ? [] : day.stops.slice(0, -1).map((stop, index) => ({
      stop,
      destination: day.stops[index + 1],
      key: legCacheKey(stop, day.stops[index + 1]),
    })).filter(({ stop, destination }) => !isRoutePlaceholder(stop) && !isRoutePlaceholder(destination)));

    const warmRoutes = async () => {
      let updatesSinceRender = 0;
      let calculated = false;
      for (const { stop, destination, key } of backgroundLegs) {
        if (cancelled) return;
        const now = Date.now();
        if (isFreshCachedLeg(routeCacheRef.current.legs[key], now) || !routeCanRun(routeCacheRef.current.errors[key], now)) continue;
        const metric = await requestRouteLeg(stop, destination, key, pendingLegsRef.current, routeCacheRef.current.errors);
        if (cancelled) return;
        if (metric) {
          routeCacheRef.current.legs[key] = mergeCachedLeg(routeCacheRef.current.legs[key], metric);
          calculated = true;
        }
        updatesSinceRender += 1;
        scheduleRouteCacheSave();
        if (updatesSinceRender >= 4) {
          updatesSinceRender = 0;
          startTransition(() => {
            setRouteCacheLegs({ ...routeCacheRef.current.legs });
            setRouteCacheVersion((version) => version + 1);
          });
        }
      }
      if (cancelled) return;
      if (calculated) persistCalculatedMap(activeRoadbook, routeCacheRef.current);
      if (updatesSinceRender) startTransition(() => {
        setRouteCacheLegs({ ...routeCacheRef.current.legs });
        setRouteCacheVersion((version) => version + 1);
      });
      const scheduledAt = Date.now();
      const retryAt = nextRouteRetry(backgroundLegs.filter(({ key }) => !isFreshCachedLeg(routeCacheRef.current.legs[key], scheduledAt))
        .map(({ key }) => routeCacheRef.current.errors[key]), scheduledAt);
      if (retryAt !== null) {
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          if (!cancelled) setRouteRetryVersion((version) => version + 1);
        }, Math.max(0, retryAt - Date.now()));
      }
    };

    // 先留出几秒给用户完成添加、切换等交互，再串行预热其他天的基础指标。
    startTimer = window.setTimeout(() => {
      startTimer = null;
      void warmRoutes();
    }, BACKGROUND_ROUTE_DELAY);
    return () => {
      cancelled = true;
      if (startTimer !== null) window.clearTimeout(startTimer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amapLoaded, isRoadbookOverview, readOnly, ownerMapKey, ownerMapReady, deferredRoutePlanDependencyKey, selectedDay.id, routeRetryVersion, storageStatus]);

  function updateEditorWidth(clientX: number) {
    const workspace = workspaceRef.current;
    const sidebar = workspace?.querySelector<HTMLElement>(".sidebar");
    if (!workspace || !sidebar) return;
    const workspaceRect = workspace.getBoundingClientRect();
    const sidebarWidth = sidebar.getBoundingClientRect().width;
    const contentWidth = workspaceRect.width - sidebarWidth - 8;
    if (contentWidth <= 0) return;
    const next = ((clientX - workspaceRect.left - sidebarWidth) / contentWidth) * 100;
    const min = Math.max(32, (410 / contentWidth) * 100);
    const max = Math.min(68, 100 - (420 / contentWidth) * 100);
    setEditorWidth(Math.min(max, Math.max(min, next)));
  }

  function startResize(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsResizing(true);
    event.currentTarget.setPointerCapture(event.pointerId);
    updateEditorWidth(event.clientX);
  }

  function finishResize(event: ReactPointerEvent<HTMLDivElement>) {
    setIsResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function flash(message: string) {
    setShowToast(message);
    window.setTimeout(() => setShowToast(""), 2200);
  }

  function keepLocalBaselineDraft() {
    pendingCloudRoadbooksRef.current = null;
    setShowBaselineMigration(false);
  }

  function useCloudAfterBaselineMigration() {
    const resolved = resolveUseCloudAfterBaselineMigration(
      pendingCloudRoadbooksRef.current,
      pendingLocalRoadbooksRef.current,
    );
    if (!resolved.accepted) {
      pendingCloudRoadbooksRef.current = null;
      setShowBaselineMigration(false);
      return;
    }
    cancelPendingLocalRoadbookSave();
    pendingCloudRoadbooksRef.current = null;
    localDraftDirtyRef.current = false;
    localDraftRevisionRef.current += 1;
    const remoteRoadbooks = resolved.roadbooks;
    const preferredId = preferredRoadbookId(remoteRoadbooks, storageScope);
    const preferredRoadbook = remoteRoadbooks.find((roadbook) => roadbook.id === preferredId) ?? remoteRoadbooks[0];
    setRoadbooksState(remoteRoadbooks);
    saveRoadbooks(remoteRoadbooks, false, storageScope);
    saveSyncedRoadbooks(remoteRoadbooks, storageScope);
    setActiveRoadbookId(preferredRoadbook.id);
    setSelectedDayId(preferredRoadbook.days[0]?.id ?? "");
    setStorageStatus("remote");
    setShowBaselineMigration(false);
    flash("已改用云端路书");
  }

  function shareUrlForReference(reference: string) {
    const url = new URL(window.location.href);
    url.search = "";
    url.hash = "";
    if ([...reference].some((character) => character.charCodeAt(0) > 127)) return `${url.origin}${url.pathname}?${SHARE_QUERY_KEY}=${reference}`;
    url.searchParams.set(SHARE_QUERY_KEY, reference);
    return url.toString();
  }

  function rememberShareLink(link: ShareLink) {
    const next = [link, ...loadLocalShareLinks(storageScope).filter((item) => (!link.token || item.token !== link.token) && item.url !== link.url)];
    saveLocalShareLinks(next, storageScope);
    setShareLinks(next);
  }

  async function refreshShareLinks() {
    const requestId = ++shareHistoryRequest.current;
    const isCurrent = () => requestId === shareHistoryRequest.current && storageScopeRef.current === storageScope;
    setShareHistoryState("loading");
    const localLinks = loadLocalShareLinks(storageScope);
    setShareLinks(localLinks);
    try {
      const response = await fetch("/api/shares?history=1", { headers: { Accept: "application/json" }, cache: "no-store" });
      if (!response.ok) throw new Error("share_history_unavailable");
      const payload = await response.json() as { links?: CloudShareLink[] };
      if (!Array.isArray(payload.links)) throw new Error("invalid_share_history");
      if (!isCurrent()) return;
      const cloudLinks: ShareLink[] = payload.links.map((link) => ({ ...link, url: shareUrlForReference(link.alias ?? link.token), storage: "cloud" }));
      const next = mergeShareHistory(cloudLinks, loadLocalShareLinks(storageScope));
      saveLocalShareLinks(next, storageScope);
      setShareLinks(next);
      setShareHistoryState("ready");
    } catch {
      if (isCurrent()) setShareHistoryState("error");
    }
  }

  function openShareManager() {
    setShowShareManager(true);
    void refreshShareLinks();
  }

  async function copyShareLink(link: ShareLink) {
    try {
      await navigator.clipboard.writeText(link.url);
      flash("分享链接已复制");
    } catch {
      flash("复制失败，请检查浏览器剪贴板权限");
    }
  }

  async function renewShareLink(link: ShareLink, duration: RenewalDuration, partial?: PartialRenewal): Promise<RenewalResult> {
    if (readOnly || !authReady || storageScope !== storageScopeRef.current || !link.token || link.storage !== "cloud") {
      return "请重新打开分享管理后再续期。";
    }
    if (partial && (partial.token !== link.token || partial.scope !== storageScope)) return "请重新选择要续期的分享。";
    if (renewingShareToken || repairingShareToken) return "正在处理分享，请稍候。";
    setRenewingShareToken(link.token);
    const url = `/api/shares?renew=${encodeURIComponent(link.token)}`;
    async function submit(snapshot?: SharedSnapshot, allowPartial = false) {
      const response = await fetch(url, {
        method: "POST", cache: "no-store",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ duration, prepareRoutes: true, snapshot, allowPartial }),
      });
      const payload = await response.json() as {
        ok?: boolean; link?: CloudShareLink; error?: string; snapshot?: SharedSnapshot; coverage?: RouteCoverage;
      };
      return { response, payload };
    }
    try {
      let { response, payload } = partial ? await submit(partial.snapshot, true) : await submit();
      if (!partial && response.status === 409 && (payload.error === "share_source_missing" || payload.error === "share_routes_incomplete")) {
        if (storageScopeRef.current !== storageScope) return "账号已切换，请重新打开分享管理。";
        let base = payload.snapshot;
        if (payload.error === "share_source_missing") {
          const source = roadbooks.find((book) => book.id === link.roadbookId);
          if (!source) return "找不到这条分享的云端快照，请恢复对应的原路书后再续期。";
          base = { version: 1, roadbook: source, legs: {}, createdAt: new Date().toISOString() };
        }
        if (!base) return "未能读取原分享快照，请刷新后重试。";
        const prepared = await prepareSnapshotRoutes(base);
        if (!prepared) return "账号已切换，请重新打开分享管理。";
        const coverage = shareRouteCoverage(prepared);
        if (coverage.missingLegs || coverage.missingPaths || coverage.missingTolls) {
          return {
            token: link.token, scope: storageScope, snapshot: prepared,
            message: `尚缺${missingMapData(coverage)}。可以检查地图配置后重试，或选择用现有地图续期；访客将看到这些缺项。`,
          };
        }
        ({ response, payload } = await submit(prepared));
      }
      if (response.status === 401) return "登录已过期，请重新登录。";
      if (payload.error === "share_routes_incomplete" && payload.coverage) {
        return `分享仍缺${missingMapData(payload.coverage)}，请刷新后重试。`;
      }
      if (payload.error === "share_still_active") return "这条分享已经有效，请刷新分享记录查看到期日。";
      if (payload.error === "share_alias_conflict") return "原别名已关联其他分享，这条链接无法续期。";
      if (payload.error === "share_not_found") return "这条分享已被移除或不属于当前账号，请刷新分享记录。";
      if (!response.ok || !payload.ok || payload.link?.token !== link.token || !Number.isFinite(Date.parse(payload.link.expiresAt))) {
        return "未能确认续期结果，请刷新分享记录后重试。";
      }
      if (storageScopeRef.current !== storageScope) return "账号已切换，请打开当前账号的分享管理。";
      const confirmed: ShareLink = { ...payload.link, url: link.url, storage: "cloud", renewalConfirmedAt: Date.now() };
      ++shareHistoryRequest.current;
      const cached = loadLocalShareLinks(storageScope);
      const current = cached.length ? cached : shareLinks;
      const next = current.map((item) => item.token === confirmed.token ? confirmed : item);
      if (!next.some((item) => item.token === confirmed.token)) next.unshift(confirmed);
      saveLocalShareLinks(next, storageScope);
      setShareLinks(next);
      setShareHistoryState("ready");
      const missing = payload.coverage && missingMapData(payload.coverage);
      flash(`原分享链接已续期至 ${new Date(confirmed.expiresAt).toLocaleDateString("zh-CN")}${missing ? `，仍缺${missing}` : ""}`);
      return null;
    } catch {
      return "未能确认续期结果，请刷新分享记录后重试。";
    } finally {
      setRenewingShareToken(null);
    }
  }

  async function repairShareRoutes(link: ShareLink) {
    if (readOnly || !authReady || !link.token || link.storage !== "cloud" || renewingShareToken || repairingShareToken) return;
    setRepairingShareToken(link.token);
    try {
      const original = await fetchShareSnapshot(link);
      if (storageScopeRef.current !== storageScope) return;
      if (!original) { flash("无法读取分享快照，请刷新分享记录。"); return; }
      const before = shareRouteCoverage(original);
      if (!missingMapData(before)) { flash("这个分享的地图数据已完整。"); return; }
      const prepared = await prepareSnapshotRoutes(original);
      if (!prepared) return;
      const after = shareRouteCoverage(prepared);
      if (fillMissingShareRoutes(original, prepared) === original) {
        flash(`暂未补齐${missingMapData(after)}，请检查高德地图配置或稍后重试。`);
        return;
      }
      const response = await fetch(`/api/shares?token=${encodeURIComponent(link.token)}&repairRoutes=1`, {
        method: "PATCH", cache: "no-store", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(prepared),
      });
      const result = await response.json() as { ok?: boolean; coverage?: RouteCoverage };
      if (!response.ok || !result.ok || !result.coverage) throw new Error("repair_failed");
      const missing = missingMapData(result.coverage);
      flash(missing ? `已更新原分享的地图，仍缺${missing}。` : "已补全原分享链接的地图数据。");
    } catch {
      flash("地图补全未完成，请刷新分享记录后重试。");
    } finally {
      setRepairingShareToken(null);
    }
  }

  async function revokeShareLink(link: ShareLink) {
    if (link.storage === "browser" || !link.token) {
      const next = loadLocalShareLinks(storageScope).filter((item) => item.url !== link.url);
      saveLocalShareLinks(next, storageScope);
      setShareLinks(next);
      flash("已从当前设备移除链接记录");
      return;
    }
    try {
      const response = await fetch(`/api/shares?token=${encodeURIComponent(link.token)}`, { method: "DELETE", cache: "no-store" });
      if (!response.ok) throw new Error("revoke-failed");
      const next = loadLocalShareLinks(storageScope).filter((item) => item.token !== link.token);
      saveLocalShareLinks(next, storageScope);
      setShareLinks(next);
      flash("已删除这条分享及其云端快照");
    } catch {
      flash("操作失败，请稍后重试");
    }
  }

  function shareLinkKey(link: ShareLink) {
    return link.token ?? link.url;
  }

  function snapshotForImportedRoadbook(snapshot: SharedSnapshot, roadbook: Roadbook): SharedSnapshot {
    return {
      ...snapshot,
      roadbook: { ...snapshot.roadbook, id: roadbook.id, title: roadbook.title },
    };
  }

  async function relinkShareToRoadbook(link: ShareLink, snapshot: SharedSnapshot, roadbook: Roadbook): Promise<{ ok: boolean; url?: string }> {
    const nextSnapshot = snapshotForImportedRoadbook(snapshot, roadbook);
    if (link.storage === "browser") {
      const url = inlineShareUrl(window.location.href, nextSnapshot);
      return url ? { ok: true, url } : { ok: false };
    }
    if (!link.token) return { ok: false };
    try {
      const response = await fetch(`/api/shares?token=${encodeURIComponent(link.token)}&relink=1`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(nextSnapshot),
        cache: "no-store",
      });
      return { ok: response.ok, ...(response.ok ? { url: shareUrlForReference(link.alias ?? link.token) } : {}) };
    } catch {
      return { ok: false };
    }
  }

  function openImportedRoadbook(roadbook: Roadbook) {
    setActiveRoadbookId(roadbook.id);
    rememberActiveRoadbook(roadbook.id, storageScope);
    setSelectedDayId(roadbook.days[0]?.id ?? "");
    setShowShareManager(false);
    setShowLibrary(false);
  }

  async function importShareSnapshots(links: ShareLink[], successMessage: (count: number) => string) {
    if (importingShareKey || readOnly || !links.length) return;
    setImportingShareKey(links.length === 1 ? shareLinkKey(links[0]) : "all");
    try {
      const prepared: Array<{ link: ShareLink; snapshot: SharedSnapshot; roadbook: Roadbook }> = [];
      let unreadCount = 0;
      for (const link of links) {
        const snapshot = await fetchShareSnapshot(link);
        if (!snapshot?.roadbook?.days.length) {
          unreadCount += 1;
          continue;
        }
        const roadbook = makeImportedRoadbook(snapshot.roadbook, link.roadbookTitle || snapshot.roadbook.title);
        cacheImportedShareSnapshot(roadbook, snapshot, routeCacheRef.current);
        prepared.push({ link, snapshot, roadbook });
      }
      if (!prepared.length) {
        flash(unreadCount ? "无法读取这些分享快照" : "没有成功导入的分享快照");
        return;
      }
      saveRouteCache(routeCacheRef.current, storageScope);
      setRouteCacheLegs({ ...routeCacheRef.current.legs });
      setRouteCacheVersion((version) => version + 1);
      const next = [...prepared.map((item) => item.roadbook), ...roadbooks];
      openImportedRoadbook(prepared[0].roadbook);
      // 先把路书写入库，避免绑定成功后保存失败留下孤立分享。
      const saved = await commitRoadbooks(next, successMessage(prepared.length));

      const nextShareLinks = shareLinks.map((item) => ({ ...item }));
      let bindFailed = 0;
      for (const item of prepared) {
        try {
          // 云端保存失败时不要绑定云端分享，避免指向尚未落库的路书。
          if (item.link.storage !== "browser" && !saved) {
            bindFailed += 1;
            continue;
          }
          const relinked = await relinkShareToRoadbook(item.link, item.snapshot, item.roadbook);
          if (!relinked.ok) {
            bindFailed += 1;
            continue;
          }
          const index = nextShareLinks.findIndex((link) => shareLinkKey(link) === shareLinkKey(item.link));
          if (index >= 0) nextShareLinks[index] = { ...nextShareLinks[index], roadbookId: item.roadbook.id, roadbookTitle: item.roadbook.title, ...(relinked.url ? { url: relinked.url } : {}) };
        } catch {
          bindFailed += 1;
        }
      }
      saveLocalShareLinks(nextShareLinks, storageScope);
      setShareLinks(nextShareLinks);
      if (bindFailed || unreadCount) {
        const parts = [`已导入 ${prepared.length} 条路书`];
        if (bindFailed) parts.push(`${bindFailed} 条分享绑定失败`);
        if (unreadCount) parts.push(`${unreadCount} 条快照无法读取`);
        flash(parts.join("，"));
      }
    } catch {
      flash("导入失败，请稍后重试");
    } finally {
      setImportingShareKey(null);
    }
  }

  function importShareAsEditable(link: ShareLink) {
    if (shareAvailability(link, Date.now()) !== "available") {
      flash("这条分享快照已不可用");
      return;
    }
    void importShareSnapshots([link], () => `「${link.roadbookTitle}」已导入，可以继续编辑`);
  }

  function importAllSharesAsEditable() {
    const targets = shareManagementRows(shareLinks, roadbooks).filter((row) => row.needsImport).map((row) => row.link);
    if (!targets.length) {
      flash("当前没有待导入的有效分享");
      return;
    }
    void importShareSnapshots(targets, (count) => `已导入 ${count} 条分享为可编辑路书`);
  }

  function openShareEditableSource(link: ShareLink) {
    const target = roadbooks.find((roadbook) => roadbook.id === link.roadbookId);
    if (!target) {
      flash("当前库中没有对应的可编辑路书");
      return;
    }
    setShowShareManager(false);
    openRoadbook(target.id);
  }

  function updateActiveDays(updater: (days: DayPlan[]) => DayPlan[]) {
    if (readOnly) return;
    setRoadbooks((current) => current.map((roadbook) => roadbook.id === activeRoadbookId ? { ...roadbook, days: updater(roadbook.days) } : roadbook));
  }

  function updateActiveDaysInTransition(updater: (days: DayPlan[]) => DayPlan[]) {
    if (readOnly) return;
    startTransition(() => {
      setRoadbooks((current) => current.map((roadbook) => roadbook.id === activeRoadbookId ? { ...roadbook, days: updater(roadbook.days) } : roadbook));
    });
  }

  function updateSelectedDay(updater: (day: DayPlan) => DayPlan) {
    updateActiveDays((current) => current.map((day) => (day.id === selectedDayId ? updater(day) : day)));
  }

  function updateSelectedDayInTransition(updater: (day: DayPlan) => DayPlan) {
    updateActiveDaysInTransition((current) => current.map((day) => (day.id === selectedDayId ? updater(day) : day)));
  }

  function updateStop(stopId: string, updater: (stop: Stop) => Stop) {
    updateSelectedDay((day) => ({ ...day, stops: day.stops.map((stop) => stop.id === stopId ? updater(stop) : stop) }));
  }

  function startNoteEdit(stop: Stop) {
    setEditingNoteStopId(stop.id);
    setNoteDraft(stop.note ?? "");
  }

  function cancelNoteEdit() {
    setEditingNoteStopId(null);
    setNoteDraft("");
  }

  function saveStopNote(stopId: string) {
    const note = noteDraft.trim();
    updateStop(stopId, (stop) => note ? { ...stop, note } : { ...stop, note: undefined });
    cancelNoteEdit();
    flash(note ? "备注已更新，点击“保存路书”后同步" : "备注已清除，点击“保存路书”后同步");
  }

  function updateDepartureTime(stopId: string, time: string) {
    updateStop(stopId, (stop) => ({ ...stop, duration: `${time} 出发` }));
  }

  function updateStayMinutes(stopId: string, minutes: number) {
    updateStop(stopId, (stop) => ({ ...stop, stayMinutes: normalizedStayMinutes(minutes, stop.kind === "换电") || undefined }));
  }

  function updateRoadbookStartDate(value: string) {
    const startDate = parseCalendarDate(value);
    if (!startDate || readOnly) return;
    setRoadbooks((current) => current.map((roadbook) => {
      if (roadbook.id !== activeRoadbookId) return roadbook;
      return {
        ...roadbook,
        startDate: formatCalendarDate(startDate),
        days: roadbook.days.map((day, index) => {
          const date = new Date(startDate);
          date.setDate(startDate.getDate() + index);
          return { ...day, date: formatMonthDay(date) };
        }),
      };
    }));
  }

  function updateSelectedDayDate(value: string) {
    const selectedDate = parseCalendarDate(value);
    if (!selectedDate || readOnly) return;
    const startDate = new Date(selectedDate);
    startDate.setDate(selectedDate.getDate() - selectedDayIndex);
    updateRoadbookStartDate(formatCalendarDate(startDate));
  }

  function insertDay(afterId = selectedDayId) {
    const index = days.findIndex((day) => day.id === afterId);
    const inserted = makeInsertedDay();
    const insertAt = index >= 0 ? index + 1 : days.length;
    startTransition(() => {
      updateActiveDays((current) => normalizeDayDates([...current.slice(0, insertAt), inserted, ...current.slice(insertAt)]));
      setSelectedDayId(inserted.id);
    });
    flash("已插入新的一天");
  }

  function removeDay(id: string) {
    if (days.length === 1) return flash("至少保留一天行程");
    const next = days.filter((day) => day.id !== id);
    updateActiveDays(() => normalizeDayDates(next));
    if (id === selectedDayId) setSelectedDayId(next[0].id);
    flash("已删除这一天");
  }

  function moveDay(id: string, direction: -1 | 1) {
    updateActiveDaysInTransition((current) => {
      const index = current.findIndex((day) => day.id === id);
      const nextIndex = index + direction;
      if (index < 0 || nextIndex < 0 || nextIndex >= current.length) return current;
      const next = [...current];
      [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
      return normalizeDayDates(next);
    });
    flash(direction < 0 ? "已提前这一天" : "已顺延这一天");
  }

  function moveStop(stopId: string, direction: -1 | 1) {
    updateSelectedDayInTransition((day) => {
      const index = day.stops.findIndex((stop) => stop.id === stopId);
      const nextIndex = index + direction;
      if (index < 0 || nextIndex < 0 || nextIndex >= day.stops.length) return day;
      const stops = [...day.stops];
      [stops[index], stops[nextIndex]] = [stops[nextIndex], stops[index]];
      return { ...day, stops };
    });
  }

  async function swapRoute(from: SwapStation, to: SwapStation) {
    const key = legCacheKey(from, to);
    const cache = routeCacheRef.current;
    const previous = cache.legs[key];
    if (isFreshCachedLeg(previous) && hasDrawableRoutePath(previous.path)) return previous;
    const next = await requestRouteLeg(from, to, key, pendingLegsRef.current, cache.errors, true);
    return next ? mergeCachedLeg(previous, next) : isFreshCachedLeg(previous) ? previous : null;
  }

  function applySwapPlan(plan: SwapPlan, minutes: number, routes: Map<string, CachedLeg>) {
    if (readOnly || !activeRoadbook.nioSwapPlanning || !plan.additions.length) return;
    const stops = insertSwaps<Stop>(selectedDay.stops, plan.additions, station => ({
      ...station, id: uid("swap"), kind: "换电", duration: "蔚来换电站", stayMinutes: minutes,
    }));
    // Keep only legs used by the accepted itinerary, never rejected alternatives.
    const cache = routeCacheRef.current;
    stops.slice(1).forEach((to, i) => {
      const key = legCacheKey(stops[i], to);
      const leg = routes.get(key);
      if (leg) cache.legs[key] = leg;
    });
    scheduleRouteCacheSave();
    setRouteCacheLegs({ ...cache.legs });
    updateSelectedDay(day => ({ ...day, stops }));
    setShowSwapPlanner(false);
    flash(`已加入 ${plan.additions.length} 个蔚来换电站，每站停留 ${minutes} 分钟`);
  }

  function insertServiceArea(afterStopId: string, area: RouteServiceArea) {
    setActiveServiceAreaLeg(null);
    startTransition(() => {
      updateSelectedDay((day) => {
        const index = day.stops.findIndex((stop) => stop.id === afterStopId);
        if (index < 0) return day;
        const inserted: Stop = {
          id: uid("stop"),
          name: area.name,
          area: area.address,
          kind: "途经",
          lat: area.lat,
          lng: area.lng,
          duration: "服务区停靠",
        };
        return { ...day, stops: [...day.stops.slice(0, index + 1), inserted, ...day.stops.slice(index + 1)] };
      });
    });
    flash(`已把「${area.name}」加入两个地点之间`);
  }

  function loadLegServiceAreas(from: Stop, to: Stop) {
    const key = legCacheKey(from, to);
    const current = serviceAreaLegs[key];
    if (current?.status === "loading" || current?.status === "ready") return pendingServiceAreasRef.current.get(key) ?? Promise.resolve();
    const existing = pendingServiceAreasRef.current.get(key);
    if (existing) return existing;
    setServiceAreaLegs((states) => ({ ...states, [key]: { status: "loading" } }));
    const task = (async () => {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 25_000);
      try {
        const params = new URLSearchParams({
          origin: `${from.lng.toFixed(6)},${from.lat.toFixed(6)}`,
          destination: `${to.lng.toFixed(6)},${to.lat.toFixed(6)}`,
        });
        const response = await fetch(`/api/amap/service-areas?${params.toString()}`, { headers: { Accept: "application/json" }, signal: controller.signal, cache: "default" });
        if (!response.ok) throw new Error("service-area-search-failed");
        const payload = await response.json() as ServiceAreaPayload;
        if (payload.status !== "1") throw new Error(payload.info || "service-area-search-failed");
        setServiceAreaLegs((states) => ({ ...states, [key]: { status: "ready", highway: Boolean(payload.highway), items: payload.serviceAreas ?? [] } }));
      } catch {
        setServiceAreaLegs((states) => ({ ...states, [key]: { status: "error" } }));
      } finally {
        window.clearTimeout(timeout);
        pendingServiceAreasRef.current.delete(key);
      }
    })();
    pendingServiceAreasRef.current.set(key, task);
    return task;
  }

  function setStopAsDeparture(stopId: string) {
    updateSelectedDay((day) => {
      const selected = day.stops.find((stop) => stop.id === stopId);
      if (!selected || selected.kind === "出发") return day;
      const previousDeparture = day.stops.find((stop) => stop.kind === "出发");
      const departureDuration = previousDeparture?.duration ?? "09:00 出发";
      const stops = day.stops
        .filter((stop) => stop.id !== stopId)
        .map((stop) => stop.id === previousDeparture?.id ? { ...stop, kind: "途经" as const, duration: "顺路停靠" } : stop);
      return { ...day, stops: [{ ...selected, kind: "出发", duration: departureDuration, stayMinutes: undefined }, ...stops] };
    });
    flash("已将该地点设为出发点");
  }

  function removeStop(stopId: string) {
    updateSelectedDay((day) => {
      const stops = day.stops.filter((stop) => stop.id !== stopId);
      if (stops.length > 0 && !stops.some((stop) => stop.kind === "出发")) {
        return { ...day, stops: [{ ...stops[0], kind: "出发", duration: "09:00 出发" }, ...stops.slice(1)] };
      }
      return { ...day, stops };
    });
    flash("已移除地点");
  }

  function openPlaceSearch(stopId?: string) {
    if (readOnly) return;
    const target = stopId ? selectedDay.stops.find((stop) => stop.id === stopId) : undefined;
    setEditingStopId(target?.id ?? null);
    setQuery(target?.name ?? "");
    setSearchResults([]);
    setShowAddPlace(true);
    if (target) void searchPlaces(target.name);
  }

  function closePlaceSearch() {
    setShowAddPlace(false);
    setEditingStopId(null);
    setQuery("");
    setSearchResults([]);
  }

  async function searchPlaces(rawKeyword = query) {
    if (readOnly) return;
    const keyword = rawKeyword.trim();
    if (!keyword) return;
    const contextStop = searchContextStop(selectedDay);
    const cityHint = searchCityHint(contextStop);
    const locationHint = contextStop ? `${contextStop.lng.toFixed(6)},${contextStop.lat.toFixed(6)}` : "";
    const searchKey = `${storageScope}|${keyword.replace(/\s+/g, " ").toLocaleLowerCase()}|${cityHint.toLocaleLowerCase()}|${locationHint}`;
    function rememberResults(results: SearchResult[]) {
      const cache = searchCacheRef.current;
      cache.delete(searchKey);
      if (cache.size >= 64) cache.delete(cache.keys().next().value!);
      cache.set(searchKey, { results, cachedAt: Date.now() });
    }
    const requestId = searchRequestIdRef.current + 1;
    searchRequestIdRef.current = requestId;
    searchAbortRef.current?.abort();
    const cachedSearch = searchCacheRef.current.get(searchKey);
    if (cachedSearch && Date.now() - cachedSearch.cachedAt < SEARCH_CACHE_TTL) {
      setSearchResults(cachedSearch.results);
      return;
    }
    const controller = new AbortController();
    searchAbortRef.current = controller;
    setSearchResults([]);
    setMapError("");

    // 优先走服务端 Web 服务搜索：结果更多、信息更完整，且不会把 Web 服务 Key 暴露到浏览器。
    try {
      const params = new URLSearchParams({ keywords: keyword });
      if (cityHint) params.set("city", cityHint);
      if (locationHint) params.set("location", locationHint);
      const response = await fetch(`/api/amap/search?${params.toString()}`, { headers: { Accept: "application/json" }, signal: controller.signal });
      if (requestId !== searchRequestIdRef.current) return;
      if (response.ok) {
        const payload = await response.json() as AMapWebSearchPayload;
        const webResults = (payload.pois ?? []).reduce<SearchResult[]>((results, poi, index) => {
          const location = normalizeSearchLocation(poi.location);
          const address = poi.address || [poi.pname, poi.cityname, poi.adname].filter(Boolean).join(" · ") || "高德地点";
          const distance = typeof poi.distance === "number" ? poi.distance : typeof poi.distance === "string" ? Number(poi.distance) : undefined;
          if (location) results.push({ id: poi.id ?? `web-poi-${index}`, name: poi.name ?? keyword, address, location, type: poi.type ?? "地点", distance: typeof distance === "number" && Number.isFinite(distance) ? distance : undefined });
          return results;
        }, []);
        if (webResults.length) {
          rememberResults(webResults);
          setSearchResults(webResults);
          return;
        }
        // Web 服务没有可用坐标时继续走浏览器 JS API，而不是把空结果缓存下来。
      }
    } catch {
      // Web 服务 Key 未配置或网络异常时，继续使用 JS API 搜索。
    }

    if (requestId !== searchRequestIdRef.current) return;
    if (!placeSearchRef.current) {
      setSearchResults([{ id: "demo-1", name: keyword, address: "示例地点 · 配置高德 Key 后可搜索真实 POI", type: "搜索结果" }]);
      return;
    }
    placeSearchRef.current.setCity?.(cityHint || "全国");
    placeSearchRef.current.setCityLimit?.(false);
    placeSearchRef.current.search(keyword, (status, result) => {
      if (requestId !== searchRequestIdRef.current) return;
      if (status !== "complete" || !result.poiList?.pois?.length) {
        setSearchResults([]);
        setMapError("没有找到这个地点，可以换个关键词试试。");
        return;
      }
      const results = result.poiList.pois.map((poi, index) => ({
        id: poi.id ?? `poi-${index}`,
        name: poi.name,
        address: poi.address ?? "高德地点",
        location: normalizeSearchLocation(poi.location),
        type: poi.type ?? "地点",
      }));
      rememberResults(results);
      setSearchResults(results);
    });
  }

  function schedulePlaceSearch(value: string) {
    if (searchDebounceRef.current !== null) window.clearTimeout(searchDebounceRef.current);
    if (!value.trim()) {
      searchRequestIdRef.current += 1;
      searchAbortRef.current?.abort();
      setSearchResults([]);
      return;
    }
    searchDebounceRef.current = window.setTimeout(() => {
      searchDebounceRef.current = null;
      void searchPlaces(value);
    }, 400);
  }

  function searchPlacesImmediately(value = query) {
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    void searchPlaces(value);
  }

  function addSearchResult(result: SearchResult) {
    if (readOnly) return;
    const editingStop = editingStopId ? selectedDay.stops.find((stop) => stop.id === editingStopId) : undefined;
    const fallback = editingStop ?? selectedDay.stops.at(-1);
    const isFirstStop = !editingStop && selectedDay.stops.length === 0;
    const isDeparture = isFirstStop || editingStop?.kind === "出发";
    const swap = activeRoadbook.nioSwapPlanning && !isDeparture && isNioSwap(result.name);
    const replacingSwap = editingStop?.kind === "换电" && !swap;
    const stop: Stop = {
      id: editingStop?.id ?? uid("stop"),
      name: result.name,
      area: result.address || "已添加地点",
      kind: swap ? "换电" : replacingSwap ? "途经" : editingStop?.kind ?? (isFirstStop ? "出发" : "景点"),
      lat: result.location?.lat ?? fallback?.lat ?? 30.657,
      lng: result.location?.lng ?? fallback?.lng ?? 104.066,
      duration: swap ? "蔚来换电站" : replacingSwap ? "待安排" : editingStop?.duration ?? (isFirstStop ? "09:00 出发" : "待安排"),
      ...(!replacingSwap && editingStop && stopStayMinutes(editingStop) ? { stayMinutes: stopStayMinutes(editingStop) } : {}),
      ...(editingStop?.note ? { note: editingStop.note } : {}),
    };
    const replacingId = editingStop?.id;
    closePlaceSearch();
    startTransition(() => {
      updateSelectedDay((day) => replacingId
        ? { ...day, stops: day.stops.map((item) => item.id === replacingId ? stop : item) }
        : { ...day, stops: [...day.stops, stop] });
    });
    flash(replacingId ? `已把地点修改为「${result.name}」` : `已把「${result.name}」加入第 ${days.findIndex((day) => day.id === selectedDayId) + 1} 天`);
  }

  async function commitRoadbooks(next: Roadbook[], successMessage: string, savedRoadbook?: Roadbook, deletedId?: string) {
    const saveRevision = localDraftRevisionRef.current;
    cancelPendingLocalRoadbookSave();
    localDraftDirtyRef.current = true;
    setRoadbooksState(next);
    saveRoadbooks(next, true, storageScope);
    setStorageStatus("saving");
    try {
      const map = authUser && savedRoadbook ? cachedRoadbookMap(savedRoadbook, routeCacheRef.current) : undefined;
      const saved = await saveRemoteRoadbooks(next, map, deletedId);
      if (saved && authUser && storageScopeRef.current === storageScope) {
        const known = listedCloudBooksRef.current;
        for (const book of next) {
          // A newly published local book already has this device's map. Its
          // first GET on another edge can still return a stale 404.
          if (known && !known.has(book.id)) hydratedMapsRef.current.add(JSON.stringify([storageScope, book.id]));
        }
        listedCloudBooksRef.current = new Set(next.map(book => book.id));
        if (ownerMapKey && hydratedMapsRef.current.has(ownerMapKey)) {
          setOwnerMapRead(current => current?.key === ownerMapKey && current.status === "draft"
            ? { key: ownerMapKey, status: "ready" } : current);
        }
      }
      if (saved && localDraftRevisionRef.current === saveRevision) {
        saveRoadbooks(next, false, storageScope);
        localDraftDirtyRef.current = false;
        setStorageStatus("remote");
        const cleared = resolveSuccessfulSaveDuringBaselineMigration();
        pendingCloudRoadbooksRef.current = cleared.pendingCloud;
        setShowBaselineMigration(cleared.needsBaselineMigration);
      } else if (saved) {
        setStorageStatus("local");
      } else {
        setStorageStatus("unavailable");
      }
      let message = saved ? successMessage : "云端保存失败，暂时保存在当前设备";
      if (savedRoadbook) {
        try {
          const extra = await syncCloudShareSnapshots(savedRoadbook, { cloud: saved });
          if (extra) message = `${message}，${extra}`;
        } catch {
          message = saved ? "路书已保存，但分享链接同步失败" : "云端保存失败，暂时保存在当前设备，分享链接同步失败";
        }
      }
      flash(message);
      return saved;
    } catch {
      setStorageStatus("unavailable");
      let message = "云端保存失败，暂时保存在当前设备";
      if (savedRoadbook) {
        try {
          const extra = await syncCloudShareSnapshots(savedRoadbook, { cloud: false });
          if (extra) message = `${message}，${extra}`;
        } catch {
          message = `${message}，分享链接同步失败`;
        }
      }
      flash(message);
      return false;
    }
  }

  function saveTrip() {
    if (readOnly || !authReady || storageStatus === "loading" || storageScopeRef.current !== storageScope) return;
    const next = roadbooks.map((roadbook) => roadbook.id === activeRoadbookId ? { ...roadbook, updated: "刚刚保存" } : roadbook);
    const updatedRoadbook = next.find((roadbook) => roadbook.id === activeRoadbookId);
    void commitRoadbooks(next, "路书已保存到云端", updatedRoadbook);
  }

  function openRoadbook(id: string) {
    const target = roadbooks.find((roadbook) => roadbook.id === id);
    if (!target) return;
    setActiveRoadbookId(id);
    rememberActiveRoadbook(id, storageScope);
    setSelectedDayId(target.days[0]?.id ?? "");
    setShowLibrary(false);
    flash(`已切换到「${target.title}」`);
  }

  function createRoadbook(title: string, description: string) {
    const created = makeNewRoadbook(title, description);
    const next = [created, ...roadbooks];
    setActiveRoadbookId(created.id);
    rememberActiveRoadbook(created.id, storageScope);
    setSelectedDayId(created.days[0].id);
    setShowLibrary(false);
    void commitRoadbooks(next, "新路书已创建并保存到云端");
  }

  function deleteRoadbook(id: string) {
    const target = roadbooks.find((roadbook) => roadbook.id === id);
    if (!target) return;
    if (roadbooks.length === 1) {
      flash("至少保留一条路书");
      return;
    }
    if (!window.confirm(`确定删除「${target.title}」吗？此操作会删除这条路书的所有行程安排。`)) return;
    const next = roadbooks.filter((roadbook) => roadbook.id !== id);
    if (id === activeRoadbookId) {
      const replacement = next[0];
      setActiveRoadbookId(replacement.id);
      rememberActiveRoadbook(replacement.id, storageScope);
      setSelectedDayId(replacement.days[0]?.id ?? "");
    }
    void commitRoadbooks(next, `「${target.title}」已删除并同步到云端`, undefined, id);
  }

  function copyRoadbook(title: string) {
    if (readOnly) return;
    const copied = makeCopiedRoadbook(activeRoadbook, title);
    // 副本的坐标与原路书一致，提前把已有轨迹写回本地缓存；后续路线计算会
    // 命中相同的坐标 key，不会为复制操作额外消耗高德 API。
    cacheRoadbookPaths(copied, routeCacheRef.current);
    saveRouteCache(routeCacheRef.current, storageScope);
    const next = [copied, ...roadbooks];
    setActiveRoadbookId(copied.id);
    rememberActiveRoadbook(copied.id, storageScope);
    setSelectedDayId(copied.days[0]?.id ?? "");
    setShowCopyRoadbook(false);
    void commitRoadbooks(next, "路书副本已创建并保存到云端");
  }

  async function exportPdf() {
    if (preparingPrintRef.current || !ownerMapReady || storageStatus === "loading") return;
    preparingPrintRef.current = true;
    setPrintProgress({ completed: 0, total: 0 });
    const roadbook = activeRoadbook;
    const cache = routeCacheRef.current;
    const scope = storageScopeRef.current;
    try {
      const prepared = await preparePrintMetrics({
        legs: collectPrintLegs(roadbook, legCacheKey),
        cachedLegs: cache.legs,
        sharedLegs: sharedSnapshot?.legs,
        isFresh: isFreshCachedLeg,
        concurrency: ROUTE_REQUEST_CONCURRENCY,
        onProgress: (completed, total) => setPrintProgress({ completed, total }),
        requestLeg: async ({ from, to, key }) => {
          if (isRoutePlaceholder(from) || isRoutePlaceholder(to)) return null;
          const metric = await requestRouteLeg(from, to, key, pendingLegsRef.current, cache.errors);
          if (metric) cache.legs[key] = mergeCachedLeg(cache.legs[key], metric);
          return metric;
        },
      });
      // 切换账号时放弃旧账号的打印准备结果。
      if (scope !== storageScopeRef.current || cache !== routeCacheRef.current) return;
      if (!sharedSnapshot) {
        saveRouteCache(cache, scope);
        setRouteCacheLegs({ ...cache.legs });
        setRouteCacheVersion((version) => version + 1);
      }
      if (prepared.missingCount && !adminReader) {
        flash(sharedSnapshot
          ? `分享内容缺少 ${prepared.missingCount} 个路段的距离或时间，请更新分享后再导出`
          : `还有 ${prepared.missingCount} 个路段未能计算，请检查地图配置或网络后重试导出`);
        return;
      }
      const payload = { roadbook, metrics: prepared.metrics };
      printPayloadRef.current = payload;
      flushSync(() => setPrintPayload(payload));
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      window.print();
    } catch {
      printPayloadRef.current = null;
      setPrintPayload(null);
      flash("打印准备失败，请稍后重试导出");
    } finally {
      preparingPrintRef.current = false;
      setPrintProgress(null);
    }
  }

  function routesFromCache(snapshot: SharedSnapshot, cache: RouteCache) {
    return planShareRoutes(snapshot.roadbook.days, snapshot, (key) => {
      const leg = cache.legs[key];
      return isFreshCachedLeg(leg) ? leg : undefined;
    }, cache.paths);
  }

  async function prepareSnapshotRoutes(snapshot: SharedSnapshot): Promise<SharedSnapshot | null> {
    if (snapshot.roadbook.id === bookId && !ownerMapReady) return null;
    const cache = routeCacheRef.current;
    const scope = storageScope;
    const current = () => cache === routeCacheRef.current && scope === storageScopeRef.current;
    const initial = routesFromCache(snapshot, cache);
    if (initial.requests.length) {
      let serviceUnavailable = false;
      await mapWithConcurrency(initial.requests, ROUTE_REQUEST_CONCURRENCY, async ({ from, to, key, includePath }) => {
        if (serviceUnavailable || !current() || !routeCanRun(cache.errors[key], Date.now())) return;
        const metric = await requestRouteLeg(from, to, key, pendingLegsRef.current, cache.errors, includePath);
        if (!metric && cache.errors[key]?.retryable === false) serviceUnavailable = true;
        if (metric && current()) {
          cache.legs[key] = mergeCachedLeg(cache.legs[key], metric);
        }
      });
      if (!current()) return null;
      saveRouteCache(cache, scope);
      setRouteCacheLegs({ ...cache.legs });
      setRouteCacheVersion((version) => version + 1);
    }
    if (!current()) return null;
    const { legs, paths } = initial.requests.length ? routesFromCache(snapshot, cache) : initial;
    return { ...snapshot, legs, paths };
  }

  function buildShareSnapshot(roadbook: Roadbook): SharedSnapshot {
    const draft = { version: 1 as const, roadbook, legs: {}, createdAt: new Date().toISOString() };
    const { legs, paths } = routesFromCache(draft, routeCacheRef.current);
    return { ...draft, legs, paths };
  }

  function syncBrowserShareSnapshots(roadbook: Roadbook, snapshot: SharedSnapshot) {
    const localLinks = loadLocalShareLinks(storageScope);
    const matches = (link: ShareLink) => link.storage === "browser" && link.roadbookId === roadbook.id;
    const count = localLinks.filter(matches).length;
    if (!count) return null;
    const url = inlineShareUrl(window.location.href, snapshot);
    if (!url) return "快照过长，当前设备分享链接仍保留旧版";
    const next = localLinks.map((link) => matches(link) ? { ...link, url, roadbookTitle: roadbook.title } : link);
    saveLocalShareLinks(next, storageScope);
    setShareLinks(next);
    return `已更新 ${count} 个当前设备分享链接`;
  }

  async function syncCloudShareSnapshots(roadbook: Roadbook, options?: { cloud?: boolean }) {
    const snapshot = buildShareSnapshot(roadbook);
    const localNotice = syncBrowserShareSnapshots(roadbook, snapshot);
    if (options?.cloud === false) return localNotice;

    const listResponse = await fetch(`/api/shares?roadbookId=${encodeURIComponent(roadbook.id)}`, { headers: { Accept: "application/json" }, cache: "no-store" });
    if (!listResponse.ok) throw new Error("share_list_unavailable");
    const payload = await listResponse.json() as { links?: Array<{ token?: string; roadbookId?: string; expiresAt?: string; permanent?: boolean; unavailable?: boolean }> };
    const now = Date.now();
    const links = (payload.links ?? []).filter((link): link is { token: string; roadbookId?: string; expiresAt?: string } => Boolean(
      link.token
      && !link.unavailable
      && link.roadbookId === roadbook.id
      && (link.permanent || !link.expiresAt || new Date(link.expiresAt).getTime() > now),
    ));
    if (!links.length) return localNotice;

    const prepared = await prepareSnapshotRoutes(snapshot);
    if (!prepared) return localNotice;
    const body = JSON.stringify(prepared);
    const results = await mapWithConcurrency(links, ROUTE_REQUEST_CONCURRENCY, async (link) => {
      try {
        const response = await fetch(`/api/shares?token=${encodeURIComponent(link.token)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body,
          cache: "no-store",
        });
        return response.ok;
      } catch {
        return false;
      }
    });
    const failed = results.filter((ok) => !ok).length;
    const cloudNotice = failed ? `${failed} 个云端分享链接同步失败` : `已同步 ${links.length} 个云端分享链接`;
    return [localNotice, cloudNotice].filter(Boolean).join("，");
  }

  async function shareRoadbook() {
    if (adminReader) return;
    if (readOnly) {
      try {
        await navigator.clipboard.writeText(window.location.href);
        flash("分享链接已复制，可直接粘贴发送");
      } catch {
        flash("复制失败，请检查浏览器剪贴板权限");
      }
      return;
    }
    if (isPreparingShare || !ownerMapReady) return;
    const customAlias = window.prompt("给分享链接起个好记的别名，支持中文、英文和数字；留空会自动生成。", "");
    if (customAlias === null) return;
    setIsPreparingShare(true);
    try {
      // 先复用本地缓存，仅为缺少轨迹的路段补拉高德路径，保证分享页不会退化为地点直连线。
      const snapshot = await prepareSnapshotRoutes(buildShareSnapshot(activeRoadbook));
      if (!snapshot) return;
      const missing = missingMapData(shareRouteCoverage(snapshot));
      let shareUrl = "";
      let shareToken = "";
      let shareAlias = "";
      let requestedAlias = customAlias;
      while (!shareUrl) {
        const result = await publishShare(snapshot, requestedAlias);
        if (result.status === "created") {
          shareToken = result.token;
          shareAlias = result.alias ?? "";
          shareUrl = shareUrlForReference(shareAlias || shareToken);
        } else if (result.status === "storage_unconfigured") {
          const url = inlineShareUrl(window.location.href, snapshot);
          if (!url) {
            flash("路书超过内嵌链接长度上限，配置云端存储后即可分享");
            return;
          }
          shareUrl = url;
        } else if (result.status === "unavailable") {
          flash("云端分享暂时不可用，请稍后重试");
          return;
        } else {
          const revisedAlias = window.prompt(
            result.status === "alias_taken" ? "这个别名已经被使用，请换一个；也可以留空自动生成。" : "别名需为 2 到 32 个中文、英文或数字，可用连字符分隔；请重新输入或留空自动生成。",
            requestedAlias,
          );
          if (revisedAlias === null) {
            flash("已取消创建分享链接");
            return;
          }
          requestedAlias = revisedAlias;
        }
      }
      rememberShareLink({
        token: shareToken || undefined,
        alias: shareAlias || undefined,
        url: shareUrl,
        roadbookId: activeRoadbook.id,
        roadbookTitle: activeRoadbook.title,
        createdAt: snapshot.createdAt,
        expiresAt: new Date(Date.now() + SHARE_LINK_TTL).toISOString(),
        storage: shareToken ? "cloud" : "browser",
      });
      try {
        await navigator.clipboard.writeText(shareUrl);
        const localOnlyNotice = !shareToken ? "；云端分享未创建，此设备链接不支持别名" : "";
        flash(missing ? `分享链接已复制，仍缺${missing}${localOnlyNotice}` : `分享链接已复制，可直接粘贴发送${localOnlyNotice}`);
      } catch {
        flash("复制失败，请检查浏览器剪贴板权限");
      }
    } finally {
      setIsPreparingShare(false);
    }
  }

  function saveSettings(next: typeof settings) {
    if (readOnly) return;
    setSettings(next);
    window.localStorage.setItem(scopedStorageKey("roadbook-amap-settings", storageScope), JSON.stringify(next));
    setShowSettings(false);
    if (next.jsKey) setMapError("");
    const retryAfterSettingsChange = () => {
      routeCacheRef.current.errors = {};
      pendingLegsRef.current.clear();
      setRouteRetryVersion((version) => version + 1);
    };
    if (!authUser) {
      retryAfterSettingsChange();
      flash("高德地图配置已保存");
      return;
    }
    void fetch("/api/amap-config", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(next),
    }).then(async (response) => {
      const payload = await response.json().catch(() => ({})) as { jsKey?: string; securityCode?: string; webKey?: string };
      if (!response.ok) {
        flash("高德配置已保存在本机，但云端保存失败");
        return;
      }
      setSettings((current) => ({ ...current, jsKey: payload.jsKey ?? current.jsKey, securityCode: payload.securityCode ?? current.securityCode, webKey: payload.webKey ?? current.webKey }));
      window.localStorage.setItem(scopedStorageKey("roadbook-amap-settings", storageScope), JSON.stringify({ ...next, ...payload }));
      retryAfterSettingsChange();
      flash("高德配置已保存到云端");
    }).catch(() => flash("高德配置已保存在本机，但云端保存失败"));
  }

  function logoutAccount() {
    if (!authUser) return;
    void fetch("/api/auth/logout", { method: "POST", cache: "no-store" }).finally(() => { window.location.href = "/"; });
  }

  async function loadAdminUsers() {
    if (authUser?.username !== "admin") return;
    setIsLoadingAdminUsers(true);
    setAdminUsersError("");
    try {
      const response = await fetch("/api/admin/users", { headers: { Accept: "application/json" }, cache: "no-store" });
      const payload = await response.json().catch(() => ({})) as { users?: AdminUserSummary[]; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "admin-users-load-failed");
      setAdminUsers(Array.isArray(payload.users) ? payload.users : []);
    } catch {
      setAdminUsersError("暂时无法读取用户资料，请稍后刷新重试。");
    } finally {
      setIsLoadingAdminUsers(false);
    }
  }

  async function deleteAdminUser(user: AdminUserSummary) {
    if (authUser?.username !== "admin" || user.username === "admin" || deletingAdminUserId) return;
    if (!window.confirm(`确定删除用户“${user.username}”吗？该用户的路书、登录会话、分享记录和高德缓存都会被永久删除。`)) return;
    setDeletingAdminUserId(user.id);
    try {
      const response = await fetch(`/api/admin/users?userId=${encodeURIComponent(user.id)}`, { method: "DELETE", headers: { Accept: "application/json" }, cache: "no-store" });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "admin-user-delete-failed");
      setAdminUsers((current) => current.filter((item) => item.id !== user.id));
      flash(`用户“${user.username}”已删除`);
    } catch {
      flash("删除失败，请刷新后重试");
    } finally {
      setDeletingAdminUserId(null);
    }
  }

  function toggleAdminLibrary(open: boolean) {
    const url = new URL(window.location.href);
    if (open) url.searchParams.set("adminLibrary", "1");
    else url.searchParams.delete("adminLibrary");
    window.history.replaceState(window.history.state, "", url);
    setShowAdminLibrary(open);
  }

  async function copyFromAdminLibrary(source: { ownerId: string; id: string }, requestId: string) {
    if (authUser?.username !== "admin" || readOnly) throw new Error("请使用管理员账号重新登录。");
    const query = new URLSearchParams({ ownerId: source.ownerId, roadbookId: source.id });
    const response = await fetch(`/api/admin/roadbooks/copy?${query}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId }), cache: "no-store",
    }).catch(() => { throw new Error("暂时无法连接云端，请重试。"); });
    if (response.status === 401 || response.status === 403) throw new Error("请使用管理员账号重新登录。");
    if (response.status === 404) throw new Error("原路书已不存在，请刷新列表。");
    if (!response.ok) throw new Error("暂时无法复制这本路书，请重试。");
    const data = await response.json() as ReadOnlyRoadbook;
    const [roadbook] = normalizeRoadbookDates([data.roadbook]);
    if (roadbook?.id !== "roadbook-copy-" + requestId || !data.legs || storageScope !== storageScopeRef.current) {
      throw new Error("无法读取副本，请重试。");
    }
    hydrateRecordedMap({ ...data, roadbook }, routeCacheRef.current);
    hydratedMapsRef.current.add(JSON.stringify([storageScope, roadbook.id]));
    setRouteCacheLegs({ ...routeCacheRef.current.legs });
    setRouteCacheVersion(version => version + 1);
    saveRouteCache(routeCacheRef.current, storageScope);

    // The server only appended this copy. Keep the admin's unrelated local
    // drafts and last confirmed cloud baseline exactly as they were.
    const prepend = (books: Roadbook[]) => [roadbook, ...books.filter(book => book.id !== roadbook.id)];
    flushScheduledRoadbookSave();
    const next = prepend(roadbooks);
    const dirty = localDraftDirtyRef.current;
    if (dirty) {
      const baseline = loadSyncedRoadbooks(storageScope);
      if (baseline.length) saveSyncedRoadbooks(prepend(baseline), storageScope);
    }
    if (pendingCloudRoadbooksRef.current) pendingCloudRoadbooksRef.current = prepend(pendingCloudRoadbooksRef.current);
    saveRoadbooks(next, dirty, storageScope);
    setRoadbooksState(next);
    openImportedRoadbook(roadbook);
    toggleAdminLibrary(false);
    flash(`已复制到我的路书「${roadbook.title}」`);
  }

  function openAdminUsers() {
    if (readOnly || authUser?.username !== "admin") return;
    setShowAdminUsers(true);
    void loadAdminUsers();
  }

  const storageStatusLabel = storageStatus === "remote"
    ? "已同步到云端"
    : storageStatus === "saving"
      ? "正在保存到云端"
      : storageStatus === "loading"
        ? "正在连接云端"
        : storageStatus === "local"
          ? "已自动保存到本机"
          : "云端当前不可用";
  const routeConnectionLabel = readOnly ? (mapReady ? "高德地图已接入" : "正在加载高德地图") : mapReady ? "高德路线已接入" : "示例路线预览";

  if (authFailed) {
    return <main className="share-error-page"><div className="share-error-card"><RoadbookMark /><h1>未能确认当前账号</h1><p>请检查网络后重试。如果登录已过期，刷新后可以重新登录。</p><button className="primary-button" type="button" onClick={() => window.location.reload()}>重新加载</button></div></main>;
  }

  if (adminReader && adminReader.status !== "ready") {
    return <main className="share-error-page"><div className="share-error-card"><RoadbookMark /><h1>{adminReader.status === "loading" ? "正在读取路书…" : "无法打开路书"}</h1>{adminReader.status === "error" && <p>{adminReader.message}</p>}<a className="primary-button" href={ADMIN_LIBRARY_URL}>返回全部路书</a></div></main>;
  }

  if (shareLoadError) {
    return <main className="share-error-page"><div className="share-error-card"><RoadbookMark /><div className="eyebrow">SHARE LINK UNAVAILABLE</div><h1>分享链接无效</h1><p>链接可能被截短、已过期，或已经被创建者撤销。请向分享者重新获取完整链接。</p><Link className="primary-button" href="/">返回首页 <span>→</span></Link></div></main>;
  }

  return (
    <main className={`app-shell ${isResizing ? "is-resizing" : ""} ${readOnly ? "read-only-view" : ""} ${isShareOverview ? "share-overview-view" : ""} ${showBaselineMigration ? "has-migration-banner" : ""}`}>
      <header className="topbar">
        <div className="brand-lockup">
          <RoadbookMark />
          <div>
            <div className="brand-name">路书 <span>ROAM NOTE</span></div>
            <div className="brand-tagline">把路上的每一个想法，排成一段好走的旅程</div>
          </div>
        </div>
        <div className="top-actions">
          {readOnly ? <>{adminReader && <a className="ghost-button" href={ADMIN_LIBRARY_URL}>← 返回全部路书</a>}<div className="share-mode-label"><span>{adminReader ? "管理员只读" : "分享路书"}</span><small>{adminReader ? `所属账号 · ${adminReader.username}` : "路径、费用和时间以快照为准"}</small></div>{!adminReader && <span className="route-connection-status"><span className={`route-status-dot ${mapReady ? "connected" : ""}`} />{routeConnectionLabel}</span>}</> : <><button className="library-button" type="button" onClick={() => setShowLibrary(true)}>☷ 我的路书 <span>{roadbooks.length}</span></button><button className="share-manager-button" type="button" disabled={!authReady || storageStatus === "loading"} onClick={openShareManager}>↗ 分享管理</button>{authUser?.username === "admin" && <><button className="library-button admin-library-trigger" type="button" onClick={() => toggleAdminLibrary(true)}>全部路书</button><button className="admin-users-button" type="button" onClick={openAdminUsers} aria-label="用户管理" title="用户管理">用户管理</button></>}<div className="top-system-status"><button className="sync-status" type="button" onClick={saveTrip}><span className="status-dot" />{storageStatusLabel}</button><span className="route-connection-status"><span className={`route-status-dot ${mapReady ? "connected" : ""}`} />{routeConnectionLabel}</span></div><button className="map-settings-button" type="button" onClick={() => setShowSettings(true)}>配置地图</button><button className="new-roadbook-button" type="button" onClick={() => setShowLibrary(true)}>＋ 新路书</button><button className="avatar" type="button" onClick={logoutAccount} aria-label={authUser ? `退出 ${authUser.username}` : "用户菜单"} title={authUser ? `当前账号：${authUser.username}，点击退出` : undefined}>{authUser?.username.slice(0, 1).toUpperCase() ?? "Y"}</button></>}
        </div>
      </header>
      {showBaselineMigration && !readOnly && (
        <div className="baseline-migration-banner" role="status">
          <p>本机有升级前未同步的草稿。为避免把你删过的地点插回来，这次先保留本机；云端新地点要等你确认后才合并。</p>
          <div className="baseline-migration-actions">
            <button type="button" onClick={keepLocalBaselineDraft}>保留本机</button>
            <button type="button" className="baseline-migration-cloud" onClick={useCloudAfterBaselineMigration}>使用云端</button>
          </div>
        </div>
      )}

      <div ref={workspaceRef} className={`workspace ${isRoadbookOverview ? "share-overview-workspace" : ""}`} style={{ "--editor-track": `${editorWidth}fr`, "--map-track": `${100 - editorWidth}fr` } as CSSProperties}>
        <aside className="sidebar">
          <div className="sidebar-intro">
            <div className="eyebrow">{adminReader ? "全部路书" : `MY ROADBOOK / ${String(roadbooks.findIndex((roadbook) => roadbook.id === activeRoadbookId) + 1).padStart(2, "0")}`}</div>
            <h1>{starterTrip.title}</h1>
            <p>{starterTrip.description}</p>
            <div className="trip-meta"><span>⌖ {starterTrip.region} · {days.length} 天</span><span>◇ {totalStops} 个地点</span></div>
          </div>

          <button className={`roadbook-distance-summary ${roadbookDistanceSummary.complete ? "ready" : "pending"} ${isRoadbookOverview ? "selected" : ""}`} type="button" onClick={() => readOnly ? setShareMapMode("overview") : setEditorMapMode("overview")} aria-pressed={isRoadbookOverview} aria-label="查看全程地图总览">
            <span className="roadbook-overview-icon" aria-hidden="true">⌁</span><span className="roadbook-distance-summary-label">全程地图总览</span>
            <strong>{roadbookDistanceSummary.complete ? formatKilometers(roadbookDistanceSummary.distance) : readOnly ? "未完整记录" : amapLoaded ? isRoadbookOverview ? "计算中…" : "查看总览计算" : "待连接高德"}</strong>
            <span className="roadbook-distance-summary-arrow" aria-hidden="true">{isRoadbookOverview ? "已查看" : "查看 →"}</span>
          </button>
          {adminReader?.status === "ready" && sharedSnapshot && (
            <AdminMapRepairButton key={JSON.stringify([adminReader.id, sharedSnapshot.roadbook.id])}
              owner={adminReader} snapshot={sharedSnapshot}
              onSaved={({ legs, paths }) => setSharedSnapshot(current => current && { ...current, legs, paths })} />
          )}
          <div className="day-list-header"><span>行程安排</span><span className="day-count">{days.length} DAYS</span></div>
          <div className="day-list">
            {days.map((day, index) => {
              const distanceSummary = dayDistanceById[day.id];
              const distanceLabel = distanceSummary?.complete
                ? formatKilometers(distanceSummary.distance)
                : readOnly
                  ? "未记录"
                  : !amapLoaded
                    ? "待计算"
                    : isRoadbookOverview || day.id === selectedDay.id
                      ? "计算中…"
                      : "切换日期计算";
              return <div className="day-wrap" key={day.id}>
                <button className={`day-card ${selectedDayId === day.id && !isRoadbookOverview ? "selected" : ""}`} type="button" onClick={() => { setSelectedDayId(day.id); if (readOnly) setShareMapMode("day"); else setEditorMapMode("day"); }}>
                  <span className="day-number">{String(index + 1).padStart(2, "0")}</span>
                  <span className="day-copy"><strong>{day.title}</strong><span className="day-meta-row"><small>{day.date} · {day.stops.length} 个地点</small><small className={`day-distance ${distanceSummary?.complete ? "ready" : ""}`}>{distanceLabel}</small></span></span>
                  <span className="day-arrow">{selectedDayId === day.id && !isRoadbookOverview ? "↗" : "→"}</span>
                </button>
                {!readOnly && <><div className="day-hover-actions">
                  <button type="button" onClick={() => moveDay(day.id, -1)} aria-label="提前一天">↑</button>
                  <button type="button" onClick={() => moveDay(day.id, 1)} aria-label="顺延一天">↓</button>
                  <button type="button" onClick={() => removeDay(day.id)} aria-label="删除这一天">×</button>
                </div>
                {index < days.length - 1 && <button className="insert-line" type="button" onClick={() => insertDay(day.id)}><span>＋</span> 在这里插入一天</button>}</>}
              </div>;
            })}
          </div>

          {!readOnly && <button className="add-day-button" type="button" onClick={() => insertDay(days.at(-1)?.id)}><span>＋</span> 在行程末尾添加一天</button>}
        </aside>

        {!isRoadbookOverview && <>
        <section className="editor-pane">
          <div className="editor-head">
            <div>
              <div className="crumb">{starterTrip.title} <span>/</span> 第 {days.findIndex((day) => day.id === selectedDayId) + 1} 天</div>
              <div className="title-row"><input readOnly={readOnly} aria-label={readOnly ? "当天标题" : "编辑当天标题"} value={selectedDay.title} onChange={(event) => updateSelectedDay((day) => ({ ...day, title: event.target.value }))} />{!readOnly && <span className="edit-hint">↗</span>}</div>
              <input className="subtitle-input" readOnly={readOnly} aria-label={readOnly ? "当天副标题" : "编辑当天副标题"} value={selectedDay.subtitle} onChange={(event) => updateSelectedDay((day) => ({ ...day, subtitle: event.target.value }))} />
            </div>
            <div className="editor-actions">{!readOnly && <button className="ghost-button" type="button" onClick={() => openPlaceSearch()}>＋ 添加地点</button>}{!readOnly && <button className="ghost-button" type="button" onClick={() => setShowCopyRoadbook(true)}>⧉ 复制当前路书</button>}<button className="export-button" type="button" disabled={printProgress !== null || !ownerMapReady || storageStatus === "loading"} aria-busy={printProgress !== null} onClick={() => void exportPdf()}>{printProgress ? `正在准备打印${printProgress.total ? ` ${printProgress.completed}/${printProgress.total}` : ""}…` : "↗ 导出 PDF"}</button>{!readOnly && <button className="share-button" type="button" disabled={isPreparingShare || !ownerMapReady} onClick={() => void shareRoadbook()}>{isPreparingShare ? "正在补齐全程路线…" : "↗ 分享路书"}</button>}{readOnly && !adminReader && <button className="share-button" type="button" onClick={() => void shareRoadbook()}>↗ 复制分享链接</button>}{!readOnly && <button className="primary-button" type="button" onClick={saveTrip}>保存路书 <span>⌘ S</span></button>}<a className="mobile-navigation-button" href={amapNavigationUrl(selectedDay.stops)} onClick={(event) => navigateWithAmapApp(event, selectedDay.stops)} target="_blank" rel="noreferrer">↗ 高德导航</a></div>
          </div>

          <div className="stats-strip"><div className="date-stat"><span className="stat-label">当日日期</span><input className="departure-date" readOnly={readOnly} disabled={readOnly} type="date" value={selectedDayDateValue} aria-label={readOnly ? "当日日期" : "修改当日日期"} onInput={(event) => updateSelectedDayDate(event.currentTarget.value)} /></div><div><span className="stat-label">总里程</span><strong>{routeDistance}</strong></div><div><span className="stat-label">预计驾驶</span><strong>{routeDuration}</strong></div><div><span className="stat-label">游玩停留</span><strong>{dayStaySeconds ? formatDuration(dayStaySeconds) : "未安排"}</strong></div><div><span className="stat-label">预计结束</span><strong>{dayEndTime || "待规划"}</strong></div><div><span className="stat-label">当日高速费</span><strong>{routeSummary?.tolls !== undefined ? formatTolls(routeSummary.tolls) : readOnly ? "未记录" : selectedDayHasRouteError ? "正在重试…" : amapLoaded ? "计算中…" : "待获取"}</strong></div><div className="cumulative-toll-stat"><span className="stat-label">截至当前累计高速费</span><button className="cumulative-toll-button" type="button" onClick={() => setShowCumulativeTolls(true)} aria-haspopup="dialog">{cumulativeTollsComplete ? `${formatTolls(cumulativeTollsAmount)} · 查看` : readOnly ? "未记录 · 查看" : selectedDayHasRouteError ? "正在重试… · 查看" : amapLoaded ? "计算中…" : "点击计算"}</button></div><div className="cumulative-distance-stat"><span className="stat-label">截至当前累计总里程</span><strong>{cumulativeDistanceSummary.complete ? formatKilometers(cumulativeDistanceSummary.distance) : readOnly ? "未完整记录" : selectedDayHasRouteError ? "正在重试…" : amapLoaded ? "计算中…" : "待连接高德"}</strong></div></div>

          <div className="stops-section">
            <div className="section-heading">
              <div><div className="eyebrow">DAY {String(selectedDayIndex + 1).padStart(2, "0")} / TIMELINE</div><h2>这一天，去哪里</h2></div>
              {readOnly || !activeRoadbook.nioSwapPlanning ?
                <span className="section-note">{adminReader ? "行程以云端原稿为准" : readOnly ? "路径、费用和时间以分享时记录为准" : "拖动顺序也可以，先把想去的地方放进来"}</span> :
                <button className="swap-trigger" type="button" aria-haspopup="dialog"
                  disabled={!ownerMapReady || storageStatus === "loading" || selectedDay.stops.length < 2 || !selectedDay.stops.every(isNavigableShareStop)}
                  title={selectedDay.stops.length < 2 ? "先添加出发点和目的地" : "按当天驾驶路线安排换电站"}
                  onClick={() => setShowSwapPlanner(true)}>
                  <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
                    <rect x="2" y="6" width="18" height="12" rx="3" /><path d="M22.5 10v4M12 9l-3 3h4l-3 3" />
                  </svg>蔚来换电规划
                </button>}
            </div>
            <div className="timeline">
              {selectedDay.stops.length === 0 && <div className="empty-day-state"><span>⌖</span><strong>这一天还没有地点</strong>{!readOnly && <p>先添加一个出发点，再继续安排当天行程。</p>}{!readOnly && <button className="primary-button" type="button" onClick={() => openPlaceSearch()}>＋ 添加第一个地点</button>}</div>}
              {selectedDay.stops.map((stop, index) => {
                const destination = selectedDay.stops[index + 1];
                const swap = stop.kind === "换电";
                const serviceAreaKey = destination ? legCacheKey(stop, destination) : "";
                const serviceAreaState = serviceAreaKey ? serviceAreaLegs[serviceAreaKey] : undefined;
                const hideNonHighwayLeg = serviceAreaState?.status === "ready" && !serviceAreaState.highway;
                return <div className="stop-leg-group" key={stop.id}>
                <div className="stop-row">
                  <div className="timeline-rail"><span className={`stop-dot ${stop.kind === "住宿" ? "stay" : ""}`}>{index + 1}</span>{index < selectedDay.stops.length - 1 && <i />}</div>
                  <div className="stop-content">
                    <div className="stop-main">
                      <div>
                        {stop.kind === "出发" ? <>
                          <div className="stop-kicker"><span className="kind-pill orange">{stop.kind}</span><input className="departure-time" readOnly={readOnly} disabled={readOnly} type="time" value={extractClock(stop.duration)} aria-label={`${readOnly ? "" : "修改"}${stop.name}出发时间`} onChange={(event) => updateDepartureTime(stop.id, event.target.value)} /></div>
                          <h3>{stop.name}</h3>
                          {index < selectedDay.stops.length - 1 && <div className="leg-summary"><span>↘</span>{displayLegMetrics[stop.id]?.status === "loading" ? "正在计算路线…" : adminReader && displayLegMetrics[stop.id] ? formatRecordedLeg(displayLegMetrics[stop.id]) : displayLegMetrics[stop.id]?.status === "ready" ? <>约 {formatDistance(displayLegMetrics[stop.id].distance)} · {formatDuration(displayLegMetrics[stop.id].duration)}</> : adminReader ? "该路段未记录" : readOnly ? "分享时未记录该路段" : "路线距离待加载"}</div>}
                        </> : <div className="stop-destination-line">
                          <span className={`kind-pill ${stop.kind === "住宿" || swap ? "green" : ""}`}>{stop.kind}</span>
                          <h3 className="stop-inline-name">{stop.name}</h3>
                          <div className="stop-time-row">
                            {stopArrivalTimes[index] && <span className="stop-arrival">预计 {stopArrivalTimes[index]} 到达</span>}
                            {readOnly ? (stopStayMinutes(stop) > 0 && <span className="stop-stay">停留 {formatStayLabel(stopStayMinutes(stop))}</span>) : <label className="stay-control"><span>停留</span><select className="stay-time" value={stopStayMinutes(stop)} aria-label={`修改${stop.name}停留时间`} onChange={(event) => updateStayMinutes(stop.id, Number(event.target.value))}>{stayOptionsFor(stop).map((option) => <option key={option.minutes} value={option.minutes}>{option.label}</option>)}</select></label>}
                            {stopStayMinutes(stop) > 0 && stopLeaveTimes[index] && <span className="stop-leave">{stopLeaveTimes[index]} 离开</span>}
                          </div>
                          {index < selectedDay.stops.length - 1 && <div className="leg-summary"><span>↘</span>{displayLegMetrics[stop.id]?.status === "loading" ? "正在计算路线…" : adminReader && displayLegMetrics[stop.id] ? formatRecordedLeg(displayLegMetrics[stop.id]) : displayLegMetrics[stop.id]?.status === "ready" ? <>约 {formatDistance(displayLegMetrics[stop.id].distance)} · {formatDuration(displayLegMetrics[stop.id].duration)}</> : adminReader ? "该路段未记录" : readOnly ? "分享时未记录该路段" : "路线距离待加载"}</div>}
                        </div>}
                        <a className="stop-navigation-button" href={amapStopNavigationUrl(stop)} target="_blank" rel="noreferrer">导航到这里 ↗</a>
                      </div>
                      {!readOnly && <div className="stop-tools">{stop.kind !== "出发" && <button className="set-departure-button" type="button" onClick={() => setStopAsDeparture(stop.id)} aria-label={`将${stop.name}设为出发点`}>设为出发</button>}<button type="button" onClick={() => openPlaceSearch(stop.id)} aria-label={`修改${stop.name}`}>✎</button><button type="button" onClick={() => moveStop(stop.id, -1)} aria-label="上移地点">↑</button><button type="button" onClick={() => moveStop(stop.id, 1)} aria-label="下移地点">↓</button><button type="button" onClick={() => removeStop(stop.id)} aria-label="删除地点">×</button></div>}
                    </div>
                    {index === selectedDay.stops.length - 1 && <div className="trip-total-summary"><span>总时长</span><strong>{routeSummary?.duration !== undefined ? formatDuration(routeSummary.duration + dayStaySeconds) : selectedDay.stops.length < 2 ? "待规划" : readOnly ? "未记录" : mapReady ? "正在计算…" : "待连接高德"}</strong>{dayStaySeconds > 0 && <span className="stay-summary">含停留 {formatDuration(dayStaySeconds)}</span>}{routeSummary?.tolls !== undefined && <span className="toll-summary">高速费 {formatTolls(routeSummary.tolls)}</span>}{days.at(-1)?.id === selectedDay.id && <span className="toll-summary total-toll-summary">全程高速费 {allRoadbookTolls.complete ? formatTolls(allRoadbookTolls.amount) : readOnly ? "未记录" : amapLoaded ? "计算中…" : "待获取"}</span>}</div>}
                    {!readOnly && editingNoteStopId === stop.id && <div className="stop-note-editor"><textarea value={noteDraft} maxLength={200} autoFocus aria-label={`编辑${stop.name}备注`} placeholder="写下这个途经点的提醒，例如：补能、吃饭或拍照" onChange={(event) => setNoteDraft(event.target.value)} onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter") saveStopNote(stop.id); if (event.key === "Escape") cancelNoteEdit(); }} /><div className="stop-note-actions"><small>{noteDraft.length}/200 · ⌘↵ 保存</small><div><button type="button" onClick={cancelNoteEdit}>取消</button><button className="save-note-button" type="button" onClick={() => saveStopNote(stop.id)}>保存备注</button></div></div></div>}
                    {!readOnly && editingNoteStopId !== stop.id && <div className={`stop-note ${stop.note ? "has-note" : "empty-note"}`}><span>✦</span>{stop.note ? <><span className="note-text">{stop.note}</span><button type="button" onClick={() => startNoteEdit(stop)}>编辑</button></> : <button type="button" onClick={() => startNoteEdit(stop)}>添加备注</button>}</div>}
                    {readOnly && stop.note && <div className="stop-note has-note"><span>✦</span><span className="note-text">{stop.note}</span></div>}
                  </div>
                </div>
                {destination && !readOnly && !hideNonHighwayLeg && <div className={`leg-service-zone ${activeServiceAreaLeg === serviceAreaKey ? "open" : ""}`}>
                  <button className="leg-service-trigger" type="button" aria-expanded={activeServiceAreaLeg === serviceAreaKey} aria-controls={`service-areas-${stop.id}`} onClick={() => { const opening = activeServiceAreaLeg !== serviceAreaKey; setActiveServiceAreaLeg(opening ? serviceAreaKey : null); if (opening) void loadLegServiceAreas(stop, destination); }}><span className="leg-service-line" /><span className="leg-service-icon">S</span><span>{serviceAreaState?.status === "loading" ? "正在查找沿途服务区" : serviceAreaState?.status === "ready" ? `沿途 ${serviceAreaState.items.length} 个高速服务区` : serviceAreaState?.status === "error" ? "重新查询沿途服务区" : "查看高速服务区"}</span><span className="leg-service-chevron">⌄</span></button>
                  {activeServiceAreaLeg === serviceAreaKey && <div className="leg-service-panel" id={`service-areas-${stop.id}`} role="region" aria-label={`${stop.name}到${destination.name}沿途高速服务区`}>
                    {serviceAreaState?.status === "loading" || !serviceAreaState ? <div className="leg-service-message"><span className="service-loading-dot" />正在沿高速路线查找服务区…</div> : serviceAreaState.status === "error" ? <div className="leg-service-message error">暂时无法读取高德服务区，点击上方重试。</div> : serviceAreaState.items.length ? <><div className="leg-service-panel-head"><span>{stop.name} → {destination.name}</span><strong>{serviceAreaState.items.length} 个服务区</strong></div><div className="leg-service-list">{serviceAreaState.items.map((area) => <button className="leg-service-item" type="button" key={area.id ?? `${area.name}-${area.lng}-${area.lat}`} onClick={() => insertServiceArea(stop.id, area)}><span className="service-area-marker">S</span><span className="service-area-copy"><strong>{area.name}</strong><small>{area.address} · 距本段起点约 {formatDistance(area.distanceFromStart)}</small></span><span className="service-area-add">＋ 插入</span></button>)}</div></> : <div className="leg-service-message">已识别高速路段，暂未搜索到沿线服务区。</div>}
                  </div>}
                </div>}
                </div>;
              })}
            </div>
            {!readOnly && selectedDay.stops.length > 0 && <button className="inline-add" type="button" onClick={() => openPlaceSearch()}>＋ 在这一天添加一个地点</button>}
          </div>
        </section>

        <div className={`split-divider ${isResizing ? "dragging" : ""}`} role="separator" aria-orientation="vertical" aria-label="调整编辑区和地图宽度" aria-valuemin={32} aria-valuemax={68} aria-valuenow={Math.round(editorWidth)} onPointerDown={startResize} onPointerMove={(event) => isResizing && updateEditorWidth(event.clientX)} onPointerUp={finishResize} onPointerCancel={finishResize}><span>⋮</span></div>
        </>}

        <section className="map-panel">
          <div className="map-topbar"><div><span className="map-label">{adminReader ? mapRoutePaths.length ? "已保存的行车轨迹" : "行程地点示意图" : isRoadbookOverview ? "ROADBOOK OVERVIEW" : "LIVE MAP / AMAP"}</span><strong>{isRoadbookOverview ? "全程地图总览" : selectedDay.title}</strong></div>{!readOnly && <button className="map-control" type="button" onClick={() => setShowSettings(true)}>{settings.jsKey ? "已连接" : "连接高德"} <span>↗</span></button>}</div>
          <div className={`map-wrap ${mapReady ? "has-amap" : ""} ${isRoadbookOverview ? "overview-map-wrap" : ""}`}>
            <div className="map-fallback" aria-label="路线示意图">
              <div className="map-grid" />
              <div className="map-river" />
              <div className="map-mountain mountain-one" /><div className="map-mountain mountain-two" />
              {!adminReader && !mapRoutePaths.length && <div className="route-line" />}
              {mapRoutePaths.length > 0 && <svg className="snapshot-route" viewBox="0 0 100 100" preserveAspectRatio="none" aria-label={isRoadbookOverview ? "全程路线" : "当天路线"}>{sharedMapProjection.lines.map((line, index) => <polyline key={`${index}-${line.slice(0, 20)}`} points={line} className={isRoadbookOverview ? "overview-route-segment" : undefined} />)}</svg>}
              {mapMarkerStops.map((stop, index) => { const point = adminReader ? sharedMapProjection.markers[index] ?? { x: 50, y: 50 } : mapRoutePaths.length > 0 ? sharedMapProjection.markers[index] : { x: 18 + (index * 29), y: 66 - (index * 17) }; return <div key={`${stop.id}-${index}`} className={`fallback-marker ${isRoadbookOverview ? "overview-marker" : ""}`} style={{ left: `${point.x}%`, top: `${point.y}%` }}><span>{stop.mapLabel ?? index + 1}</span>{!isRoadbookOverview && <label>{stop.name}</label>}</div>; })}
              {!adminReader && <div className="map-coordinates"><span>30°03′N</span><span>101°58′E</span></div>}
              <div className="map-compass">N<br /><span>✦</span></div>
              {isRoadbookOverview && <div className="snapshot-map-badge">{adminReader ? `全程 ${days.length} 天 · ${mapRoutePaths.length ? "显示已记录轨迹" : "仅有停靠点坐标"}` : !missingPathDays ? `全程 ${days.length} 天 · 路线已完整记录` : `全程 ${days.length} 天 · ${missingPathDays} 天路线未完整记录`}</div>}
              {!settings.jsKey && !readOnly && !mapRoutePaths.length && <div className="map-message"><span className="map-message-icon">⌖</span><strong>接入高德地图，查看真实路线</strong><p>当前分享页暂时无法加载高德地图底图。</p><button type="button" onClick={() => setShowSettings(true)}>去设置 Key <span>→</span></button></div>}
            </div>
            <div className="map-host" ref={mapContainer} />
          </div>
          <div className="map-bottom"><div className="legend"><span><i className="legend-dot orange" />{isRoadbookOverview ? "每日出发点" : "行程地点"}</span><span><i className="legend-dot green" />{isRoadbookOverview ? "全程路线分段" : "住宿"}</span></div><a href={amapNavigationUrl(mapNavigationStops)} onClick={(event) => navigateWithAmapApp(event, mapNavigationStops)} target="_blank" rel="noreferrer">{isRoadbookOverview ? "在高德中查看起终点" : "在高德中导航"} ↗</a></div>
        </section>
      </div>

      {printPayload && <PrintRoadbook roadbook={printPayload.roadbook} legMetrics={printPayload.metrics} />}

      {showLibrary && <RoadbookLibraryModal roadbooks={roadbooks} activeRoadbookId={activeRoadbookId} onClose={() => setShowLibrary(false)} onSelect={openRoadbook} onCreate={createRoadbook} onDelete={deleteRoadbook} />}
      {showCopyRoadbook && <CopyRoadbookModal sourceTitle={activeRoadbook.title} onClose={() => setShowCopyRoadbook(false)} onSave={copyRoadbook} />}
      {showShareManager && <ShareManagerModal links={shareLinks} editableRoadbooks={roadbooks} loadState={shareHistoryState} importingShareKey={importingShareKey} renewingShareToken={renewingShareToken} repairingShareToken={repairingShareToken} onRepair={repairShareRoutes} onRenew={renewShareLink} onClose={() => setShowShareManager(false)} onRefresh={() => void refreshShareLinks()} onCopy={(link) => void copyShareLink(link)} onRevoke={(link) => void revokeShareLink(link)} onImport={importShareAsEditable} onImportAll={importAllSharesAsEditable} onOpen={openShareEditableSource} />}
      {showAdminLibrary && authUser?.username === "admin" && !readOnly && <AdminRoadbookLibrary onClose={() => toggleAdminLibrary(false)} onCopy={copyFromAdminLibrary} canCopy={authReady && storageStatus !== "loading" && storageStatus !== "saving"} />}
      {showAdminUsers && <AdminUsersModal users={adminUsers} isLoading={isLoadingAdminUsers} error={adminUsersError} deletingUserId={deletingAdminUserId} onClose={() => setShowAdminUsers(false)} onRefresh={() => void loadAdminUsers()} onDelete={(user) => void deleteAdminUser(user)} />}
      {showAddPlace && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && closePlaceSearch()}><div className="modal-card add-modal"><div className="modal-head"><div><span className="eyebrow">{editingStopId ? "EDIT A PLACE" : "ADD A PLACE"}</span><h2>{editingStopId ? "修改这个地点" : "把想去的地方放进来"}</h2></div><button type="button" className="modal-close" onClick={closePlaceSearch}>×</button></div><div className="search-box"><span>⌕</span><input value={query} placeholder="搜索景点、餐厅或酒店" onChange={(event) => { setQuery(event.target.value); schedulePlaceSearch(event.target.value); }} onKeyDown={(event) => event.key === "Enter" && (event.preventDefault(), searchPlacesImmediately(event.currentTarget.value))} /><button type="button" onClick={() => searchPlacesImmediately()}>搜索</button></div><div className="search-results">{searchResults.length ? searchResults.map((result) => <button className="search-result" type="button" key={result.id} title={editingStopId ? "修改地点" : "添加地点"} aria-label={`${editingStopId ? "修改为" : "添加"}${result.name}`} onClick={() => addSearchResult(result)}><span className="result-pin">⌖</span><span><strong>{result.name}</strong><small>{formatSearchResultMeta(result)}</small></span><span className={`result-add ${editingStopId ? "edit-result-icon" : ""}`} aria-hidden="true">{editingStopId ? "✎" : "＋"}</span></button>) : <div className="empty-results"><span>⌖</span><p>{query ? "正在结合当前行程位置搜索，或按回车立即搜索" : editingStopId ? "搜索并选择新的地点" : "搜索一个地点，加入第 " + (days.findIndex((day) => day.id === selectedDayId) + 1) + " 天"}</p></div>}</div><div className="modal-foot">{editingStopId ? "选择搜索结果后会替换原地点，行程类型、出发时间和备注会保留。" : "搜索会结合当天行程位置、城市和全国结果，并优先显示名称最匹配的地点。"}</div></div></div>}

      {showSwapPlanner && !readOnly && activeRoadbook.nioSwapPlanning && selectedDay.stops.length >= 2 && (
        <SwapDialog key={JSON.stringify([storageScope, bookId, selectedDayRouteDependencyKey, selectedDay.stops.map(stop => stop.name)])}
          stops={selectedDay.stops} day={selectedDayIndex + 1} getRoute={swapRoute}
          storageKey={scopedStorageKey("roadbook-nio-v1", storageScope)}
          onClose={() => setShowSwapPlanner(false)} onApply={applySwapPlan} />
      )}
      {showCumulativeTolls && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && setShowCumulativeTolls(false)}><div className="modal-card cumulative-tolls-modal" role="dialog" aria-modal="true" aria-labelledby="cumulative-tolls-title"><div className="modal-head"><div><span className="eyebrow">TOLL CALCULATOR</span><h2 id="cumulative-tolls-title">截至第 {selectedDayIndex + 1} 天</h2></div><button type="button" className="modal-close" onClick={() => setShowCumulativeTolls(false)} aria-label="关闭累计高速费">×</button></div><p className="cumulative-tolls-lead">从 {days[0]?.date ?? "出发日"} 出发，累计计算到 {selectedDay.date} 的所有行程高速费。</p><div className="cumulative-tolls-total"><span>累计高速费</span><strong>{cumulativeTollsComplete ? formatTolls(cumulativeTollsAmount) : readOnly ? "未记录" : amapLoaded ? "正在计算…" : "待获取"}</strong></div><div className="cumulative-tolls-list">{cumulativeTollDays.map(({ day, complete, amount }, index) => <div className="cumulative-toll-row" key={day.id}><div><strong>第 {index + 1} 天 · {day.date}</strong><small>{day.title}</small></div><span>{complete ? formatTolls(amount) : readOnly ? "未记录" : amapLoaded ? "计算中…" : "待获取"}</span></div>)}</div>{!cumulativeTollsComplete && !readOnly && !amapLoaded && <div className="modal-foot">请先连接高德地图，路线规划完成后再次打开这里即可看到累计高速费。</div>}<div className="modal-actions"><button className="primary-button" type="button" onClick={() => setShowCumulativeTolls(false)}>知道了 <span>→</span></button></div></div></div>}

      {showSettings && <SettingsModal settings={settings} onClose={() => setShowSettings(false)} onSave={saveSettings} />}
      {showToast && <div className="toast"><span>✓</span>{showToast}</div>}
      {ownerMapError && <button className="map-error" type="button" onClick={() => setOwnerMapAttempt(attempt => attempt + 1)}>云端地图读取失败，已暂停算路。点击重试</button>}
      {mapError && <button className="map-error" type="button" onClick={() => setMapError("")}>{mapError} <span>×</span></button>}
    </main>
  );
}

function PrintRoadbook({ roadbook, legMetrics }: { roadbook: Roadbook; legMetrics: Record<string, PrintMetric> }) {
  const totalStops = roadbook.days.reduce((sum, day) => sum + day.stops.length, 0);
  return <div className="print-only roadbook-print">
    <div className="print-cover"><RoadbookMark print /><div className="eyebrow">ROAM NOTE / ROADBOOK</div><h1>{roadbook.title}</h1><p>{roadbook.description}</p><div className="print-summary">{roadbook.region} · {roadbook.days.length} 天 · {totalStops} 个地点</div></div>
    {roadbook.days.map((day, dayIndex) => {
      const metrics = day.stops.slice(0, -1).map((stop, stopIndex) => legMetrics[legCacheKey(stop, day.stops[stopIndex + 1])]);
      const totalDistance = metrics.reduce((sum, metric) => sum + (metric?.distance ?? 0), 0);
      const totalDuration = metrics.reduce((sum, metric) => sum + (metric?.duration ?? 0), 0);
      const staySeconds = day.stops.reduce((sum, stop) => sum + stopStayMinutes(stop) * 60, 0);
      const hasCompleteMetrics = metrics.length > 0 && metrics.every(Boolean);
      return <section className="print-day" key={day.id}>
        <div className="print-day-heading"><span>DAY {String(dayIndex + 1).padStart(2, "0")}</span><small>{day.date}</small></div>
        <h2>{day.title}</h2>
        <p className="print-subtitle">{day.subtitle}</p>
        <ol>{day.stops.map((stop, stopIndex) => {
          const nextStop = day.stops[stopIndex + 1];
          const metric = nextStop ? metrics[stopIndex] : undefined;
          return <li key={stop.id}>
            <strong>{stop.name}</strong>
            <span>{stop.kind} · {stop.duration}{stopStayMinutes(stop) > 0 ? ` · 停留 ${formatStayLabel(stopStayMinutes(stop))}` : ""}</span>
            <small>{stop.area}</small>
            {nextStop && <small className="print-leg">↘ 约 {metric ? formatDistance(metric.distance) : "距离待计算"} · {metric ? formatDuration(metric.duration) : "驾驶时间待计算"}</small>}
            {stop.note && <em>{stop.note}</em>}
          </li>;
        })}</ol>
        <div className="print-day-total"><span>当天驾驶</span><strong>{hasCompleteMetrics ? `${formatDistance(totalDistance)} · ${formatDuration(totalDuration)}` : "部分路线尚未计算"}</strong>{staySeconds > 0 && <span>停留 {formatDuration(staySeconds)}</span>}</div>
      </section>;
    })}
    <footer className="print-footer">路书 · ROAM NOTE | 由高德路线数据辅助整理</footer>
  </div>;
}

function formatAdminDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "未知" : date.toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
}

function AdminUsersModal({ users, isLoading, error, deletingUserId, onClose, onRefresh, onDelete }: { users: AdminUserSummary[]; isLoading: boolean; error: string; deletingUserId: string | null; onClose: () => void; onRefresh: () => void; onDelete: (user: AdminUserSummary) => void }) {
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><div className="modal-card admin-users-modal" role="dialog" aria-modal="true" aria-labelledby="admin-users-title"><div className="modal-head"><div><span className="eyebrow">ADMIN CONSOLE</span><h2 id="admin-users-title">用户管理</h2></div><div className="admin-users-head-actions"><span>{users.length} 个账号</span><button className="refresh-share-button" type="button" onClick={onRefresh} aria-label="刷新用户资料">↻</button><button type="button" className="modal-close" onClick={onClose} aria-label="关闭用户管理">×</button></div></div><p className="admin-users-lead">查看账号注册信息和各自绑定的高德凭据。密码不会显示，也不会返回到页面。</p>{isLoading && !users.length ? <div className="admin-users-state"><span>…</span><p>正在读取用户资料</p></div> : error ? <div className="admin-users-state error"><span>!</span><p>{error}</p><button className="ghost-button" type="button" onClick={onRefresh}>重新读取</button></div> : users.length ? <div className="admin-user-list">{users.map((user) => <article className="admin-user-card" key={user.id}><div className="admin-user-head"><div><strong>{user.username}</strong><span>{user.username === "admin" ? "管理员" : "注册用户"}</span></div><div className="admin-user-actions"><small>注册于 {formatAdminDate(user.createdAt)}</small>{user.username === "admin" ? <span className="admin-current-user">当前账号</span> : <button className="admin-delete-user-button" type="button" disabled={deletingUserId !== null} onClick={() => onDelete(user)}>{deletingUserId === user.id ? "删除中…" : "删除用户"}</button>}</div></div><div className="admin-user-id">账号 ID：{user.id}</div><div className="admin-credentials"><div><span>Web 端（JS API）Key</span><code>{user.amap.jsKey || "未配置"}</code></div><div><span>securityJsCode / 安全密钥</span><code>{user.amap.securityCode || "未配置"}</code></div><div><span>Web 服务 Key</span><code>{user.amap.webKey || "未配置"}</code></div></div></article>)}</div> : <div className="admin-users-state"><span>◎</span><p>还没有注册用户</p></div>}<div className="modal-foot">删除用户会同时清理其路书、登录会话、分享记录和高德缓存；高德凭据仅供管理员查看。</div></div></div>;
}

function RoadbookLibraryModal({ roadbooks, activeRoadbookId, onClose, onSelect, onCreate, onDelete }: { roadbooks: Roadbook[]; activeRoadbookId: string; onClose: () => void; onSelect: (id: string) => void; onCreate: (title: string, description: string) => void; onDelete: (id: string) => void }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><div className="modal-card library-modal"><div className="modal-head"><div><span className="eyebrow">MY ROADBOOKS</span><h2>我的路书</h2></div><button type="button" className="modal-close" onClick={onClose}>×</button></div><p className="library-lead"><strong>{roadbooks.length} 条可编辑路书</strong><span>这里是可以继续修改的原始行程。</span></p><div className="roadbook-list">{roadbooks.map((roadbook) => <div className="roadbook-item-row" key={roadbook.id}><button className={`roadbook-item ${roadbook.id === activeRoadbookId ? "active" : ""}`} type="button" onClick={() => onSelect(roadbook.id)}><span className="roadbook-icon">⌁</span><span className="roadbook-item-copy"><strong>{roadbook.title}</strong><small>{roadbook.region} · {roadbook.days.length} 天 · {roadbook.days.reduce((sum, day) => sum + day.stops.length, 0)} 个地点</small></span><span className="roadbook-item-arrow">{roadbook.id === activeRoadbookId ? "当前" : "打开 →"}</span></button><button className="delete-roadbook-button" type="button" onClick={() => onDelete(roadbook.id)} aria-label={`删除${roadbook.title}`}>删除</button></div>)}</div><div className="new-roadbook-form"><div className="form-title"><span>＋</span><strong>创建一条新路书</strong></div><input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="路书名称，例如：滇西环线" /><input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="一句话描述（可选）" /><button className="primary-button" type="button" onClick={() => onCreate(title, description)}>创建并开始编辑 <span>→</span></button></div><div className="modal-foot">分享管理中的链接是只读快照，不会自动出现在这里；删除路书不会影响其他路书，至少会保留一条路书。</div></div></div>;
}

function CopyRoadbookModal({ sourceTitle, onClose, onSave }: { sourceTitle: string; onClose: () => void; onSave: (title: string) => void }) {
  const [title, setTitle] = useState(`${sourceTitle} 副本`);
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><div className="modal-card copy-roadbook-modal" role="dialog" aria-modal="true" aria-labelledby="copy-roadbook-title"><div className="modal-head"><div><span className="eyebrow">COPY ROADBOOK</span><h2 id="copy-roadbook-title">复制当前路书</h2></div><button type="button" className="modal-close" onClick={onClose} aria-label="关闭">×</button></div><p>将复制所有天数、地点、备注和行程设置。路线会复用当前缓存，不会重新请求高德。</p><label>副本名称<input autoFocus value={title} maxLength={80} onChange={(event) => setTitle(event.target.value)} onKeyDown={(event) => event.key === "Enter" && onSave(title)} /></label><div className="modal-actions"><button className="ghost-button" type="button" onClick={onClose}>取消</button><button className="primary-button" type="button" onClick={() => onSave(title)}>保存并创建 <span>→</span></button></div></div></div>;
}

function ShareManagerModal({ links, editableRoadbooks, loadState, importingShareKey, renewingShareToken, repairingShareToken, onRepair, onRenew, onClose, onRefresh, onCopy, onRevoke, onImport, onImportAll, onOpen }: {
  links: ShareLink[];
  editableRoadbooks: Roadbook[];
  loadState: ShareHistoryState;
  importingShareKey: string | null;
  renewingShareToken: string | null; repairingShareToken: string | null; onRepair: (link: ShareLink) => void;
  onRenew: (link: ShareLink, duration: RenewalDuration, partial?: PartialRenewal) => Promise<RenewalResult>;
  onClose: () => void;
  onRefresh: () => void;
  onCopy: (link: ShareLink) => void;
  onRevoke: (link: ShareLink) => void;
  onImport: (link: ShareLink) => void;
  onImportAll: () => void;
  onOpen: (link: ShareLink) => void;
}) {
  const [renewalToken, setRenewalToken] = useState<string | null>(null);
  const [duration, setDuration] = useState<RenewalDuration>("30d");
  const [renewalError, setRenewalError] = useState("");
  const [partialRenewal, setPartialRenewal] = useState<PartialRenewal | null>(null);
  async function confirmRenewal(link: ShareLink, partial?: PartialRenewal) {
    setRenewalError("");
    if (!partial) setPartialRenewal(null);
    const result = await onRenew(link, duration, partial);
    if (typeof result === "string") setRenewalError(result);
    else if (result) {
      setPartialRenewal(result);
      setRenewalError(result.message);
    } else setRenewalToken(null);
  }
  const isRenewing = renewingShareToken !== null || repairingShareToken !== null;
  const rows = shareManagementRows(links, editableRoadbooks);
  const pendingImportCount = rows.filter((row) => row.needsImport).length;
  const availableCount = rows.filter((row) => row.availability === "available").length;
  const isLoadingLinks = loadState === "loading" && !links.length;
  const countsUnknown = !links.length && loadState !== "ready";
  const unknownLabel = loadState === "error" ? "—" : "…";
  const isImporting = Boolean(importingShareKey);
  const pendingImportClass = countsUnknown ? "pending" : pendingImportCount ? "warning" : "complete";
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
    <div className="modal-card share-manager-modal" role="dialog" aria-modal="true" aria-labelledby="share-manager-title">
      <div className="modal-head">
        <div><span className="eyebrow">SHARE LINKS</span><h2 id="share-manager-title">分享管理</h2></div>
        <div className="share-manager-head-actions">
          {pendingImportCount > 0 && <button className="import-all-share-button" type="button" disabled={isImporting || isRenewing} onClick={onImportAll}>
            {importingShareKey === "all" ? "正在导入…" : `导入全部 ${pendingImportCount} 条`}
          </button>}
          <button className="refresh-share-button" type="button" disabled={loadState === "loading" || isRenewing} onClick={onRefresh} aria-label="刷新分享链接">↻</button>
          <button type="button" className="modal-close" onClick={onClose}>×</button>
        </div>
      </div>
      <p className="share-manager-lead">云端链接默认有效期为 30 天。到期后访客无法打开链接，已保存的路线仍保留在 Cloudflare，供下次续期使用。</p>
      {links.length > 0 && loadState !== "ready" && <p className="share-manager-lead" role="status">
        {loadState === "loading" ? "正在读取云端记录，暂时显示本机缓存。" : "未能读取云端记录，当前仅显示本机缓存。可以点右上角刷新重试。"}
      </p>}
      <div className="collection-summary" aria-label="路书与分享记录数量">
        <div><strong>{editableRoadbooks.length}</strong><span>可编辑路书</span></div>
        <div><strong>{countsUnknown ? unknownLabel : links.length}</strong><span>{availableCount < links.length ? `分享记录（${availableCount} 条有效）` : "分享记录"}</span></div>
        <div className={pendingImportClass}><strong>{countsUnknown ? unknownLabel : pendingImportCount}</strong><span>待导入编辑</span></div>
      </div>
      <div className="share-explanation"><span aria-hidden="true">i</span><p>同一条路书可以生成多条链接。如果多条有效链接指向同一条路书，保存时会一起更新。{pendingImportCount > 0 && `当前有 ${pendingImportCount} 条分享可以单独导入编辑。`}</p></div>
      <div className="share-link-list">
        {isLoadingLinks ? <div className="share-manager-empty"><span>…</span><p>正在读取分享记录</p></div> : rows.length ? rows.map(({ link, availability, hasSource, needsImport }) => {
          const available = availability === "available";
          const linkKey = link.token ?? link.url;
          const canRenew = !available && link.storage === "cloud" && Boolean(link.token);
          const selectingRenewal = canRenew && renewalToken === link.token;
          const renewalSource = selectingRenewal ? editableRoadbooks.find((book) => book.id === link.roadbookId) : undefined;
          const lifetime = link.permanent || link.storage === "browser" ? "长期有效" : `有效至 ${new Date(link.expiresAt).toLocaleDateString("zh-CN", { year: "numeric", month: "numeric", day: "numeric" })}`;
          return <div className={`share-link-item ${available ? "" : "expired"}`} key={linkKey}>
            <div className="share-link-icon">↗</div>
            <div className="share-link-copy">
              <strong>{link.roadbookTitle}</strong>
              <small>{link.storage === "cloud" ? "云端链接" : "当前设备链接"} · 创建于 {new Date(link.createdAt).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })}</small>
              <small>{link.alias ? `别名：${link.alias}` : "未设置别名"}</small>
              <span>{available ? lifetime : availability === "expired" ? "已过期" : "快照不可用"}</span>
              {available && <span className={`share-link-source ${needsImport ? "unlinked" : "linked"}`}>{needsImport ? "只读快照 · 可导入为独立路书" : "已有独立的可编辑路书"}</span>}
            </div>
            <div className="share-link-actions">
              {needsImport ? <button className="import-share" type="button" disabled={isImporting || isRenewing} onClick={() => onImport(link)}>{importingShareKey === linkKey ? "导入中…" : "导入编辑"}</button>
                : hasSource && <button type="button" onClick={() => onOpen(link)}>{available ? "打开编辑" : "打开原路书"}</button>}
              {canRenew && <button className="import-share" type="button" disabled={isRenewing || isImporting || loadState !== "ready"} aria-expanded={selectingRenewal} onClick={() => {
                setRenewalToken(selectingRenewal ? null : link.token!);
                setDuration("30d");
                setRenewalError("");
                setPartialRenewal(null);
              }}>续期</button>}
              {available && link.storage === "cloud" && link.renewal && <button type="button" disabled={isRenewing || isImporting || loadState !== "ready"} onClick={() => onRepair(link)}>{repairingShareToken === link.token ? "补全中…" : "补全地图"}</button>}
              {available && <button type="button" onClick={() => onCopy(link)}>复制</button>}
              <button className={link.storage === "cloud" ? "danger" : "muted"} type="button" title={link.storage === "cloud" ? "删除这条分享和保存在云端的地图快照" : undefined} disabled={isRenewing} onClick={() => onRevoke(link)}>{link.storage === "cloud" ? "删除分享" : "移除"}</button>
            </div>
            {selectingRenewal && <form className="share-renewal" onSubmit={async (event) => {
              event.preventDefault();
              if (isRenewing || isImporting || loadState !== "ready") return;
              await confirmRenewal(link);
            }}>
              <fieldset disabled={isRenewing}>
                <legend>续期期限（从现在起）</legend>
                {Object.entries(renewalDurations).map(([value, label]) => <label key={value}>
                  <input type="radio" name="share-renew-duration" checked={duration === value} onChange={() => setDuration(value as RenewalDuration)} value={value} />
                  {label}
                </label>)}
              </fieldset>
              <p>续期后原链接恢复访问。已有的里程、驾驶时间、高速费和轨迹会直接复用，只有缺少数据的路段才会向高德补算。{renewalSource
                ? `如果旧版分享的快照已被清除，将使用本机的《${renewalSource.title}》，包含尚未同步的编辑。`
                : "如果旧版分享的快照已被清除，需要先恢复对应的原路书。"}</p>
              {renewalError && <p className="share-renewal-error" role="alert">{renewalError}</p>}
              <div className="share-link-actions">
                <button type="button" disabled={isRenewing} onClick={() => setRenewalToken(null)}>取消</button>
                {partialRenewal && partialRenewal.token === link.token && <button type="button" disabled={isRenewing || isImporting || loadState !== "ready"} onClick={() => void confirmRenewal(link, partialRenewal)}>用现有地图续期</button>}
                <button className="import-share" type="submit" disabled={isRenewing || isImporting || loadState !== "ready"}>{isRenewing ? "续期中…" : "确认续期"}</button>
              </div>
            </form>}
          </div>;
        }) : loadState === "error" ? <div className="share-manager-empty" role="status"><span>↻</span><p>未能读取云端记录</p><small>此设备没有缓存的分享记录。可以点右上角刷新重试。</small></div>
          : <div className="share-manager-empty"><span>↗</span><p>还没有创建过分享链接</p><small>在路书编辑页点击“分享路书”后，链接会出现在这里。</small></div>}
      </div>
      <div className="modal-foot">导入会新增一条可编辑路书，之后保存会同步到相应的云端分享链接。当前设备链接是未配置 KV 时的本地备用方案。</div>
    </div>
  </div>;
}

function SettingsModal({ settings, onClose, onSave }: { settings: { jsKey: string; securityCode: string; webKey: string }; onClose: () => void; onSave: (settings: { jsKey: string; securityCode: string; webKey: string }) => void }) {
  const [draft, setDraft] = useState(settings);
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}><div className="modal-card settings-modal"><div className="modal-head"><div><span className="eyebrow">AMAP CONNECTION</span><h2>连接你的高德服务</h2></div><button type="button" className="modal-close" onClick={onClose}>×</button></div><p className="settings-lead">登录账号后，这 3 项凭据会保存到你的 Cloudflare KV 账号记录中，并只用于你的路书。Web 服务 Key 会由服务端调用，留空可保留已有配置。</p><label>Web 端（JS API）Key<input value={draft.jsKey} onChange={(event) => setDraft({ ...draft, jsKey: event.target.value })} placeholder="请输入 JS API Key" /></label><label>安全密钥 securityJsCode<input type="password" value={draft.securityCode} onChange={(event) => setDraft({ ...draft, securityCode: event.target.value })} placeholder="请输入安全密钥" /></label><label>Web 服务 Key <span className="optional">路线、地点搜索、服务区与换电站</span><input value={draft.webKey} onChange={(event) => setDraft({ ...draft, webKey: event.target.value })} placeholder="请输入 Web 服务 Key；留空保持原值" /></label><div className="settings-warning"><span>!</span><span>不要把 Key 提交到公开 Git 仓库。高德控制台建议为 JS API Key 设置当前站点域名白名单。</span></div><div className="modal-actions"><button className="ghost-button" type="button" onClick={onClose}>取消</button><button className="primary-button" type="button" onClick={() => onSave(draft)}>保存并连接 <span>→</span></button></div></div></div>;
}
