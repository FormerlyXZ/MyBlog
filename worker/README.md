# worker/ —— 博客的云端小服务（Cloudflare Worker）

这个目录放的是一段很小的云端代码，部署后地址是 **https://auth.melodyxz.top**。
它同时给博客做六件事：

1. **后台登录中转**：Sveltia 编辑器点「GitHub 登录」时，帮它跟 GitHub 换令牌
2. **前台 GitHub 登录**：访客在站点点「GitHub 登录」时，同样帮它换令牌（scope 只有 `read:user`）
3. **点赞 + 阅读数**：点赞数、每篇文章的阅读次数都存在 KV 里
4. **站长统计**：只有站长账号能看的总阅读、今日阅读、文章排行、近 14 天趋势
5. **图床读写**：把图片 / 音频 / 视频 / PDF 存进 Cloudflare R2（桶 `my-picture`），
   公网读走 `picture.melodyxz.top`（EdgeOne 边缘 → 私有回源 R2）
6. **音乐**　通过 `MUSIC_CATALOG` 读取静态站发布的歌曲目录，使用 `music:` 前缀隔离音乐数据。用 `node --test worker/music.test.mjs` 在仓库根目录离线测试。

## 接口一览

| 路径 | 方法 | 作用 |
| --- | --- | --- |
| `/api/music/likes` | GET | 登录者自己的喜欢列表 |
| `/api/music/like` | POST | 登录后提交 `{id, liked}` 设置喜欢状态 |
| `/api/music/play` | POST | 提交 `{id}` 上报播放量 +1（无需登录，所有端听满 30 秒即计入，不返回计数） |
| `/api/music/stats` | GET | 站长专属的喜欢数、播放量、近 14 天趋势 |
| `/api/music/download` | GET | 通过 `song` 指定歌曲 ID，`file` 指定 audio 或 cover，仅下载目录中开放的文件 |
| `/` | GET | 健康检查，返回一行文字 |
| `/auth` | GET | 生成一次性 `state`，把弹窗送到 GitHub 授权页（`scope=repo` 给编辑器，`scope=read:user` 给前台点赞） |
| `/callback` | GET | GitHub 带 `code` 回来，校验 `state`，换令牌，再通过 postMessage 交给页面 |
| `/api/me` | GET | 带 `Authorization: Bearer <token>`，返回当前登录者的用户名、头像 |
| `/api/meta?paths=/posts/a/,/posts/b/` | GET | 读点赞数、阅读数、我是否点过赞（没登录也可以读数字） |
| `/api/like` | POST | 点赞 / 取消点赞，body：`{"path":"/posts/a/","action":"like"}`，必须带令牌 |
| `/api/view` | POST | 记一次阅读，body：`{"path":"/posts/a/"}`；同一 IP 30 分钟内只算一次 |
| `/api/stats` | GET | 站长统计，必须带站长账号的令牌，否则 401/403 |
| `/api/site` | GET | 公开的总阅读 / 总点赞，60 秒缓存 |

### 图床接口（都要站长令牌）

| 路径 | 方法 | 作用 |
| --- | --- | --- |
| `/api/media/upload?key=&name=&w=&h=` | POST | body 就是文件二进制，`Content-Type` 用真实类型；成功返回 `{ key, url, size, type }` |
| `/api/media/list?prefix=&cursor=&limit=` | GET | 列目录，返回 `{ folders, files, cursor, parent }`；`prefix` 结尾带不带 `/` 都行 |
| `/api/media/delete` | POST | `{ keys: [...] }` 批量删（一次最多 200 个） |
| `/api/media/folder` | POST | `{ key }` 新建空目录（写一个 0 字节的 `.folder` 占位） |
| `/api/media/folder/rename` | POST | `{ from, to }` 目录改名（把前缀下的对象一个个搬过去） |
| `/api/media/folder/delete` | POST | `{ key }` 目录连同内容一起删 |
| `/api/media/move` | POST | `{ from, to }` 单个文件移动 / 重命名 |
| `/api/media/import` | POST | `{ from: "https://www.melodyxz.top/music/audio/x.m4a", key: "music/x.m4a" }` 把站点上已在线的文件搬进图床（源站限 `www.melodyxz.top` / `melodyxz.top`）；服务器到服务器，不占用户上行带宽 |
| `/api/media/stats` | GET | `{ files, bytes, byType, folders, quotaBytes }`，给图床页画用量条和分类栏 |

