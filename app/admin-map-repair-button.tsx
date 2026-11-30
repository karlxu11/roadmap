"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { needsAdminMap, planAdminMap, repairAdminMap, type RecordedMap, type RepairSnapshot } from "./admin-map-repair";
import { normalizeRoutePath } from "./route-path";

class ChangedRoadbook extends Error {}

type DetailPayload = Partial<RepairSnapshot> & { ok?: boolean; owner?: { id: string } };
type RoutePayload = {
  status?: string; error?: string; info?: string; infocode?: string;
  route?: { distance: number; duration: number; tolls?: number | null; path?: unknown };
};

function routeLayout(book: RepairSnapshot["roadbook"]) {
  return JSON.stringify(book.days.map(day => (day.stops ?? []).map(stop => [stop.id, Number(stop.lng), Number(stop.lat)])));
}

function checkAccess(status: number) {
  if (status === 409 || status === 404) throw new ChangedRoadbook("原稿已变更或删除，请刷新路书后再补全。");
  if (status === 401 || status === 403) throw new ChangedRoadbook("管理员登录已失效，请重新登录。");
}

export function AdminMapRepairButton({ owner, snapshot, onSaved }: {
  owner: { id: string; username: string };
  snapshot: RepairSnapshot;
  onSaved: (map: RecordedMap) => void;
}) {
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState("");
  const [pending, setPending] = useState<RecordedMap | null>(null);
  const [changed, setChanged] = useState(false);
  const running = useRef<AbortController | null>(null);
  const missing = useMemo(() => needsAdminMap(snapshot), [snapshot]);

  useEffect(() => {
    const stop = () => running.current?.abort();
    const resume = (event: PageTransitionEvent) => { if (event.persisted) setProgress(""); };
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", resume);
    return () => { window.removeEventListener("pagehide", stop); window.removeEventListener("pageshow", resume); stop(); };
  }, []);

  async function run() {
    if (running.current || changed) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const query = new URLSearchParams({ ownerId: owner.id, roadbookId: snapshot.roadbook.id });
    const post = async (path: string, body: unknown) => fetch("/api/admin/roadbooks/" + path + "?" + query, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), body: JSON.stringify(body),
    });

    async function save(map: RecordedMap): Promise<RecordedMap> {
      setPending(map);
      const response = await post("map", { roadbook: snapshot.roadbook, ...map });
      checkAccess(response.status);
      if (!response.ok) throw new Error("地图暂未保存。可以重试保存已算好的结果。");
      const data = await response.json() as DetailPayload;
      signal.throwIfAborted();
      if (data.ok !== true || data.owner?.id !== owner.id || data.roadbook?.id !== snapshot.roadbook.id || !data.legs || !data.paths) {
        throw new Error("未收到地图的保存确认，请重试保存。");
      }
      const saved = { legs: data.legs, paths: data.paths };
      setPending(null);
      onSaved(saved);
      return saved;
    }

    running.current = controller;
    try {
      let saved: RecordedMap;
      if (pending) {
        setProgress("正在保存地图…");
        saved = await save(pending);
      } else {
        // A different admin may already have completed the map in another tab.
        setProgress("正在核对云端地图…");
        const response = await fetch("/api/admin/roadbooks?" + query, { cache: "no-store", signal });
        checkAccess(response.status);
        if (!response.ok) throw new Error("暂时无法读取最新地图，请稍后重试。");
        const data = await response.json() as DetailPayload;
        signal.throwIfAborted();
        if (data.owner?.id !== owner.id || data.roadbook?.id !== snapshot.roadbook.id) throw new ChangedRoadbook("路书已变更，请刷新后再试。");
        const current = { ...snapshot, legs: data.legs ?? {}, paths: data.paths ?? {} };
        // Authenticate and check the latest itinerary before submitting any coordinates.
        if (routeLayout(data.roadbook) !== routeLayout(snapshot.roadbook)) throw new ChangedRoadbook("行程地点已变更，请刷新路书后再补全。");
        onSaved(current);
        if (!needsAdminMap(current)) { setMessage("云端地图已完整。"); return; }
        const { requests } = planAdminMap(current);
        const note = requests.length
          ? `将《${snapshot.roadbook.title}》缺少数据的 ${requests.length} 个路段的起终点坐标发送给高德，使用 ${owner.username} 账号的高德额度，并将结果存回该账号的私有路书地图。继续吗？`
          : `将使用已有路段整理《${snapshot.roadbook.title}》的轨迹，存回 ${owner.username} 的私有路书地图。继续吗？`;
        if (!window.confirm(note)) return;
        setMessage("");
        setProgress(`正在补全 0 / ${requests.length}`);
        saved = await repairAdminMap(current, signal, {
          progress: (done, total) => setProgress(`正在补全 ${done} / ${total}`),
          save,
          route: async ({ from, to, includePath }) => {
            const coordinates = (stop: typeof from) => `${stop.lng.toFixed(6)},${stop.lat.toFixed(6)}`;
            const result = await post("route", { origin: coordinates(from), destination: coordinates(to), includePath });
            checkAccess(result.status);
            const body = await result.json().catch(() => ({})) as RoutePayload;
            if (body.error === "owner_key_missing" || body.error === "owner_map_key_missing" || body.info === "owner_map_key_missing") {
              throw new Error(`请先在 ${owner.username} 账号配置高德 Web 服务 Key。`);
            }
            if (result.status === 429 || /QUOTA|LIMIT|QPS|DAILY/iu.test(body.info ?? "")) {
              throw new Error(`${owner.username} 的高德额度或调用频率已达上限。本次补全已停止。`);
            }
            if (/^100(01|05|07|08|09|12|13|14|29|31|34)$/.test(body.infocode ?? "") || /INVALID_USER|INSUFFICIENT_PRIVILEGES|USERKEY/iu.test(body.info ?? "")) {
              throw new Error(`请检查 ${owner.username} 账号的高德 Web 服务 Key 和服务权限。`);
            }
            if (body.error === "route_changed") throw new ChangedRoadbook("路段已变更，请刷新路书后再补全。");
            if (!result.ok && !body.infocode) throw new Error("算路服务暂不可用，已完成的结果可继续使用。");
            const route = body.route;
            if (!result.ok || body.status !== "1" || !route || !Number.isFinite(route.distance) || !Number.isFinite(route.duration)) return null;
            return { distance: route.distance, duration: route.duration, tolls: route.tolls, path: normalizeRoutePath(route.path) };
          },
        });
      }
      setMessage(needsAdminMap({ ...snapshot, ...saved }) ? "仍有路段缺少数据，可再次补全。" : "地图已补全并保存。");
    } catch (error) {
      if (!signal.aborted) {
        if (error instanceof ChangedRoadbook) { setChanged(true); setPending(null); }
        setMessage(error instanceof Error && !(error instanceof TypeError) ? error.message : "网络暂不可用，请重试。");
      }
    } finally {
      running.current = null;
      if (!signal.aborted) setProgress("");
    }
  }

  if (!(missing || message || progress || pending)) return null;
  return <div className="admin-map-repair">
    {(missing || pending || progress) && <button type="button" className="ghost-button" disabled={Boolean(progress) || changed} onClick={() => void run()}>{progress || (pending ? "重试保存地图" : "补全地图")}</button>}
    {message && <small role="status">{message}</small>}
  </div>;
}
