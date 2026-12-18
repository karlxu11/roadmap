export type SwapStation = { name: string; area: string; lng: number; lat: number };

export function isNioSwap(name: string) {
  return /蔚来|\bNIO\b/i.test(name) && /换电站|Power\s*Swap/i.test(name)
    && !/暂停营业|已关闭|建设中|未开放|规划中|已停用/.test(name);
}

// The standard navigation URI accepts just one via. For multi-stop swap
// itineraries, keep every waypoint in the web preview. Native navigation is
// handled separately by the existing app deep link.
export function swapRouteUrl(stops: (SwapStation & { kind: string })[]) {
  if (stops.length <= 3 || !stops.some(stop => stop.kind === "换电")) return null;
  const location = (s: SwapStation) => `${s.lng},${s.lat},${s.name.replace(/[,;]/g, " ")}`;
  const url = new URL("https://www.amap.com/ssr/embed/dir");
  url.search = new URLSearchParams({
    from: location(stops[0]), to: location(stops.at(-1)!),
    via: stops.slice(1, -1).map(location).join(";"),
    type: "car", policy: "1", platform: "pc", src: "roadbook",
  }).toString();
  return url.toString();
}