- 令牌只在弹窗里经手一次：不写 KV、不落库、不打日志。
- 除了 `ALLOWED_ORIGINS` 白名单里的站点，任何网站都收不到登录令牌。
- 点赞需要真实 GitHub 登录（每个账号每篇只能点一次），阅读数按 IP 去重。
- 图床桶保持**私有**：公网读走 EdgeOne 回源，写只能由这个 Worker 用绑定完成，
  所以浏览器手里没有任何 R2 密钥。所有写操作都会比对 `OWNER_LOGINS`，非站长一律 403。
- `/api/media/import` 只允许从自己的站点往回搬（源站白名单写死在 `MEDIA_IMPORT_HOSTS`），
  否则这个接口就成了任意 URL 的下载器（SSRF）。

### 关于「文件夹」

R2 是一张扁平的 key→对象 表，没有真正的目录。这里的分类是这样模拟的：

```
key: gallery/2026/spring-01.webp
list({ prefix: "gallery/", delimiter: "/" })
  → delimitedPrefixes: ["gallery/2026/"]   ← 子目录
  → objects: [...直接放在 gallery/ 下的文件...]
```

- 新建空目录 = 往 `<目录>/.folder` 写一个 0 字节对象（否则空目录列不出来）
- 改名 / 移动 = 读出来重新写一份再删旧的（R2 没有 rename）
- 一次目录操作最多涉及 500 个对象，超了会明确报错，请分批处理

建桶只需要一次：Cloudflare 控制台 → R2 → 创建桶，名字必须是 `my-picture`（见 `wrangler.toml` 的 `[[r2_buckets]]`）。

### 桶还要配一次 CORS（加一次，别漏）

桶里的音频要接入播放器的 Web Audio 频谱，就必须允许跨域读；否则
`createMediaElementSource()` 会把输出**整段置零**——进度条歌词都正常，就是没声音。

```bash
npx wrangler r2 bucket cors set my-picture --file worker/r2-cors.json
npx wrangler r2 bucket cors list my-picture     # 核对
```

`r2-cors.json` 里是 `origins: ["*"]`、`GET/HEAD`。图床本来就是公开只读资源，
用通配最简单；真要收紧就改成具体域名列表。

> 改完 CORS 后，边缘缓存里那份**没有** `Access-Control-Allow-Origin` 的旧副本不会自己失效
> ——详见 `docs/r2-edgeone-poc.md` 的「踩坑：跨域音频接进 Web Audio 后整段静音」。

## 需要的配置

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `GH_CLIENT_ID` | 明文（`wrangler.toml`） | GitHub OAuth App 的 Client ID |
| `GH_CLIENT_SECRET` | **Secret（只在 Cloudflare 里）** | GitHub OAuth App 的 Client Secret |
| `ALLOWED_ORIGINS` | 明文（`wrangler.toml`） | 允许收令牌的站点，逗号分隔；默认还带了两个 localhost 方便本地调试 |
| `OWNER_LOGINS` | 明文（`wrangler.toml`） | 能看 `/api/stats`、能写图床的 GitHub 用户名（站长），逗号分隔 |
| `BLOG_KV` | KV 命名空间绑定 | 点赞 / 阅读数 / 统计的存储，**部署前必须先创建** |
| `MEDIA_BUCKET` | R2 桶绑定 | 图床桶，`bucket_name = "my-picture"`，桶本身保持**私有** |
| `MEDIA_PUBLIC_BASE` | 明文（`wrangler.toml`） | 图片对外域名，默认 `https://picture.melodyxz.top` |
| `MEDIA_MAX_IMAGE_BYTES` | 明文（`wrangler.toml`） | 单张图片体积上限，默认 20MB |
| `MEDIA_MAX_OTHER_BYTES` | 明文（`wrangler.toml`） | 单个其它文件上限，默认 90MB（Workers 请求体上限 100MB） |

## 首次部署

```bash
# 1) 登录 Cloudflare（会打开浏览器，点 Allow 即可）
npx wrangler login

# 2) 创建 KV 命名空间（只做一次）
npx wrangler kv namespace create BLOG_KV --config worker/wrangler.toml

# 3) 上一步会输出一行类似下面的内容，把 id 填进 worker/wrangler.toml 的 [[kv_namespaces]]：
#    📦 Created KV namespace "BLOG_KV"
#    { "id": "8f6f4b9c1a2d3e4f5a6b7c8d9e0f1a2b" }

# 4) 部署（会自动创建 Worker + 绑定 auth.melodyxz.top + 申请证书）
npx wrangler deploy --config worker/wrangler.toml

# 5) 写入密钥（粘贴 GitHub 的 Client Secret，不会显示在屏幕上）
npx wrangler secret put GH_CLIENT_SECRET --config worker/wrangler.toml
```

