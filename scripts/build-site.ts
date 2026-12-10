/**
 * Static site & Markdown-to-HTML docs builder for GitHub Pages.
 *
 * Uses Bun's built-in `Bun.markdown.html()` (zero npm dependencies, runs in
 * <150ms in CI without `bun install`). Copies `site/` + `docs/screenshots/`
 * and compiles the 6-group single-topic documentation tree from `docs/` into
 * `_site/docs/` (plus lightweight per-language JSON search indexes).
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";

const ROOT = join(import.meta.dir, "..");
const OUT = join(ROOT, "_site");
const REPO_BLOB = "https://github.com/Chengchcc/oma-hq/blob/master";
const SITE_ORIGIN = "https://chengchcc.github.io/oma-hq";

/** Google Tag Manager for every generated page; site/index.html carries the same block. */
const GTM_SNIPPET = `<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-MK6K87W9"></script>
    <script>
      window.dataLayer = window.dataLayer || [];
      function gtag(){dataLayer.push(arguments);}
      gtag('js', new Date());
    </script>`;

function wrapTables(html: string): string {
  return html.replace(
    /<table\b[^>]*>[\s\S]*?<\/table>/gi,
    (m) => `<div class="prose-table-wrap">${m}</div>`,
  );
}

function renderSearchButton(isZh: boolean): string {
  return `<button type="button" class="site-search-trigger" data-search-open aria-label="${isZh ? "全站搜索" : "Search site"}">
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="7" cy="7" r="4.8" />
              <path d="M10.8 10.8 14 14" />
            </svg>
            <span>${isZh ? "搜索" : "Search"}</span>
            <kbd class="site-search-kbd">⌘K</kbd>
          </button>`;
}

interface DocSpec {
  /** Repo-relative path to the source Markdown file (e.g. `docs/guides/quickstart.md`). */
  readonly source: string;
  /** Output route relative to `_site/` (e.g. `docs/quickstart/`). */
  readonly route: string;
  readonly lang: "en" | "zh";
  readonly navLabel: string;
  readonly group: string;
  /** Route of the counterpart page in the other language (if translated). */
  readonly counterpart?: string;
}

