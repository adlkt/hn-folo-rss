# hn-folo-rss

把 **Hacker News 首页**变成一个可以订阅的 RSS feed, 并按 [Folo (follow.is)](https://follow.is) 的渲染约定优化: 每条条目显示 **分数 / 提交人 / 相对时间 / 评论数 / 原文链接**, 在 Folo 里是富 HTML 卡片, 不是一坨纯文本。

零依赖(Node 22 自带 fetch), 由 GitHub Actions 每 30 分钟自动抓取并更新。

## 它做了什么

1. `src/build.mjs` 抓取 `https://news.ycombinator.com/` 首页 HTML, 解析出排名、标题、链接、分数、作者、评论数、发布时间
2. 抓取失败时自动回退到 [Algolia API](https://hn.algolia.com/api/v1/search?tags=front_page) 的 `front_page` 数据源
3. 生成 `feed.xml`:
   - 条目 `description` 以 `<!--render:html-->` 开头 → Folo 按富 HTML 渲染
   - 标准 `<comments>`、`<category>`(域名) 字段, 其他阅读器也能正常用
4. GitHub Action(`.github/workflows/update.yml`) 每 30 分钟跑一次, feed 有变化就 commit

## 如何部署(3 步)

> 需要一个 **public** 仓库(私有仓库的 GitHub Pages 需要 Pro 账号)。

### 1. 创建 GitHub 仓库并推送

```bash
cd hn-folo-rss
git init && git add -A && git commit -m "init: hn rss for folo"
gh repo create hn-folo-rss --public --source=. --push
# 没有 gh CLI 就去 github.com 手动建仓库, 再 git remote add + push
```

### 2. 开启 GitHub Pages

仓库页面 → **Settings → Pages** → Build and deployment → Source 选 **Deploy from a branch** → Branch 选 **main** / **/(root)** → Save。

### 3. 在 Folo 里订阅

等第一次 Action 跑完(或者去 Actions 页面手动 Run workflow 一次), 然后在 Folo 中添加:

```
https://<你的用户名>.github.io/hn-folo-rss/feed.xml
```

> 替代方案: Pages 不开也可以直接订阅
> `https://raw.githubusercontent.com/<用户名>/hn-folo-rss/main/feed.xml`
> (Folo 通常能接受 raw 地址, 但 Pages 的 Content-Type 更标准, 优先推荐 Pages。)

## 本地测试

```bash
node src/build.mjs   # 生成 ./feed.xml
```

## 可调项

| 环境变量   | 默认值 | 说明                     |
| ---------- | ------ | ------------------------ |
| `MAX_ITEMS` | `30`   | 输出条目数               |
| `FEED_URL`  | 无     | feed 自身公开地址(写入 atom:self) |

改抓取频率: 编辑 `.github/workflows/update.yml` 里的 `cron`(`*/30 * * * *` = 每 30 分钟; GitHub cron 最低 5 分钟粒度)。

## 注意

- Folo 的服务器会定期轮询你的 feed, 频率不受你 Action cron 控制(它自己也有缓存)。
- HN 首页只有当前 30 条, 本项目不保留历史; 想订阅"最新提交"可以再加一个 `newest` 数据源。