> 如果之前已经部署过老版本（只有登录中转），只需补做第 2 步、把 id 填进配置，然后重新执行第 4 步即可。

## 部署后自检（一分钟）

```bash
# 健康检查：应返回一行文字
curl -s https://auth.melodyxz.top/

# 读接口：应返回 {"ok":true,...}
curl -s "https://auth.melodyxz.top/api/meta?paths=/posts/hello-world/"

# 记一次阅读：应返回 {"ok":true,"counted":true,...}
curl -s -X POST https://auth.melodyxz.top/api/view -H "content-type: application/json" -d "{\"path\":\"/posts/hello-world/\"}"
```

在浏览器里刷新文章页，能看到「阅读 1 次」、点赞按钮上的数字不再显示「—」，就说明一切正常。

## 配套的 GitHub OAuth App

- 位置：GitHub → Settings → Developer settings → OAuth Apps → `MelodyZzX Blog CMS`
- Homepage URL：`https://melodyxz.top`
- Authorization callback URL：`https://auth.melodyxz.top/callback`
- 「Expire user access tokens」**保持关闭**：否则令牌 8 小时就过期，后台和点赞会频繁掉登录。
- 前台点赞登录和后台登录**共用这一个 App**，只是请求的 scope 不同（`read:user` / `repo`），
  所以不需要再新建第二个 OAuth App。

要换域名或重建 App 时，这几处必须同时更新：App 配置里的回调地址、`wrangler.toml` 的
`GH_CLIENT_ID`、Cloudflare 里的 `GH_CLIENT_SECRET`。

## 数据存在哪、怎么清空

所有计数都在 KV 命名空间 `BLOG_KV` 里，key 前缀含义：

| key | 内容 |
| --- | --- |
| `pl:<文章路径>` | 该文章的点赞数 |
| `like:<GitHub用户id>:<文章路径>` | 谁给哪篇文章点过赞（用来防重复） |
| `v:<文章路径>` | 该文章的阅读数 + 按天明细（保留最近 30 天） |
| `seen:<哈希>` | 阅读去重标记，30 分钟自动过期 |
| `user:<令牌哈希>` | 令牌对应的用户信息缓存，1 小时自动过期 |

想清空统计：Cloudflare 控制台 → Workers 和 Pages → KV → `BLOG_KV` → 删掉对应 key（或整个命名空间重建）。

## 出问题怎么查

| 现象 | 排查 |
| --- | --- |
| 编辑器点登录后窗口一闪而过 | `https://auth.melodyxz.top/` 打不开 → Worker 没部署或自定义域名没生效 |
| 提示 `redirect_uri mismatch` | GitHub App 里的回调地址和实际地址不一致（注意结尾不要多斜杠） |
| 提示「state 不匹配或已过期」 | cookie 被浏览器拦了（关掉隐私插件），或登录拖了超过 10 分钟 |
| 授权成功了但编辑器还在登录页 | 打开了多个编辑器标签页，关掉多余的再试 |
| 点赞按钮一直显示「—」/ 阅读数不显示 | 新 Worker 没部署，或 `BLOG_KV` 没创建、`wrangler.toml` 里的 id 还是占位值（部署会直接报错） |
| 点赞后刷新数字又回去了 | KV 免费额度按「写入量」计费，如果一天内写入超过 1000 次要等第二天恢复；正常个人博客远远碰不到 |
| 图床接口返回 `bucket_not_configured` | `wrangler.toml` 里的 `[[r2_buckets]]` 没生效，或者桶名不是 `my-picture`；重新 `wrangler deploy` |
| 图床返回 403 `只有站长能管理图床` | 当前登录的 GitHub 账号不在 `OWNER_LOGINS` 里（改完要重新 deploy） |
| 上传很慢 / 中途断开 | 从国内往 Cloudflare 传是「按连接掐」的（实测单条约 25–30 KB/s），前端已经做了三路并发 + 失败重试；大文件请先压缩，或者等 EdgeOne 边缘上传方案 |
| 图片在站点上打不开（404） | 检查 `picture.melodyxz.top` 的 CNAME 是否还指向 EdgeOne、EdgeOne 源站里的 R2 密钥是否还有效 |

| 想在本机 `localhost:4321` 调试登录 | `ALLOWED_ORIGINS` 默认已经带了 `http://localhost:4321`；端口不同就手动加上 |
| 看日志 | Cloudflare → Workers & Pages → `melodyxz-cms-auth` → Logs |