const DOCS: readonly DocSpec[] = [
  // ── English Documentation (6 groups, 21 pages — omp.sh/docs structure) ──
  // Start
  {
    source: "docs/guides/user-guide.md",
    route: "docs/",
    lang: "en",
    navLabel: "Overview",
    group: "Start",
    counterpart: "docs/zh/",
  },
  {
    source: "docs/guides/quickstart.md",
    route: "docs/quickstart/",
    lang: "en",
    navLabel: "Quickstart",
    group: "Start",
    counterpart: "docs/zh/quickstart/",
  },
  {
    source: "docs/guides/chat.md",
    route: "docs/chat/",
    lang: "en",
    navLabel: "Today & Chat",
    group: "Start",
    counterpart: "docs/zh/chat/",
  },
  {
    source: "docs/guides/slash-commands.md",
    route: "docs/slash/",
    lang: "en",
    navLabel: "Slash commands",
    group: "Start",
    counterpart: "docs/zh/slash/",
  },

  // Capabilities
  {
    source: "docs/guides/team-model.md",
    route: "docs/team/",
    lang: "en",
    navLabel: "PA + Worker team",
    group: "Capabilities",
    counterpart: "docs/zh/team/",
  },
  {
    source: "docs/guides/requirements.md",
    route: "docs/requirements/",
    lang: "en",
    navLabel: "Requirements & gate",
    group: "Capabilities",
    counterpart: "docs/zh/requirements/",
  },
  {
    source: "docs/guides/artifacts.md",
    route: "docs/artifacts/",
    lang: "en",
    navLabel: "Artifacts & previews",
    group: "Capabilities",
    counterpart: "docs/zh/artifacts/",
  },
  {
    source: "docs/guides/wiki.md",
    route: "docs/wiki/",
    lang: "en",
    navLabel: "Git Wiki",
    group: "Capabilities",
    counterpart: "docs/zh/wiki/",
  },
  {
    source: "docs/guides/coding.md",
    route: "docs/coding/",
    lang: "en",
    navLabel: "Projects & coding",
    group: "Capabilities",
    counterpart: "docs/zh/coding/",
  },

  // Models
  {
    source: "docs/guides/harnesses.md",
    route: "docs/harnesses/",
    lang: "en",
    navLabel: "Harnesses (ACP)",
    group: "Models",
    counterpart: "docs/zh/harnesses/",
  },
  {
    source: "docs/guides/providers.md",
    route: "docs/providers/",
    lang: "en",
    navLabel: "Providers & models.yml",
    group: "Models",
    counterpart: "docs/zh/providers/",
  },

  // Customization
  {
    source: "docs/guides/skills.md",
    route: "docs/skills/",
    lang: "en",
    navLabel: "Skills & SOUL.md",
    group: "Customization",
    counterpart: "docs/zh/skills/",
  },
  {
    source: "docs/guides/mcp.md",
    route: "docs/mcp/",
    lang: "en",
    navLabel: "MCP servers",
    group: "Customization",
    counterpart: "docs/zh/mcp/",
  },
  {
    source: "docs/guides/workflows.md",
    route: "docs/workflows/",
    lang: "en",
    navLabel: "Workflows & reminders",
    group: "Customization",
    counterpart: "docs/zh/workflows/",
  },

  // Surfaces
  {
    source: "docs/guides/lark.md",
    route: "docs/lark/",
    lang: "en",
    navLabel: "Lark / Feishu bot",
    group: "Surfaces",
    counterpart: "docs/zh/lark/",
  },
  {
    source: "docs/guides/cli.md",
    route: "docs/cli/",
    lang: "en",
    navLabel: "oma CLI & Gateway",
    group: "Surfaces",
    counterpart: "docs/zh/cli/",
  },

  // Reference
  {
    source: "docs/guides/approvals.md",
    route: "docs/approvals/",
    lang: "en",
    navLabel: "Approvals & Ask HITL",
    group: "Reference",
    counterpart: "docs/zh/approvals/",
  },
  {
    source: "docs/guides/observability.md",
    route: "docs/observability/",
    lang: "en",
    navLabel: "Observability & evals",
    group: "Reference",
    counterpart: "docs/zh/observability/",
  },
  {
    source: "docs/guides/security-env.md",
    route: "docs/security/",
    lang: "en",
    navLabel: "Security & env",
    group: "Reference",
    counterpart: "docs/zh/security/",
  },
  {
    source: "docs/guides/development.md",
    route: "docs/development/",
    lang: "en",
    navLabel: "Development guide (ZH)",
    group: "Reference",
    counterpart: "docs/zh/development/",
  },
  {
    source: "docs/architecture/design-philosophy.md",
    route: "docs/philosophy/",
    lang: "en",
    navLabel: "Design philosophy",
    group: "Reference",
    counterpart: "docs/zh/philosophy/",
  },

  // ── 简体中文文档（6 组 21 页，与英文一一对应） ──
  // 快速开始
  {
    source: "docs/guides/user-guide.zh-CN.md",
    route: "docs/zh/",
    lang: "zh",
    navLabel: "文档总览",
    group: "快速开始",
    counterpart: "docs/",
  },
  {
    source: "docs/guides/quickstart.zh-CN.md",
    route: "docs/zh/quickstart/",
    lang: "zh",
    navLabel: "快速安装与启动",
    group: "快速开始",
    counterpart: "docs/quickstart/",
  },
  {
    source: "docs/guides/chat.zh-CN.md",
    route: "docs/zh/chat/",
    lang: "zh",
    navLabel: "Today 与对话控制台",
    group: "快速开始",
    counterpart: "docs/chat/",
  },
  {
    source: "docs/guides/slash-commands.zh-CN.md",
    route: "docs/zh/slash/",
    lang: "zh",
    navLabel: "斜杠命令与技能",
    group: "快速开始",
    counterpart: "docs/slash/",
  },

  // 核心能力
  {
    source: "docs/guides/team-model.zh-CN.md",
    route: "docs/zh/team/",
    lang: "zh",
    navLabel: "PA + Worker 协作",
    group: "核心能力",
    counterpart: "docs/team/",
  },
  {
    source: "docs/guides/requirements.zh-CN.md",
    route: "docs/zh/requirements/",
    lang: "zh",
    navLabel: "事项与交付门",
    group: "核心能力",
    counterpart: "docs/requirements/",
  },
  {
    source: "docs/guides/artifacts.zh-CN.md",
    route: "docs/zh/artifacts/",
    lang: "zh",
    navLabel: "产物与实时预览",
    group: "核心能力",
    counterpart: "docs/artifacts/",
  },
  {
    source: "docs/guides/wiki.zh-CN.md",
    route: "docs/zh/wiki/",
    lang: "zh",
    navLabel: "Git 共享 Wiki",
    group: "核心能力",
    counterpart: "docs/wiki/",
  },
  {
    source: "docs/guides/coding.zh-CN.md",
    route: "docs/zh/coding/",
    lang: "zh",
    navLabel: "项目与 Coding 终端",
    group: "核心能力",
    counterpart: "docs/coding/",
  },

  // 引擎与模型
  {
    source: "docs/guides/harnesses.zh-CN.md",
    route: "docs/zh/harnesses/",
    lang: "zh",
    navLabel: "四引擎接入（ACP）",
    group: "引擎与模型",
    counterpart: "docs/harnesses/",
  },
  {
    source: "docs/guides/providers.zh-CN.md",
    route: "docs/zh/providers/",
    lang: "zh",
    navLabel: "厂商与 models.yml",
    group: "引擎与模型",
    counterpart: "docs/providers/",
  },

  // 定制与扩展
  {
    source: "docs/guides/skills.zh-CN.md",
    route: "docs/zh/skills/",
    lang: "zh",
    navLabel: "技能包与 SOUL.md",
    group: "定制与扩展",
    counterpart: "docs/skills/",
  },
  {
    source: "docs/guides/mcp.zh-CN.md",
    route: "docs/zh/mcp/",
    lang: "zh",
    navLabel: "MCP 服务集成",
    group: "定制与扩展",
    counterpart: "docs/mcp/",
  },
  {
    source: "docs/guides/workflows.zh-CN.md",
    route: "docs/zh/workflows/",
    lang: "zh",
    navLabel: "Workflow 与提醒",
    group: "定制与扩展",
    counterpart: "docs/workflows/",
  },

  // 多端与命令行
  {
    source: "docs/guides/lark.zh-CN.md",
    route: "docs/zh/lark/",
    lang: "zh",
    navLabel: "飞书 / Lark 机器人",
    group: "多端与命令行",
    counterpart: "docs/lark/",
  },
  {
    source: "docs/guides/cli.zh-CN.md",
    route: "docs/zh/cli/",
    lang: "zh",
    navLabel: "oma CLI 与 Gateway",
    group: "多端与命令行",
    counterpart: "docs/cli/",
  },

  // 参考与安全
  {
    source: "docs/guides/approvals.zh-CN.md",
    route: "docs/zh/approvals/",
    lang: "zh",
    navLabel: "审批与 Ask 问答",
    group: "参考与安全",
    counterpart: "docs/approvals/",
  },
  {
    source: "docs/guides/observability.zh-CN.md",
    route: "docs/zh/observability/",
    lang: "zh",
    navLabel: "可观测与评测套件",
    group: "参考与安全",
    counterpart: "docs/observability/",
  },
  {
    source: "docs/guides/security-env.zh-CN.md",
    route: "docs/zh/security/",
    lang: "zh",
    navLabel: "安全、环境变量与排障",
    group: "参考与安全",
    counterpart: "docs/security/",
  },
  {
    source: "docs/guides/development.md",
    route: "docs/zh/development/",
    lang: "zh",
    navLabel: "开发环境指南",
    group: "参考与安全",
    counterpart: "docs/development/",
  },
  {
    source: "docs/architecture/design-philosophy.zh-CN.md",
    route: "docs/zh/philosophy/",
    lang: "zh",
    navLabel: "设计哲学",
    group: "参考与安全",
    counterpart: "docs/philosophy/",
  },
];

interface Frontmatter {
  title?: string;
  description?: string;
  date?: string;
  tags?: string[];
  image?: string;
  body: string;
}

interface SearchEntry {
  readonly route: string;
  readonly group: string;
  readonly title: string;
  readonly description: string;
  readonly headings: readonly string[];
}

function parseFrontmatter(raw: string): Frontmatter {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!m) return { body: raw };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (kv) meta[kv[1]!] = kv[2]!.trim().replace(/^["']|["']$/g, "");
  }
  const tags = meta.tags
    ? meta.tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;
  return {
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.description ? { description: meta.description } : {}),
    ...(meta.date ? { date: meta.date } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(meta.image ? { image: meta.image } : {}),
    body: m[2]!,
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

/** Relative prefix from a route like `docs/zh/quickstart/` back to `_site/`. */
function rootPrefixOf(route: string): string {
  const depth = route.split("/").filter(Boolean).length;
  return depth === 0 ? "./" : "../".repeat(depth);
}

function compiledRouteFor(repoPath: string, preferredLang: "en" | "zh"): string | undefined {
  const exact = DOCS.find((d) => d.source === repoPath && d.lang === preferredLang);
  if (exact) return exact.route;
  return DOCS.find((d) => d.source === repoPath)?.route;
}

function rewriteRelativeLinks(html: string, doc: DocSpec, rootPrefix: string): string {
  const sourceDir = posix.dirname(doc.source);

  const resolveAttr = (rawHref: string, isImg: boolean): string => {
    if (
      rawHref.startsWith("http://") ||
      rawHref.startsWith("https://") ||
      rawHref.startsWith("mailto:") ||
      rawHref.startsWith("#") ||
      rawHref.startsWith("data:")
    ) {
      return rawHref;
    }
    const [pathPart = "", hashPart] = rawHref.split("#");
    const hash = hashPart ? `#${hashPart}` : "";
    const resolved = posix.normalize(posix.join(sourceDir, pathPart));

    if (resolved.startsWith("docs/screenshots/")) {
      return `${rootPrefix}${resolved.slice("docs/".length)}${hash}`;
    }
    if (!isImg) {
      const targetRoute = compiledRouteFor(resolved, doc.lang);
      if (targetRoute) return `${rootPrefix}${targetRoute}${hash}`;
      if (!resolved.startsWith("..")) return `${REPO_BLOB}/${resolved}${hash}`;
    }
    return rawHref;
  };

  return html
    .replace(/href="([^"]+)"/g, (_, href: string) => `href="${resolveAttr(href, false)}"`)
    .replace(/src="([^"]+)"/g, (_, src: string) => `src="${resolveAttr(src, true)}"`);
}

