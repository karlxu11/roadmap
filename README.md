# 路书 · ROAM NOTE

一个更容易编辑多日行程的高德路书工作台，基于
[vinext](https://github.com/cloudflare/vinext) 和 Cloudflare Workers。

## Prerequisites

- Node.js `>=22.13.0`

## Quick Start

```bash
npm install
npm run dev
npm run build
```

执行 `npm run typecheck` 检查 TypeScript 类型；`npm test` 会依次执行类型检查、构建和回归测试。

## Cloudflare 部署

完成 Cloudflare 登录后，在项目根目录执行：

```bash
npx wrangler login
npm run deploy
```

部署命令会先生成 Workers 产物，再发布到 Cloudflare Workers，并使用免费的静态资源托管能力。高德 JS API Key 可以在网站内“配置地图”中保存；正式上线后建议把 Web 服务 Key 和安全密钥迁移到 Cloudflare 的环境变量或后端代理中。

部署后，在 Cloudflare Worker 的“设置 → 变量和机密”中添加：

| 名称 | 类型 | 值 |
| --- | --- | --- |
| `AMAP_JS_KEY` | 变量（可选） | 首次创建 admin 时使用的高德“Web端（JS API）”Key |
| `AMAP_SECURITY_CODE` | 加密机密（可选） | 首次创建 admin 时使用的高德 JS API 安全密钥 |
| `AMAP_WEB_SERVICE_KEY` | 加密机密（可选） | 首次创建 admin 时使用的高德“Web服务”Key |
| `SITE_PASSWORD` | 加密机密（可选） | 未启用账号模式时，打开编辑网站使用的访问密码；账号模式使用 `admin`/用户账号登录 |
| `ROADBOOK_ADMIN_PASSWORD` | 加密机密 | 账号模式下 `admin` 的登录密码。请设置独有的长随机密码 |
| `allowregister` | 变量 | 设置为 `1` 后显示用户注册入口；关闭注册可删除该变量或改为其他值 |

保存变量后重新部署。网站会通过 `/api/amap-config` 自动读取配置；也可以继续在网页设置里使用当前浏览器本地配置。

账号模式下，用户注册时会填写自己的 3 项高德凭据并保存到 KV。确认 admin 已经拥有可用的个人高德配置后，上面 3 个全局变量可以删除；首次创建 admin 时如果没有这些变量，需要登录后在「配置地图」中手动填写。

## 用户注册与账号隔离

配置 `ROADBOOK_KV` 后，将 Cloudflare Worker 的变量 `allowregister` 设置为 `1`，刷新网站即可看到注册入口。注册页要求填写用户名、密码，以及下面 3 项高德凭据：

1. **Web 端（JS API）Key**
2. **安全密钥 `securityJsCode`**
3. **Web 服务 Key**

获取方式：登录[高德开放平台控制台](https://console.amap.com/dev)，进入「应用管理」创建应用；添加一个「Web 端（JS API）」Key，复制 Key 和安全密钥；再添加一个「Web 服务」Key。注册页也提供了对应的官方说明链接。

账号、密码哈希、高德凭据、路书和分享链接都会按用户写入 KV。浏览器本地缓存也按账号分开，切换账号不会读取其他账号的路书。

首次启用账号模式或升级旧版本前，请在 Cloudflare 控制台为目标 Worker 添加加密机密 `ROADBOOK_ADMIN_PASSWORD`。发布新版后，用用户名 `admin` 和这个密码登录。升级会保留管理员的路书、分享和个人高德配置，旧版管理员会话需要重新登录。更换这个机密也会使现有管理员会话失效。未配置机密时管理员登录关闭，普通用户仍可登录，注册入口仍由 `allowregister` 控制。

首次创建管理员时，Worker 会将部署中的三项高德配置绑定给该账号。旧版本可能曾在普通账号中生成示例路书，升级后会保留这些路书及其编辑内容，可以在「我的路书」中按需删除。

## 云端保存（Workers KV）

路书数据现在支持保存到 Cloudflare Workers KV。Workers Free 目前包含每天 10 万次读取、1000 次写入和 1GB 存储，个人使用通常足够；KV 是最终一致性的，同一条数据不要连续快速保存多次。

第一次启用时：

1. 在 Cloudflare 控制台创建一个 KV Namespace，例如 `ROADBOOK_KV`。
2. 复制这个 Namespace 的 ID，在本地部署时设置 `ROADBOOK_KV_NAMESPACE_ID`。
3. 重新部署，例如：

```bash
ROADBOOK_KV_NAMESPACE_ID="你的 KV Namespace ID" npm run deploy
```

注意：本项目的 `npm run deploy` 会使用构建生成的 Wrangler 配置发布 Worker。Cloudflare 控制台里单独添加的 KV 绑定不会自动合并到这份配置中；如果不传 `ROADBOOK_KV_NAMESPACE_ID`，部署会主动停止，避免用空的 `kv_namespaces` 覆盖已有绑定。这个 ID 可以在 KV 命名空间详情页查看，命名空间本身和其中的数据不会因部署而被删除。

不想每次输入的话，可以在项目根目录创建本地忽略文件 `.env.local`，写入：

```bash
ROADBOOK_KV_NAMESPACE_ID="你的 KV Namespace ID"
```

部署脚本会自动读取 `.env.local`，之后直接执行 `npm run deploy` 即可；命令行临时传入的环境变量优先级更高。

部署后，网站会优先从 KV 读取路书；账号模式下每个账号使用独立的 KV 记录，浏览器本地只作为该账号的临时缓存。未启用账号模式时，继续使用原有的单密码/本地兼容模式。

## 使用说明

- 顶部“我的路书”可以在多条行程之间切换；“＋ 新路书”可以创建一条独立保存的新行程。
- 编辑页“分享路书”会复制一个分享链接。云端分享可以设置自定义别名，留空会自动生成易记短名。新别名通过 SQLite Durable Object 按名称唯一登记。分享链接是只读快照，不会自动创建可编辑路书；同一条路书可以生成多条分享链接，因此“分享管理”的链接数和“我的路书”的可编辑路书数不必相等。部署配置 KV 时，分享快照保存到 KV；之后保存路书会自动同步该路书现有的云端分享链接，无需重新发送 URL。本地未配置 KV 时兼容内嵌快照链接，这类链接的数据写在 URL 中，无法自动更新，也不支持别名。创建或同步云端分享时，发布者的浏览器会补齐缺少的路段，再保存一份快照。访客打开后读取一次，能查看已记录的轨迹、距离、时间和高速费。缺失路段会显示为未记录，发布者可以在地图服务恢复后再次保存路书以更新同一链接。旧版别名、随机 token 和永久分享仍受支持。
- 云端分享链接默认可访问 30 天。到期后，访客无法通过原网址或别名查看行程。Cloudflare KV 继续为发布者保留该分享的行程、里程、驾驶时间、高速费和路线轨迹。主动移除分享或删除账号时，相应的分享快照也会清除。
- 在“分享管理”点“续期”，可以让原链接从确认当天起再使用 30 天、3 个月、6 个月或 1 年。月份和年份按北京时间计算，到期月份没有对应日期时取月末。地图完整时直接复用云端快照，无需打开原路书或调用高德。遇到缺项，系统会先复用匹配的路段，只为仍缺少数据的路段调用高德。如果高德未返回完整结果，可以重试，或确认用现有地图续期。旧版本已清除的历史快照需要用对应的可编辑路书重建。已续期的有效链接也可通过“补全地图”补齐缺项。
- 编辑页的“导出 PDF”（或 ⌘/Ctrl + P）会先补齐所有日期的路段距离和驾驶时间，再打开浏览器打印窗口，选择“存储为 PDF”即可分享完整路书。准备过程中会显示进度；计算失败时提示重试。分享页面直接使用分享中已保存的路线数据。导出内容包含封面、所有天数、地点、相邻地点间的距离与驾驶时间，以及每天的驾驶汇总，不包含编辑界面。
- 地图结果按账号隔离。Worker 在当前运行实例的内存中最多保留 128 项，路线最长保留 24 小时、地点搜索 10 分钟、服务区 6 小时。实例重启或条目被淘汰时会重新查询。旧版在 KV 中的地图缓存会按原有效期自动过期。新版地图缓存读写均不消耗 KV 额度。浏览器优先使用本地路线。默认计算当前日期，打开全程总览后再补其他日期的里程。临时失败按 15 秒、1 分钟、4 分钟间隔最多重试三次，更新地图配置后可重新计算。

### 蔚来换电规划

从「＋ 新路书」创建路书，在当天添加起点和终点后，点时间轴旁的「蔚来换电规划」。新路书保存 `nioSwapPlanning: true` 标记。旧路书不补标记、不自动插站，复制时沿用原路书的设置。只读分享页不显示规划入口。

1. 填写满电实际续航、出发电量、最低预留、换电后电量和每站停留时间。这些参数按账号保存在当前浏览器。初始值是可修改的示例，系统不读取车况。
2. 点「生成方案」查看预计到站电量、路线里程和含停留的时间变化。点「换一站」可以排除该站并重新规划。只有确认「加入当天行程」后，才按行驶顺序插入换电站。可以单独调整停留时间，随后按原有流程保存和分享。
3. 每天独立计算。当天已有的蔚来换电站按换电后电量继续推算，普通充电站和其他途经点不自动补电。估算按行驶里程线性耗电，不包含气温、海拔、拥堵和排队的影响。出发前请在蔚来 App 或车机确认站点方向、营业状态和电池供应。

站点取自[蔚来加电地图](https://www.nio.cn/official-map)的公开换电图层。Worker 通过 `/api/nio/swap-stations` 读取点位，不向蔚来发送行程。高德 Web 服务 Key 用于就近匹配具名换电站和复算驾车路线。公开点位、按账号隔离的匹配结果分别缓存在 Worker 实例内，最多 6 小时。上游图层可能变更，查询异常时不会写入部分方案。

规划器在原路线两侧 30 公里内筛选候选站，优先减少换电次数，再考虑偏离路线的距离和电量余量。每个原路段按新增站数平均最多绕行 15 公里。遇到不匹配或复算后不满足条件的站点，会有限次尝试其他组合。搜索结果可能不完整。

This starter does not use `wrangler.jsonc`.

## Included Shape

- edit site code under `app/`
- `.openai/hosting.json` declares optional Sites D1 and R2 bindings
- `vite.config.ts` simulates declared bindings for local development
- `db/schema.ts` starts intentionally empty
- `examples/d1/` contains an optional D1 example surface
- `drizzle.config.ts` supports local migration generation when needed

## Workspace Auth Headers

Signed-in visitors receive both `oai-authenticated-user-id` and `oai-authenticated-user-email`. Private Sites require every visitor to sign in; public Sites may also have anonymous visitors, for whom neither header is present.

The user ID is stable for the same user on the same Site and different across Sites. Email and name are intended for display or contact purposes.

SIWC-authenticated workspace sites may also receive
`oai-authenticated-user-full-name` when the user's SIWC profile has a non-empty
`name` claim. The full-name value is percent-encoded UTF-8 and is accompanied by
`oai-authenticated-user-full-name-encoding: percent-encoded-utf-8`.

Treat the full name as optional and fall back to email when it is absent:

```tsx
import { headers } from "next/headers";

export default async function Home() {
  const requestHeaders = await headers();
  const userId = requestHeaders.get("oai-authenticated-user-id");
  const email = requestHeaders.get("oai-authenticated-user-email");
  const encodedFullName = requestHeaders.get("oai-authenticated-user-full-name");
  const fullName =
    encodedFullName &&
    requestHeaders.get("oai-authenticated-user-full-name-encoding") ===
      "percent-encoded-utf-8"
      ? decodeURIComponent(encodedFullName)
      : null;

  const displayName = fullName ?? email;
  // ...
}
```

## Optional Dispatch-Owned ChatGPT Sign-In

Import the ready-to-use helpers from `app/chatgpt-auth.ts` when the site needs
optional or required ChatGPT sign-in:

- Use `getChatGPTUser()` for optional signed-in UI.
- Use `requireChatGPTUser(returnTo)` for server-rendered pages that should send
  anonymous visitors through Sign in with ChatGPT.
- Use `chatGPTSignInPath(returnTo)` and `chatGPTSignOutPath(returnTo)` for
  browser links or actions.
- Pass a same-origin relative `returnTo` path for the destination after sign-in
  or sign-out. The helper validates and safely encodes it.
- Mark protected pages with `export const dynamic = "force-dynamic"` because
  they depend on per-request identity headers.

Dispatch owns `/signin-with-chatgpt`, `/signout-with-chatgpt`, `/callback`, the
OAuth cookies, and identity header injection. Do not implement app routes for
those reserved paths. Routes that do not import and call the helper remain
anonymous-compatible.

SIWC establishes identity only; it does not prove workspace membership. Use the
Sites hosting platform's access policy controls for workspace-wide restrictions,
or enforce explicit server-side membership or allowlist checks.

Use SIWC for account pages, user-specific dashboards, saved records, and write
actions tied to the current ChatGPT user. Leave public content anonymous.

## Useful Commands

- `npm run dev`: start local development
- `npm run build`: verify the vinext build output
- `npm test`: build the starter and verify its rendered loading skeleton
- `npm run db:generate`: generate Drizzle migrations after schema changes

## Learn More

- [vinext Documentation](https://github.com/cloudflare/vinext)
- [Drizzle D1 Guide](https://orm.drizzle.team/docs/get-started/d1-new)
