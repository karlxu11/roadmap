import type { Env as RoadbookEnv } from "./index";

declare global {
  namespace Cloudflare {
    interface Env extends RoadbookEnv {}
  }
}