function ensureHeadingIds(html: string): string {
  let idx = 0;
  return html.replace(
    /<(h[2-4])\s+id="([^"]*)"([^>]*)>/g,
    (match, tag: string, id: string, rest: string) => {
      if (id && !/^-\d+$/.test(id)) return match;
      idx += 1;
      return `<${tag} id="section-${idx}"${rest}>`;
    },
  );
}

function extractToc(html: string): Array<{ id: string; text: string }> {
  const toc: Array<{ id: string; text: string }> = [];
  for (const m of html.matchAll(/<h2\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/h2>/g)) {
    const id = m[1]!;
    const text = stripTags(m[2]!);
    if (id && text) toc.push({ id, text });
  }
  return toc;
}

function renderSidebar(doc: DocSpec, rootPrefix: string): string {
  const isZh = doc.lang === "zh";
  const siblings = DOCS.filter((d) => d.lang === doc.lang);
  const groups = new Map<string, DocSpec[]>();
  for (const item of siblings) {
    const list = groups.get(item.group) ?? [];
    list.push(item);
    groups.set(item.group, list);
  }

  const sections: string[] = [
    `<div class="docs-sidebar-kicker">${isZh ? "文档目录" : "DOCUMENTATION"}</div>`,
    `<div class="docs-search-box">
      <input
        type="search"
        id="docs-search-input"
        placeholder="${isZh ? "搜索文档… (/)" : "Search docs… (/)"}"
        aria-label="${isZh ? "搜索文档" : "Search documentation"}"
        autocomplete="off"
      />
      <div class="docs-search-results" id="docs-search-results" hidden></div>
    </div>`,
  ];

  for (const [group, items] of groups) {
    const links = items
      .map((item) => {
        const active = item.route === doc.route ? ' class="active" aria-current="page"' : "";
        return `<li><a href="${rootPrefix}${item.route}"${active}>${escapeHtml(item.navLabel)}</a></li>`;
      })
      .join("");
    sections.push(`<div class="docs-nav-group">
      <div class="docs-nav-title">${escapeHtml(group)}</div>
      <ul class="docs-rail-list">${links}</ul>
    </div>`);
  }

  const extraTitle = isZh ? "仓库完整 Wiki" : "Repository Wiki";
  const extraLinks = isZh
    ? [
        { label: "系统总览", href: `${REPO_BLOB}/docs/architecture/system-overview.zh-CN.md` },
        { label: "安全模型", href: `${REPO_BLOB}/docs/architecture/security-model.md` },
        { label: "架构索引", href: `${REPO_BLOB}/docs/architecture/README.zh-CN.md` },
        { label: "ADR 决策记录", href: `${REPO_BLOB}/docs/adr/README.md` },
      ]
    : [
        { label: "System Overview", href: `${REPO_BLOB}/docs/architecture/system-overview.md` },
        { label: "Security Model", href: `${REPO_BLOB}/docs/architecture/security-model.md` },
        { label: "Architecture Index", href: `${REPO_BLOB}/docs/architecture/README.md` },
        { label: "ADR Archive", href: `${REPO_BLOB}/docs/adr/README.md` },
      ];
  sections.push(`<div class="docs-nav-group">
    <div class="docs-nav-title docs-nav-title-muted">${extraTitle}</div>
    <ul class="docs-rail-list">${extraLinks.map((l) => `<li><a href="${l.href}" target="_blank" rel="noreferrer">${escapeHtml(l.label)} ↗</a></li>`).join("")}</ul>
  </div>`);
  return sections.join("\n");
}

function renderPager(doc: DocSpec, rootPrefix: string): string {
  const siblings = DOCS.filter((d) => d.lang === doc.lang);
  const idx = siblings.findIndex((d) => d.route === doc.route);
  const prev = idx > 0 ? siblings[idx - 1] : undefined;
  const next = idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : undefined;
  if (!prev && !next) return "";
  const isZh = doc.lang === "zh";
  const prevHtml = prev
    ? `<a class="docs-pager-card" href="${rootPrefix}${prev.route}">
        <span class="docs-pager-dir">← ${isZh ? "上一篇" : "Previous"}</span>
        <span class="docs-pager-title">${escapeHtml(prev.navLabel)}</span>
      </a>`
    : `<span class="docs-pager-spacer"></span>`;
  const nextHtml = next
    ? `<a class="docs-pager-card docs-pager-next" href="${rootPrefix}${next.route}">
        <span class="docs-pager-dir">${isZh ? "下一篇" : "Next"} →</span>
        <span class="docs-pager-title">${escapeHtml(next.navLabel)}</span>
      </a>`
    : `<span class="docs-pager-spacer"></span>`;
  return `<nav class="docs-pager" aria-label="${isZh ? "翻页导航" : "Pagination"}">${prevHtml}${nextHtml}</nav>`;
}

