import type { Env as RoadbookEnv } from "./index";

declare global {
  namespace Cloudflare {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Cloudflare merges bindings into this interface.
    interface Env extends RoadbookEnv {}
  }
}
