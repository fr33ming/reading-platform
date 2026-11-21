// ==UserScript==
// @name         小红书读书笔记提取脚本（阅读评论项目·自研）
// @namespace    https://github.com/reading-history-project
// @version      1.0.0
// @description  在研究者本人已登录的小红书页面注入提取面板：读取当前搜索结果/笔记页中公开可见的笔记与评论，导出 CSV。仅提取本人浏览器正常可见内容，不突破任何访问限制。
// @match        https://www.xiaohongshu.com/search_result*
// @match        https://www.xiaohongshu.com/explore/*
// @match        https://www.xiaohongshu.com/discovery/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  "use strict";

  // 小红书前端改版频繁，这里对每类信息给多个候选选择器，逐个尝试；
  // 全部失败时面板会提示"选择器需更新"，此时按 F12 查看新结构并更新候选列表。
  const SEL = {
    noteCard: ["section.note-item", "div.note-item", "a[href*='/explore/']", "a[href*='/search_result/']"],
    noteTitle: [".title", ".note-text", "a span"],
    noteAuthor: [".author .name", ".name", ".author"],
    noteLike: [".like-wrapper .count", ".like .count", ".count"],
    commentItem: [".comment-item", ".comment-item-container", "[class*='comment-item']"],
    commentAuthor: [".author .name", ".name", "[class*='author']"],
    commentText: [".content", ".note-text", "[class*='content']"],
    commentTime: [".date", ".time", "[class*='date']"],
  };

  const q1 = (root, names) => { for (const n of names) { const el = root.querySelector(n); if (el) return el; } return null; };
  const qa = (root, names) => { for (const n of names) { const els = root.querySelectorAll(n); if (els.length) return [...els]; } return []; };
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function download(name, text) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + text], { type: "text/csv" }));
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function collectNotes() {
    const cards = qa(document, SEL.noteCard);
    const seen = new Set(); const out = [];
    cards.forEach(c => {
      const linkEl = c.tagName === "A" ? c : q1(c, ["a"]);
      const href = linkEl?.href?.split("?")[0] || "";
      if (!href || seen.has(href)) return;
      seen.add(href);
      const title = (q1(c, SEL.noteTitle)?.textContent || "").trim();
      const author = (q1(c, SEL.noteAuthor)?.textContent || "").trim();
      const like = (q1(c, SEL.noteLike)?.textContent || "").trim();
      if (title || author) out.push({ type: "笔记", title: title.slice(0, 80), author, like, url: href });
    });
    return out;
  }

  function collectComments() {
    // 提取当前打开的笔记详情页中可见的评论（需已展开评论区）
    const items = qa(document, SEL.commentItem);
    return items.map(c => ({
      type: "评论",
      author: (q1(c, SEL.commentAuthor)?.textContent || "").trim(),
      title: (q1(c, SEL.commentText)?.textContent || "").trim().slice(0, 100),
      like: (q1(c, [".like .count", ".like-wrapper .count"])?.textContent || "").trim(),
      url: location.href.split("?")[0],
    })).filter(x => x.title || x.author);
  }

  function panel() {
    const old = document.getElementById("rc-extract-panel");
    if (old) old.remove();
    const el = document.createElement("div");
    el.id = "rc-extract-panel";
    el.style.cssText = "position:fixed;right:14px;top:84px;width:420px;max-height:74vh;overflow:auto;" +
      "background:#fff;border:1.5px solid #e0245e;border-radius:12px;z-index:99999;" +
      "box-shadow:0 8px 30px rgba(0,0,0,.25);font-family:'Microsoft YaHei',sans-serif";
    document.body.appendChild(el);
    return el;
  }

  function render(rows, note) {
    const el = panel();
    const list = rows.map(r =>
      `<div style="padding:7px 0;border-bottom:1px solid #f1f5f9;font-size:12px;line-height:1.6">
        <b style="color:#e0245e">${esc(r.author || "—")}</b>
        <span style="color:#94a3b8">［${r.type}］</span><br>${esc(r.title)}</div>`).join("");
    el.innerHTML = `
      <div style="background:linear-gradient(90deg,#e0245e,#ff5c8a);color:#fff;padding:10px 16px;font-size:15px;font-weight:700">
        自研提取脚本 · 小红书 <span style="float:right;font-weight:400;font-size:12px">DOM 可见内容提取</span></div>
      <div style="padding:10px 16px;font-size:12px;color:#475569;line-height:1.7">
        当前页面：<b>${esc(location.href.slice(0, 60))}</b><br>
        提取可见内容 <b style="color:#e0245e;font-size:15px">${rows.length}</b> 条
        ${note ? `<br><span style="color:#dc2626">${esc(note)}</span>` : ""}</div>
      <div style="padding:0 16px 6px">${list || '<div style="padding:8px 0;color:#94a3b8;font-size:12px">未提取到可见条目</div>'}</div>
      <div style="margin:0 16px 10px;display:flex;gap:8px">
        <button id="rc-export" style="flex:1;padding:8px;background:#e0245e;color:#fff;border:0;border-radius:8px;cursor:pointer;font-size:13px">导出 CSV</button>
        <button id="rc-rescan" style="flex:1;padding:8px;background:#fff;color:#e0245e;border:1px solid #e0245e;border-radius:8px;cursor:pointer;font-size:13px">重新扫描</button>
      </div>
      <div style="padding:8px 16px;font-size:11px;color:#64748b;background:#f8fafc">
        仅提取研究者本人登录后浏览器可见内容；低频、逐页人工控制；数据仅用于学术研究。</div>`;
    el.querySelector("#rc-export").onclick = () => {
      const csv = "类型,昵称,文本,点赞,链接\n" +
        rows.map(r => [esc(r.type), esc(r.author), esc(r.title), esc(r.like || ""), esc(r.url || "")].join(",")).join("\n");
      download(`xiaohongshu_${Date.now()}.csv`, csv);
    };
    el.querySelector("#rc-rescan").onclick = () => run();
  }

  function run() {
    let rows = collectNotes();
    let note = "";
    if (!rows.length) rows = collectComments();
    if (!rows.length) note = "未匹配到笔记/评论节点：小红书改版后选择器可能失效，请按说明更新 SEL 候选列表。";
    render(rows, note);
  }

  // 面板开关：点击右下角悬浮球切换，避免干扰正常浏览
  const ball = document.createElement("div");
  ball.textContent = "提取";
  ball.style.cssText = "position:fixed;right:14px;bottom:70px;width:52px;height:52px;border-radius:50%;" +
    "background:#e0245e;color:#fff;display:flex;align-items:center;justify-content:center;font-size:14px;" +
    "cursor:pointer;z-index:99999;box-shadow:0 4px 14px rgba(224,36,94,.45);font-family:'Microsoft YaHei'";
  ball.onclick = run;
  document.body.appendChild(ball);
})();