function compileDoc(doc: DocSpec): { html: string; searchEntry: SearchEntry } {
  const raw = readFileSync(join(ROOT, doc.source), "utf8");
  const { title: fmTitle, description: fmDesc, body } = parseFrontmatter(raw);
  const h1Match = body.match(/^#\s+(.+)$/m);
  const title = fmTitle ?? h1Match?.[1]?.trim() ?? doc.navLabel;
  const description =
    fmDesc ??
    (doc.lang === "zh"
      ? "OmaHQ 官方使用文档与指南"
      : "OmaHQ official documentation and user guide");
  const rootPrefix = rootPrefixOf(doc.route);

  const renderedRaw = ensureHeadingIds(
    Bun.markdown.html(body, {
      tables: true,
      headings: { ids: true },
      autolinks: true,
      strikethrough: true,
      tasklists: true,
    }),
  );
  const htmlBody = wrapTables(rewriteRelativeLinks(renderedRaw, doc, rootPrefix));
  const toc = extractToc(htmlBody);
  const isZh = doc.lang === "zh";
  const homeHref = isZh ? `${rootPrefix}?lang=zh` : rootPrefix;
  const enHref =
    doc.lang === "en" ? `${rootPrefix}${doc.route}` : `${rootPrefix}${doc.counterpart ?? "docs/"}`;
  const zhHref =
    doc.lang === "zh"
      ? `${rootPrefix}${doc.route}`
      : `${rootPrefix}${doc.counterpart ?? "docs/zh/"}`;
  const editUrl = `${REPO_BLOB}/${doc.source}`;
  const searchIndexPath = `${rootPrefix}docs/search-${doc.lang}.json`;

  const tocHtml =
    toc.length > 0
      ? `<aside class="docs-toc" aria-label="${isZh ? "本页目录" : "On this page"}">
          <div class="docs-toc-title">${isZh ? "本页目录" : "ON THIS PAGE"}</div>
          <ul class="docs-toc-list">${toc.map((h) => `<li><a href="#${escapeHtml(h.id)}" data-toc-id="${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`).join("")}</ul>
        </aside>`
      : "";

  const html = `<!doctype html>
<html lang="${isZh ? "zh-CN" : "en"}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    ${GTM_SNIPPET}
    <title>${escapeHtml(title)} — OmaHQ Docs</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <meta name="theme-color" content="#101214" />
    <link rel="icon" href="${rootPrefix}icon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="${rootPrefix}styles.css" />
    <link rel="stylesheet" href="${rootPrefix}docs.css" />
    <link rel="stylesheet" href="${rootPrefix}search.css" />
  </head>
  <body>
    <div class="top-accent" aria-hidden="true"></div>

    <header class="site-header">
      <div class="container header-inner">
        <div class="header-left">
          <button
            type="button"
            class="mobile-nav-btn"
            id="mobile-nav-toggle"
            aria-expanded="false"
            aria-controls="docs-sidebar"
            aria-label="${isZh ? "打开文档目录" : "Toggle documentation menu"}"
          >
            ☰
          </button>
          <a class="brand" href="${homeHref}">
            <img src="${rootPrefix}icon.svg" alt="" width="24" height="24" />
            <span class="brand-name">OmaHQ</span>
            <span class="brand-tag">DOCS</span>
          </a>
        </div>

        <nav class="nav-links" aria-label="Primary">
          <a href="${homeHref}">${isZh ? "首页" : "Home"}</a>
          <a href="${rootPrefix}${isZh ? "docs/zh/" : "docs/"}" class="nav-active">${isZh ? "文档" : "Docs"}</a>
          <a href="${rootPrefix}${isZh ? "blog/zh/" : "blog/"}">${isZh ? "博客" : "Blog"}</a>
          <a href="${rootPrefix}${isZh ? "docs/zh/quickstart/" : "docs/quickstart/"}">${isZh ? "快速开始" : "Quickstart"}</a>
          <a href="${rootPrefix}${isZh ? "docs/zh/cli/" : "docs/cli/"}">CLI</a>
        </nav>

        <div class="header-actions">
          ${renderSearchButton(isZh)}
          <div class="lang-toggle" role="group" aria-label="Language">
            <a href="${enHref}" aria-current="${!isZh ? "true" : "false"}">EN</a>
            <a href="${zhHref}" aria-current="${isZh ? "true" : "false"}">中文</a>
          </div>
          <a class="btn btn-ghost" href="https://github.com/Chengchcc/oma-hq" target="_blank" rel="noreferrer">
            GitHub ↗
          </a>
        </div>
      </div>
    </header>

    <div class="container docs-shell">
      <aside class="docs-sidebar" id="docs-sidebar" aria-label="${isZh ? "文档导航" : "Documentation navigation"}">
        ${renderSidebar(doc, rootPrefix)}
      </aside>

      <main class="docs-main">
        <div class="docs-crumb">${escapeHtml(doc.group)} <span aria-hidden="true">/</span> ${escapeHtml(doc.navLabel)}</div>
        <article class="docs-prose" data-pagefind-body data-pagefind-meta="section:${isZh ? "文档" : "Docs"}">
          ${htmlBody}
        </article>
        ${renderPager(doc, rootPrefix)}
        <div class="docs-meta-footer">
          <span>${isZh ? "源文件：" : "Source:"} <code>${escapeHtml(doc.source)}</code></span>
          <a href="${editUrl}" target="_blank" rel="noreferrer">${isZh ? "在 GitHub 查看 / 编辑 ↗" : "View / Edit on GitHub ↗"}</a>
        </div>
      </main>

      ${tocHtml}
    </div>

    <footer class="site-footer">
      <div class="container footer-inner">
        <div class="footer-brand">
          <img src="${rootPrefix}icon.svg" alt="" width="20" height="20" />
          <span>OmaHQ</span>
          <span class="footer-sep">·</span>
          <span>${isZh ? "MIT 开源协议" : "MIT License"}</span>
        </div>
        <div class="footer-links">
          <a href="${homeHref}">${isZh ? "官网首页" : "Website"}</a>
          <a href="${rootPrefix}${isZh ? "blog/zh/" : "blog/"}">${isZh ? "博客" : "Blog"}</a>
          <a href="https://github.com/Chengchcc/oma-hq" target="_blank" rel="noreferrer">GitHub</a>
          <a href="${REPO_BLOB}/docs/README.md" target="_blank" rel="noreferrer">${isZh ? "项目 Wiki" : "Project Wiki"}</a>
        </div>
      </div>
    </footer>

    <script>
      (() => {
        const ROOT_PREFIX = ${JSON.stringify(rootPrefix)};
        const SEARCH_INDEX_URL = ${JSON.stringify(searchIndexPath)};
        const COPY_LABEL = ${JSON.stringify(isZh ? "复制" : "Copy")};
        const COPIED_LABEL = ${JSON.stringify(isZh ? "已复制 ✓" : "Copied ✓")};
        const EMPTY_LABEL = ${JSON.stringify(isZh ? "未找到匹配文档" : "No matching pages")};

        // 1. Code block language bar + Copy button
        for (const pre of document.querySelectorAll(".docs-prose pre")) {
          const code = pre.querySelector("code");
          if (!code) continue;
          const wrap = document.createElement("div");
          wrap.className = "prose-code-block";
          const bar = document.createElement("div");
          bar.className = "prose-code-bar";
          const langMatch = (code.className || "").match(/language-([a-z0-9_-]+)/i);
          const label = document.createElement("span");
          label.className = "prose-code-lang";
          label.textContent = langMatch ? langMatch[1] : "text";
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "copy-btn";
          btn.textContent = COPY_LABEL;
          btn.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(code.textContent || "");
              btn.classList.add("copied");
              btn.textContent = COPIED_LABEL;
              setTimeout(() => {
                btn.classList.remove("copied");
                btn.textContent = COPY_LABEL;
              }, 1500);
            } catch {}
          });
          bar.appendChild(label);
          bar.appendChild(btn);
          pre.parentNode?.insertBefore(wrap, pre);
          wrap.appendChild(bar);
          wrap.appendChild(pre);
        }

        // 2. Mobile sidebar toggle
        const toggleBtn = document.getElementById("mobile-nav-toggle");
        const sidebar = document.getElementById("docs-sidebar");
        if (toggleBtn && sidebar) {
          toggleBtn.addEventListener("click", () => {
            const open = sidebar.classList.toggle("open");
            toggleBtn.setAttribute("aria-expanded", String(open));
          });
        }

        // 3. Instant client-side doc search (press "/" or Cmd/Ctrl+K)
        const input = document.getElementById("docs-search-input");
        const results = document.getElementById("docs-search-results");
        let indexCache = null;

        async function loadIndex() {
          if (indexCache) return indexCache;
          try {
            const res = await fetch(SEARCH_INDEX_URL);
            indexCache = await res.json();
          } catch {
            indexCache = [];
          }
          return indexCache;
        }

        if (input && results) {
          input.addEventListener("input", async () => {
            const q = input.value.trim().toLowerCase();
            if (!q) {
              results.hidden = true;
              results.innerHTML = "";
              return;
            }
            const items = await loadIndex();
            const terms = q.split(/\\s+/).filter(Boolean);
            const hits = items
              .map((it) => {
                const t = it.title.toLowerCase();
                const g = it.group.toLowerCase();
                const d = it.description.toLowerCase();
                const h = it.headings.join(" ").toLowerCase();
                const hay = t + " " + g + " " + d + " " + h;
                if (!terms.every((w) => hay.includes(w))) return null;
                let score = 0;
                for (const w of terms) {
                  if (t.includes(w)) score += 100;
                  if (h.includes(w)) score += 30;
                  if (g.includes(w)) score += 15;
                  if (d.includes(w)) score += 5;
                }
                return { it, score };
              })
              .filter(Boolean)
              .sort((a, b) => b.score - a.score)
              .slice(0, 8)
              .map((x) => x.it);
            results.hidden = false;
            if (hits.length === 0) {
              results.innerHTML = '<div class="docs-search-empty">' + EMPTY_LABEL + "</div>";
              return;
            }
            results.innerHTML = hits
              .map(
                (h) =>
                  '<a class="docs-search-hit" href="' +
                  ROOT_PREFIX +
                  h.route +
                  '"><strong>' +
                  h.title +
                  "</strong><span>" +
                  h.group +
                  "</span></a>",
              )
              .join("");
          });

          window.addEventListener("keydown", (e) => {
            if (
              (e.key === "/" && document.activeElement?.tagName !== "INPUT") ||
              ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")
            ) {
              e.preventDefault();
              if (sidebar && !sidebar.classList.contains("open")) {
                sidebar.classList.add("open");
              }
              input.focus();
            } else if (e.key === "Escape" && document.activeElement === input) {
              input.value = "";
              results.hidden = true;
              input.blur();
            }
          });
        }

        // 4. Right TOC active heading highlight
        const tocLinks = [...document.querySelectorAll("[data-toc-id]")];
        if (tocLinks.length > 0 && "IntersectionObserver" in window) {
          const byId = new Map(tocLinks.map((a) => [a.getAttribute("data-toc-id"), a]));
          const observer = new IntersectionObserver(
            (entries) => {
              for (const entry of entries) {
                if (entry.isIntersecting) {
                  for (const a of tocLinks) a.classList.remove("active");
                  byId.get(entry.target.id)?.classList.add("active");
                }
              }
            },
            { rootMargin: "-76px 0px -70% 0px" },
          );
          for (const id of byId.keys()) {
            const el = id ? document.getElementById(id) : null;
            if (el) observer.observe(el);
          }
        }
      })();
    </script>
    <script src="${rootPrefix}search.js" data-root-prefix="${rootPrefix}" defer></script>
  </body>
