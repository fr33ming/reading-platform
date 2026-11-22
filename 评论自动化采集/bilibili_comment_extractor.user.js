// ==UserScript==
// @name         B站评论提取脚本（阅读评论项目·自研）
// @namespace    https://github.com/reading-history-project
// @version      2.1.5
// @description  响应监听+视口判定（昵称头像完整露出才算进入视口，不被底部评论输入框/顶栏遮挡）：脚本零主动请求，被动接收页面自己加载的评论响应（按数据形状识别，覆盖主评论/回复/翻页全部接口）。主评论按“进入视口且头像昵称完整露出（不被底部评论输入框、顶栏遮挡）”逐条收录（滑到哪收到哪）；主评论收录时其名下已知折叠回复一并收录；点“共 X 条回复，点击查看 / 回复翻页”新加载的回复即时收录（不等视口）；面板每次新收录后自动滑到新收录行。判定不可用时自动退化为按加载量收录并在面板标注。支持导出 JSON/CSV。
// @match        https://www.bilibili.com/*
// @exclude      https://www.bilibili.com/correspond/*
// @run-at       document-start
// @noframes
// @grant        none
// ==/UserScript==

(function () {
  "use strict";

  const LOG = (...a) => console.log("%c[RC提取脚本]", "color:#1d4ed8;font-weight:700", ...a);

  // —— 捕获状态：页面自己收到的评论响应 ——
  const capturedTop = [];        // 主评论（按捕获顺序 = 页面呈现顺序）
  const subByRoot = new Map();   // 楼中楼：rootRpid -> [子评论]
  const rcountByRoot = new Map();// rootRpid -> 该评论回复总数（接口告知的 rcount / page.count）
  const seenRpid = new Set();
  let totalCount = "—";
  let respCount = 0;             // 评论接口响应数

  // —— 收录状态：主评论严格视口判定，楼中楼数据驱动 ——
  const releasedSet = new Set(); // 已判定"进入视口"的主评论 rpid（楼中楼不入此集合，随捕获即收录）
  let renderMode = "render";     // render=视口判定 | load=按加载量收录（兜底）
  let structMiss = 0;            // 连续"评论已捕获但页面结构找不到"的扫描数（视频页才计）
  let noMatchStall = 0;          // 连续"评论区就在视口里却一条都匹配不上"的扫描数
  const flat = (s) => String(s || "").replace(/\s+/g, "");

  // —— 面板状态 ——
  let panelEl = null, tbodyEl = null, statsEl = null;
  let seenRows = new Set();      // 面板已渲染过的行（rpid），用于识别"新收录行"

  const fmtTime = (ts) => {
    const d = new Date(ts * 1000);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function download(name, text, mime) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + text], { type: mime }));
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // —— 深度取文本（穿透 shadow DOM；跳过 style/script；支持 DocumentFragment）——
  function clean(el) {
    if (!el) return "";
    let t = "";
    const walk = (n) => {
      if (!n) return;
      if (n.nodeType === 3) { t += n.textContent; return; }
      if (n.nodeType !== 1 && n.nodeType !== 11) return;
      if (n.tagName === "STYLE" || n.tagName === "SCRIPT") return;
      if (n.shadowRoot) walk(n.shadowRoot);
      n.childNodes.forEach(walk);
    };
    walk(el);
    return t.replace(/\s+/g, "");
  }

  // —— 全响应监听：不筛 URL，按数据形状识别评论接口 ——
  function observeResponse(j, url) {
    try {
      if (!j || typeof j !== "object" || j.code !== 0 || !j.data) return;
      const d = j.data;
      if (!Array.isArray(d.replies) && !Array.isArray(d.top_replies)) return; // 非评论响应
      capture(j, url);
    } catch (e) { }
  }

  const _fetch = window.fetch;
  window.fetch = function (...args) {
    const p = _fetch.apply(this, args);
    try {
      const u = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
      p.then(r => {
        try { r.clone().json().then(j => observeResponse(j, u)).catch(() => { }); }
        catch (e) { }
      }).catch(() => { });
    } catch (e) { }
    return p;
  };
  const _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u, ...rest) {
    try { this.__rcUrl = String(u || ""); } catch (e) { }
    return _open.call(this, m, u, ...rest);
  };
  const _send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...a) {
    try {
      this.addEventListener("load", () => {
        try {
          const ct = this.getResponseHeader("content-type") || "";
          if (ct.includes("json")) observeResponse(JSON.parse(this.responseText), this.__rcUrl);
        } catch (e) { }
      });
    } catch (e) { }
    return _send.apply(this, a);
  };
  LOG("全响应监听已装好 v2.1.2（零主动请求 + 主评论视口判定（头像昵称完整露出）+ 回复数据驱动）");

  function capture(j, url) {
    try {
      respCount += 1;
      const rootFromUrl = (String(url).match(/[?&]root=(\d+)/) || [])[1] || null;
      const rootFromData = j?.data?.root?.rpid ?? null;
      // 分组键必须统一为数字：URL 参数是字符串，rpid 是数字，Map 里两者不相等会导致
      // 展开/翻页加载的回复进"另一套池子"，面板和导出永远取不到（历史漏采的真正根源）
      const parent = rootFromUrl ? Number(rootFromUrl) : (rootFromData || null);
      // 总评论数只取主评论响应（楼中楼响应的 page.count 是该楼中楼的回复总数，不能覆盖）
      if (!parent) totalCount = j?.data?.cursor?.all_count ?? j?.data?.page?.count ?? totalCount;
      const add = (r, parentRpid) => {
        if (!r || seenRpid.has(r.rpid)) return;
        seenRpid.add(r.rpid);
        const item = {
          rpid: r.rpid,
          author: r.member?.uname || "",
          content: (r.content?.message || "").replace(/\s+/g, " "),
          like: r.like || 0,
          time: fmtTime(r.ctime),
          location: (r.reply_control?.location || "").replace("IP属地：", ""),
          parent: parentRpid || null,
        };
        if (item.parent) {
          if (!subByRoot.has(item.parent)) subByRoot.set(item.parent, []);
          subByRoot.get(item.parent).push(item);
        } else {
          capturedTop.push(item);
        }
      };
      const d = j.data || {};
      const noteRcount = (rootRpid, n) => {
        if (!rootRpid || !n) return;
        rcountByRoot.set(rootRpid, Math.max(rcountByRoot.get(rootRpid) || 0, n));
      };
      (d.top_replies || []).forEach(r => {
        add(r, null);
        noteRcount(r.rpid, r.rcount || (r.replies || []).length);
        (r.replies || []).forEach(s => add(s, r.rpid));
      });
      (d.replies || []).forEach(r => {
        add(r, parent);
        // 主评论响应：登记该评论的回复总数，并把它名下的预览（折叠）回复一并入池
        if (!parent) noteRcount(r.rpid, r.rcount || (r.replies || []).length);
        (r.replies || []).forEach(s => add(s, r.rpid));
      });
      // 楼中楼翻页响应：page.count 为该楼中楼总数
      if (parent && d.page?.count) noteRcount(parent, d.page.count);
      scanViewport();
      update();
      const subTotal = [...subByRoot.values()].reduce((a, b) => a + b.length, 0);
      LOG("捕获评论响应 #" + respCount + (parent ? "（回复）" : "（主评论）"),
        "主评论", capturedTop.length, "条，回复", subTotal, "条，已收录",
        renderMode === "render" ? releasedSet.size + subTotal : capturedTop.length + subTotal, "条");
    } catch (e) {
      LOG("响应解析失败", e);
    }
  }

  // —— 主评论视口判定：线程元素的文字指纹 + 元素矩形，进入视口（或已被滚过）即收录 ——
  //    配套"顺序追赶"：判定到第 i 条时，前面所有未收录的一并补录（它们必然已被滚过视口，
  //    包括图片/表情类无法文字匹配的评论）。
  function probesOf(c) {
    if (c.__probes) return c.__probes;
    const f = flat(c.content);
    const list = [];
    for (const L of [12, 8, 4]) {          // 多长度兜底：评论开头含表情图时长探针可能配不上，短探针补位
      const p = f.slice(0, L);
      if (p.length >= 4 && p.replace(/[0-9\s]/g, "").length >= 2) list.push(p);
    }
    c.__probes = list;
    return list;
  }

  // 单条评论与线程元素的匹配：文字探针优先；文字过短/纯图片评论退化为"作者名+精确发布时间"复合指纹
  function commentMatchesThread(c, t) {
    const ps = probesOf(c);
    if (ps.length) return ps.some(p => t.includes(p));
    const a = flat(c.author), tm = flat(c.time);
    return a.length >= 2 && t.includes(a) && t.includes(tm);
  }

  // 只取线程里"主评论本体"的文本（作者+正文+时间）——楼中楼预览渲染在旁边，绝不能参与主评论匹配，
  // 否则短探针会误配到别的评论的子回复文字，导致顺序追赶超前收录
  function mainTextOf(threadEl) {
    try {
      const cr = threadEl.shadowRoot && threadEl.shadowRoot.querySelector("bili-comment-renderer");
      return cr ? clean(cr) : clean(threadEl);
    } catch (e) { return clean(threadEl); }
  }

  let lastScanAt = 0;
  // 递归遍历所有 shadow 层找元素（querySelectorAll 穿不进嵌套 shadowRoot）
  function deepQueryAll(root, test) {
    const out = [];
    const seen = new Set();
    const walk = (r, depth) => {
      if (depth > 5) return;
      for (const e of r.querySelectorAll("*")) {
        if (seen.has(e)) continue;
        seen.add(e);
        if (test(e)) out.push(e);
        if (e.shadowRoot && !seen.has(e.shadowRoot)) walk(e.shadowRoot, depth + 1);
      }
    };
    walk(root, 0);
    return out;
  }
  // 动态测量遮挡边界：顶部固定导航栏的下沿、底部固定评论输入框的上沿。
  // 两者都可能出现也可能不存在（取不到时用 0 / 视口高度兜底）。
  function measureBars() {
    const innerH = window.innerHeight;
    let navBottom = 0;
    try {
      const elT = document.elementFromPoint(window.innerWidth * 0.5, 8);
      for (let e = elT, i = 0; e && i < 8; i++, e = e.parentElement) {
        const cs = getComputedStyle(e);
        const r = e.getBoundingClientRect();
        if ((cs.position === "fixed" || cs.position === "sticky") && r.top <= 2 && r.height <= 120) { navBottom = Math.max(navBottom, r.bottom); break; }
      }
    } catch (e) { }
    let barTop = innerH;
    try {
      const bc = document.querySelector("bili-comments");
      if (bc && bc.shadowRoot) {
        // 底部固定评论输入框是 bili-comment-box，但它在嵌套的 shadow 容器里，
        // querySelectorAll 穿不进去，必须递归遍历所有 shadow 层
        for (const box of deepQueryAll(bc.shadowRoot, e => /COMMENT-BOX$/i.test(e.tagName))) {
          const r = box.getBoundingClientRect();
          if (r.height >= 24 && r.height <= 140 && r.top >= innerH - 160 && r.width >= 200 && r.bottom >= innerH - 80) {
            barTop = Math.min(barTop, r.top);
          }
        }
      }
    } catch (e) { }
    return { navBottom, barTop };
  }

  function scanViewport() {
    try {
      const now = Date.now();
      if (now - lastScanAt < 250) return;
      lastScanAt = now;
      if (renderMode !== "render") return;
      const bc = document.querySelector("bili-comments");
      if (!bc || !bc.shadowRoot) { noteStructureMiss(); return; }
      const threads = bc.shadowRoot.querySelectorAll("bili-comment-thread-renderer");
      if (!threads.length) { noteStructureMiss(); return; }
      observeBc(bc);
      const bars = measureBars();
      const HEAD_CLEAR = 64;   // 头像（距块顶22px、高40px）+昵称行：需要完整露出
      let maxIdx = -1;
      for (const el of threads) {
        const r = el.getBoundingClientRect();
        if (r.height < 80) continue;                      // 过滤初始渲染未稳定的空壳（真实线程最矮约197px）
        // 昵称头像行必须完整露出：下沿不压在底部评论输入框后面，上沿不被顶部导航栏挡住
        if (r.top + HEAD_CLEAR > bars.barTop) continue;
        if (r.top < bars.navBottom) continue;
        const t = mainTextOf(el);
        if (!t) continue;
        for (let i = 0; i < capturedTop.length; i++) {
          if (releasedSet.has(capturedTop[i].rpid)) continue;
          if (commentMatchesThread(capturedTop[i], t) && i > maxIdx) maxIdx = i;
        }
      }
      if (maxIdx >= 0) {
        // 顺序追赶：判定到第 i 条时，第 0..i 条必然都已被滚过视口（含图片/表情类无法文字匹配的）
        let n = 0;
        for (let i = 0; i <= maxIdx; i++) {
          const c = capturedTop[i];
          if (!releasedSet.has(c.rpid)) { releasedSet.add(c.rpid); n += 1; }
        }
        if (n) LOG("视口判定：新收录主评论 " + n + " 条（推进至第 " + (maxIdx + 1) + " 条）");
        structMiss = 0;
        noMatchStall = 0;
      } else {
        // 只有当视口内的线程"既匹配不上已收录、也匹配不上未收录"（= 匹配机制真失效）才计停滞；
        // 视口里全是已收录评论属于正常状态，绝不计入。
        let brokenThread = false;
        for (const el of threads) {
          const r = el.getBoundingClientRect();
          const innerH = window.innerHeight;
          if (r.height < 80 || r.top >= innerH || r.bottom <= 0) continue;
          const t = mainTextOf(el);
          if (!t) continue;
          if (!capturedTop.some(c => commentMatchesThread(c, t))) { brokenThread = true; break; }
        }
        noMatchStall = brokenThread ? noMatchStall + 1 : 0;
      }
      if (structMiss >= 30 || noMatchStall >= 30) {
        renderMode = "load";
        LOG("视口判定不可用（" + (structMiss >= 30 ? "评论结构与预期不符" : "大量评论无法文字匹配") + "），已退化为按加载量收录");
      }
      update();
    } catch (e) {
      LOG("视口扫描失败", e);
    }
  }

  // 兜底之一：评论响应已捕获、但页面上找不到评论结构（结构改版）→ 持续多秒后才退化为按加载量收录
  function noteStructureMiss() {
    if (onVideo() && capturedTop.length && !releasedSet.size) structMiss += 1; else structMiss = 0;
    if (structMiss >= 30) {
      renderMode = "load";
      LOG("视口判定不可用（评论结构与预期不符），已退化为按加载量收录");
      update();
    }
  }

  // 虚拟列表节点增删（快速滚动）→ 触发扫描（定时器合并，避免扫描风暴）
  let observedBc = null, moTimer = null;
  function observeBc(bc) {
    if (observedBc === bc) return;
    observedBc = bc;
    const mo = new MutationObserver(() => {
      try {
        if (moTimer) return;
        moTimer = setTimeout(() => { moTimer = null; lastScanAt = 0; scanViewport(); }, 300);
      } catch (e) { }
    });
    mo.observe(bc.shadowRoot, { childList: true, subtree: true });
  }

  // —— 面板：持久骨架 + 局部更新 + 新收录行自动滚动 ——
  function onVideo() { return /\/video\/BV/.test(location.pathname); }

  function ensurePanel() {
    if (panelEl && document.body.contains(panelEl)) return;
    const old = document.getElementById("rc-extract-panel");
    if (old) old.remove();
    panelEl = document.createElement("div");
    panelEl.id = "rc-extract-panel";
    panelEl.style.cssText = "position:fixed;right:14px;top:84px;width:560px;max-height:74vh;overflow:auto;" +
      "background:#fff;border:1.5px solid #1d4ed8;border-radius:12px;z-index:99999;" +
      "box-shadow:0 8px 30px rgba(15,42,82,.25);font-family:'Microsoft YaHei',sans-serif";
    panelEl.innerHTML = `<style>
        #rc-extract-panel tr.rc-new { animation: rcFlash 2.4s ease-out; }
        @keyframes rcFlash { 0% { background:#fef3c0; } 100% { background:transparent; } }
      </style>
      <div style="background:linear-gradient(90deg,#1d4ed8,#0ea5e9);color:#fff;padding:10px 16px;font-size:15px;font-weight:700;line-height:1.5">
        自研提取脚本 · B站评论
        <div style="font-weight:400;font-size:12px;opacity:.92;margin-top:2px">零主动请求 · 所见即所采</div></div>
      <div id="rc-stats" style="padding:10px 16px;font-size:12px;color:#475569;line-height:1.7"></div>
      <table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead><tr style="background:#eff5fc;color:#0f2a52;text-align:left">
          <th style="padding:7px 8px">昵称</th><th style="padding:7px 8px">评论文本</th>
          <th style="padding:7px 8px">赞</th><th style="padding:7px 8px">时间</th></tr></thead>
        <tbody id="rc-rows"></tbody></table>
      <div style="margin-top:10px;display:flex;gap:8px;padding:0 12px 4px">
        <button id="rc-json" style="flex:1;padding:8px;background:#1d4ed8;color:#fff;border:0;border-radius:8px;cursor:pointer;font-size:13px">导出 JSON（仅已收录）</button>
        <button id="rc-csv" style="flex:1;padding:8px;background:#0ea5e9;color:#fff;border:0;border-radius:8px;cursor:pointer;font-size:13px">导出 CSV（仅已收录）</button>
      </div>
      <div style="margin-top:8px;padding:0 12px 6px;font-size:11px;color:#64748b">
        收录规则：主评论滚动进入视口、且头像昵称完整露出（未被底部评论输入框、顶部导航栏遮挡）时收录；主评论收录时，其下方已知的折叠回复一并收录；
        点“共 X 条回复，点击查看 / 回复翻页”新加载的回复即时收录（不等视口）。判定不可用时自动退化为按加载量收录并在此标注。
        字段映射 → content / like / time / source_platform=bilibili；用户昵称入库前经 SHA-256 匿名化。
        数据仅用于学术研究，不用于商业用途。</div>`;
    document.body.appendChild(panelEl);
    tbodyEl = panelEl.querySelector("#rc-rows");
    statsEl = panelEl.querySelector("#rc-stats");
    panelEl.querySelector("#rc-json").onclick = () => exportData("json");
    panelEl.querySelector("#rc-csv").onclick = () => exportData("csv");
  }

  function releasedCount() {
    if (renderMode === "render") return releasedSet.size;
    return capturedTop.length;
  }

  function update() {
    try {
      if (!onVideo()) {
        if (panelEl) panelEl.style.display = "none";
        return;
      }
      if (panelEl) panelEl.style.display = "";
      ensurePanel();
      const subTotal = [...subByRoot.values()].reduce((a, b) => a + b.length, 0);
      const include = (r) => renderMode === "load" || releasedSet.has(r.rpid);
      const rows = [];
      let shownSub = 0;
      let foldedGap = 0;
      capturedTop.forEach(m => {
        if (!include(m)) return;
        const ind = "padding:6px 8px;border-bottom:1px solid #eef2f7;";
        rows.push({ rpid: m.rpid,
          html: `<tr data-rpid="${m.rpid}"><td style="${ind}white-space:nowrap;color:#1d4ed8;font-weight:600">${esc(m.author)}</td>` +
            `<td style="${ind}color:#1e293b">${esc(m.content.slice(0, 60))}</td>` +
            `<td style="${ind}text-align:center">${m.like}</td>` +
            `<td style="${ind}white-space:nowrap;color:#64748b">${esc(m.time)}</td></tr>` });
        const subs = subByRoot.get(m.rpid) || [];
        subs.forEach(s => {
          shownSub += 1;
          rows.push({ rpid: s.rpid,
            html: `<tr data-rpid="${s.rpid}"><td style="padding:5px 8px 5px 22px;border-bottom:1px solid #f1f5f9;white-space:nowrap;color:#0e7490">└ ${esc(s.author)}</td>` +
              `<td style="padding:5px 8px 5px 0;border-bottom:1px solid #f1f5f9;color:#475569"><span style="color:#94a3b8">［回复］</span>${esc(s.content.slice(0, 50))}</td>` +
              `<td style="padding:5px 8px 5px 0;border-bottom:1px solid #f1f5f9;text-align:center">${s.like}</td>` +
              `<td style="padding:5px 8px 5px 0;border-bottom:1px solid #f1f5f9;white-space:nowrap;color:#94a3b8">${esc(s.time)}</td></tr>` });
        });
        if (subs.length < (rcountByRoot.get(m.rpid) || 0)) foldedGap += (rcountByRoot.get(m.rpid) || 0) - subs.length;
      });
      // 收录范围说明行已按用户要求删除；仅在视口判定失灵、退化为按加载量收录时显示警告
      const modeText = renderMode === "render"
        ? ""
        : "⚠ 视口判定不可用（评论结构与预期不符或无法文字匹配），当前按接口响应加载量收录——口径已如实标注。";
      const gapText = foldedGap > 0
        ? `<br><span style="color:#b45309">另有 ${foldedGap} 条回复未加载——点开对应评论的“共 X 条回复，点击查看”后自动收录。</span>`
        : "";
      statsEl.innerHTML = `评论总数 ${totalCount} 条<br>
        接口累计加载 主评论 <b>${capturedTop.length}</b> 条、回复 <b>${subTotal}</b> 条<br>
        已收录 主评论 <b style="color:#16a34a">${releasedCount()}</b> 条、回复 <b style="color:#16a34a">${shownSub}</b> 条${gapText}${modeText ? `<br><span style="color:#b45309">${esc(modeText)}</span>` : ""}`;
      // —— 渲染行 + 新收录行识别 ——
      let start = Math.max(0, rows.length - 200);
      const firstNewIdx = rows.findIndex(r => !seenRows.has(r.rpid));
      if (firstNewIdx >= 0 && firstNewIdx < start) start = firstNewIdx;
      const shown = rows.slice(start);
      const firstNew = shown.find(r => !seenRows.has(r.rpid));
      tbodyEl.innerHTML = shown.map(r => {
        if (!seenRows.has(r.rpid)) return r.html.replace("<tr ", '<tr class="rc-new" ');
        return r.html;
      }).join("") ||
        '<tr><td style="padding:10px;color:#94a3b8">暂无已收录评论——请向下滚动评论区，评论的头像昵称完整露出后自动收录</td></tr>';
      shown.forEach(r => seenRows.add(r.rpid));
      // —— 面板自动滑到新收录行（只滚面板自身，不动页面；rAF 等布局稳定后定位更准）——
      if (firstNew) {
        const targetRpid = firstNew.rpid;
        requestAnimationFrame(() => {
          try {
            if (!panelEl || !tbodyEl || !document.body.contains(panelEl)) return;
            const rowEl = tbodyEl.querySelector(`tr[data-rpid="${targetRpid}"]`);
            if (!rowEl) return;
            const pr = panelEl.getBoundingClientRect();
            const rr = rowEl.getBoundingClientRect();
            if (rr.top < pr.top + 4 || rr.bottom > pr.bottom - 4) {
              panelEl.scrollTop += rr.top - pr.top - 60;
            }
          } catch (e) { }
        });
      }
    } catch (e) {
      LOG("面板更新失败", e);
    }
  }

  function exportData(kind) {
    const include = (r) => renderMode === "load" || releasedSet.has(r.rpid);
    const rows = [];
    capturedTop.forEach(m => {
      if (!include(m)) return;
      rows.push({ type: "主评论", author: m.author, content: m.content, like: m.like,
        time: m.time, location: m.location, parent_rpid: "", url: location.href.split("?")[0] });
      (subByRoot.get(m.rpid) || []).forEach(s => {
        rows.push({ type: "回复", author: s.author, content: s.content, like: s.like,
          time: s.time, location: s.location, parent_rpid: m.rpid, url: location.href.split("?")[0] });
      });
    });
    const bv = (location.pathname.match(/BV[0-9A-Za-z]+/) || ["comments"])[0];
    if (kind === "json") {
      download(`bilibili_${bv}.json`, JSON.stringify({
        source: "bilibili", url: location.href.split("?")[0],
        mode: renderMode === "render" ? "response-listener+viewport-check" : "response-listener+load-fallback",
        responses: respCount, collected_main: releasedCount(), collected_total: rows.length, total: totalCount,
        fetched_at: new Date().toISOString(), comments: rows,
      }, null, 2), "application/json");
    } else {
      const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;   // 字段加引号，防评论里的逗号/引号串列
      const csv = "类型,昵称,评论文本,点赞,发布时间,IP属地,所属评论,来源\n" +
        rows.map(r => [q(r.type), q(r.author), q(r.content), r.like, q(r.time),
          q(r.location), q(r.parent_rpid), q("bilibili")].join(",")).join("\n");
      download(`bilibili_${bv}.csv`, csv, "text/csv");
    }
  }

  // 切换视频（SPA 路由）→ 清空全部收录状态，避免跨视频串数据
  let currentBv = null;
  function resetForVideoChange() {
    const bv = (location.pathname.match(/BV[0-9A-Za-z]+/) || [])[0] || null;
    if (bv === currentBv) return;
    currentBv = bv;
    capturedTop.length = 0;
    subByRoot.clear();
    rcountByRoot.clear();
    seenRpid.clear();
    releasedSet.clear();
    seenRows.clear();
    respCount = 0;
    totalCount = "—";
    renderMode = "render";
    structMiss = 0;
    noMatchStall = 0;
    lastScanAt = 0;
    observedBc = null;
    LOG("视频切换 → 收录状态已重置：" + (bv || "（非视频页）"));
  }

  function boot() {
    try { resetForVideoChange(); scanViewport(); update(); } catch (e) { LOG("初始化异常", e); }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
  window.addEventListener("scroll", (() => {
    let t = false;
    return () => { if (!t) { t = true; setTimeout(() => { t = false; lastScanAt = 0; scanViewport(); }, 400); } };
  })(), { passive: true });
  const _push = history.pushState;
  history.pushState = function () {
    _push.apply(this, arguments);
    setTimeout(boot, 600);
  };
  window.addEventListener("popstate", () => setTimeout(boot, 600));
  setInterval(boot, 1500);
})();
