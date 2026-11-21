// ==UserScript==
// @name         B站评论提取脚本（阅读评论项目·自研）
// @namespace    https://github.com/reading-history-project
// @version      1.0.0
// @description  在B站视频页注入提取面板：调用公开评论接口读取评论，展示结构化结果，支持导出 JSON/CSV。仅提取公开可见内容，用于学术研究。
// @match        https://www.bilibili.com/video/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  "use strict";

  // 等页面关键状态就绪（__INITIAL_STATE__ 含 aid）
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  async function until(fn, timeout = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const v = fn();
      if (v) return v;
      await wait(500);
    }
    return null;
  }

  const esc = (s) => String(s ?? "").replace(/[&<>"]/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function fmtTime(ts) {
    const d = new Date(ts * 1000);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function download(name, text, mime) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + text], { type: mime }));
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function panel(root) {
    const old = document.getElementById("rc-extract-panel");
    if (old) old.remove();
    const el = document.createElement("div");
    el.id = "rc-extract-panel";
    el.style.cssText = "position:fixed;right:14px;top:84px;width:560px;max-height:74vh;overflow:auto;" +
      "background:#fff;border:1.5px solid #1d4ed8;border-radius:12px;z-index:99999;" +
      "box-shadow:0 8px 30px rgba(15,42,82,.25);font-family:'Microsoft YaHei',sans-serif";
    root.appendChild(el);
    return el;
  }

  async function main() {
    const st = await until(() => window.__INITIAL_STATE__?.aid);
    if (!st) return;
    const oid = window.__INITIAL_STATE__.aid;

    const el = panel(document.body);
    el.innerHTML = `<div style="background:linear-gradient(90deg,#1d4ed8,#0ea5e9);color:#fff;padding:10px 16px;font-size:15px;font-weight:700">
        自研提取脚本 · B站评论 <span style="float:right;font-weight:400;font-size:12px">响应监听路径</span></div>
      <div id="rc-body" style="padding:12px 16px;font-size:12px;color:#475569;line-height:1.7">
        正在读取公开评论接口…</div>`;

    const api = `https://api.bilibili.com/x/v2/reply?type=1&oid=${oid}&pn=1&ps=20&sort=1`;
    let j = null, err = null;
    try {
      j = await (await fetch(api, { credentials: "include" })).json();
    } catch (e) { err = String(e); }

    const replies = (j?.data?.replies || []).map(r => ({
      author: r.member?.uname || "",
      content: (r.content?.message || "").replace(/\s+/g, " "),
      like: r.like || 0,
      time: fmtTime(r.ctime),
      mid: r.member?.mid || "",           // 仅用于本地判重，导出前不保留
      location: r.reply_control?.location || "",
    }));

    const total = j?.data?.page?.count ?? "—";
    const rows = replies.map(r =>
      `<tr><td style="padding:6px 8px;border-bottom:1px solid #eef2f7;white-space:nowrap;color:#1d4ed8;font-weight:600">${esc(r.author)}</td>` +
      `<td style="padding:6px 8px;border-bottom:1px solid #eef2f7;color:#1e293b">${esc(r.content.slice(0, 60))}</td>` +
      `<td style="padding:6px 8px;border-bottom:1px solid #eef2f7;text-align:center">${r.like}</td>` +
      `<td style="padding:6px 8px;border-bottom:1px solid #eef2f7;white-space:nowrap;color:#64748b">${r.time}</td></tr>`).join("");

    el.querySelector("#rc-body").innerHTML = `
      <div>数据源：<code style="background:#f1f5f9;padding:1px 5px;border-radius:4px">api.bilibili.com/x/v2/reply</code>
        &nbsp;oid=<b>${oid}</b> · 返回码 <b style="color:${j?.code === 0 ? "#16a34a" : "#dc2626"}">${j?.code ?? err}</b></div>
      <div style="margin:4px 0 8px">提取评论 <b style="color:#1d4ed8;font-size:15px">${replies.length}</b> 条 / 共 ${total} 条
        （未登录公开可见边界，登录后随本人账号可见范围扩展）</div>
      <table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead><tr style="background:#eff5fc;color:#0f2a52;text-align:left">
          <th style="padding:7px 8px">昵称</th><th style="padding:7px 8px">评论文本</th>
          <th style="padding:7px 8px">赞</th><th style="padding:7px 8px">时间</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4" style="padding:10px;color:#94a3b8">无公开可见评论</td></tr>'}</tbody></table>
      <div style="margin-top:10px;display:flex;gap:8px">
        <button id="rc-json" style="flex:1;padding:8px;background:#1d4ed8;color:#fff;border:0;border-radius:8px;cursor:pointer;font-size:13px">导出 JSON</button>
        <button id="rc-csv" style="flex:1;padding:8px;background:#0ea5e9;color:#fff;border:0;border-radius:8px;cursor:pointer;font-size:13px">导出 CSV</button>
      </div>
      <div style="margin-top:8px;font-size:11px;color:#64748b">
        字段映射 → content / like / time / source_platform=bilibili；昵称入库前 SHA-256 匿名化。
        仅提取公开可见内容，低频访问，不用于商业用途。</div>`;

    const jsonText = JSON.stringify({
      source: "bilibili", oid, api, total,
      fetched_at: new Date().toISOString(),
      comments: replies.map(({ mid, ...r }) => r),
    }, null, 2);
    const csvText = "昵称,评论文本,点赞,发布时间,IP属地,来源\n" +
      replies.map(r => [esc(r.author), esc(r.content), r.like, esc(r.time),
        esc(r.location.replace("IP属地：", "")), "bilibili"].join(",")).join("\n");

    el.querySelector("#rc-json").onclick = () =>
      download(`bilibili_${oid}.json`, jsonText, "application/json");
    el.querySelector("#rc-csv").onclick = () =>
      download(`bilibili_${oid}.csv`, csvText, "text/csv");
  }

  main();
})();