</html>
`;

  return {
    html,
    searchEntry: {
      route: doc.route,
      group: doc.group,
      title,
      description,
      headings: toc.map((h) => h.text),
    },
  };
}

// ── Engineering Blog (auto-discovered from docs/blog/*.md) ──

interface BlogPost {
  readonly slug: string;
  readonly source: string;
  readonly route: string;
  readonly lang: "en" | "zh";
  readonly title: string;
  readonly description: string;
  readonly date: string;
  readonly tags: readonly string[];
  readonly image: string;
  readonly readingMinutes: number;
  readonly body: string;
  counterpart?: string;
}

function estimateReadingMinutes(markdown: string, lang: "en" | "zh"): number {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*_`[\]()>!|-]/g, " ")
    .trim();
  if (lang === "zh") {
    const cjkCount = (plain.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const latinWords = plain
      .replace(/[\u4e00-\u9fff]/g, " ")
      .split(/\s+/)
      .filter(Boolean).length;
    return Math.max(1, Math.round(cjkCount / 380 + latinWords / 220));
  }
  const words = plain.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

function discoverBlogPosts(): BlogPost[] {
  const blogDir = join(ROOT, "docs/blog");
  if (!existsSync(blogDir)) return [];

  const posts: BlogPost[] = [];
  for (const name of readdirSync(blogDir).sort()) {
    if (!name.endsWith(".md") || name.toLowerCase() === "readme.md") continue;
    const isZh = name.endsWith(".zh-CN.md");
    const slug = isZh ? name.slice(0, -".zh-CN.md".length) : name.slice(0, -".md".length);
    const lang: "en" | "zh" = isZh ? "zh" : "en";
    const source = `docs/blog/${name}`;
    const route = isZh ? `blog/zh/${slug}/` : `blog/${slug}/`;
    const raw = readFileSync(join(ROOT, source), "utf8");
    const fm = parseFrontmatter(raw);
    const h1Match = fm.body.match(/^#\s+(.+)$/m);
    const title = fm.title ?? h1Match?.[1]?.trim() ?? slug;
    const description =
      fm.description ??
      (isZh ? "OmaHQ 工程博客与架构实录" : "OmaHQ engineering notes and architecture");
    posts.push({
      slug,
      source,
      route,
      lang,
      title,
      description,
      date: fm.date ?? "2026-12-01",
      tags: fm.tags ?? [],
      image: fm.image ?? "screenshots/social-preview.png",
      readingMinutes: estimateReadingMinutes(fm.body, lang),
      body: fm.body,
    });
  }

  for (const post of posts) {
    const otherLang = post.lang === "en" ? "zh" : "en";
    const match = posts.find((p) => p.slug === post.slug && p.lang === otherLang);
    if (match) post.counterpart = match.route;
  }

  return posts.sort((a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug));
}

function rewriteBlogLinks(
  html: string,
  post: BlogPost,
  allPosts: readonly BlogPost[],
  rootPrefix: string,
): string {
  const sourceDir = posix.dirname(post.source);

  const resolveAttr = (rawHref: string, isImg: boolean): string => {
    if (
      rawHref.startsWith("http://") ||
      rawHref.startsWith("https://") ||
      rawHref.startsWith("mailto:") ||
      rawHref.startsWith("#") ||
      rawHref.startsWith("data:")
    ) {
      return rawHref;
    }
    const [pathPart = "", hashPart] = rawHref.split("#");
    const hash = hashPart ? `#${hashPart}` : "";

    // Site-relative docs links written as `../../docs/...` work for both EN (depth 2) and ZH (depth 3).
    const docsIdx = pathPart.indexOf("docs/");
    if (!isImg && docsIdx !== -1 && pathPart.startsWith("..")) {
      const subRoute = pathPart.slice(docsIdx);
      return `${rootPrefix}${subRoute}${hash}`;
    }

    // Sibling blog post links like `../oma-coding-agent-runtime/`
    const siblingMatch = pathPart.match(/^\.\.\/([a-z0-9-]+)\/?$/i);
    if (!isImg && siblingMatch) {
      const targetSlug = siblingMatch[1]!;
      const targetPost =
        allPosts.find((p) => p.slug === targetSlug && p.lang === post.lang) ??
        allPosts.find((p) => p.slug === targetSlug);
      if (targetPost) return `${rootPrefix}${targetPost.route}${hash}`;
    }

    const resolved = posix.normalize(posix.join(sourceDir, pathPart));
    if (resolved.startsWith("docs/screenshots/")) {
      return `${rootPrefix}${resolved.slice("docs/".length)}${hash}`;
    }
    if (!isImg) {
      const targetRoute = compiledRouteFor(resolved, post.lang);
      if (targetRoute) return `${rootPrefix}${targetRoute}${hash}`;
      if (!resolved.startsWith("..")) return `${REPO_BLOB}/${resolved}${hash}`;
    }
    return rawHref;
  };

  return html
    .replace(/href="([^"]+)"/g, (_, href: string) => `href="${resolveAttr(href, false)}"`)
    .replace(/src="([^"]+)"/g, (_, src: string) => `src="${resolveAttr(src, true)}"`);
}

