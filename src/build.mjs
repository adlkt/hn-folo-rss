#!/usr/bin/env node
/**
 * Hacker News 首页 -> RSS (Folo / follow.is 优化)
 *
 * 数据源:
 *   1. 直接抓取 https://news.ycombinator.com/ 首页 HTML 并解析(主)
 *   2. 失败时回退到 Algolia API 的 front_page 标签(备)
 *
 * Folo 渲染约定:
 *   - 条目 description 以 <!--render:html--> 开头, Folo 会按富 HTML 渲染
 *   - <comments> / category 等标准字段正常输出
 *
 * 用法: node src/build.mjs   (生成 ./feed.xml)
 * 可用环境变量:
 *   FEED_URL   feed 自身的公开地址(用于 atom:self, 可选)
 *   MAX_ITEMS  最大条目数, 默认 30
 */

import { writeFile } from "node:fs/promises";

const HN_HOME = "https://news.ycombinator.com/";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) hn-folo-rss/1.0 (+https://github.com)";
const MAX_ITEMS = Number(process.env.MAX_ITEMS || 30);
const FEED_URL = process.env.FEED_URL || "";

// ---------- 小工具 ----------

/** HTML 实体反转义(用于标题里已经是实体的情况) */
function unescapeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

/** XML 文本节点转义 */
function xmlEscape(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** CDATA 内容转义 */
function cdataSafe(s) {
  return s.replace(/]]>/g, "]]]]><![CDATA[>");
}

/** RFC 822 日期 */
function rfc822(date) {
  return date.toUTCString();
}

/** 把相对链接转成绝对链接 */
function absolute(url) {
  if (!url) return "";
  if (url.startsWith("http")) return url;
  if (url.startsWith("/")) return `https://news.ycombinator.com${url}`;
  return `https://news.ycombinator.com/${url}`;
}

