/* [CxPetClient] v1 — 运行在渲染层：读本地素材，播白龙动画，可拖拽/点击互动 */
(function () {
  if (window.__cxPetClient) return;
  window.__cxPetClient = 1;

  var API = "http://127.0.0.1:8791";
  var LS_POS = "cxPetPos";
  var LS_SIZE = "cxPetSize";
  var LS_MIN = "cxPetMin";

  var state = {
    mf: null,
    idx: 0,
    size: Number(localStorage.getItem(LS_SIZE) || 0) || 0,
    min: localStorage.getItem(LS_MIN) === "1",
    urls: {},
    dragging: false,
    moved: false
  };
  var root, img, bubble, menu, timer;
  // file:// 打开 = 独立置顶窗口（由主进程创建），位置交给窗口
  var STANDALONE = location.protocol === "file:";
  // Codex 自己的宠物/Mini 浮层窗口（avatar-overlay / spotlight）用的是同一份渲染代码，
  // 不拦掉的话会在那个窗口里再画一只龙娘，和主窗口那只叠在一起
  var OVERLAY_WINDOW = !STANDALONE && /avatar-overlay|spotlight/i.test(location.search || "");

  /* ── 浮层窗口：只做「关掉官方宠物」，不渲染龙娘 ── */
  function suppressNativePet() {
    var CSS = '[class*="codex-avatar"]{display:none !important}';
    var style = document.createElement("style");
    style.id = "cx-pet-suppress";
    style.textContent = CSS;
    function apply(on) {
      var has = document.getElementById("cx-pet-suppress");
      if (on && !has) (document.head || document.documentElement).appendChild(style);
      else if (!on && has) has.remove();
    }
    apply(true);
    // 设置里把龙娘关掉时，把官方宠物还回去（开关状态以 /pet/state 为准）
    setInterval(function () {
      fetch(API + "/pet/state", { cache: "no-store" })
        .then(function (r) { return r.json(); })
        .then(function (j) { apply(!(j && j.state && j.state.enabled === false)); })
        .catch(function () {});
    }, 3000);
  }

  if (OVERLAY_WINDOW) {
    if (document.body) suppressNativePet();
    else document.addEventListener("DOMContentLoaded", suppressNativePet);
    return;
  }


  function el(tag, cls, txt) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt != null) n.textContent = txt;
    return n;
  }

  function ensureCss() {
    if (document.getElementById("cx-pet-css")) return;
    var st = document.createElement("style");
    st.id = "cx-pet-css";
    st.textContent = [
      "#cx-pet{position:fixed;z-index:47;width:var(--s,120px);height:var(--s,120px);user-select:none;",
      "touch-action:none;filter:drop-shadow(0 6px 14px rgba(0,0,0,.18));transition:none}",
      "#cx-pet[data-min='1']{width:28px;height:28px;border-radius:50%;background:rgba(26,28,31,.72);",
      "display:flex;align-items:center;justify-content:center;cursor:pointer;filter:none}",
      "#cx-pet[data-min='1'] img{display:none}",
      "#cx-pet[data-min='1']::after{content:'🐉';font-size:15px;line-height:1}",
      "#cx-pet img{width:100%;height:100%;object-fit:contain;pointer-events:none;",
      "animation:cxPetFloat 3.4s ease-in-out infinite;image-rendering:auto}",
      "@keyframes cxPetFloat{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}",
      "@media (prefers-reduced-motion: reduce){#cx-pet img{animation:none}}",
      "#cx-pet-bubble{position:absolute;right:calc(100% + 10px);bottom:45%;width:max-content;max-width:200px;padding:7px 11px;",
      "border-radius:12px;background:rgba(26,28,31,.92);color:#fff;font-size:12.5px;line-height:1.55;",
      "opacity:0;transform:translateY(4px);transition:opacity .16s,transform .16s;pointer-events:none;",
      "white-space:normal;word-break:break-word;text-align:left}",
      "#cx-pet-bubble[data-on='1']{opacity:1;transform:translateY(0)}",
      "#cx-pet-menu{position:fixed;z-index:48;min-width:132px;padding:5px;border-radius:10px;",
      "background:#fff;color:#1a1c1f;border:1px solid rgba(26,28,31,.1);box-shadow:0 10px 28px rgba(0,0,0,.16);",
      "font-size:12.5px;display:none}",
      "#cx-pet-menu[data-on='1']{display:block}",
      "#cx-pet-menu button{display:block;width:100%;text-align:left;border:0;background:transparent;color:inherit;",
      "font:inherit;padding:6px 9px;border-radius:6px;cursor:pointer}",
      "#cx-pet-menu button:hover{background:rgba(26,28,31,.06)}",
      "#cx-pet-menu .cx-pet-sep{height:1px;margin:4px 6px;background:rgba(26,28,31,.08)}"
    ].join("");
    (document.head || document.documentElement).appendChild(st);
  }

  function assetUrl(file) {
    if (state.urls[file]) return Promise.resolve(state.urls[file]);
    return fetch(API + "/pet/asset?f=" + encodeURIComponent(file), { cache: "no-store" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.blob(); })
      .then(function (b) {
        var u = URL.createObjectURL(b);
        state.urls[file] = u;
        return u;
      });
  }

  function anims() { return (state.mf && state.mf.animations) || []; }
  function findAnim(id) {
    for (var i = 0; i < anims().length; i++) if (anims()[i].id === id) return anims()[i];
    return null;
  }
  function idleAnim() {
    return findAnim((state.mf && state.mf.idle) || "idle") ||
      anims().filter(function (a) { return a.loop; })[0] || anims()[0] || null;
  }

  function play(a, stay) {
    if (!a) return;
    state.cur = a;
    assetUrl(a.file)
      .then(function (u) { if (u !== img.src) img.src = u; })
      .catch(function () {});
    clearTimeout(state.ret);
    // 非循环动作播完自动回待机（时长取 manifest.durationMs）
    if (!a.loop && !stay) {
      state.ret = setTimeout(function () {
        play(state.running ? (findAnim("work") || idleAnim()) : idleAnim());
      }, a.durationMs || 4500);
    }
  }

  function reaction() {
    var pool = anims().filter(function (a) {
      return !a.loop && a.id !== "drag" && a.id !== "landing";
    });
    if (!pool.length) { play(idleAnim()); return; }
    var a = pool[Math.floor(Math.random() * pool.length)];
    play(a);
    var text = a.line || "";
    if (!text) {
      var ls = (state.mf && state.mf.lines) || [];
      text = ls.length ? ls[Math.floor(Math.random() * ls.length)] : "";
    }
    say(text);
  }

  var BASE_W = 200, BASE_H = 240;
  /** 按「气泡 / 菜单 / 最小化」的实际内容算需要的窗口尺寸（取最大值） */
  function layoutSize() {
    var pet = state.min ? 28 : state.size;
    var w = BASE_W, h = BASE_H;
    if (state.min) { w = Math.max(w, 72); h = Math.max(h, 72); }
    if (menu && menu.getAttribute("data-on") === "1") {
      var mw = menu.offsetWidth || 150, mh = menu.offsetHeight || 220;
      w = Math.max(w, mw + 14);
      h = Math.max(h, mh + pet + 24);
    }
    if (bubble && bubble.getAttribute("data-on") === "1") {
      var bw = bubble.offsetWidth || 160;
      w = Math.max(w, state.size + bw + 26);
      h = Math.max(h, pet + 24);
    }
    return { w: Math.round(w), h: Math.round(h) };
  }
  function applyWindowSize() {
    if (!STANDALONE) return;
    var s = layoutSize();
    requestSize(s.w, s.h);
  }
  function requestSize(w, h) {
    if (!STANDALONE) return;
    fetch(API + "/pet/window/size", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ w: Math.round(w), h: Math.round(h) })
    }).catch(function () {});
  }

  function say(text) {
    if (!text) return;
    bubble.textContent = text;
    bubble.setAttribute("data-on", "1");
    if (STANDALONE) applyWindowSize();      // 按气泡实际宽度撑开
    clearTimeout(timer);
    timer = setTimeout(function () {
      bubble.setAttribute("data-on", "0");
      applyWindowSize();                    // 气泡消失后缩回（菜单还开着就按菜单算）
    }, 4200);
  }

  function applySize() {
    if (!state.size) state.size = (state.mf && state.mf.size) || 120;
    root.style.setProperty("--s", state.size + "px");
  }

  function savePos() {
    try {
      localStorage.setItem(LS_POS, JSON.stringify({ x: root.offsetLeft, y: root.offsetTop }));
    } catch (e) {}
  }

  function place() {
    if (STANDALONE) return;          // 独立窗口由 BrowserWindow 定位
    var p = null;
    try { p = JSON.parse(localStorage.getItem(LS_POS) || "null"); } catch (e) {}
    var w = window.innerWidth, h = window.innerHeight;
    var s = state.min ? 28 : state.size;
    var x = p && typeof p.x === "number" ? p.x : w - s - 28;
    var y = p && typeof p.y === "number" ? p.y : h - s - 150;   // 默认放在输入框上方，别压住发送键
    root.style.left = Math.max(4, Math.min(x, w - s - 4)) + "px";
    root.style.top = Math.max(4, Math.min(y, h - s - 4)) + "px";
  }

  function setMin(on) {
    state.min = !!on;
    localStorage.setItem(LS_MIN, state.min ? "1" : "0");
    if (root) root.setAttribute("data-min", state.min ? "1" : "0");
    applySize();
    place();
    // 状态存到主进程：两个窗口 + 设置页开关看到的是同一份
    postJson("/pet/state", { minimized: state.min });
    if (STANDALONE) applyWindowSize();
  }

  /* ── 任务状态联动 ── */
  function isRunning() {
    var sel = 'button[aria-label="停止"],button[aria-label="Stop"],[data-testid*="stop-button"],[data-testid*="stopButton"]';
    if (document.querySelector(sel)) return true;
    var btns = document.querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) {
      var t = (btns[i].getAttribute("aria-label") || btns[i].getAttribute("title") || "").trim();
      if (t === "停止" || t === "Stop") return true;
    }
    return false;
  }

  function hasError() {
    var a = document.querySelector('[role="alert"]');
    var t = (a && a.textContent) || "";
    return /出错|失败|error|failed/i.test(t);
  }

  function isWaitingApproval() {
    var btns = document.querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) {
      var t = (btns[i].textContent || "").trim();
      if (/^(允许|批准|同意|Allow|Approve|Allow once)$/.test(t)) return true;
    }
    return false;
  }

  function workPool() {
    return anims().filter(function (a) { return a.id.indexOf("work") === 0; });
  }

  function summarizeQuota(rl) {
    var p = rl && rl.primary;
    if (!p) return "";
    var left = Math.max(0, 100 - (p.usedPercent || 0));
    var mins = p.windowDurationMins || 0;
    var label = mins >= 10080 ? "周额度" : mins >= 240 ? Math.round(mins / 60) + " 小时额度" : "额度";
    var reset = p.resetsAt ? Math.max(0, p.resetsAt * 1000 - Date.now()) : 0;
    var dd = Math.floor(reset / 86400000), hh = Math.floor((reset % 86400000) / 3600000), mm = Math.floor((reset % 3600000) / 60000);
    var when = dd >= 2 ? dd + "天" + hh + "小时" : (hh ? hh + "小时" + mm + "分" : mm + "分");
    var out = label + "剩 " + left + "%";
    if (reset) out += " · " + when + "后重置";
    if (rl.planType) out += " · " + rl.planType;
    return out;
  }

  // 主窗口（有 RPC）定期把额度上报给本地接口，独立窗口读缓存
  function pollQuota() {
    var rpc = globalThis.__cxRpc;
    if (!rpc || typeof rpc.sendRequest !== "function") return;
    Promise.resolve(rpc.sendRequest("account/rateLimits/read", {}, { timeoutMs: 12000 }))
      .then(function (r) {
        var rl = (r && r.rateLimits) || {};
        fetch(API + "/pet/quota", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rl)
        }).catch(function () {});
      })
      .catch(function () {});
  }
  setInterval(pollQuota, 60000);

  function fetchQuota() {
    var rpc = globalThis.__cxRpc;
    play(findAnim("quota") || idleAnim());
    if (!rpc || typeof rpc.sendRequest !== "function") {
      // 独立窗口：读主窗口上报的缓存
      fetch(API + "/pet/quota")
        .then(function (r) { return r.json(); })
        .then(function (j) {
          var text = summarizeQuota(j && j.quota);
          say(text || "额度要等主窗口连上账号才能看哦。");
        })
        .catch(function () { say("额度暂时读不到。"); });
      return;
    }
    Promise.resolve(rpc.sendRequest("account/rateLimits/read", {}, { timeoutMs: 12000 }))
      .then(function (r) {
        var rl = (r && r.rateLimits) || {};
        var text = summarizeQuota(rl);
        say(text || "暂时读不到额度。");
        fetch(API + "/pet/quota", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rl)
        }).catch(function () {});
      })
      .catch(function () { say("额度暂时读不到。"); });
  }

  function tickState() {
    if (!state.mf) return;
    var r = isRunning();
    var wait = r && isWaitingApproval();

    if (r && !state.running) {
      state.running = true;
      state.workIdx = 0;
      state.workAt = Date.now();
      play(findAnim(wait ? "sleepy" : "work") || idleAnim(), true);   // 常驻，不自动回待机
      if (wait) say("主人，需要你点一下确认～");
      return;
    }

    if (r) {
      if (wait && state.mode !== "wait") {
        state.mode = "wait";
        play(findAnim("sleepy") || idleAnim(), true);
        say("主人，需要你点一下确认～");
        return;
      }
      if (!wait && state.mode === "wait") {
        state.mode = "work";
        play(findAnim("work") || idleAnim(), true);
        return;
      }
      if (!wait) {
        state.mode = "work";
        // 工作中轮换几段动作，避免长时间同一段
        var pool = workPool();
        if (pool.length > 1 && Date.now() - state.workAt > 9000) {
          state.workAt = Date.now();
          state.workIdx = (state.workIdx + 1) % pool.length;
          play(pool[state.workIdx], true);
        }
      }
      return;
    }
    if (!r && state.running) {
      state.running = false;
      var bad = hasError();
      play(findAnim(bad ? "angry" : "celebrate") || idleAnim());
      say(bad ? "呜……这次没跑通，我再试一次。" : "完成啦！给主人和我各贴一颗小星星！");
    }
  }

  /* ── 菜单 ── */
  function buildMenu() {
    menu = el("div", "");
    menu.id = "cx-pet-menu";
    function item(label, fn) {
      var b = el("button", "", label);
      b.type = "button";
      b.addEventListener("click", function (e) { e.stopPropagation(); hideMenu(); fn(); });
      menu.appendChild(b);
    }
    item("小一点", function () { state.size = Math.max(72, state.size - 24); localStorage.setItem(LS_SIZE, state.size); applySize(); place(); });
    item("大一点", function () { state.size = Math.min(260, state.size + 24); localStorage.setItem(LS_SIZE, state.size); applySize(); place(); });
    item("换个动作", function () { reaction(); });
    item("查额度", function () { fetchQuota(); });
    item("重置位置", function () { localStorage.removeItem(LS_POS); place(); });
    var sep = el("div", "cx-pet-sep");
    menu.appendChild(sep);
    item("重载素材", function () { state.urls = {}; boot(true); });
    item(state.min ? "展开" : "收起", function () { setMin(!state.min); });
    item("隐藏宠物", function () {
      postJson("/pet/state", { enabled: false });
      state.enabled = false;
      if (root) root.style.display = "none";
      if (STANDALONE) postJson("/pet/window", { on: false });
      say("想我了就到 设置 · Mini 与虚拟宠物 把我打开～");
    });
    item(STANDALONE ? "回到页面内" : "独立窗口置顶", function () {
      fetch(API + "/pet/window", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ on: !STANDALONE })
      }).then(function () {
        if (STANDALONE) window.close();
      }).catch(function () {});
    });
    document.body.appendChild(menu);
  }

  function showMenu(x, y) {
    if (!menu) buildMenu();
    if (STANDALONE) {
      // 独立窗口很小：菜单用 fixed 贴住宠物上沿（right/bottom 都是相对窗口底/右），
      // 再把窗口按「菜单 + 宠物」撑开；主进程保持右下角不动，所以是往左上长
      if (menu.parentElement !== document.body) document.body.appendChild(menu);
      var pr = root.getBoundingClientRect();
      var rightGap = Math.max(4, Math.round(window.innerWidth - pr.right));
      var bottomGap = Math.max(4, Math.round(window.innerHeight - pr.top + 8));
      menu.style.left = "auto";
      menu.style.top = "auto";
      menu.style.right = rightGap + "px";
      menu.style.bottom = bottomGap + "px";
      menu.setAttribute("data-on", "1");
      applyWindowSize();
      return;
    }
    menu.setAttribute("data-on", "1");
    var w = menu.offsetWidth || 140, h = menu.offsetHeight || 160;
    menu.style.left = Math.min(x, window.innerWidth - w - 8) + "px";
    menu.style.top = Math.min(y, window.innerHeight - h - 8) + "px";
  }

  function hideMenu() {
    if (!menu) return;
    menu.setAttribute("data-on", "0");
    // 菜单收起 → 按当前内容（气泡是否还在）重算尺寸
    applyWindowSize();
  }

  /* ── 拖拽 ── */
  function bindDrag() {
    var dx = 0, dy = 0;
    root.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      // 菜单现在可能挂在宠物节点里，点菜单不能当成拖拽
      if (menu && menu.getAttribute("data-on") === "1" && menu.contains(e.target)) return;
      hideMenu();
      state.dragging = true;
      state.moved = false;
      state.dragAnim = false;
      state.travel = 0;
      state.lastScreen = { x: e.screenX || 0, y: e.screenY || 0 };
      dx = e.clientX - root.offsetLeft;
      dy = e.clientY - root.offsetTop;
      try { root.setPointerCapture(e.pointerId); } catch (err) {}
    });
    root.addEventListener("pointermove", function (e) {
      if (!state.dragging) return;
      // 独立窗口：用 screenX/screenY 增量移动窗口（clientX 会随窗口一起动，算不出位移）
      if (STANDALONE) {
        var sdx = (typeof e.movementX === "number") ? e.movementX : ((e.screenX || 0) - state.lastScreen.x);
        var sdy = (typeof e.movementY === "number") ? e.movementY : ((e.screenY || 0) - state.lastScreen.y);
        state.lastScreen = { x: e.screenX || 0, y: e.screenY || 0 };
        state.travel += Math.abs(sdx) + Math.abs(sdy);
        if (state.travel > 3) {
          state.moved = true;
          if (!state.dragAnim) { state.dragAnim = true; play(findAnim("drag"), true); }
          // Chromium 限制 window.moveBy（无效果），改由主进程 setPosition
          state.moveDx = (state.moveDx || 0) + sdx;
          state.moveDy = (state.moveDy || 0) + sdy;
          if (!state.moveTimer) {
            state.moveTimer = setTimeout(function () {
              state.moveTimer = null;
              var b = { dx: Math.round(state.moveDx || 0), dy: Math.round(state.moveDy || 0) };
              state.moveDx = 0; state.moveDy = 0;
              if (b.dx || b.dy) {
                fetch(API + "/pet/window/move", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(b)
                }).catch(function () {});
              }
            }, 50);
          }
        }
        return;
      }
      var nx = e.clientX - dx, ny = e.clientY - dy;
      if (Math.abs(nx - root.offsetLeft) > 2 || Math.abs(ny - root.offsetTop) > 2) {
        state.moved = true;
        if (!state.dragAnim) { state.dragAnim = true; play(findAnim("drag"), true); }
      }
      var s = state.min ? 28 : state.size;
      root.style.left = Math.max(4, Math.min(nx, window.innerWidth - s - 4)) + "px";
      root.style.top = Math.max(4, Math.min(ny, window.innerHeight - s - 4)) + "px";
    });
    root.addEventListener("pointerup", function (e) {
      if (!state.dragging) return;
      state.dragging = false;
      try { root.releasePointerCapture(e.pointerId); } catch (err) {}
      savePos();
      if (state.moved) play(findAnim("landing") || idleAnim());
    });
    root.addEventListener("click", function (e) {
      e.stopPropagation();
      if (state.moved) { state.moved = false; return; }
      if (state.min) { setMin(false); return; }
      reaction();
    });
    root.addEventListener("dblclick", function (e) { e.stopPropagation(); });
    root.addEventListener("contextmenu", function (e) {
      e.preventDefault();
      e.stopPropagation();
      showMenu(e.clientX, e.clientY);
    });
    document.addEventListener("pointerdown", function (e) {
      if (menu && menu.getAttribute("data-on") === "1" && !menu.contains(e.target)) hideMenu();
    }, true);
    window.addEventListener("resize", place);
  }

  /* ── 启动 ── */
  function build() {
    ensureCss();
    root = el("div", "");
    root.id = "cx-pet";
    root.setAttribute("data-min", state.min ? "1" : "0");
    img = el("img", "");
    img.alt = "pet";
    img.draggable = false;
    bubble = el("div", "");
    bubble.id = "cx-pet-bubble";
    bubble.setAttribute("data-on", "0");
    root.appendChild(img);
    root.appendChild(bubble);
    document.body.appendChild(root);
    bindDrag();
  }

  function boot(force) {
    if (!root) build();
    var tries = 0;
    function attempt() {
      tries++;
      fetch(API + "/pet/manifest", { cache: "no-store" })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!j || !j.ok) throw new Error(j && j.error ? j.error : "manifest 不可用");
          state.mf = j;
          applySize();
          place();
          // 先看全局开关：在设置里关掉过就不要再冒出来
          return fetch(API + "/pet/state", { cache: "no-store" })
            .then(function (r) { return r.json(); })
            .catch(function () { return null; })
            .then(function (st) {
              var cfg = (st && st.state) || {};
              state.enabled = cfg.enabled !== false;
              if (typeof cfg.minimized === "boolean") state.min = cfg.minimized;
              root.style.display = state.enabled ? "" : "none";
              setMin(state.min);
              if (state.enabled) play(idleAnim());
              updateCard();
            });
        })
        .catch(function () {
          // 本地接口可能比页面晚就绪，或素材还没放：退避重试，最多 ~30s
          root.style.display = "none";
          if (tries < 15) setTimeout(attempt, Math.min(1000 + tries * 400, 3000));
        });
    }
    attempt();
  }

  /* ── 设置页 ·「我的虚拟宠物」里的开关 ── */
  function postJson(path, body) {
    return fetch(API + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body || {})
    }).then(function (r) { return r.json(); }).catch(function () { return null; });
  }

  /** 找到设置页「我的虚拟宠物」那一段的容器（React 结构会变，所以按标题文字找） */
  function petSettingsAnchor() {
    var leaves = document.querySelectorAll("div,span,h2,h3");
    for (var i = 0; i < leaves.length; i++) {
      var n = leaves[i];
      if (n.children.length) continue;
      var t = (n.textContent || "").trim();
      if (t === "我的虚拟宠物" || t === "My pets" || t === "My Pets") {
        var sec = n;
        while (sec && sec.tagName !== "SECTION") sec = sec.parentElement;
        if (sec && sec.parentElement) return { host: sec.parentElement, before: sec };
      }
    }
    return null;
  }

  function buildCard() {
    var row = el("div", "");
    row.id = "cx-pet-card";
    row.style.cssText = "display:flex;align-items:center;gap:12px;padding:12px 14px;margin:0 0 12px;" +
      "border:1px solid rgba(26,28,31,.078);border-radius:10px;background:#fff;box-sizing:border-box";

    var left = el("div", "");
    left.style.cssText = "flex:1;min-width:0;display:flex;flex-direction:column;gap:2px";
    var t = el("div", "", "白龙娘（本机宠物）");
    t.style.cssText = "font-size:14px;font-weight:500;line-height:1.4;color:#1a1c1f";
    var d = el("div", "", "本机动画素材，不占账号；关掉就彻底隐藏，随时回来这里打开");
    d.style.cssText = "font-size:12px;line-height:1.5;color:rgba(26,28,31,.55)";
    left.appendChild(t); left.appendChild(d);

    var winBtn = el("button", "cx-pet-card-btn", "独立窗口置顶");
    winBtn.type = "button";
    winBtn.style.cssText = "flex:none;height:28px;padding:0 10px;border-radius:7px;border:1px solid rgba(26,28,31,.12);" +
      "background:transparent;color:#1a1c1f;font-size:12px;cursor:pointer;white-space:nowrap";
    winBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      var on = !state.winOn;
      postJson("/pet/window", { on: on }).then(function () {
        if (on) postJson("/pet/state", { enabled: true, standalone: true });
        state.winOn = on;
        setTimeout(syncPetState, 300);
      });
    });

    var sw = el("button", "");
    sw.type = "button";
    sw.id = "cx-pet-card-switch";
    sw.setAttribute("role", "switch");
    sw.setAttribute("aria-label", "显示白龙娘虚拟宠物");
    sw.style.cssText = "flex:none;position:relative;width:38px;height:22px;border-radius:11px;border:0;padding:0;" +
      "cursor:pointer;background:rgba(26,28,31,.18);transition:background .16s";
    var knob = el("span", "");
    knob.style.cssText = "position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;" +
      "box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform .16s";
    sw.appendChild(knob);
    sw.addEventListener("click", function (e) {
      e.stopPropagation();
      var next = !(state.enabled !== false);
      state.enabled = next;
      postJson("/pet/state", { enabled: next });
      if (!next) {
        if (root) root.style.display = "none";
        if (state.winOn) { postJson("/pet/window", { on: false }); state.winOn = false; }
      } else if (!state.winOn && root) {
        root.style.display = "";
        if (!state.mf) boot(true);
        else play(idleAnim());
      }
      updateCard();
    });

    row.appendChild(left); row.appendChild(winBtn); row.appendChild(sw);
    return row;
  }

  function updateCard() {
    var sw = document.getElementById("cx-pet-card-switch");
    if (sw) {
      var on = state.enabled !== false;
      sw.style.background = on ? "#1a1c1f" : "rgba(26,28,31,.18)";
      sw.setAttribute("aria-checked", on ? "true" : "false");
      var knob = sw.firstChild;
      if (knob) knob.style.transform = on ? "translateX(16px)" : "translateX(0)";
    }
    var btn = document.querySelector(".cx-pet-card-btn");
    if (btn) btn.textContent = state.winOn ? "收回页面内" : "独立窗口置顶";
  }

  function mountCard() {
    if (document.getElementById("cx-pet-card")) { updateCard(); return; }
    var a = petSettingsAnchor();
    if (!a) return;
    a.host.insertBefore(buildCard(), a.before);
    updateCard();
  }

  var cardTimer = null;
  function scheduleMount() {
    if (cardTimer) return;
    cardTimer = setTimeout(function () {
      cardTimer = null;
      if (document.getElementById("cx-pet-card")) { updateCard(); return; }
      mountCard();
    }, 350);
  }
  try {
    new MutationObserver(scheduleMount).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { /* noop */ }
  setInterval(function () { if (!document.getElementById("cx-pet-card")) mountCard(); }, 2500);

  // 状态轮询：设置页开关 / 收起状态 / 独立窗口开着时页面内那只隐藏
  function syncPetState() {
    Promise.all([
      fetch(API + "/pet/state", { cache: "no-store" }).then(function (r) { return r.json(); }).catch(function () { return null; }),
      STANDALONE
        ? Promise.resolve({ on: true })
        : fetch(API + "/pet/window", { cache: "no-store" }).then(function (r) { return r.json(); }).catch(function () { return null; })
    ]).then(function (arr) {
      var cfg = (arr[0] && arr[0].state) || {};
      var winOn = !!(arr[1] && arr[1].on);
      state.enabled = cfg.enabled !== false;
      state.winOn = winOn;
      if (!root) return;
      if (!state.enabled) root.style.display = "none";
      else if (!STANDALONE && winOn) root.style.display = "none";
      else if (state.mf) root.style.display = "";
      if (typeof cfg.minimized === "boolean" && cfg.minimized !== state.min && !state.dragging) {
        state.min = cfg.minimized;
        root.setAttribute("data-min", state.min ? "1" : "0");
        applySize();
        place();
        if (STANDALONE) applyWindowSize();
      }
      updateCard();
    }).catch(function () {});
  }
  setInterval(syncPetState, 2500);

  setInterval(tickState, 1200);
  setTimeout(pollQuota, 3000);

  if (document.body) boot();
  else document.addEventListener("DOMContentLoaded", function () { boot(); });
})();