function renderBlogHeader(opts: {
  rootPrefix: string;
  isZh: boolean;
  enHref: string;
  zhHref: string;
}): string {
  const { rootPrefix, isZh, enHref, zhHref } = opts;
  const homeHref = isZh ? `${rootPrefix}?lang=zh` : rootPrefix;
  return `<header class="site-header">
      <div class="container header-inner">
        <div class="header-left">
          <a class="brand" href="${homeHref}">
            <img src="${rootPrefix}icon.svg" alt="" width="24" height="24" />
            <span class="brand-name">OmaHQ</span>
            <span class="brand-tag">BLOG</span>
          </a>
        </div>

        <nav class="nav-links" aria-label="Primary">
          <a href="${homeHref}">${isZh ? "首页" : "Home"}</a>
          <a href="${rootPrefix}${isZh ? "docs/zh/" : "docs/"}">${isZh ? "文档" : "Docs"}</a>
          <a href="${rootPrefix}${isZh ? "blog/zh/" : "blog/"}" class="nav-active">${isZh ? "博客" : "Blog"}</a>
          <a href="${rootPrefix}${isZh ? "docs/zh/quickstart/" : "docs/quickstart/"}">${isZh ? "快速开始" : "Quickstart"}</a>
          <a href="${rootPrefix}${isZh ? "docs/zh/cli/" : "docs/cli/"}">CLI</a>
        </nav>

        <div class="header-actions">
          ${renderSearchButton(isZh)}
          <div class="lang-toggle" role="group" aria-label="Language">
            <a href="${enHref}" aria-current="${!isZh ? "true" : "false"}">EN</a>
            <a href="${zhHref}" aria-current="${isZh ? "true" : "false"}">中文</a>
          </div>
          <a class="btn btn-ghost" href="https://github.com/Chengchcc/oma-hq" target="_blank" rel="noreferrer">
            GitHub ↗
          </a>
        </div>
      </div>
    </header>`;
}

function renderBlogFooter(rootPrefix: string, isZh: boolean): string {
  const homeHref = isZh ? `${rootPrefix}?lang=zh` : rootPrefix;
  return `<footer class="site-footer">
      <div class="container footer-inner">
        <div class="footer-brand">
          <img src="${rootPrefix}icon.svg" alt="" width="20" height="20" />
          <span>OmaHQ</span>
          <span class="footer-sep">·</span>
          <span>${isZh ? "MIT 开源协议" : "MIT License"}</span>
        </div>
        <div class="footer-links">
          <a href="${homeHref}">${isZh ? "官网首页" : "Website"}</a>
          <a href="${rootPrefix}${isZh ? "docs/zh/" : "docs/"}">${isZh ? "文档" : "Docs"}</a>
          <a href="${rootPrefix}${isZh ? "blog/zh/rss.xml" : "blog/rss.xml"}">RSS</a>
          <a href="https://github.com/Chengchcc/oma-hq" target="_blank" rel="noreferrer">GitHub</a>
        </div>
      </div>
    </footer>`;
}