/** "3 hours ago" -> 相对时间文案(HN 结构: <span class='age' title='...'><a>3 hours ago</a></span>) */
function ageText(chunk) {
  const m = chunk.match(/<span class=['"]age['"][^>]*>([\s\S]*?)<\/span>/);
  if (!m) return "";
  return unescapeEntities(m[1].replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

// ---------- 主路径: 抓 HN 首页 HTML ----------

function parseHomepage(html) {
  const items = [];
  // 每个条目由 <tr class='athing submission' id='xxx'> 开始, 下一行 subtext 带分数/评论
  const rowRe = /<tr[^>]*class=['"]athing[^'"]*['"]\s+id=['"](\d+)['"][^>]*>/g;
  const marks = [...html.matchAll(rowRe)];

  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].index;
    const end = i + 1 < marks.length ? marks[i + 1].index : html.length;
    const chunk = html.slice(start, end);
    const id = marks[i][1];

    const linkMatch = chunk.match(
      /class=['"]titleline['"]><a href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/,
    );
    if (!linkMatch) continue;

    const titleRaw = linkMatch[2].replace(/<[^>]+>/g, "");
    const title = unescapeEntities(titleRaw).trim();
    const link = absolute(linkMatch[1]);

    const siteMatch = chunk.match(/<span class=['"]sitestr['"]>([^<]+)<\/span>/);
    const site = siteMatch ? unescapeEntities(siteMatch[1]).trim() : "";

    const scoreMatch = chunk.match(/class=['"]score['"][^>]*>([^<]+)<\/span>/);
    const score = scoreMatch
      ? Number(unescapeEntities(scoreMatch[1]).replace(/\D/g, "")) || 0
      : 0;

    const userMatch = chunk.match(/by <a href=['"]user\?id=([^'"]+)['"]/);
    const user = userMatch ? unescapeEntities(userMatch[1]).trim() : "";

    // 注意: 年龄「3 hours ago」也是 <a href='item?id=...'> 链接,
    // 所以评论链接必须匹配文本里含 comments/discuss 的那个
    const commentMatch = chunk.match(
      /<a href=['"]item\?id=(\d+)['"][^>]*>\s*([^<]*(?:comments?|discuss)[^<]*)<\/a>/,
    );
    let comments = 0;
    if (commentMatch) {
      const c = unescapeEntities(commentMatch[2]).trim();
      const num = c.match(/^(\d+)/);
      comments = num ? Number(num[1]) : 0; // "discuss" 算 0
    }

    // <span class='age' title='2026-01-01T05:12:01'> — HN 的 title 属性是 GMT 时间
    const ageTitleMatch = chunk.match(
      /<span class=['"]age['"][^>]*title=['"]([^'"]+)['"]/,
    );
    let published = new Date();
    if (ageTitleMatch) {
      const d = new Date(`${ageTitleMatch[1]}Z`);
      if (!Number.isNaN(d.getTime())) published = d;
    }

    items.push({ id, title, link, site, score, user, comments, published, age: ageText(chunk) });
  }
  return items;
}

// ---------- 回退路径: Algolia front_page ----------

async function fetchAlgolia() {
  const res = await fetch(
    "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=40",
    { headers: { "User-Agent": UA } },
  );
  if (!res.ok) throw new Error(`Algolia ${res.status}`);
  const data = await res.json();
  return data.hits.map((h) => ({
    id: h.objectID,
    title: h.title || h.story_title || "(untitled)",
    link: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
    site: h.url ? new URL(h.url).hostname.replace(/^www\./, "") : "",
    score: h.points || 0,
    user: h.author || "",
    comments: h.num_comments || 0,
    published: new Date(h.created_at || Date.now()),
  }));
}

// ---------- 生成 RSS ----------

function buildRss(items) {
  const now = rfc822(new Date());
  const selfTag = FEED_URL
    ? `\n    <atom:link href="${xmlEscape(FEED_URL)}" rel="self" type="application/rss+xml" />`
    : "";

  const channel = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Hacker News 首页</title>
    <link>https://news.ycombinator.com/</link>
    <description>HN front page, rebuilt for Folo (follow.is). 每条包含分数、作者、评论数与原文直达链接。</description>
    <language>en</language>
    <ttl>30</ttl>
    <generator>hn-folo-rss</generator>
    <lastBuildDate>${now}</lastBuildDate>${selfTag}
    <image>
      <url>https://news.ycombinator.com/y18.svg</url>
      <title>Hacker News</title>
      <link>https://news.ycombinator.com/</link>
    </image>
`;

  const entries = items
    .slice(0, MAX_ITEMS)
    .map((it) => {
      const hnUrl = `https://news.ycombinator.com/item?id=${it.id}`;
      const ago = it.age || ageTag(it);
      // Folo 富 HTML: 关键是开头的 <!--render:html-->
      const descHtml = [
        `<!--render:html-->`,
        `<p><b>${it.score}</b> points · by <a href="https://news.ycombinator.com/user?id=${it.user}">${it.user}</a> · ${ago} · <a href="${hnUrl}">💬 ${it.comments} comments</a></p>`,
        it.site ? `<p><small>📰 ${it.site}</small></p>` : "",
        `<blockquote><p>🔗 <a href="${it.link}">${it.link}</a></p></blockquote>`,
      ]
        .filter(Boolean)
        .join("\n");

      return `    <item>
      <title>${xmlEscape(it.title)}</title>
      <link>${xmlEscape(it.link)}</link>
      <guid isPermaLink="false">hn-${it.id}</guid>
      <pubDate>${rfc822(it.published)}</pubDate>
      <comments>${xmlEscape(hnUrl)}</comments>
      ${it.site ? `<category>${xmlEscape(it.site)}</category>` : ""}
      <description><![CDATA[${cdataSafe(descHtml)}]]></description>
    </item>
`;
    })
    .join("\n");

  return `${channel}${entries}  </channel>
</rss>
`;
}

/** 相对时间(几小时前) */
function ageTag(it) {
  const diffMin = Math.max(1, Math.round((Date.now() - it.published.getTime()) / 60000));
  if (diffMin < 60) return `${diffMin} min ago`;
  const h = Math.round(diffMin / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

// ---------- main ----------

async function main() {
  let items = [];
  let source = "homepage-html";

  try {
    const res = await fetch(HN_HOME, {
      headers: {
        "User-Agent": UA,
        Accept: "text/html",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) throw new Error(`HN homepage HTTP ${res.status}`);
    const html = await res.text();
    items = parseHomepage(html);
    if (items.length < 5) throw new Error(`parsed only ${items.length} items`);
  } catch (err) {
    console.warn(`[warn] homepage fetch/parse failed: ${err.message}`);
    console.warn("[warn] falling back to Algolia front_page API");
    items = await fetchAlgolia();
    source = "algolia-front-page";
  }

  const rss = buildRss(items);
  await writeFile(new URL("../feed.xml", import.meta.url), rss, "utf8");
  console.log(`[ok] ${items.length} items via ${source} -> feed.xml`);
}

main().catch((err) => {
  console.error(`[error] ${err.stack || err}`);
  process.exit(1);
});
