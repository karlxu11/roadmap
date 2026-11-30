import vinext from "vinext";
import { defineConfig } from "vite";
import hostingConfig from "./.openai/hosting.json";
import { sites } from "./build/sites-vite-plugin";

const SITE_CREATOR_PLACEHOLDER_DATABASE_ID =
  "00000000-0000-4000-8000-000000000000";

const { d1, r2 }: { project_id: string; d1?: string | null; r2?: string | null } = hostingConfig;
const ROADBOOK_KV_NAMESPACE_ID = process.env.ROADBOOK_KV_NAMESPACE_ID ?? "";

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === "seatbelt";

const localBindingConfig = {
  name: "roam-note-roadbook",
  main: "./worker/index.ts",
  // Existing share URLs use the production workers.dev hostname.
  workers_dev: true,
  preview_urls: false,
  // Keep variables and secrets configured in the Cloudflare dashboard when
  // the generated Wrangler config is deployed.
  keep_vars: true,
  compatibility_flags: ["nodejs_compat"],
  durable_objects: { bindings: [{ name: "SHARE_ALIASES", class_name: "ShareAlias" }] },
  migrations: [{ tag: "v1-share-alias", new_sqlite_classes: ["ShareAlias"] }],
  d1_databases: d1
    ? [
        {
          binding: d1,
          database_name: "site-creator-d1",
          database_id: SITE_CREATOR_PLACEHOLDER_DATABASE_ID,
        },
      ]
    : [],
  r2_buckets: r2
    ? [
        {
          binding: r2,
          bucket_name: "site-creator-r2",
        },
      ]
    : [],
  kv_namespaces: ROADBOOK_KV_NAMESPACE_ID
    ? [{ binding: "ROADBOOK_KV", id: ROADBOOK_KV_NAMESPACE_ID }]
    : [],
};

export default defineConfig(async () => {
  // Keep Wrangler and Miniflare state project-local. These are non-secret tool
  // settings; application environment belongs in ignored `.env*` files.
  process.env.WRANGLER_WRITE_LOGS ??= "false";
  process.env.WRANGLER_LOG_PATH ??= ".wrangler/logs";
  process.env.MINIFLARE_REGISTRY_PATH ??= ".wrangler/registry";

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const { cloudflare } = await import("@cloudflare/vite-plugin");

  return {
    server: isCodexSeatbeltSandbox
      ? { watch: { useFsEvents: false, usePolling: true } }
      : undefined,
    plugins: [
      vinext(),
      sites(),
      cloudflare({
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        config: localBindingConfig,
      }),
    ],
  };
});