function renderBlogIndex(posts: readonly BlogPost[], lang: "en" | "zh"): string {
  const isZh = lang === "zh";
  const route = isZh ? "blog/zh/" : "blog/";
  const rootPrefix = rootPrefixOf(route);
  const langPosts = posts.filter((p) => p.lang === lang);
  const title = isZh ? "工程博客 — OmaHQ" : "Engineering Blog — OmaHQ";
  const description = isZh
    ? "关于 Super Agent 注意力防火墙架构、oma 独立 Coding Agent 运行时、单机 Bun + SQLite 设计取舍与实战复盘。"
    : "Engineering notes on Super Agent attention firewalls, the standalone oma coding agent runtime, and single-box Bun + SQLite architecture.";
  const ogUrl = `${SITE_ORIGIN}/${route}`;
  const ogImage = `${SITE_ORIGIN}/screenshots/social-preview.png`;
  const rssHref = `${rootPrefix}${isZh ? "blog/zh/rss.xml" : "blog/rss.xml"}`;
  const gridClass =
    langPosts.length >= 3 && langPosts.length % 2 === 1 ? "blog-grid has-featured" : "blog-grid";

  const cardsHtml = langPosts
    .map((p) => {
      const readLabel = isZh ? `约 ${p.readingMinutes} 分钟阅读` : `${p.readingMinutes} min read`;
      const tagsHtml = p.tags.map((t) => `<span class="blog-tag">${escapeHtml(t)}</span>`).join("");
      return `<article class="blog-card">
        <a class="blog-card-cover" href="${rootPrefix}${p.route}">
          <img src="${rootPrefix}${escapeHtml(p.image)}" alt="${escapeHtml(p.title)}" loading="lazy" />
        </a>
        <div class="blog-card-body">
          <div class="blog-meta">
            <time datetime="${escapeHtml(p.date)}">${escapeHtml(p.date)}</time>
            <span class="blog-meta-dot">·</span>
            <span>${readLabel}</span>
          </div>
          <a href="${rootPrefix}${p.route}">
            <h2 class="blog-card-title">${escapeHtml(p.title)}</h2>
          </a>
          <p class="blog-card-desc">${escapeHtml(p.description)}</p>
          ${tagsHtml ? `<div class="blog-tags">${tagsHtml}</div>` : ""}
        </div>
      </article>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="${isZh ? "zh-CN" : "en"}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    ${GTM_SNIPPET}
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:image" content="${ogImage}" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="${ogUrl}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="theme-color" content="#101214" />
    <link rel="canonical" href="${ogUrl}" />
    <link rel="alternate" hreflang="en" href="${SITE_ORIGIN}/blog/" />
    <link rel="alternate" hreflang="zh-CN" href="${SITE_ORIGIN}/blog/zh/" />
    <link rel="alternate" type="application/rss+xml" title="${isZh ? "OmaHQ 工程博客" : "OmaHQ Engineering Blog"}" href="${rssHref}" />
    <link rel="icon" href="${rootPrefix}icon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="${rootPrefix}styles.css" />
    <link rel="stylesheet" href="${rootPrefix}docs.css" />
    <link rel="stylesheet" href="${rootPrefix}blog.css" />
    <link rel="stylesheet" href="${rootPrefix}search.css" />
  </head>
  <body>
    <div class="top-accent" aria-hidden="true"></div>
    ${renderBlogHeader({
      rootPrefix,
      isZh,
      enHref: `${rootPrefix}blog/`,
      zhHref: `${rootPrefix}blog/zh/`,
    })}

    <main class="container blog-index-main">
      <section class="blog-hero">
        <div class="blog-kicker">${isZh ? "OMAHQ · 工程博客" : "OMAHQ · ENGINEERING BLOG"}</div>
        <h1>${isZh ? "工程笔记与架构实录" : "Engineering Notes & Architecture"}</h1>
        <p>${escapeHtml(description)}</p>
        <div class="blog-hero-actions">
          <a class="btn btn-secondary" href="${rssHref}">RSS Feed</a>
          <a class="btn btn-ghost" href="https://github.com/Chengchcc/oma-hq" target="_blank" rel="noreferrer">${isZh ? "查看 GitHub 仓库 ↗" : "View on GitHub ↗"}</a>
        </div>
      </section>

      <section class="${gridClass}" aria-label="${isZh ? "文章列表" : "Blog posts"}">
        ${cardsHtml}
      </section>
    </main>

    ${renderBlogFooter(rootPrefix, isZh)}
    <script src="${rootPrefix}search.js" data-root-prefix="${rootPrefix}" defer></script>
  </body>
</html>
`;
}

function compileBlogPost(post: BlogPost, allPosts: readonly BlogPost[]): string {
  const isZh = post.lang === "zh";
  const rootPrefix = rootPrefixOf(post.route);
  const renderedRaw = ensureHeadingIds(
    Bun.markdown.html(post.body, {
      tables: true,
      headings: { ids: true },
      autolinks: true,
      strikethrough: true,
      tasklists: true,
    }),
  );
  const htmlBody = wrapTables(rewriteBlogLinks(renderedRaw, post, allPosts, rootPrefix));
  const toc = extractToc(htmlBody);

  const enHref =
    post.lang === "en"
      ? `${rootPrefix}${post.route}`
      : `${rootPrefix}${post.counterpart ?? "blog/"}`;
  const zhHref =
    post.lang === "zh"
      ? `${rootPrefix}${post.route}`
      : `${rootPrefix}${post.counterpart ?? "blog/zh/"}`;
  const blogIndexHref = `${rootPrefix}${isZh ? "blog/zh/" : "blog/"}`;
  const editUrl = `${REPO_BLOB}/${post.source}`;
  const ogUrl = `${SITE_ORIGIN}/${post.route}`;
  const ogImage = `${SITE_ORIGIN}/${post.image}`;
  const readLabel = isZh ? `约 ${post.readingMinutes} 分钟阅读` : `${post.readingMinutes} min read`;

  const siblings = allPosts.filter((p) => p.lang === post.lang);
  const idx = siblings.findIndex((p) => p.route === post.route);
  const prev = idx > 0 ? siblings[idx - 1] : undefined;
  const next = idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : undefined;
  const pagerHtml =
    prev || next
      ? `<nav class="docs-pager" aria-label="${isZh ? "文章导航" : "Post navigation"}">
          ${
            prev
              ? `<a class="docs-pager-card" href="${rootPrefix}${prev.route}">
                  <span class="docs-pager-dir">← ${isZh ? "更新一篇" : "Newer"}</span>
                  <span class="docs-pager-title">${escapeHtml(prev.title)}</span>
                </a>`
              : `<span class="docs-pager-spacer"></span>`
          }
          ${
            next
              ? `<a class="docs-pager-card docs-pager-next" href="${rootPrefix}${next.route}">
                  <span class="docs-pager-dir">${isZh ? "更早一篇" : "Older"} →</span>
                  <span class="docs-pager-title">${escapeHtml(next.title)}</span>
                </a>`
              : `<span class="docs-pager-spacer"></span>`
          }
        </nav>`
      : "";

  const tocHtml =
    toc.length > 0
      ? `<aside class="docs-toc" aria-label="${isZh ? "本页目录" : "On this page"}">
          <div class="docs-toc-title">${isZh ? "本页目录" : "ON THIS PAGE"}</div>
          <ul class="docs-toc-list">${toc.map((h) => `<li><a href="#${escapeHtml(h.id)}" data-toc-id="${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`).join("")}</ul>
        </aside>`
      : "";

  const tagsHtml = post.tags.map((t) => `<span class="blog-tag">${escapeHtml(t)}</span>`).join("");

  return `<!doctype html>
<html lang="${isZh ? "zh-CN" : "en"}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    ${GTM_SNIPPET}
    <title>${escapeHtml(post.title)} — OmaHQ Blog</title>
    <meta name="description" content="${escapeHtml(post.description)}" />
    <meta property="og:title" content="${escapeHtml(post.title)}" />
    <meta property="og:description" content="${escapeHtml(post.description)}" />
    <meta property="og:image" content="${ogImage}" />
    <meta property="og:type" content="article" />
    <meta property="og:url" content="${ogUrl}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="theme-color" content="#101214" />
    <link rel="canonical" href="${ogUrl}" />
    ${post.lang === "en" ? `<link rel="alternate" hreflang="en" href="${ogUrl}" />` : post.counterpart ? `<link rel="alternate" hreflang="en" href="${SITE_ORIGIN}/${post.counterpart}" />` : ""}
    ${post.lang === "zh" ? `<link rel="alternate" hreflang="zh-CN" href="${ogUrl}" />` : post.counterpart ? `<link rel="alternate" hreflang="zh-CN" href="${SITE_ORIGIN}/${post.counterpart}" />` : ""}
    <link rel="alternate" type="application/rss+xml" title="${isZh ? "OmaHQ 工程博客" : "OmaHQ Engineering Blog"}" href="${rootPrefix}${isZh ? "blog/zh/rss.xml" : "blog/rss.xml"}" />
    <link rel="icon" href="${rootPrefix}icon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="${rootPrefix}styles.css" />
    <link rel="stylesheet" href="${rootPrefix}docs.css" />
    <link rel="stylesheet" href="${rootPrefix}blog.css" />
    <link rel="stylesheet" href="${rootPrefix}search.css" />
  </head>
  <body>
    <div class="top-accent" aria-hidden="true"></div>
    ${renderBlogHeader({ rootPrefix, isZh, enHref, zhHref })}

    <div class="container blog-post-shell">
      <main class="blog-post-main">
        <a class="blog-back-link" href="${blogIndexHref}">← ${isZh ? "返回全部文章" : "All posts"}</a>
        <div class="blog-post-meta">
          <div class="blog-meta">
            <time datetime="${escapeHtml(post.date)}">${escapeHtml(post.date)}</time>
            <span class="blog-meta-dot">·</span>
            <span>${readLabel}</span>
          </div>
          ${tagsHtml ? `<div class="blog-tags">${tagsHtml}</div>` : ""}
        </div>

        <article class="docs-prose" data-pagefind-body data-pagefind-meta="section:${isZh ? "博客" : "Blog"}">
          ${htmlBody}
        </article>

        <section class="blog-cta-box" aria-label="${isZh ? "体验 OmaHQ" : "Try OmaHQ"}">
          <div class="blog-cta-copy">
            <h3>${isZh ? "想在自己机器上试一试？" : "Want to try it on your own machine?"}</h3>
            <p>${isZh ? "OmaHQ 与 oma 全部 MIT 开源，单机 Bun + SQLite 两行命令即可启动。" : "Both OmaHQ and oma are MIT open source — run locally on Bun + SQLite in two commands."}</p>
          </div>
          <div class="blog-cta-actions">
            <a class="btn btn-primary" href="${rootPrefix}${isZh ? "docs/zh/quickstart/" : "docs/quickstart/"}">${isZh ? "快速开始" : "Quickstart"}</a>
            <a class="btn btn-secondary" href="https://github.com/Chengchcc/oma-hq" target="_blank" rel="noreferrer">GitHub ↗</a>
          </div>
        </section>

        ${pagerHtml}

        <div class="docs-meta-footer">
          <span>${isZh ? "源文件：" : "Source:"} <code>${escapeHtml(post.source)}</code></span>
          <a href="${editUrl}" target="_blank" rel="noreferrer">${isZh ? "在 GitHub 查看 / 讨论 ↗" : "View on GitHub ↗"}</a>
        </div>
      </main>

      ${tocHtml}
    </div>

    ${renderBlogFooter(rootPrefix, isZh)}

    <script>
      (() => {
        const COPY_LABEL = ${JSON.stringify(isZh ? "复制" : "Copy")};
        const COPIED_LABEL = ${JSON.stringify(isZh ? "已复制 ✓" : "Copied ✓")};
        for (const pre of document.querySelectorAll(".docs-prose pre")) {
          const code = pre.querySelector("code");
          if (!code) continue;
          const wrap = document.createElement("div");
          wrap.className = "prose-code-block";
          const bar = document.createElement("div");
          bar.className = "prose-code-bar";
          const langMatch = (code.className || "").match(/language-([a-z0-9_-]+)/i);
          const label = document.createElement("span");
          label.className = "prose-code-lang";
          label.textContent = langMatch ? langMatch[1] : "text";
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "copy-btn";
          btn.textContent = COPY_LABEL;
          btn.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(code.textContent || "");
              btn.classList.add("copied");
              btn.textContent = COPIED_LABEL;
              setTimeout(() => {
                btn.classList.remove("copied");
                btn.textContent = COPY_LABEL;
              }, 1500);
            } catch {}
          });
          bar.appendChild(label);
          bar.appendChild(btn);
          pre.parentNode?.insertBefore(wrap, pre);
          wrap.appendChild(bar);
          wrap.appendChild(pre);
        }

        const tocLinks = [...document.querySelectorAll("[data-toc-id]")];
        if (tocLinks.length > 0 && "IntersectionObserver" in window) {
          const byId = new Map(tocLinks.map((a) => [a.getAttribute("data-toc-id"), a]));
          const observer = new IntersectionObserver(
            (entries) => {
              for (const entry of entries) {
                if (entry.isIntersecting) {
                  for (const a of tocLinks) a.classList.remove("active");
                  byId.get(entry.target.id)?.classList.add("active");
                }
              }
            },
            { rootMargin: "-76px 0px -70% 0px" },
          );
          for (const id of byId.keys()) {
            const el = id ? document.getElementById(id) : null;
            if (el) observer.observe(el);
          }
        }
      })();
    </script>
    <script src="${rootPrefix}search.js" data-root-prefix="${rootPrefix}" defer></script>
  </body>
</html>
`;
}

function renderBlogRss(posts: readonly BlogPost[], lang: "en" | "zh"): string {
  const isZh = lang === "zh";
  const langPosts = posts.filter((p) => p.lang === lang);
  const channelLink = `${SITE_ORIGIN}/${isZh ? "blog/zh/" : "blog/"}`;
  const channelTitle = isZh ? "OmaHQ 工程博客" : "OmaHQ Engineering Blog";
  const channelDesc = isZh
    ? "关于 Super Agent 注意力管理架构、oma 独立 Coding Agent 运行时与实战案例。"
    : "Engineering notes on Super Agent attention firewalls, oma coding agent runtime, and practical OmaHQ workflows.";
  const items = langPosts
    .map((p) => {
      const link = `${SITE_ORIGIN}/${p.route}`;
      const pubDate = new Date(`${p.date}T00:00:00Z`).toUTCString();
      return `    <item>
      <title>${escapeHtml(p.title)}</title>
      <link>${link}</link>
      <guid isPermaLink="true">${link}</guid>
      <pubDate>${pubDate}</pubDate>
      <description>${escapeHtml(p.description)}</description>
    </item>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeHtml(channelTitle)}</title>
    <link>${channelLink}</link>
    <description>${escapeHtml(channelDesc)}</description>
    <language>${isZh ? "zh-CN" : "en"}</language>
${items}
  </channel>
</rss>
`;
}

function build() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(join(OUT, "screenshots"), { recursive: true });
  cpSync(join(ROOT, "site"), OUT, { recursive: true });
  cpSync(join(ROOT, "docs/screenshots"), join(OUT, "screenshots"), { recursive: true });
  writeFileSync(join(OUT, ".nojekyll"), "");

  const searchByLang: Record<"en" | "zh", SearchEntry[]> = { en: [], zh: [] };

  for (const doc of DOCS) {
    const { html, searchEntry } = compileDoc(doc);
    searchByLang[doc.lang].push(searchEntry);
    const outFile = join(OUT, doc.route, "index.html");
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, html, "utf8");
  }

  for (const lang of ["en", "zh"] as const) {
    writeFileSync(
      join(OUT, "docs", `search-${lang}.json`),
      JSON.stringify(searchByLang[lang]),
      "utf8",
    );
  }

  const blogPosts = discoverBlogPosts();
  if (blogPosts.length > 0) {
    for (const lang of ["en", "zh"] as const) {
      const indexFile = join(OUT, lang === "zh" ? "blog/zh/index.html" : "blog/index.html");
      mkdirSync(dirname(indexFile), { recursive: true });
      writeFileSync(indexFile, renderBlogIndex(blogPosts, lang), "utf8");
    }
    for (const post of blogPosts) {
      const outFile = join(OUT, post.route, "index.html");
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, compileBlogPost(post, blogPosts), "utf8");
    }
    writeFileSync(join(OUT, "blog/rss.xml"), renderBlogRss(blogPosts, "en"), "utf8");
    writeFileSync(join(OUT, "blog/zh/rss.xml"), renderBlogRss(blogPosts, "zh"), "utf8");
  }

  const localPagefind = join(ROOT, "node_modules/.bin/pagefind");
  const pfCmd = existsSync(localPagefind)
    ? [localPagefind, "--site", OUT]
    : ["bunx", "pagefind@1.6.0", "--site", OUT];
  const pfProc = Bun.spawnSync(pfCmd, {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (pfProc.exitCode !== 0) {
    throw new Error(`pagefind indexing failed (exit ${pfProc.exitCode})`);
  }

  console.log(
    `Built static site into _site/ (${DOCS.length} Markdown docs + ${blogPosts.length} blog posts + Pagefind full-site search index)`,
  );
}

build();
