/* [CxPetClient] v1 — 运行在渲染层：读本地素材，播白龙动画，可拖拽/点击互动 */
(function () {
  if (window.__cxPetClient) return;
  window.__cxPetClient = 1;

  var API = "http://127.0.0.1:8791";
  var LS_POS = "cxPetPos";
  var LS_SIZE = "cxPetSize";
  var LS_MIN = "cxPetMin";
  var LS_ROAM = "cxPetRoam";          // 走动方式：edge | side | window | none
  var LS_EDGE = "cxPetEdgeDock";      // 贴边收纳 1/0
  var LS_SOUND = "cxPetSound";        // 音效 1/0

  var ROAM_MODES = ["edge", "side", "window", "none"];
  var ROAM_LABELS = { edge: "边缘散步", side: "侧边驻留", window: "窗口避让", none: "原地不动" };
  var WORK_LABEL = { work: "收到任务", work2: "处理任务", work3: "整理归档", work4: "翻阅资料", work5: "查看细节" };

  function lsRoam() {
    var v = "";
    try { v = localStorage.getItem(LS_ROAM) || ""; } catch (e) {}
    return ROAM_MODES.indexOf(v) >= 0 ? v : "edge";
  }

  var state = {
    mf: null,
    idx: 0,
    size: Number(localStorage.getItem(LS_SIZE) || 0) || 0,
    min: localStorage.getItem(LS_MIN) === "1",
    urls: {},
    dragging: false,
    moved: false,
    mood: "idle",          // 独立窗口：从 /pet/mood 读到的主窗口状态
    moodKind: "",          // 独立窗口：细分的在工作动作（work / work2..work5）
    moodAt: 0,
    appliedMood: "",
    appliedAt: 0,
    idleBlockUntil: 0,
    doneAt: 0,
    // ── 白龙桌宠能力（走动/贴边/已读/音效）──
    roam: lsRoam(),
    edgeDock: localStorage.getItem(LS_EDGE) !== "0",
    sound: localStorage.getItem(LS_SOUND) !== "0",
    dock: null,            // null | "left" | "right"（贴边收纳）
    dockOpen: false,       // 临时露出（悬停）
    unread: 0,             // 未读完成提醒数
    workKind: "",          // 当前工作动作 id（work / work2..work5）
    ctx: "",               // 每次轮询采样的页面文字（判断工作语义）
    unlocked: false,       // 是否已有过用户手势（解锁音频）
    audio: null,
    winOn: false,
    enabled: true
  };
  var root, body, img, bubble, menu, badge, hint, timer, quotaPanel;
  var roamTimer = 0, hintTimer = 0, hintHideTimer = 0, dockHideTimer = 0;
  // 页面内走动状态（白龙：边缘散步 / 侧边驻留 / 窗口避让）
  var roam = { moving: false, path: null, idx: 0, x: 0, y: 0, last: 0, anim: "", speed: 92, nextAt: 0 };
  // 独立窗口走动状态（通过主进程 /pet/window/glide 移动窗口）
  var sroam = { moving: false, timer: 0, nextAt: 0, seq: 0, anim: "" };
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
      "#cx-pet[data-min='1'] #cx-pet-body{display:none}",
      "#cx-pet[data-min='1']::after{content:'🐉';font-size:15px;line-height:1}",
      // 身体单独一层：贴边收纳的旋转/位移只作用在身体上，气泡/角标不跟着转
      "#cx-pet-body{width:100%;height:100%;transform-origin:50% 50%;transition:transform .24s cubic-bezier(.33,1,.68,1);will-change:transform}",
      "#cx-pet[data-dock='left'] #cx-pet-body{transform:translateX(-40%) rotate(60deg)}",
      "#cx-pet[data-dock='right'] #cx-pet-body{transform:translateX(40%) rotate(-60deg)}",
      "#cx-pet[data-dock='left'][data-dock-open='1'] #cx-pet-body,#cx-pet[data-dock='right'][data-dock-open='1'] #cx-pet-body{transform:none}",
      "#cx-pet[data-dock='left'] #cx-pet-bubble{right:auto;left:calc(100% + 10px)}",
      "#cx-pet img{width:100%;height:100%;object-fit:contain;pointer-events:none;",
      "animation:cxPetFloat 3.4s ease-in-out infinite;image-rendering:auto}",
      "@keyframes cxPetFloat{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}",
      "@media (prefers-reduced-motion: reduce){#cx-pet img{animation:none}#cx-pet-body{transition:none}}",
      "#cx-pet-bubble{position:absolute;right:calc(100% + 10px);bottom:45%;width:max-content;max-width:200px;padding:7px 11px;",
      "border-radius:12px;background:rgba(26,28,31,.92);color:#fff;font-size:12.5px;line-height:1.55;",
      "opacity:0;transform:translateY(4px);transition:opacity .16s,transform .16s;pointer-events:none;",
      "white-space:normal;word-break:break-word;text-align:left}",
      "#cx-pet-bubble[data-on='1']{opacity:1;transform:translateY(0)}",
      // 未读完成提醒角标（多会话累加，点击标记已读）
      "#cx-pet-badge{position:absolute;top:-4px;right:-4px;min-width:18px;height:18px;padding:0 5px;border-radius:9px;",
      "background:#e5484d;color:#fff;font-size:11px;font-weight:600;line-height:18px;text-align:center;",
      "box-shadow:0 1px 4px rgba(0,0,0,.25);cursor:pointer;display:none;z-index:2;box-sizing:border-box}",
      "#cx-pet-badge[data-on='1']{display:block}",
      // 悬停提示
      "#cx-pet-hint{position:absolute;left:50%;bottom:calc(100% + 4px);transform:translateX(-50%);white-space:nowrap;",
      "padding:4px 8px;border-radius:8px;background:rgba(26,28,31,.88);color:#fff;font-size:11px;line-height:1.4;",
      "pointer-events:none;opacity:0;transition:opacity .15s;z-index:3}",
      "#cx-pet-hint[data-on='1']{opacity:1}",
      "#cx-pet-hint[data-flip='1']{bottom:auto;top:calc(100% + 4px)}",
      "#cx-pet-menu{position:fixed;z-index:48;min-width:132px;padding:5px;border-radius:10px;",
      "background:#fff;color:#1a1c1f;border:1px solid rgba(26,28,31,.1);box-shadow:0 10px 28px rgba(0,0,0,.16);",
      "font-size:12.5px;display:none}",
      "#cx-pet-menu[data-on='1']{display:block}",
      "#cx-pet-menu button{display:block;width:100%;text-align:left;border:0;background:transparent;color:inherit;",
      "font:inherit;padding:6px 9px;border-radius:6px;cursor:pointer}",
      "#cx-pet-menu button:hover{background:rgba(26,28,31,.06)}",
      "#cx-pet-menu .cx-pet-sep{height:1px;margin:4px 6px;background:rgba(26,28,31,.08)}",
      // ── 额度美化浮窗（移植自白龙原版 QuotaSummary：额度条 + 倒计时 + 涨跌徽章）──
      "#cx-quota-panel{position:fixed;z-index:49;width:232px;padding:10px 12px 11px;border-radius:14px;",
      "background:rgba(248,245,251,.98);color:#393343;border:1px solid rgba(123,97,157,.16);",
      "box-shadow:0 14px 36px rgba(58,42,78,.18);font:12px/1.4 system-ui,-apple-system,'Microsoft YaHei',sans-serif;",
      "display:none;user-select:none;box-sizing:border-box}",
      "#cx-quota-panel[data-on='1']{display:block}",
      "#cx-quota-head{display:flex;align-items:center;gap:6px;margin-bottom:9px;cursor:move}",
      "#cx-quota-head .cx-q-title{font-size:13px;font-weight:600;color:#393343;flex:1}",
      "#cx-quota-head .cx-q-plan{font-size:10px;color:#8b7aa3;text-transform:uppercase}",
      "#cx-quota-head button{border:0;background:transparent;color:#706879;cursor:pointer;font-size:14px;",
      "width:22px;height:22px;border-radius:6px;line-height:20px;padding:0}",
      "#cx-quota-head button:hover{background:#eae2f2;color:#514360}",
      "#cx-quota-rows{display:flex;flex-direction:column;gap:7px}",
      ".cx-q-row{background:#f2edf7;border-radius:9px;padding:7px 9px 8px}",
      ".cx-q-top{display:flex;align-items:center;gap:5px;margin-bottom:3px}",
      ".cx-q-name{font-size:11px;color:#706879;flex:1}",
      ".cx-q-badge{font-size:10px;font-weight:600;padding:1px 5px;border-radius:4px;line-height:15px;white-space:nowrap}",
      ".cx-q-badge[data-dir='down']{background:#fbe9ee;color:#ac6e85}",
      ".cx-q-badge[data-dir='up']{background:#e5f3eb;color:#4d8a68}",
      ".cx-q-badge[data-dir='wait']{background:#ece5f4;color:#8b7aa3}",
      ".cx-q-line{display:flex;align-items:baseline;justify-content:space-between;gap:6px}",
      ".cx-q-pct{font-size:19px;font-weight:600;line-height:1.2;color:#514360}",
      ".cx-q-reset{font-size:10.5px;color:#706879;white-space:nowrap}",
      ".cx-q-track{height:6px;border-radius:3px;background:#e3d9ec;margin-top:5px;overflow:hidden}",
      ".cx-q-fill{height:100%;border-radius:3px;transition:width .42s cubic-bezier(.33,1,.68,1)}",
      ".cx-q-empty{font-size:11px;color:#706879;padding:5px 2px;line-height:1.6}",
      "#cx-quota-tokens{border-top:1px solid #e3d9ec;margin-top:9px;padding-top:8px}",
      ".cx-qt-head{display:flex;align-items:center;gap:5px;cursor:pointer;font-size:11px;font-weight:600;color:#514360}",
      ".cx-qt-caret{font-size:10px;color:#8b7aa3;transition:transform .16s}",
      "#cx-quota-tokens[data-open='0'] .cx-qt-caret{transform:rotate(-90deg)}",
      "#cx-quota-tokens[data-open='0'] .cx-qt-body{display:none}",
      ".cx-qt-body{margin-top:7px}",
      ".cx-qt-grid{display:grid;grid-template-columns:1fr 1fr;gap:5px}",
      ".cx-qt-cell{background:#f2edf7;border-radius:7px;padding:5px 8px}",
      ".cx-qt-label{font-size:10px;color:#706879}",
      ".cx-qt-value{font-size:14px;font-weight:600;color:#514360;line-height:1.35}",
      ".cx-qt-split{margin-top:5px;font-size:10px;color:#706879;line-height:1.5}",
      ".cx-qt-models{margin-top:6px;display:flex;flex-direction:column;gap:3px}",
      ".cx-qt-model{display:flex;align-items:center;gap:5px;font-size:10.5px;color:#62576e}",
      ".cx-qt-model .cx-qt-mname{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".cx-qt-model .cx-qt-mval{font-weight:600;color:#514360}",
      ".cx-qt-note{margin-top:6px;font-size:9.5px;color:#8b7aa3;line-height:1.45}"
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
      // 「落地」别拖 4.5 秒，拖完松手后尽快回待机
      var dur = a.id === "landing" ? 1200 : (a.durationMs || 4500);
      state.ret = setTimeout(function () {
        play(state.running ? (findAnim("work") || idleAnim()) : idleAnim());
      }, dur);
    }
  }

  function reaction() {
    var pool = anims().filter(function (a) {
      if (a.loop || a.id === "drag" || a.id === "landing" || a.id.indexOf("idle") === 0) return false;
      if (!state.running && a.id.indexOf("work") === 0) return false;
      return true;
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
    if (quotaPanel && quotaPanel.getAttribute("data-on") === "1") {
      var qw = quotaPanel.offsetWidth || 232, qh = quotaPanel.offsetHeight || 170;
      w = Math.max(w, qw + 14);
      h = Math.max(h, qh + pet + 24);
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

  function say(text, sticky) {
    if (!text) return;
    bubble.textContent = text;
    bubble.setAttribute("data-on", "1");
    bubble.setAttribute("data-sticky", sticky ? "1" : "0");
    if (STANDALONE) applyWindowSize();      // 按气泡实际宽度撑开
    clearTimeout(timer);
    timer = setTimeout(function () {
      hideBubble();
    }, sticky ? 20000 : 4200);              // 完成提醒留久一点，点一下也能收起
  }

  function hideBubble() {
    if (!bubble) return;
    bubble.setAttribute("data-on", "0");
    bubble.setAttribute("data-sticky", "0");
    applyWindowSize();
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
    if (state.dock) x = state.dock === "left" ? 0 : w - s;
    root.style.left = Math.max(state.dock ? 0 : 4, Math.min(x, w - s - 4)) + "px";
    root.style.top = Math.max(4, Math.min(y, h - s - 4)) + "px";
    if (roam.moving) { roam.moving = false; roam.path = null; }
  }

  function setMin(on) {
    state.min = !!on;
    localStorage.setItem(LS_MIN, state.min ? "1" : "0");
    if (root) root.setAttribute("data-min", state.min ? "1" : "0");
    if (state.min) dockClear();
    applySize();
    place();
    // 状态存到主进程：两个窗口 + 设置页开关看到的是同一份
    postJson("/pet/state", { minimized: state.min });
    if (STANDALONE) applyWindowSize();
  }

  /* ── 贴边收纳（拖到左右边缘自动侧身贴边；悬停探出，移开 250ms 收回）── */
  function dockClear() {
    if (!state.dock && !state.dockOpen) return;
    var was = state.dock;
    state.dock = null;
    state.dockOpen = false;
    clearTimeout(dockHideTimer);
    if (root) {
      root.removeAttribute("data-dock");
      root.removeAttribute("data-dock-open");
      if (!STANDALONE && was) {
        var s = state.min ? 28 : state.size;
        // 取消贴边后回到屏幕内，别继续停在边外
        var x = parseFloat(root.style.left) || 0;
        root.style.left = Math.max(4, Math.min(x, window.innerWidth - s - 4)) + "px";
      }
    }
  }

  function dockTo(side) {
    if (STANDALONE || !state.edgeDock || state.min) return false;
    clearTimeout(dockHideTimer);
    state.dock = side;
    state.dockOpen = false;
    root.setAttribute("data-dock", side);
    root.removeAttribute("data-dock-open");
    var s = state.size || 120;
    root.style.left = (side === "left" ? 0 : window.innerWidth - s) + "px";
    roamStop(true);
    roam.nextAt = Date.now() + 20000;
    hideHint();
    return true;
  }

  function dockReveal() {
    if (!state.dock) return;
    clearTimeout(dockHideTimer);
    state.dockOpen = true;
    root.setAttribute("data-dock-open", "1");
  }

  function dockScheduleHide() {
    if (!state.dock) return;
    clearTimeout(dockHideTimer);
    dockHideTimer = setTimeout(function () {
      if (!state.dock || state.dragging) return;
      state.dockOpen = false;
      root.removeAttribute("data-dock-open");
    }, 250);
  }

  function edgeCandidate(x, s) {
    var edge = 12;
    if (x <= edge) return "left";
    if (x >= window.innerWidth - s - edge) return "right";
    return null;
  }

  /* ── 走动几何：页面内视口 / 独立窗口用同一套思路 ── */
  function petSize() { return state.min ? 28 : (state.size || 120); }

  function viewportBounds() {
    var s = petSize();
    return {
      L: 8, T: 8,
      R: Math.max(8, window.innerWidth - s - 8),
      B: Math.max(8, window.innerHeight - s - 8),
      s: s, W: window.innerWidth, H: window.innerHeight
    };
  }

  /** 中央「工作区」保护矩形：别走到聊天内容正中间挡字 */
  function coreRect(b) {
    var w = b.R - b.L + b.s, h = b.B - b.T + b.s;
    return {
      l: Math.round(b.L + w * 0.28), r: Math.round(b.L + w * 0.72),
      t: Math.round(b.T + h * 0.18), b: Math.round(b.T + h * 0.66)
    };
  }

  /** 线段与矩形是否相交（Liang-Barsky，含端点） */
  function segCrossesRect(ax, ay, bx, by, rc) {
    var t0 = 0, t1 = 1, dx = bx - ax, dy = by - ay;
    var p = [-dx, dx, -dy, dy];
    var q = [ax - rc.l, rc.r - ax, ay - rc.t, rc.b - ay];
    for (var i = 0; i < 4; i++) {
      if (Math.abs(p[i]) < 1e-9) { if (q[i] < 0) return false; }
      else {
        var u = q[i] / p[i];
        if (p[i] < 0) { if (u > t1) return false; if (u > t0) t0 = u; }
        else { if (u < t0) return false; if (u < t1) t1 = u; }
      }
    }
    return t1 >= t0;
  }

  function pathLen(from, path) {
    var len = 0, x = from.x, y = from.y;
    for (var i = 0; i < path.length; i++) {
      len += Math.hypot(path[i].x - x, path[i].y - y);
      x = path[i].x; y = path[i].y;
    }
    return len;
  }

  function pathAroundCore(from, to, core, b) {
    var inner = { l: core.l + 2, r: core.r - 2, t: core.t + 2, b: core.b - 2 };
    if (inner.l >= inner.r || inner.t >= inner.b) return [to];
    if (!segCrossesRect(from.x, from.y, to.x, to.y, inner)) return [to];
    var pad = 12;
    var corners = [
      { x: core.l - pad, y: core.t - pad }, { x: core.r + pad, y: core.t - pad },
      { x: core.l - pad, y: core.b + pad }, { x: core.r + pad, y: core.b + pad }
    ];
    var best = null, bestLen = Infinity;
    for (var i = 0; i < corners.length; i++) {
      var c = corners[i];
      c.x = Math.max(b.L, Math.min(b.R, c.x));
      c.y = Math.max(b.T, Math.min(b.B, c.y));
      if (segCrossesRect(from.x, from.y, c.x, c.y, inner)) continue;
      if (segCrossesRect(c.x, c.y, to.x, to.y, inner)) continue;
      var len = Math.hypot(c.x - from.x, c.y - from.y) + Math.hypot(to.x - c.x, to.y - c.y);
      if (len < bestLen) { bestLen = len; best = [c, to]; }
    }
    return best;
  }

  /* 视口四边「轨道」参数化：t ∈ [0, 2(w+h)]，顺时针（上→右→下→左） */
  function perimPoint(b, t) {
    var w = b.R - b.L, h = b.B - b.T, P = 2 * (w + h);
    t = ((t % P) + P) % P;
    if (t < w) return { x: b.L + t, y: b.T };
    if (t < w + h) return { x: b.R, y: b.T + (t - w) };
    if (t < 2 * w + h) return { x: b.R - (t - w - h), y: b.B };
    return { x: b.L, y: b.B - (t - 2 * w - h) };
  }

  function perimParam(b, x, y) {
    var w = b.R - b.L, h = b.B - b.T, P = 2 * (w + h);
    var c = [
      { t: x - b.L, d: Math.abs(y - b.T) },
      { t: w + (y - b.T), d: Math.abs(x - b.R) },
      { t: w + h + (b.R - x), d: Math.abs(y - b.B) },
      { t: 2 * w + h + (b.B - y), d: Math.abs(x - b.L) }
    ];
    c.sort(function (p, q) { return p.d - q.d; });
    return ((c[0].t % P) + P) % P;
  }

  function perimPath(b, from, to) {
    var w = b.R - b.L, h = b.B - b.T, P = 2 * (w + h);
    var t0 = perimParam(b, from.x, from.y);
    var t1 = perimParam(b, to.x, to.y);
    var fwd = ((t1 - t0) % P + P) % P, back = P - fwd;
    var corners = [0, w, w + h, 2 * w + h];
    var dists = [];
    var i, d;
    for (i = 0; i < corners.length; i++) {
      d = fwd <= back ? (((corners[i] - t0) % P + P) % P) : (((t0 - corners[i]) % P + P) % P);
      if (d > 1 && d < (fwd <= back ? fwd : back) - 1) dists.push(d);
    }
    dists.sort(function (a, c) { return a - c; });
    var pts = [];
    var proj = perimPoint(b, t0);
    if (Math.abs(from.x - proj.x) > 1 || Math.abs(from.y - proj.y) > 1) pts.push(proj);
    for (i = 0; i < dists.length; i++) pts.push(perimPoint(b, fwd <= back ? t0 + dists[i] : t0 - dists[i]));
    pts.push({ x: to.x, y: to.y });
    return pts;
  }

  function pickRoamPath(mode, from, b) {
    var tries, i;
    if (mode === "edge") {
      var P = 2 * ((b.R - b.L) + (b.B - b.T));
      if (P < 120) return null;
      for (tries = 0; tries < 12; tries++) {
        var t = Math.random() * P;
        var to = perimPoint(b, t);
        var path = perimPath(b, from, to);
        var len = pathLen(from, path);
        if (len < 60 || len > 1700) continue;
        return { path: path, dist: len };
      }
      return null;
    }
    if (mode === "side") {
      var mid = (b.L + b.R) / 2;
      var side = from.x <= mid ? "left" : "right";
      var tx = side === "left" ? b.L : b.R;
      for (tries = 0; tries < 6; tries++) {
        var ty = b.T + Math.random() * Math.max(1, b.B - b.T);
        if (Math.abs(ty - from.y) < 70) continue;
        var path2 = [{ x: tx, y: ty }];
        return { path: path2, dist: pathLen(from, path2) };
      }
      return null;
    }
    if (mode === "window") {
      var core = coreRect(b);
      for (tries = 0; tries < 24; tries++) {
        var gx = b.L + Math.random() * Math.max(1, b.R - b.L);
        var gy = b.T + Math.random() * Math.max(1, b.B - b.T);
        if (gx + b.s > core.l - 6 && gx < core.r + 6 && gy + b.s > core.t - 6 && gy < core.b + 6) continue;
        if (Math.hypot(gx - from.x, gy - from.y) < 70) continue;
        var pth = pathAroundCore(from, { x: gx, y: gy }, core, b);
        if (!pth) continue;
        var len2 = pathLen(from, pth);
        if (len2 < 60 || len2 > 1700) continue;
        return { path: pth, dist: len2 };
      }
      return null;
    }
    return null;
  }

  function roamAllowed() {
    if (STANDALONE) return false;
    if (state.roam === "none") return false;
    if (!state.enabled || state.min || state.dragging || state.dock) return false;
    if (state.running) return false;
    if (menu && menu.getAttribute("data-on") === "1") return false;
    if (bubble && bubble.getAttribute("data-sticky") === "1") return false;
    if (document.hidden) return false;
    try {
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
    } catch (e) { /* noop */ }
    return !!root && root.style.display !== "none";
  }

  function roamStop(quiet) {
    if (!roam.moving) return;
    roam.moving = false;
    roam.path = null;
    roam.nextAt = Date.now() + 4000;
    if (!quiet) play(idleAnim());
  }

  function roamSetAnim(dx) {
    var id = dx < -0.5 ? "walkL" : (dx > 0.5 ? "walkR" : (roam.anim || "walkR"));
    if (roam.anim !== id) {
      roam.anim = id;
      play(findAnim(id) || idleAnim(), true);
    }
  }

  function roamBeginStep() {
    if (!roamAllowed()) return;
    var b = viewportBounds();
    if (b.R - b.L < 40 || b.B - b.T < 40) return;
    var from = { x: parseFloat(root.style.left) || 0, y: parseFloat(root.style.top) || 0 };
    from.x = Math.max(b.L, Math.min(b.R, from.x));
    from.y = Math.max(b.T, Math.min(b.B, from.y));
    var plan = pickRoamPath(state.roam, from, b);
    if (!plan || !plan.path || !plan.path.length) {
      roam.nextAt = Date.now() + 7000 + Math.random() * 8000;
      return;
    }
    roam.moving = true;
    roam.path = plan.path;
    roam.idx = 0;
    roam.x = from.x;
    roam.y = from.y;
    roam.last = 0;
    roam.anim = "";
    roam.speed = 92;
    roamSetAnim(plan.path[0].x - from.x);
    hideHint();
    dockClear();
  }

  function roamFrame(ts) {
    requestAnimationFrame(roamFrame);
    if (STANDALONE) return;
    if (!roam.moving) {
      if (!roamAllowed()) return;
      if (!roam.nextAt) { roam.nextAt = Date.now() + 6000 + Math.random() * 7000; return; }
      if (Date.now() >= roam.nextAt) roamBeginStep();
      return;
    }
    if (!roamAllowed()) { roamStop(); roam.nextAt = Date.now() + 5000; return; }
    if (!roam.last) { roam.last = ts; return; }
    var dt = Math.min(0.08, (ts - roam.last) / 1000);
    roam.last = ts;
    var remain = roam.speed * dt;
    while (remain > 0 && roam.moving) {
      var p = roam.path[roam.idx];
      var dx = p.x - roam.x, dy = p.y - roam.y;
      var d = Math.hypot(dx, dy);
      if (d <= remain || d < 0.01) {
        roam.x = p.x; roam.y = p.y;
        remain -= d;
        roam.idx++;
        if (roam.idx >= roam.path.length) {
          roam.moving = false;
          root.style.left = Math.round(roam.x) + "px";
          root.style.top = Math.round(roam.y) + "px";
          savePos();
          play(idleAnim());
          roam.nextAt = Date.now() + 6000 + Math.random() * 9000;
          return;
        }
        roamSetAnim(roam.path[roam.idx].x - roam.x);
      } else {
        roamSetAnim(dx);
        roam.x += (dx / d) * remain;
        roam.y += (dy / d) * remain;
        remain = 0;
      }
    }
    root.style.left = Math.round(roam.x) + "px";
    root.style.top = Math.round(roam.y) + "px";
  }

  /* ── 独立窗口走动：由主进程 glide 移动窗口 ── */
  function cancelStandaloneGlide(quiet) {
    if (!STANDALONE) return;
    sroam.seq++;
    clearTimeout(sroam.timer);
    var was = sroam.moving;
    sroam.moving = false;
    sroam.nextAt = Date.now() + 4000;
    if (was) {
      postJson("/pet/window/glide", { cancel: true });
      if (!quiet) play(idleAnim());
    }
  }

  function standaloneRoamAllowed() {
    if (!STANDALONE) return false;
    if (state.roam === "none" || state.enabled === false) return false;
    if (state.dragging || sroam.moving) return false;
    if (state.mood === "work" || state.mood === "wait") return false;
    if (bubble && bubble.getAttribute("data-sticky") === "1") return false;
    if (menu && menu.getAttribute("data-on") === "1") return false;
    if (document.hidden) return false;
    try {
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
    } catch (e) { /* noop */ }
    return true;
  }

  function standaloneGlidePath(seq, from, path) {
    var i = 0;
    function next() {
      if (seq !== sroam.seq) return;
      if (i >= path.length) {
        sroam.moving = false;
        play(idleAnim());
        sroam.nextAt = Date.now() + 6500 + Math.random() * 9000;
        return;
      }
      var p = path[i++];
      var dx = p.x - from.x;
      if (Math.abs(dx) > 4) {
        sroam.anim = dx < 0 ? "walkL" : "walkR";
        play(findAnim(sroam.anim) || idleAnim(), true);
      } else if (!sroam.anim) {
        sroam.anim = "walkR";
        play(findAnim("walkR") || idleAnim(), true);
      }
      postJson("/pet/window/glide", { x: Math.round(p.x), y: Math.round(p.y), speed: 96 }).then(function (j) {
        if (seq !== sroam.seq) return;
        if (!j || !j.ok) { sroam.moving = false; play(idleAnim()); sroam.nextAt = Date.now() + 8000; return; }
        from = { x: j.toX != null ? j.toX : p.x, y: j.toY != null ? j.toY : p.y };
        sroam.timer = setTimeout(next, Math.max(0, (j.duration || 0) + 30));
      }).catch(function () {
        if (seq === sroam.seq) { sroam.moving = false; play(idleAnim()); sroam.nextAt = Date.now() + 8000; }
      });
    }
    sroam.moving = true;
    sroam.anim = "";
    hideHint();
    next();
  }

  function standaloneRoamTick() {
    if (!standaloneRoamAllowed()) return;
    var now = Date.now();
    if (!sroam.nextAt) { sroam.nextAt = now + 6500 + Math.random() * 7000; return; }
    if (now < sroam.nextAt) return;
    sroam.nextAt = now + 9000;
    var seq = ++sroam.seq;
    fetch(API + "/pet/screen", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (seq !== sroam.seq || !j || !j.ok || !j.bounds) return;
        var wa = j.workArea, b = j.bounds;
        var bx = { L: wa.x, T: wa.y, R: wa.x + Math.max(0, wa.width - b.width), B: wa.y + Math.max(0, wa.height - b.height), s: b.width };
        if (bx.R - bx.L < 80 || bx.B - bx.T < 80) return;
        var from = { x: b.x, y: b.y };
        var mode = state.roam === "side" ? "side" : state.roam === "window" ? "window" : "edge";
        var plan = null, k, tries;
        if (mode === "edge") {
          var P = 2 * ((bx.R - bx.L) + (bx.B - bx.T));
          for (tries = 0; tries < 10; tries++) {
            var t = Math.random() * P;
            var path = perimPath(bx, from, perimPoint(bx, t));
            var len = pathLen(from, path);
            if (len < 80 || len > 2400) continue;
            plan = { path: path };
            break;
          }
        } else if (mode === "side") {
          var side = from.x + b.width / 2 <= wa.x + wa.width / 2 ? "left" : "right";
          var tx = side === "left" ? bx.L : bx.R;
          var ty = bx.T + Math.random() * Math.max(1, bx.B - bx.T);
          var pth2 = [{ x: tx, y: ty }];
          var dist = pathLen(from, pth2);
          if (dist > 60) plan = { path: pth2 };
        } else {
          var core = {
            l: bx.L + (bx.R - bx.L) * 0.28, r: bx.L + (bx.R - bx.L) * 0.72,
            t: bx.T + (bx.B - bx.T) * 0.18, b: bx.T + (bx.B - bx.T) * 0.66
          };
          for (tries = 0; tries < 16; tries++) {
            var gx = bx.L + Math.random() * Math.max(1, bx.R - bx.L);
            var gy = bx.T + Math.random() * Math.max(1, bx.B - bx.T);
            if (gx > core.l - 60 && gx < core.r + 60 && gy > core.t - 60 && gy < core.b + 60) continue;
            var pth3 = pathAroundCore(from, { x: gx, y: gy }, core, bx);
            if (!pth3) continue;
            var len3 = pathLen(from, pth3);
            if (len3 < 80 || len3 > 2400) continue;
            plan = { path: pth3 };
            break;
          }
        }
        if (!plan) { sroam.nextAt = Date.now() + 8000; return; }
        standaloneGlidePath(seq, from, plan.path);
      })
      .catch(function () { sroam.nextAt = Date.now() + 10000; });
  }

  /* ── 完成提醒角标 / 已读 ── */
  function updateBadge() {
    if (!badge) return;
    var n = state.unread || 0;
    badge.setAttribute("data-on", n > 0 ? "1" : "0");
    badge.textContent = n > 99 ? "99+" : String(n);
  }

  function markRead() {
    state.unread = 0;
    updateBadge();
    if (bubble && bubble.getAttribute("data-sticky") === "1") hideBubble();
    sfx("tap");
  }

  /* ── 音效（WebAudio 合成，无外置音频文件；自动动作静音，互动/完成发声）── */
  function unlockAudio() {
    if (state.audio || !state.sound) return;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      state.audio = new AC();
      if (state.audio.state === "suspended") { try { state.audio.resume(); } catch (e) {} }
    } catch (e) { state.audio = null; }
  }

  function sfx(kind) {
    if (!state.sound) return;
    if (!state.audio) {
      if (!state.unlocked) return;
      unlockAudio();
    }
    try {
      var ctx = state.audio;
      if (!ctx) return;
      if (ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
      var now = ctx.currentTime;
      function tone(freq, start, dur, type, vol) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.type = type || "sine";
        o.frequency.setValueAtTime(freq, now + start);
        g.gain.setValueAtTime(0.0001, now + start);
        g.gain.exponentialRampToValueAtTime(vol || 0.05, now + start + 0.015);
        g.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
        o.connect(g); g.connect(ctx.destination);
        o.start(now + start); o.stop(now + start + dur + 0.04);
      }
      if (kind === "done") { tone(880, 0, 0.16, "sine", 0.05); tone(1174.7, 0.11, 0.22, "sine", 0.05); }
      else if (kind === "error") { tone(246.9, 0, 0.18, "triangle", 0.05); tone(196, 0.14, 0.22, "triangle", 0.045); }
      else if (kind === "quota") { tone(659.3, 0, 0.1, "triangle", 0.045); tone(880, 0.07, 0.14, "triangle", 0.04); }
      else if (kind === "soft") { tone(587.3, 0, 0.06, "sine", 0.03); }
      else { tone(740, 0, 0.07, "sine", 0.038); }
    } catch (e) { /* noop */ }
  }

  /* ── 悬停提示 ── */
  function hintText() {
    if (state.dock) return "贴边收纳中 · 悬停查看";
    if (state.running && state.mode === "wait") return "需要你点一下确认";
    if (state.running) return "正在工作：" + (WORK_LABEL[state.workKind || "work2"] || "处理任务");
    if (state.unread > 0) return "有完成提醒 · 点我标记已读";
    if (roam.moving || sroam.moving) return "散步中～";
    return "单击互动 · 双击查额度 · 右键菜单";
  }

  function hideHint() {
    clearTimeout(hintTimer);
    hintTimer = 0;
    clearTimeout(hintHideTimer);
    hintHideTimer = 0;
    if (hint) hint.setAttribute("data-on", "0");
  }

  function showHint() {
    if (STANDALONE || !hint || state.dragging) return;
    if (menu && menu.getAttribute("data-on") === "1") return;
    hint.textContent = hintText();
    var flip = false;
    try { flip = root.getBoundingClientRect().top < 46; } catch (e) { /* noop */ }
    hint.setAttribute("data-flip", flip ? "1" : "0");
    hint.setAttribute("data-on", "1");
  }

  function hintPoke() {
    if (STANDALONE || state.dragging) return;
    if (menu && menu.getAttribute("data-on") === "1") { hideHint(); return; }
    clearTimeout(hintHideTimer);
    hintHideTimer = setTimeout(hideHint, 3600);
    if (hint && hint.getAttribute("data-on") === "1") { hint.textContent = hintText(); return; }
    if (hintTimer) return;
    hintTimer = setTimeout(function () { hintTimer = 0; showHint(); }, 550);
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

  /** 工作动作非循环：按素材真实时长换下一段，别停在最后一帧干等 */
  function workHoldMs() {
    var a = state.cur;
    var d = a && a.id && a.id.indexOf("work") === 0 && a.durationMs ? a.durationMs : 4500;
    return Math.max(3000, d - 120);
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
    play(findAnim("quota") || idleAnim());
    sfx("quota");
    openQuotaPanel();
    loadQuotaPanel(true).then(function () {
      // 强制刷新是异步补拉，1.8 秒后再读一次新缓存
      setTimeout(function () { loadQuotaPanel(false); }, 1800);
    });
  }

  /* ── 额度美化浮窗（移植自白龙原版 QuotaSummary：周/5小时额度条 + 倒计时 + 涨跌徽章）── */
  var LS_QPANEL_POS = "cxQuotaPanelPos";
  var lastQuota = null, lastQuotaHistory = [];

  function quotaColor(v) {
    var stops = [[0, [172, 110, 133]], [15, [172, 110, 133]], [35, [177, 142, 98]],
                 [65, [155, 134, 176]], [100, [113, 129, 163]]];
    var x = Math.max(0, Math.min(100, Number(v) || 0));
    for (var i = 0; i < stops.length - 1; i++) {
      var a = stops[i], b = stops[i + 1];
      if (x <= b[0]) {
        var f = (x - a[0]) / (b[0] - a[0]);
        var c = a[1].map(function (n, k) { return Math.round(n + (b[1][k] - n) * f); });
        return "rgb(" + c.join(",") + ")";
      }
    }
    return "rgb(113,129,163)";
  }

  function quotaCountdown(resetsAt) {
    if (!resetsAt) return "";
    var ms = Math.max(0, resetsAt * 1000 - Date.now());
    if (!ms) return "";
    var dd = Math.floor(ms / 86400000), hh = Math.floor((ms % 86400000) / 3600000), mm = Math.floor((ms % 3600000) / 60000);
    return dd >= 2 ? dd + "天" + hh + "小时" : (hh ? hh + "小时" + mm + "分" : mm + "分");
  }

  function quotaWindowsFrom(rl) {
    if (!rl) return [];
    if (Array.isArray(rl.windows) && rl.windows.length) return rl.windows;
    var p = rl.primary;
    if (!p) return [];
    var mins = p.windowDurationMins || 0;
    var name = mins >= 43200 ? "30天" : mins >= 10080 ? "一周" : mins >= 240 ? "5小时" : Math.max(1, Math.round(mins / 60)) + "小时";
    return [{ name: name, remaining: Math.max(0, 100 - (p.usedPercent || 0)),
              usedPercent: p.usedPercent || 0, windowDurationMins: mins, resetsAt: p.resetsAt || null }];
  }

  /** 涨跌徽章：与上一周期同一进度时刻的剩余额度对比；样本不足显示「观察中」 */
  function quotaDelta(win, history) {
    var hist = Array.isArray(history) ? history : [];
    var curReset = win.resetsAt, dur = (win.windowDurationMins || 0) * 60000;
    var hasCurrent = hist.some(function (s) {
      return s && s.windows && s.windows.some(function (x) { return x.name === win.name && x.resetsAt === curReset; });
    });
    if (dur > 0 && curReset) {
      var prevResets = [];
      hist.forEach(function (s) {
        if (!s || !s.windows) return;
        for (var i = 0; i < s.windows.length; i++) {
          var x = s.windows[i];
          if (x && x.name === win.name && x.resetsAt && x.resetsAt < curReset) prevResets.push(x.resetsAt);
        }
      });
      if (prevResets.length) {
        prevResets.sort(function (a, b) { return b - a; });
        var prevReset = prevResets[0];
        var prog = (Date.now() - (curReset * 1000 - dur)) / dur, prevStart = prevReset * 1000 - dur;
        var best = null, bestDiff = 1e9;
        hist.forEach(function (s) {
          if (!s || !s.at || !s.windows) return;
          var pw = null;
          for (var i = 0; i < s.windows.length; i++) {
            if (s.windows[i].name === win.name && s.windows[i].resetsAt === prevReset) { pw = s.windows[i]; break; }
          }
          if (!pw) return;
          var d = Math.abs((s.at - prevStart) / dur - prog);
          if (d < bestDiff) { bestDiff = d; best = pw; }
        });
        if (best && bestDiff < 0.25) {
          var delta = Math.round(win.remaining - best.remaining);
          if (Math.abs(delta) >= 8) {
            var b = el("span", "cx-q-badge", (delta > 0 ? "+" : "") + delta + "%");
            b.setAttribute("data-dir", delta > 0 ? "up" : "down");
            b.title = "较上一周期同时刻剩余" + (delta > 0 ? "增加" : "减少") + " " + Math.abs(delta) + "%";
            return b;
          }
        }
      }
    }
    if (hasCurrent) {
      var w = el("span", "cx-q-badge", "观察中");
      w.setAttribute("data-dir", "wait");
      w.title = "正在积累历史额度样本，稍后与上一周期对比";
      return w;
    }
    return null;
  }

  function buildQuotaPanel() {
    quotaPanel = el("div", "");
    quotaPanel.id = "cx-quota-panel";
    quotaPanel.setAttribute("data-on", "0");
    var head = el("div", "");
    head.id = "cx-quota-head";
    head.appendChild(el("span", "cx-q-title", "额度"));
    head.appendChild(el("span", "cx-q-plan", ""));
    var refresh = el("button", "", "↻");
    refresh.type = "button"; refresh.title = "刷新额度";
    refresh.addEventListener("click", function (e) {
      e.stopPropagation();
      loadQuotaPanel(true).then(function () { setTimeout(function () { loadQuotaPanel(false); }, 1800); });
    });
    var close = el("button", "", "×");
    close.type = "button"; close.title = "关闭额度面板";
    close.addEventListener("click", function (e) { e.stopPropagation(); closeQuotaPanel(); });
    head.appendChild(refresh); head.appendChild(close);
    quotaPanel.appendChild(head);
    var rows = el("div", "");
    rows.id = "cx-quota-rows";
    quotaPanel.appendChild(rows);
    var tokens = el("div", "");
    tokens.id = "cx-quota-tokens";
    tokens.setAttribute("data-open", "1");
    var tHead = el("div", "cx-qt-head");
    tHead.appendChild(el("span", "cx-qt-caret", "▾"));
    tHead.appendChild(el("span", "", "Token 明细"));
    tHead.addEventListener("click", function (e) {
      e.stopPropagation();
      tokens.setAttribute("data-open", tokens.getAttribute("data-open") === "1" ? "0" : "1");
      applyWindowSize();
    });
    tokens.appendChild(tHead);
    var tBody = el("div", "cx-qt-body");
    tBody.id = "cx-quota-tokens-body";
    tokens.appendChild(tBody);
    quotaPanel.appendChild(tokens);
    quotaPanel.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
    quotaPanel.addEventListener("contextmenu", function (e) { e.stopPropagation(); });
    document.body.appendChild(quotaPanel);
    bindQuotaPanelDrag();
  }

  function bindQuotaPanelDrag() {
    var head = quotaPanel.querySelector("#cx-quota-head");
    var drag = null;
    head.addEventListener("pointerdown", function (e) {
      if (e.button !== 0 || e.target.tagName === "BUTTON") return;
      e.preventDefault(); e.stopPropagation();
      var r = quotaPanel.getBoundingClientRect();
      drag = { x: e.clientX, y: e.clientY, l: r.left, t: r.top };
      try { head.setPointerCapture(e.pointerId); } catch (err) {}
    });
    head.addEventListener("pointermove", function (e) {
      if (!drag) return;
      var l = Math.max(4, Math.min(window.innerWidth - quotaPanel.offsetWidth - 4, drag.l + e.clientX - drag.x));
      var t = Math.max(4, Math.min(window.innerHeight - quotaPanel.offsetHeight - 4, drag.t + e.clientY - drag.y));
      quotaPanel.style.left = l + "px"; quotaPanel.style.top = t + "px";
    });
    function done() {
      if (!drag) return;
      drag = null;
      try { localStorage.setItem(LS_QPANEL_POS, JSON.stringify({ x: quotaPanel.offsetLeft, y: quotaPanel.offsetTop })); } catch (err) {}
    }
    head.addEventListener("pointerup", done);
    head.addEventListener("pointercancel", done);
  }

  function placeQuotaPanel() {
    var p = null;
    try { p = JSON.parse(localStorage.getItem(LS_QPANEL_POS) || "null"); } catch (e) {}
    var w = quotaPanel.offsetWidth || 232, h = quotaPanel.offsetHeight || 170;
    var x = p && typeof p.x === "number" ? p.x : (STANDALONE ? 8 : Math.max(8, window.innerWidth - (state.size || 120) - w - 26));
    var y = p && typeof p.y === "number" ? p.y : (STANDALONE ? 8 : Math.max(8, window.innerHeight - (state.size || 120) - h - 40));
    quotaPanel.style.left = Math.max(4, Math.min(x, Math.max(4, window.innerWidth - w - 4))) + "px";
    quotaPanel.style.top = Math.max(4, Math.min(y, Math.max(4, window.innerHeight - h - 4))) + "px";
  }

  function renderQuotaPanel(rl, history) {
    if (!quotaPanel) return;
    var rows = quotaPanel.querySelector("#cx-quota-rows");
    rows.textContent = "";
    var plan = quotaPanel.querySelector(".cx-q-plan");
    if (plan) plan.textContent = (rl && rl.planType) ? String(rl.planType).toUpperCase() : "";
    var wins = quotaWindowsFrom(rl);
    if (!wins.length) {
      rows.appendChild(el("div", "cx-q-empty", "额度要等主窗口连上账号才能看哦。点 ↻ 重试。"));
      return;
    }
    wins.forEach(function (w) {
      var row = el("div", "cx-q-row");
      var top = el("div", "cx-q-top");
      top.appendChild(el("span", "cx-q-name", w.name + "剩余"));
      var badge = quotaDelta(w, history);
      if (badge) top.appendChild(badge);
      row.appendChild(top);
      var line = el("div", "cx-q-line");
      var v = Math.max(0, Math.min(100, Number(w.remaining) || 0));
      var pct = el("span", "cx-q-pct", v + "%");
      pct.style.color = quotaColor(v);
      var cd = quotaCountdown(w.resetsAt);
      line.appendChild(pct);
      line.appendChild(el("span", "cx-q-reset", cd ? "↻ " + cd + "后重置" : "等待重置时间"));
      row.appendChild(line);
      var track = el("div", "cx-q-track"), fill = el("div", "cx-q-fill");
      fill.style.width = v + "%"; fill.style.background = quotaColor(v);
      track.appendChild(fill); row.appendChild(track);
      rows.appendChild(row);
    });
  }

  function compactTokens(n) {
    var v = Number(n) || 0;
    if (!Number.isFinite(v) || v < 0) return "—";
    if (v < 1000) return String(Math.round(v));
    if (v < 1000000) return (v / 1000).toFixed(v < 10000 ? 1 : 0) + "K";
    if (v < 1000000000) return (v / 1000000).toFixed(2) + "M";
    return (v / 1000000000).toFixed(2) + "B";
  }

  function renderTokenDetails(stats) {
    if (!quotaPanel) return;
    var body = quotaPanel.querySelector("#cx-quota-tokens-body");
    if (!body) return;
    body.textContent = "";
    if (!stats || !stats.ok) {
      body.appendChild(el("div", "cx-qt-note", "Token 统计暂不可用" + (stats && stats.reason ? "（" + stats.reason + "）" : "") + "。"));
    } else {
      var grid = el("div", "cx-qt-grid");
      function cell(label, value) {
        var c = el("div", "cx-qt-cell");
        c.appendChild(el("div", "cx-qt-label", label));
        c.appendChild(el("div", "cx-qt-value", value));
        grid.appendChild(c);
      }
      cell("今日 Token", compactTokens(stats.today));
      cell("本机累计", compactTokens(stats.total));
      body.appendChild(grid);
      body.appendChild(el("div", "cx-qt-split",
        "输入 " + compactTokens(stats.input) + "（含缓存 " + compactTokens(stats.cached) + "） · 输出 " + compactTokens(stats.output) +
        (stats.reasoning ? "（含推理 " + compactTokens(stats.reasoning) + "）" : "")));
      if (stats.byModel && stats.byModel.length) {
        var ml = el("div", "cx-qt-models");
        stats.byModel.slice(0, 5).forEach(function (m) {
          var row = el("div", "cx-qt-model");
          row.appendChild(el("span", "cx-qt-mname", m.model));
          row.appendChild(el("span", "cx-qt-mval", compactTokens(m.total)));
          ml.appendChild(row);
        });
        body.appendChild(ml);
      }
      body.appendChild(el("div", "cx-qt-note", "本机 Codex 日志统计（" + (stats.files || 0) + " 个会话文件）；输入含缓存、输出含推理，不重复相加。" + (stats.partial ? " 部分日志暂不可读。" : "")));
    }
    applyWindowSize();
  }

  function loadTokenDetails(force) {
    return fetch(API + "/pet/tokens" + (force ? "?refresh=1" : ""), { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) { renderTokenDetails(j); return j; })
      .catch(function () { renderTokenDetails(null); });
  }

  function loadQuotaPanel(force) {
    loadTokenDetails(force);
    return fetch(API + "/pet/quota" + (force ? "?refresh=1" : ""), { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        lastQuota = j && j.quota ? j.quota : null;
        lastQuotaHistory = j && j.history ? j.history : [];
        renderQuotaPanel(lastQuota, lastQuotaHistory);
        return j;
      })
      .catch(function () {
        if (quotaPanel && quotaPanel.getAttribute("data-on") === "1") renderQuotaPanel(null, []);
      });
  }

  function openQuotaPanel() {
    ensureCss();
    if (!quotaPanel) buildQuotaPanel();
    hideMenu(); hideBubble(); hideHint();
    quotaPanel.setAttribute("data-on", "1");
    placeQuotaPanel();
    applyWindowSize();
    loadQuotaPanel(false);
  }
  function closeQuotaPanel() {
    if (!quotaPanel) return;
    quotaPanel.setAttribute("data-on", "0");
    applyWindowSize();
  }
  function toggleQuotaPanel() {
    if (quotaPanel && quotaPanel.getAttribute("data-on") === "1") closeQuotaPanel();
    else openQuotaPanel();
  }
  setInterval(function () {
    if (quotaPanel && quotaPanel.getAttribute("data-on") === "1") renderQuotaPanel(lastQuota, lastQuotaHistory);
  }, 30000);
  setInterval(function () {
    if (quotaPanel && quotaPanel.getAttribute("data-on") === "1") loadQuotaPanel(false);
  }, 60000);

  var IDLE_VARIANTS = ["idle03", "idle04", "idle05", "idle06"];
  var WALK_VARIANTS = ["walkR", "walkL"];
  /** 闲着没事时，隔 25~45 秒换一段待机小动作；走动方式=原地时才偶尔原地踏步 */
  function idleVarietyTick() {
    if (state.dragging) return;
    if (roam.moving || sroam.moving) return;
    if (state.dock) return;
    if (menu && menu.getAttribute("data-on") === "1") return;
    if (Date.now() < (state.nextIdleAt || 0)) return;
    state.nextIdleAt = Date.now() + 25000 + Math.floor(Math.random() * 20000);
    // 只有「原地不动」模式才用原地走路动画；走动模式由真实位移表现
    var wantWalk = state.roam === "none" && Math.random() < 0.35;
    var pool = (wantWalk ? WALK_VARIANTS : IDLE_VARIANTS).map(findAnim).filter(Boolean);
    if (!pool.length) pool = IDLE_VARIANTS.map(findAnim).filter(Boolean);
    if (!pool.length) return;
    var a = pool[Math.floor(Math.random() * pool.length)];
    if (wantWalk) {
      // 原地踏步：走 3.8 秒就收，别一直踩着
      play(a, true);
      setTimeout(function () { if (state.cur === a) play(idleAnim()); }, 3800);
    } else {
      play(a);
    }
  }

  var lastMood = "", lastMoodKind = "", lastMoodAt = 0;
  function publishMood(s, kind) {
    var now = Date.now();
    if (s === "done" || s === "error") state.doneAt = now;
    var k = kind || "";
    // 同一种状态别刷屏：idle 8 秒一次，其它 3 秒一次（细分动作 kind 变了允许立刻发）
    if (s === lastMood && k === lastMoodKind && now - lastMoodAt < (s === "idle" ? 8000 : 3000)) return;
    lastMood = s; lastMoodKind = k; lastMoodAt = now;
    postJson("/pet/mood", { state: s, kind: k });
  }

  /* ── 任务语义识别（对应白龙的状态反应：收到任务/处理/整理/翻资料/看细节）── */
  function gatherTaskCtx() {
    try {
      var m = document.querySelector("main") || document.body;
      var t = (m && m.innerText) || "";
      state.ctx = t.slice(0, 6000);
    } catch (e) { state.ctx = ""; }
  }

  function detectWorkAnim() {
    var t = state.ctx || "";
    // 顺序参考白龙 status_reactions.classify：显式错误/检查/研究/编辑/执行 关键词
    if (/失败|报错|未通过|暂未成功|failed|error|retry|重试|出错|异常/i.test(t)) return "work5";
    if (/检查|核对|验证|测试|排查|inspect|verify|test/i.test(t)) return "work5";
    if (/查找|搜索|阅读|读取|分析|研究|查阅|search|read|浏览|探索/i.test(t)) return "work4";
    if (/编辑|修改|写入|整理|apply_patch|edit|write|创建文件|新建文件/i.test(t)) return "work3";
    if (/执行|运行命令|终端|terminal|shell|command|bash|powershell|^\s*\$\s/mi.test(t)) return "work2";
    if (/思考|thinking|reasoning|正在想|斟酌/i.test(t)) return "work4";
    // 回复/流式输出为主 → 整理归档（work03），兜底处理任务
    if (/生成|回复|回答|总结|归纳|撰写|改写|方案|说明/i.test(t)) return "work3";
    return "work2";
  }

  /** 独立窗口：主窗口没有聊天界面可读，只能跟着 /pet/mood 走 */
  function standaloneTick() {
    var s = state.mood || "idle";
    var at = state.moodAt || 0;
    if (s === "work") {
      var pool = workPool();
      var wantId = state.moodKind || "";
      var wantIdx = -1;
      for (var i = 0; i < pool.length; i++) if (pool[i].id === wantId) { wantIdx = i; break; }
      if (state.appliedMood !== "work") {
        state.appliedMood = "work";
        state.nextIdleAt = Date.now() + 15000;
        state.workIdx = wantIdx >= 0 ? wantIdx : 0;
        state.workAt = Date.now();
        state.workKind = (pool[state.workIdx] && pool[state.workIdx].id) || "";
        cancelStandaloneGlide(true);
        play(pool[state.workIdx] || idleAnim(), true);
      } else if (pool.length > 1 && Date.now() - state.workAt > workHoldMs()) {
        state.workAt = Date.now();
        var next = wantIdx >= 0 ? wantIdx : state.workIdx;
        if (next === state.workIdx) next = (state.workIdx + 1) % pool.length;
        state.workIdx = next;
        state.workKind = pool[next].id;
        play(pool[next], true);
      }
      return;
    }
    if (s === "wait") {
      if (state.appliedMood !== "wait") {
        state.appliedMood = "wait";
        state.nextIdleAt = Date.now() + 15000;
        cancelStandaloneGlide(true);
        play(findAnim("sleepy") || idleAnim(), true);
        say("主人，需要你点一下确认～");
      }
      return;
    }
    if ((s === "done" || s === "error") && at !== state.appliedAt) {
      state.appliedAt = at;
      state.appliedMood = s;
      state.idleBlockUntil = Date.now() + 5000;   // 庆祝/生气别被随后的 idle 立刻顶掉
      play(findAnim(s === "error" ? "angry" : "celebrate") || idleAnim());
      state.unread = (state.unread || 0) + 1;
      updateBadge();
      say(s === "error" ? "呜……这次没跑通，我再试一次。" : "完成啦！给主人和我各贴一颗小星星！", true);
      sfx(s === "error" ? "error" : "done");
      return;
    }
    if (s === "idle" && Date.now() > (state.idleBlockUntil || 0)) {
      if (state.appliedMood !== "idle") {
        state.appliedMood = "idle";
        state.workKind = "";
        play(idleAnim());
      }
      if (!sroam.moving) standaloneRoamTick();
      idleVarietyTick();
    }
  }

  var moodFails = 0;
  function pollMood() {
    if (!STANDALONE) return;
    fetch(API + "/pet/mood", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        moodFails = 0;
        if (!j || !j.mood) return;
        var at = j.mood.at || 0;
        // 超过 90 秒没更新的状态不再当"正在干活"（比如主窗口早就不跑了）
        state.mood = (Date.now() - at > 90000) ? "idle" : j.mood.state;
        state.moodKind = j.mood.kind || "";
        state.moodAt = at;
      })
      .catch(function () {
        // 连续取不到就当空闲，别让宠物一直卡在「工作中」
        if (++moodFails >= 5) { state.mood = "idle"; state.moodKind = ""; state.moodAt = 0; }
      });
  }

  function tickState() {
    if (!state.mf) return;
    if (STANDALONE) { standaloneTick(); return; }
    var r = isRunning();
    var wait = r && isWaitingApproval();
    if (r) gatherTaskCtx();

    if (r && !state.running) {
      state.running = true;
      state.mode = wait ? "wait" : "work";
      state.workIdx = 0;
      state.workAt = Date.now();
      state.workKind = wait ? "" : "work";
      state.unread = 0; updateBadge();       // 会话继续工作 → 旧完成提醒消失
      dockClear();
      roamStop(true); roam.nextAt = Date.now() + 12000;
      hideHint();
      play(findAnim(wait ? "sleepy" : "work") || idleAnim(), true);   // work01 收到任务
      if (wait) say("主人，需要你点一下确认～");
      publishMood(wait ? "wait" : "work", wait ? "" : "work");
      return;
    }

    if (r) {
      if (wait) {
        if (state.mode !== "wait") {
          state.mode = "wait";
          if (state.dock) dockClear();
          play(findAnim("sleepy") || idleAnim(), true);
          say("主人，需要你点一下确认～");
          publishMood("wait", "");
        }
        return;
      }
      if (state.mode === "wait") {
        state.mode = "work";
        state.workKind = "work2";
        state.workAt = Date.now();
        play(findAnim("work2") || findAnim("work") || idleAnim(), true);
        publishMood("work", "work2");
        return;
      }
      state.mode = "work";
      var pool = workPool();
      if (!pool.length) return;
      var target = detectWorkAnim();
      var elapsed = Date.now() - state.workAt;
      // work01（收到任务）多演一会儿再切去语义动作
      var minHold = state.workKind === "work" ? 3200 : 1500;
      if (state.workKind !== target && elapsed > minHold) {
        state.workKind = target;
        state.workAt = Date.now();
        for (var i = 0; i < pool.length; i++) if (pool[i].id === target) { state.workIdx = i; break; }
        play(findAnim(target) || findAnim("work2") || idleAnim(), true);
      } else if (pool.length > 1 && elapsed > workHoldMs()) {
        // 同一语义持续较久：在 work 动作之间轮换，避免一直同一段
        state.workAt = Date.now();
        state.workIdx = (state.workIdx + 1) % pool.length;
        state.workKind = pool[state.workIdx].id;
        play(pool[state.workIdx], true);
      }
      publishMood("work", state.workKind || target);
      return;
    }
    if (!r && state.running) {
      state.running = false;
      state.mode = "idle";
      var bad = hasError();
      play(findAnim(bad ? "angry" : "celebrate") || idleAnim());
      state.unread = (state.unread || 0) + 1;
      updateBadge();
      say(bad ? "呜……这次没跑通，我再试一次。" : "完成啦！给主人和我各贴一颗小星星！", true);
      publishMood(bad ? "error" : "done");
      if (!state.winOn) sfx(bad ? "error" : "done");
      return;
    }
    // 空闲：完成/失败 5 秒后再回报 idle，避免独立窗口的庆祝被打断
    if (Date.now() - state.doneAt > 5000) { publishMood("idle"); idleVarietyTick(); }
  }

  /* ── 菜单 ── */
  function toggleEdgeDock() {
    state.edgeDock = !state.edgeDock;
    try { localStorage.setItem(LS_EDGE, state.edgeDock ? "1" : "0"); } catch (e) {}
    if (!state.edgeDock) dockClear();
    say("贴边收纳：" + (state.edgeDock ? "开" : "关"));
    sfx("tap");
  }

  function toggleSound() {
    state.sound = !state.sound;
    try { localStorage.setItem(LS_SOUND, state.sound ? "1" : "0"); } catch (e) {}
    if (state.sound) { state.unlocked = true; unlockAudio(); sfx("tap"); }
    say("音效：" + (state.sound ? "开" : "关"));
  }

  function cycleRoamMode() {
    var i = ROAM_MODES.indexOf(state.roam);
    state.roam = ROAM_MODES[(i + 1) % ROAM_MODES.length];
    try { localStorage.setItem(LS_ROAM, state.roam); } catch (e) {}
    roamStop(true);
    cancelStandaloneGlide(true);
    roam.nextAt = Date.now() + 3000;
    sroam.nextAt = Date.now() + 3000;
    say("走动方式：" + ROAM_LABELS[state.roam]);
  }

  function roamNow() {
    if (state.roam === "none") {
      state.roam = "edge";
      try { localStorage.setItem(LS_ROAM, state.roam); } catch (e) {}
    }
    if (STANDALONE) {
      cancelStandaloneGlide(true);
      sroam.nextAt = 0;
      standaloneRoamTick();
    } else if (roamAllowed()) {
      roamStop(true);
      roam.nextAt = Date.now();
      roamBeginStep();
    } else if (state.dock) {
      dockClear();
    } else if (state.min) {
      say("先展开我，才能散步哦～");
    } else if (state.running) {
      say("忙完这一轮再去散步～");
    }
  }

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
    item("换个动作", function () { sfx("tap"); reaction(); });
    item("查额度", function () { fetchQuota(); });   // 打开额度美化浮窗
    item("散散步", function () { roamNow(); });
    item("走动方式：" + ROAM_LABELS[state.roam || "edge"], function () { cycleRoamMode(); });
    if (!STANDALONE) item("贴边收纳：" + (state.edgeDock ? "开" : "关"), function () { toggleEdgeDock(); });
    item("音效：" + (state.sound ? "开" : "关"), function () { toggleSound(); });
    if (state.unread > 0) item("标记已读（" + state.unread + "）", function () { markRead(); });
    item("重置位置", function () { dockClear(); localStorage.removeItem(LS_POS); roam.nextAt = 0; place(); });
    var sep = el("div", "cx-pet-sep");
    menu.appendChild(sep);
    item("重载素材", function () { state.urls = {}; boot(true); });
    item(state.min ? "展开" : "收起", function () { setMin(!state.min); });
    item("隐藏宠物", function () {
      postJson("/pet/state", { enabled: false });
      state.enabled = false;
      dockClear();
      roamStop(true);
      cancelStandaloneGlide(true);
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
    // 每次打开重建菜单：走动方式/贴边/音效/已读数量都取当前状态
    if (menu) { try { menu.remove(); } catch (e) { /* noop */ } menu = null; }
    buildMenu();
    hideHint();
    if (roam.moving) roamStop();
    if (sroam.moving) cancelStandaloneGlide(false);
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
      hideHint();
      state.unlocked = true;
      if (state.sound) unlockAudio();
      state.dragging = true;
      state.moved = false;
      state.dragAnim = false;
      state.travel = 0;
      state.lastScreen = { x: e.screenX || 0, y: e.screenY || 0 };
      dx = e.clientX - root.offsetLeft;
      dy = e.clientY - root.offsetTop;
      // 用户上手了：停止走动（独立窗口先取消窗口滑行）
      roamStop(true);
      cancelStandaloneGlide(true);
      roam.nextAt = Date.now() + 8000;
      sroam.nextAt = Date.now() + 8000;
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
        if (state.dock) dockClear();     // 从贴边状态拖走 → 取消贴边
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
      if (state.moved) {
        var s = state.min ? 28 : state.size;
        // 松手时贴近左右边缘（≤12px）→ 自动侧身贴边收纳
        var side = (!STANDALONE && state.edgeDock && !state.min) ? edgeCandidate(root.offsetLeft, s) : null;
        if (side && dockTo(side)) {
          play(idleAnim());
        } else {
          play(findAnim("landing") || idleAnim());
        }
        roam.nextAt = Date.now() + 12000;
        sroam.nextAt = Date.now() + 12000;
      }
    });
    root.addEventListener("click", function (e) {
      e.stopPropagation();
      if (state.moved) { state.moved = false; return; }
      if (state.min) { setMin(false); return; }
      if (bubble && bubble.getAttribute("data-sticky") === "1") { markRead(); return; }
      sfx("tap");
      reaction();
    });
    root.addEventListener("dblclick", function (e) { e.stopPropagation(); fetchQuota(); });
    root.addEventListener("contextmenu", function (e) {
      e.preventDefault();
      e.stopPropagation();
      showMenu(e.clientX, e.clientY);
    });
    root.addEventListener("pointerenter", function () {
      if (state.dock) dockReveal();
      hintPoke();
    });
    root.addEventListener("pointerleave", function () {
      if (state.dock) dockScheduleHide();
      hideHint();
    });
    root.addEventListener("pointermove", function () { hintPoke(); });
    document.addEventListener("pointerdown", function (e) {
      if (menu && menu.getAttribute("data-on") === "1" && !menu.contains(e.target)) hideMenu();
    }, true);
    window.addEventListener("resize", function () { place(); hideHint(); });
  }

  /* ── 启动 ── */
  function build() {
    ensureCss();
    root = el("div", "");
    root.id = "cx-pet";
    root.setAttribute("data-min", state.min ? "1" : "0");
    // 身体层：贴边旋转只作用在这一层，气泡/角标/提示不跟着转
    body = el("div", "");
    body.id = "cx-pet-body";
    img = el("img", "");
    img.alt = "pet";
    img.draggable = false;
    body.appendChild(img);
    bubble = el("div", "");
    bubble.id = "cx-pet-bubble";
    bubble.setAttribute("data-on", "0");
    badge = el("div", "");
    badge.id = "cx-pet-badge";
    badge.setAttribute("data-on", "0");
    badge.setAttribute("role", "button");
    badge.title = "完成提醒（点击标记已读）";
    badge.addEventListener("click", function (e) { e.stopPropagation(); markRead(); });
    hint = el("div", "");
    hint.id = "cx-pet-hint";
    hint.setAttribute("data-on", "0");
    root.appendChild(body);
    root.appendChild(bubble);
    root.appendChild(badge);
    root.appendChild(hint);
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
              state.nextIdleAt = Date.now() + 20000;   // 刚启动先安分待机，20 秒后再开始换花样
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

  /** 找到设置页宠物那一段的容器（React 结构会变，所以按标题文字找）
   *  旧版：「我的虚拟宠物 / My pets」；26.1218+：改名为「我的智能伙伴 / My companion」 */
  function petSettingsAnchor() {
    var leaves = document.querySelectorAll("div,span,h2,h3");
    for (var i = 0; i < leaves.length; i++) {
      var n = leaves[i];
      if (n.children.length) continue;
      var t = (n.textContent || "").trim();
      if (t === "我的虚拟宠物" || t === "My pets" || t === "My Pets" ||
          t === "我的智能伙伴" || t === "My companion" || t === "My Companion") {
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


  /* ── 官方「模型提供商与网关」页：破甲提示词开关（副标题下方；改动后自动热重启模型服务）── */
  var promptState = { enabled: false, preset: null, defaultPreset: "", presets: [], currentFile: "", loaded: false, flash: "", flashUntil: 0 };

  function promptJson(body) {
    var opt = body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" };
    return fetch(API + "/prompt", opt).then(function (r) { return r.json(); });
  }

  function promptBarAnchor() {
    var hs = document.querySelectorAll("h1,h2");
    for (var i = 0; i < hs.length; i++) {
      var t = (hs[i].textContent || "").trim();
      if (t === "模型提供商与网关" || /^Model providers?( and gateways)?$/i.test(t)) {
        var header = hs[i].closest("header");
        if (!header) continue;
        // 副标题：「将 ChatGPT 连接到模型提供商或网关。」（英：Connect ChatGPT to a model provider or gateway.）
        // 找到它自己的节点（优先取文字最短的那个，避免选到包含它的外层容器），插在它正下方
        var sub = null, subLen = Infinity;
        var ds = header.querySelectorAll("div,p");
        for (var j = 0; j < ds.length; j++) {
          var d = ds[j];
          if (d.querySelector("h1,h2")) continue;
          var dt = (d.textContent || "").trim();
          if (!/^(将 ChatGPT 连接到模型提供商或网关|Connect ChatGPT to a model provider or gateway)/.test(dt)) continue;
          if (dt.length < subLen) { sub = d; subLen = dt.length; }
        }
        if (sub && sub.parentElement) return { host: sub.parentElement, before: sub.nextSibling, after: sub };
        // 兜底：没找到副标题节点时，作为 header 第二行插在第一行下面
        var first = header.firstElementChild;
        if (first) return { host: header, before: first.nextSibling, after: first };
        return { host: header, before: null, after: null };
      }
    }
    return null;
  }

  function promptStatusText() {
    if (!promptState.enabled) return "未开启";
    if (promptState.preset) {
      var p = promptState.presets.filter(function (x) { return x.id === promptState.preset; })[0];
      return "已开启 · " + (p ? p.name : promptState.preset);
    }
    return "已开启（" + (promptState.currentFile || "自定义文件") + "）";
  }

  function buildPromptBar() {
    ensureCss();
    var bar = el("div", "");
    bar.id = "cx-prompt-bar";
    bar.style.cssText = "display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:6px 0 2px;padding:9px 12px;" +
      "border:1px solid rgba(26,28,31,.1);border-radius:10px;background:rgba(255,255,255,.72);box-sizing:border-box;max-width:100%";

    var left = el("div", "");
    left.style.cssText = "display:flex;flex-direction:column;gap:2px;min-width:0;margin-right:auto";
    var t = el("div", "", "破甲提示词");
    t.style.cssText = "font-size:13px;font-weight:600;line-height:1.4;color:#1a1c1f";
    var st = el("div", "", "读取中…");
    st.id = "cx-prompt-status";
    st.style.cssText = "font-size:12px;line-height:1.4;color:rgba(26,28,31,.6)";
    left.appendChild(t); left.appendChild(st);

    var sel = el("select", "");
    sel.id = "cx-prompt-preset";
    sel.setAttribute("aria-label", "选择破甲提示词版本");
    sel.style.cssText = "flex:none;height:28px;max-width:230px;padding:0 6px;border:1px solid rgba(26,31,31,.14);border-radius:8px;" +
      "background:#fff;color:#1a1c1f;font-size:12px;cursor:pointer";

    var btn = el("button", "");
    btn.id = "cx-prompt-toggle";
    btn.type = "button";
    btn.style.cssText = "flex:none;height:28px;padding:0 12px;border-radius:8px;border:1px solid rgba(26,28,31,.14);" +
      "font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background .15s,color .15s";

    var hint = el("div", "", "开启或切换后自动热重启模型服务，无需关闭应用");
    hint.id = "cx-prompt-hint";
    hint.style.cssText = "flex-basis:100%;font-size:11px;line-height:1.4;color:rgba(26,28,31,.5)";

    var PROMPT_HINT = "开启或切换后自动热重启模型服务，无需关闭应用";
    var busy = false;

    // 热重启会让设置页重渲染（本节点可能被 React 移除后重建），提示文字存在 promptState 里跨重建保留
    function flashText() {
      return (promptState.flash && Date.now() < promptState.flashUntil) ? promptState.flash : "";
    }
    function setFlash(t) {
      promptState.flash = t || "";
      promptState.flashUntil = t ? Date.now() + 16000 : 0;
      if (t) hint.textContent = t;
    }

    function setBusy(on) {
      busy = !!on;
      sel.disabled = busy;
      btn.disabled = busy;
    }

    function afterText(j, verb) {
      if (!j || j.ok === false) return "操作失败：" + ((j && j.error) || "本地接口不可用");
      if (j.restarted) return verb + "，模型服务已在后台热重启生效（无需关闭应用）";
      if (j.restartPending) return verb + "，模型服务正在后台热重启…";
      if (j.restartError) return verb + "，但模型服务重启失败：" + j.restartError + "（可切换一次供应商或重开应用）";
      return verb;
    }

    function paint() {
      st.textContent = promptState.loaded ? promptStatusText() : "读取中…";
      if (promptState.presets.length) {
        sel.style.display = "";
        var want = promptState.preset || promptState.defaultPreset || promptState.presets[0].id;
        if (sel.value !== want) sel.value = want;
        for (var i = 0; i < sel.options.length; i++) sel.options[i].disabled = false;
      } else {
        sel.style.display = "none";
      }
      btn.textContent = promptState.enabled ? "关闭" : "开启";
      btn.style.background = promptState.enabled ? "transparent" : "#1a1c1f";
      btn.style.color = promptState.enabled ? "#1a1c1f" : "#fff";
    }

    function applyStatus(j, keepHint) {
      if (!j || j.ok === false) {
        hint.textContent = "读取失败：" + ((j && j.error) || "本地接口不可用");
        return;
      }
      promptState.loaded = true;
      promptState.enabled = !!j.enabled;
      promptState.preset = j.preset || null;
      promptState.defaultPreset = j.defaultPreset || "";
      promptState.currentFile = j.currentFile || "";
      if (Array.isArray(j.presets)) {
        promptState.presets = j.presets;
        sel.innerHTML = "";
        j.presets.forEach(function (p) {
          var o = el("option", "", p.name + (p.tier ? "（" + p.tier + "）" : ""));
          o.value = p.id;
          o.title = (p.summary || "") + (p.target && p.target.length ? " · 适用 " + p.target.join("/") : "");
          sel.appendChild(o);
        });
      }
      if (!keepHint) hint.textContent = flashText() || PROMPT_HINT;
      paint();
    }

    function refresh() {
      promptJson().then(function (j) { applyStatus(j); }).catch(function () {
        hint.textContent = "读取失败：本地接口不可用";
      });
    }

    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (!promptState.loaded || busy) return;
      var next = !promptState.enabled;
      setBusy(true);
      promptState.flash = ""; promptState.flashUntil = 0;
      hint.textContent = "正在保存并热重启模型服务…";
      promptJson({ enabled: next, preset: sel.value }).then(function (j) {
        applyStatus(j, true);
        setFlash(afterText(j, next ? "已开启" : "已关闭"));
      }).catch(function () {
        setFlash("操作失败：本地接口不可用");
      }).then(function () { setBusy(false); });
    });

    sel.addEventListener("change", function () {
      if (!promptState.enabled || busy) return;
      var id = sel.value;
      setBusy(true);
      promptState.flash = ""; promptState.flashUntil = 0;
      hint.textContent = "正在切换并热重启模型服务…";
      promptJson({ enabled: true, preset: id }).then(function (j) {
        applyStatus(j, true);
        setFlash(afterText(j, "已切换"));
      }).catch(function () { setFlash("切换失败：本地接口不可用"); })
        .then(function () { setBusy(false); });
    });

    bar.appendChild(left); bar.appendChild(sel); bar.appendChild(btn); bar.appendChild(hint);
    refresh();
    return bar;
  }

  var promptBarTimer = null;
  function mountPromptBar() {
    var a = promptBarAnchor();
    var cur = document.getElementById("cx-prompt-bar");
    if (!a) { if (cur) cur.remove(); return; }
    if (cur && cur.parentElement === a.host) {
      // 已紧跟在副标题下面 → 不重复搬动（React 重渲染把节点换掉时才会重新插入）
      if (a.after ? cur.previousElementSibling === a.after : cur === a.host.firstElementChild) return;
    }
    if (!cur) cur = buildPromptBar();
    if (a.before) a.host.insertBefore(cur, a.before);
    else a.host.appendChild(cur);
  }
  function schedulePromptBar() {
    if (promptBarTimer) return;
    promptBarTimer = setTimeout(function () { promptBarTimer = null; mountPromptBar(); }, 200);
  }
  try {
    new MutationObserver(schedulePromptBar).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { /* noop */ }
  setInterval(mountPromptBar, 2500);

  /* ── 官方「模型提供商与网关」对话框增强（本机补丁） ─────────────────────────
   * ① 「API 密钥」密码框：官方只让填 env_key（环境变量名），密钥存到 ~/.codex/provider-keys.json
   *    （{ "ENV": { key, provider } }），主进程按归属注入 process.env[env_key]；当前供应商自动热重启。
   * ② 「模型列表」多行框：按供应商保存到 ~/.codex/provider-models.json，生成 catalog-<id>.json；
   *    该供应商为当前供应商时把 config.toml 顶层 model_catalog_json 指过去（并热重启），
   *    切换供应商时主进程在热重启前自动切换指针（__cxSyncCatalogBeforeRestart）。
   * ③ 环境变量名查重：env_key 已被别的供应商占用时阻止官方保存并提示，避免密钥混用。 */
  var PK = {
    dialog: null, envInput: null, input: null, status: null, clearBtn: null, field: null,
    env: "", draft: "", dirty: false, hasKey: false, busy: false, reSubmitting: false, inflight: null,
    flash: "", flashUntil: 0, envTimer: 0, seq: 0, boundForm: null, boundInput: null, boundDialog: null,
    lastActive: "", providerId: "", conflict: "", conflictUntil: 0
  };
  var PM = {
    dialog: null, field: null, input: null, status: null, inflight: null,
    providerId: "", saved: [], source: "", dirty: false, busy: false, seq: 0,
    flash: "", flashUntil: 0, nameTimer: 0
  };

  function pkValidEnv(name) {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name || "").trim());
  }

  /** 按 label 文本找对话框里的输入框（名称 / 基础 URL 等）。 */
  function pkFindInputByLabel(dialog, re) {
    if (!dialog) return null;
    var labels = dialog.querySelectorAll("label");
    for (var i = 0; i < labels.length; i++) {
      var txt = String(labels[i].textContent || "").trim();
      if (!re.test(txt)) continue;
      var forId = labels[i].getAttribute("for") || "";
      var inp = null;
      if (forId) {
        var all = dialog.querySelectorAll("input,textarea");
        for (var k = 0; k < all.length; k++) if (all[k].id === forId) { inp = all[k]; break; }
      }
      if (!inp && labels[i].parentElement) inp = labels[i].parentElement.querySelector("input,textarea");
      if (inp) return inp;
    }
    return null;
  }

  /** 当前对话框里的 名称 / 基础 URL（用来在主进程匹配 provider id）。 */
  function pkMeta() {
    var d = PK.dialog;
    var name = "", baseUrl = "";
    if (d) {
      var ni = pkFindInputByLabel(d, /^(名称|Name)$/i);
      if (ni) name = String(ni.value || "").trim();
      var ui = pkFindInputByLabel(d, /^(基础\s*URL|Base\s*URL)$/i);
      if (!ui) {
        var ins = d.querySelectorAll("input");
        for (var i = 0; i < ins.length; i++) {
          var ph = String(ins[i].getAttribute("placeholder") || "");
          if (/^https?:\/\//.test(ph)) { ui = ins[i]; break; }
        }
      }
      if (ui) baseUrl = String(ui.value || "").trim();
    }
    return { name: name, baseUrl: baseUrl };
  }

  function pkPaint() {
    if (!PK.status) return;
    var zh = PK.isZh !== false;
    var msg;
    var conflictOn = !!(PK.conflict && Date.now() < PK.conflictUntil);
    if (conflictOn) msg = PK.conflict;
    else if (PK.flash && Date.now() < PK.flashUntil) msg = PK.flash;
    else if (!pkValidEnv(PK.env)) msg = "";   // 环境变量名没填时不占位提示（按需求去掉该行文案）
    else if (PK.busy) msg = zh ? "正在保存密钥并注入环境变量…" : "Saving key and injecting env var…";
    else if (PK.dirty) msg = zh ? "密钥未保存（失焦或点“保存”时自动写入本机）" : "Unsaved key (saved locally on blur or Save)";
    else if (PK.hasKey) msg = zh ? "已保存密钥（本机注入环境变量 " + PK.env + "，不写入 config.toml）"
      : "Key saved (injected as " + PK.env + " locally; not written to config.toml)";
    else msg = zh ? "未保存密钥；留空则沿用系统环境变量" : "No key saved; leave blank to use the system env var";
    PK.status.textContent = msg;
    PK.status.setAttribute("data-state", PK.busy ? "busy" : conflictOn ? "error" : PK.hasKey ? "saved" : PK.dirty ? "dirty" : "empty");
    if (PK.clearBtn) PK.clearBtn.style.display = PK.hasKey ? "" : "none";
    if (PK.input) PK.input.disabled = !!PK.busy;
  }

  function pkFlash(text, ms) {
    PK.flash = text || "";
    PK.flashUntil = text ? Date.now() + (ms || 12000) : 0;
    pkPaint();
  }

  function pkLoad(env) {
    var seq = ++PK.seq;
    PK.hasKey = false;
    if (!pkValidEnv(env)) { pkPaint(); return; }
    pkPaint();
    var meta = pkMeta();
    var qs = "env=" + encodeURIComponent(env) + "&name=" + encodeURIComponent(meta.name || "") + "&baseUrl=" + encodeURIComponent(meta.baseUrl || "");
    fetch(API + "/provider-key?" + qs, { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (seq !== PK.seq) return;
        // 密钥若归属别的供应商（同一 env_key 被拿去填新供应商），不能显示成"本供应商已保存"
        PK.hasKey = !!(j && j.ok && j.hasKey && !j.ownedByOther);
        if (j && j.providerId) PK.providerId = String(j.providerId);
        if (j && j.ok && j.conflict) { PK.conflict = String(j.conflict); PK.conflictUntil = Date.now() + 20000; }
        else if (j && j.ok) { PK.conflict = ""; PK.conflictUntil = 0; }
        pkPaint();
      })
      .catch(function () {
        if (seq !== PK.seq) return;
        pkFlash(PK.isZh === false ? "Local API unavailable" : "本地接口不可用", 5000);
      });
  }

  function pkSyncEnvFromInput(force) {
    if (!PK.envInput) return;
    var env = String(PK.envInput.value || "").trim();
    if (env === PK.env) return;
    var prev = PK.env;
    PK.env = env;
    if (pkValidEnv(env)) {
      // 从一个有效名字改成另一个有效名字：旧密钥不通用，清空输入重新填
      if (prev && pkValidEnv(prev)) {
        PK.draft = ""; PK.dirty = false;
        if (PK.input) PK.input.value = "";
        PK.flash = ""; PK.flashUntil = 0;
      }
      pkLoad(env);
    } else {
      PK.seq++;
      PK.hasKey = false;
      pkPaint();
    }
  }

  function pkSave() {
    if (!PK.envInput || !PK.input) return Promise.resolve(false);
    // 同一时刻只允许一个保存请求：点官方「保存」时先失焦触发一次、紧接着提交又触发一次，
    // 旧版本会并发发两个 POST（后端连着重启两次模型服务），直接把官方保存搞挂。
    if (PK.inflight) return PK.inflight;
    var env = String(PK.envInput.value || "").trim();
    var key = String(PK.input.value || "").trim();
    if (!pkValidEnv(env) || !key) { pkPaint(); return Promise.resolve(false); }
    var meta = pkMeta();
    PK.env = env; PK.draft = key; PK.dirty = true;
    PK.busy = true; PK.flash = ""; PK.flashUntil = 0; pkPaint();
    var seq = ++PK.seq;
    var p = fetch(API + "/provider-key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ env: env, apiKey: key, name: meta.name || "", baseUrl: meta.baseUrl || "" })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (PK.inflight === p) PK.inflight = null;
      if (seq !== PK.seq) return false;
      PK.busy = false;
      if (j && j.ok) {
        PK.hasKey = true; PK.dirty = false; PK.conflict = ""; PK.conflictUntil = 0;
        if (j.providerId) PK.providerId = String(j.providerId);
        var zh = PK.isZh !== false;
        var msg;
        if (j.injected === false && !j.active) {
          msg = zh
            ? "已保存密钥到本机（归属 " + (j.providerId || "该供应商") + "，环境变量 " + env + "；保存供应商或切到它后生效）"
            : "Key saved locally for " + (j.providerId || "this provider") + "; env " + env + " gets injected when the provider is saved or selected";
        } else {
          msg = zh ? "已保存并注入环境变量 " + env : "Saved and injected " + env;
        }
        if (j.restarted) msg += zh ? "，模型服务已热重启生效" : "; model service restarted";
        else if (j.restartPending) msg += zh ? "，模型服务正在后台热重启…" : "; model service restarting…";
        else if (j.restartScheduled) msg += zh ? "，模型服务将自动热重启生效" : "; model service will restart automatically";
        else if (j.restartError) msg += (zh ? "，但热重启失败：" : "; restart failed: ") + j.restartError;
        else if (j.active === false && j.injected !== false) msg += zh ? "（切到该供应商或重启应用后生效）" : " (takes effect when selected/restarted)";
        pkFlash(msg, 15000);
        return true;
      }
      pkFlash((PK.isZh === false ? "Save failed: " : "保存失败：") + ((j && j.error) || (PK.isZh === false ? "unknown" : "未知错误")), 20000);
      return false;
    }).catch(function () {
      if (PK.inflight === p) PK.inflight = null;
      if (seq !== PK.seq) return false;
      PK.busy = false;
      pkFlash(PK.isZh === false ? "Save failed: local API unavailable" : "保存失败：本地接口不可用", 12000);
      return false;
    });
    PK.inflight = p;
    return p;
  }

  function pkClear() {
    if (!PK.envInput || PK.busy || PK.inflight) return;
    var env = String(PK.envInput.value || "").trim();
    if (!pkValidEnv(env)) return;
    var meta = pkMeta();
    PK.busy = true; PK.flash = ""; PK.flashUntil = 0; pkPaint();
    var seq = ++PK.seq;
    fetch(API + "/provider-key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ env: env, remove: true, name: meta.name || "", baseUrl: meta.baseUrl || "" })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (seq !== PK.seq) return;
      PK.busy = false;
      if (j && j.ok) {
        PK.hasKey = false; PK.dirty = false; PK.draft = ""; PK.conflict = ""; PK.conflictUntil = 0;
        if (PK.input) PK.input.value = "";
        var zh = PK.isZh !== false;
        var msg = zh ? "已清除本机保存的密钥" : "Saved key cleared";
        if (j.restartScheduled || j.restarted || j.restartPending) msg += zh ? "，模型服务将自动热重启生效" : "; model service will restart automatically";
        else if (j.restartError) msg += (zh ? "，但热重启失败：" : "; restart failed: ") + j.restartError;
        pkFlash(msg, 8000);
      } else pkFlash((PK.isZh === false ? "Clear failed: " : "清除失败：") + ((j && j.error) || ""), 12000);
    }).catch(function () {
      if (seq !== PK.seq) return;
      PK.busy = false;
      pkFlash(PK.isZh === false ? "Clear failed: local API unavailable" : "清除失败：本地接口不可用", 10000);
    });
  }

  function pkFindEnvField() {
    var dialogs = document.querySelectorAll('[role="dialog"]');
    for (var i = 0; i < dialogs.length; i++) {
      var d = dialogs[i];
      var labels = d.querySelectorAll("label");
      for (var j = 0; j < labels.length; j++) {
        var txt = String(labels[j].textContent || "").trim();
        if (!/^(API 密钥环境变量|API key environment variable)$/i.test(txt)) continue;
        var forId = labels[j].getAttribute("for") || "";
        var inp = null;
        if (forId) {
          var all = d.querySelectorAll("input");
          for (var k = 0; k < all.length; k++) if (all[k].id === forId) { inp = all[k]; break; }
        }
        if (!inp && labels[j].parentElement) inp = labels[j].parentElement.querySelector("input");
        if (!inp) continue;
        return { dialog: d, label: labels[j], input: inp, container: labels[j].parentElement, zh: /[\u4e00-\u9fff]/.test(txt) };
      }
    }
    return null;
  }

  function pkBuildField(envField) {
    var zh = envField.zh;
    var field = document.createElement("div");
    field.id = "cx-provider-key-field";
    field.className = envField.container.className;
    field.setAttribute("data-cx", "provider-key");

    var label = document.createElement("label");
    label.setAttribute("for", "cx-provider-key-input");
    label.className = envField.label.className;
    label.textContent = zh ? "API 密钥（本机保存并注入）" : "API key (stored locally & injected)";

    var input = document.createElement("input");
    input.id = "cx-provider-key-input";
    input.type = "password";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.className = envField.input.className;
    input.placeholder = zh ? "粘贴 API 密钥，本机保存并注入上面的环境变量（不写入 config.toml）" : "Paste API key; stored locally and injected into the env var above (not written to config.toml)";

    var status = document.createElement("div");
    status.id = "cx-provider-key-status";
    status.className = "text-xs text-secondary";
    status.setAttribute("role", "status");

    var row = document.createElement("div");
    row.className = "flex items-center gap-3";
    row.appendChild(status);
    var clearBtn = document.createElement("button");
    clearBtn.id = "cx-provider-key-clear";
    clearBtn.type = "button";
    clearBtn.className = "text-xs underline cursor-interaction";
    clearBtn.style.background = "transparent";
    clearBtn.style.border = "0";
    clearBtn.style.padding = "0";
    clearBtn.style.color = "inherit";
    clearBtn.style.opacity = ".65";
    clearBtn.textContent = zh ? "清除已保存密钥" : "Clear saved key";
    row.appendChild(clearBtn);

    field.appendChild(label);
    field.appendChild(input);
    field.appendChild(row);

    input.addEventListener("input", function () {
      PK.draft = input.value;
      PK.dirty = true;
      PK.flash = ""; PK.flashUntil = 0;
      pkPaint();
    });
    input.addEventListener("blur", function () {
      pkSyncEnvFromInput();
      var key = String(input.value || "").trim();
      if (key && PK.dirty) pkSave();
      else pkPaint();
    });
    clearBtn.addEventListener("click", function (e) {
      e.preventDefault(); e.stopPropagation();
      pkClear();
    });
    PK.isZh = zh;
    return field;
  }

  /** 环境变量名查重（主进程读 config.toml 其它供应商的 env_key + 已保存密钥归属）。 */
  function pkGuard(env, meta) {
    return fetch(API + "/provider-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ env: env, name: (meta && meta.name) || "", baseUrl: (meta && meta.baseUrl) || "" })
    }).then(function (r) { return r.json(); });
  }

  function pkResubmit(form) {
    PK.reSubmitting = true;
    try {
      if (typeof form.requestSubmit === "function") form.requestSubmit();
      else form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    } catch (err) { /* noop */ }
    setTimeout(function () { PK.reSubmitting = false; }, 800);
  }

  function pkBindForm(form) {
    if (!form || PK.boundForm === form) return;
    PK.boundForm = form;
    form.addEventListener("submit", function (e) {
      if (PK.reSubmitting) return;
      pkSyncEnvFromInput();
      var env = PK.envInput ? String(PK.envInput.value || "").trim() : "";
      if (!pkValidEnv(env)) return;   // 环境变量名没填/非法：交给官方校验
      e.preventDefault();
      e.stopImmediatePropagation();
      var meta = pkMeta();
      pkGuard(env, meta).then(function (res) {
        if (res && res.ok === false) {
          PK.conflict = res.error || (PK.isZh === false ? "Env var name is already used by another provider" : "环境变量名已被其他供应商使用");
          PK.conflictUntil = Date.now() + 20000;
          pkFlash(PK.conflict, 20000);
          return;
        }
        PK.conflict = ""; PK.conflictUntil = 0;
        var key = PK.input ? String(PK.input.value || "").trim() : "";
        var pKey = (key && (PK.dirty || !PK.hasKey)) ? pkSave() : Promise.resolve(true);
        pKey.then(function (ok) {
          if (!ok) return;
          return pmEnsureSaved().then(function (ok2) { if (ok2 === false) return; pkResubmit(form); });
        });
      }).catch(function () { pkResubmit(form); });
    }, true);
  }

  /* ── 模型列表（按供应商保存，切换时自动改 model_catalog_json） ── */
  function pmSplit(text) {
    var out = [], seen = {}, parts = String(text || "").split(/[\s,，;；]+/);
    for (var i = 0; i < parts.length; i++) {
      var s = parts[i].trim();
      if (!s || s.length > 200 || seen[s]) continue;
      var bad = false;
      for (var k = 0; k < s.length; k++) { var c = s.charCodeAt(k); if (c < 32 || c === 127) { bad = true; break; } }
      if (bad) continue;
      seen[s] = 1;
      out.push(s);
    }
    return out;
  }

  function pmPaint() {
    if (!PM.status) return;
    var zh = PK.isZh !== false;
    var msg;
    if (PM.flash && Date.now() < PM.flashUntil) msg = PM.flash;
    else if (PM.busy) msg = zh ? "正在保存模型列表…" : "Saving model list…";
    else if (PM.dirty) msg = zh ? "模型列表未保存（失焦或点官方「保存」时写入）" : "Unsaved model list (saved on blur or Save)";
    else if (PM.saved.length) msg = zh
      ? ("已保存 " + PM.saved.length + " 个模型" + (PM.providerId ? "（归属 " + PM.providerId + "）" : "") + "；选中该供应商时自动使用 catalog-" + (PM.providerId || "<id>") + ".json")
      : ("Saved " + PM.saved.length + " models" + (PM.providerId ? " for " + PM.providerId : "") + "; catalog-" + (PM.providerId || "<id>") + ".json is used automatically when selected");
    else if (PM.source === "current") msg = zh ? "尚未绑定到该供应商：当前 model_catalog_json 指向的目录对它是生效的；修改后保存即可绑定到它" : "Not bound to this provider yet; save a list to bind it";
    else msg = "";   // 未填写模型列表时不再占位提示（按需求去掉该行文案）
    PM.status.textContent = msg;
    PM.status.setAttribute("data-state", PM.busy ? "busy" : PM.dirty ? "dirty" : PM.saved.length ? "saved" : "empty");
    if (PM.input) PM.input.disabled = !!PM.busy;
  }

  function pmFlash(text, ms) {
    PM.flash = text || "";
    PM.flashUntil = text ? Date.now() + (ms || 14000) : 0;
    pmPaint();
  }

  function pmLoad() {
    var seq = ++PM.seq;
    var meta = pkMeta();
    var env = String(PK.envInput ? PK.envInput.value : PK.env || "").trim();
    var qs = "name=" + encodeURIComponent(meta.name || "") + "&baseUrl=" + encodeURIComponent(meta.baseUrl || "") + "&envKey=" + encodeURIComponent(env);
    fetch(API + "/provider-models?" + qs, { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (seq !== PM.seq) return;
        if (!j || !j.ok) return;
        PM.providerId = String(j.providerId || "");
        PM.source = String(j.source || "none");
        PM.saved = Array.isArray(j.models) ? j.models : [];
        if (PM.input && document.activeElement !== PM.input && !PM.dirty) PM.input.value = PM.saved.join("\n");
        pmPaint();
      })
      .catch(function () { if (seq === PM.seq) pmFlash(PK.isZh === false ? "Local API unavailable" : "本地接口不可用", 5000); });
  }

  function pmSave() {
    if (!PM.input) return Promise.resolve(false);
    if (PM.inflight) return PM.inflight;
    var meta = pkMeta();
    var models = pmSplit(PM.input.value);
    var env = String(PK.envInput ? PK.envInput.value : PK.env || "").trim();
    PM.busy = true; PM.flash = ""; PM.flashUntil = 0; pmPaint();
    var seq = ++PM.seq;
    var p = fetch(API + "/provider-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: meta.name || "", baseUrl: meta.baseUrl || "", envKey: env, models: models })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (seq !== PM.seq) return false;
      PM.busy = false; PM.inflight = null;
      if (j && j.ok) {
        PM.providerId = String(j.providerId || PM.providerId || "");
        PM.saved = models;
        PM.source = models.length ? "saved" : "none";
        PM.dirty = PM.input ? pmSplit(PM.input.value).join("\n") !== models.join("\n") : false;
        if (PM.input && document.activeElement !== PM.input && !PM.dirty) PM.input.value = models.join("\n");
        var zh = PK.isZh !== false;
        var msg;
        if (!models.length) msg = zh ? "已清空该供应商（" + (PM.providerId || meta.name) + "）的模型列表" : "Cleared model list for " + (PM.providerId || meta.name);
        else msg = zh ? ("已保存 " + models.length + " 个模型，仅对供应商「" + (PM.providerId || meta.name) + "」生效") : ("Saved " + models.length + " models for provider " + (PM.providerId || meta.name));
        if (j.active && j.pointed) {
          msg += zh ? "，已更新 model_catalog_json → " + j.catalog : "; model_catalog_json -> " + j.catalog;
          if (j.restarted) msg += zh ? "，模型服务已热重启生效" : "; model service restarted";
          else if (j.restartPending) msg += zh ? "，模型服务正在后台热重启…" : "; model service restarting…";
          else if (j.restartScheduled) msg += zh ? "，模型服务将自动热重启生效" : "; model service will restart automatically";
          else if (j.restartError) msg += (zh ? "，但热重启失败：" : "; restart failed: ") + j.restartError;
        } else if (j.active && j.catalogError) {
          msg += (zh ? "，但写入目录失败：" : "; catalog update failed: ") + j.catalogError;
        } else if (j.active && !j.pointed) {
          msg += zh ? "，当前已启用该供应商（model_catalog_json 已指向它的目录）" : "; provider already active with this catalog";
        } else if (models.length) {
          msg += zh ? "（切到该供应商时自动切换到它的模型目录）" : " (catalog switches automatically when this provider is selected)";
        }
        pmFlash(msg, 16000);
        return true;
      }
      pmFlash((PK.isZh === false ? "Save failed: " : "保存失败：") + ((j && j.error) || ""), 16000);
      return false;
    }).catch(function () {
      if (seq !== PM.seq) return false;
      PM.busy = false; PM.inflight = null;
      pmFlash(PK.isZh === false ? "Save failed: local API unavailable" : "保存失败：本地接口不可用", 12000);
      return false;
    });
    PM.inflight = p;
    return p;
  }

  /** 提交官方表单前：模型列表有改动就落盘（没动过就不动）。 */
  function pmEnsureSaved() {
    if (!PM.input) return Promise.resolve(true);
    var cur = pmSplit(PM.input.value);
    if (PM.inflight) return PM.inflight;
    if (!PM.dirty && cur.join("\n") === PM.saved.join("\n")) return Promise.resolve(true);
    return pmSave();
  }

  function pmBuildField(envField) {
    var zh = envField.zh;
    var field = document.createElement("div");
    field.id = "cx-provider-models-field";
    field.className = envField.container.className;
    field.setAttribute("data-cx", "provider-models");

    var label = document.createElement("label");
    label.setAttribute("for", "cx-provider-models-input");
    label.className = envField.label.className;
    label.textContent = zh ? "模型列表（每行一个模型名）" : "Model list (one model per line)";

    var input = document.createElement("textarea");
    input.id = "cx-provider-models-input";
    input.rows = 3;
    input.spellcheck = false;
    input.className = envField.input.className;
    input.placeholder = zh ? "例如：\ndeepseek-v4-pro\ndeepseek-flash\n（也可用逗号分隔；保存后仅对该供应商生效，切到它时自动更新 model_catalog_json）" : "e.g.\ndeepseek-v4-pro\ndeepseek-flash\n(comma separated ok; saved per provider and applied to model_catalog_json when selected)";

    var status = document.createElement("div");
    status.id = "cx-provider-models-status";
    status.className = "text-xs text-secondary";
    status.setAttribute("role", "status");

    field.appendChild(label);
    field.appendChild(input);
    field.appendChild(status);

    input.addEventListener("input", function () {
      PM.dirty = true;
      PM.flash = ""; PM.flashUntil = 0;
      pmPaint();
    });
    input.addEventListener("blur", function () {
      if (PM.dirty) pmSave();
      else pmPaint();
    });
    return field;
  }

  function pkEnsure() {
    var f = pkFindEnvField();
    if (!f) {
      // 字段不在（对话框关闭，或认证方式切到“无”）：移除注入节点并清状态
      var stale = document.querySelectorAll("#cx-provider-key-field,#cx-provider-models-field");
      for (var si = 0; si < stale.length; si++) { try { stale[si].remove(); } catch (e) { /* noop */ } }
      if (PK.field || PM.field || (PK.dialog && !document.body.contains(PK.dialog))) {
        PK.dialog = null; PK.envInput = null; PK.input = null; PK.status = null; PK.clearBtn = null; PK.field = null;
        PK.boundForm = null; PK.boundInput = null; PK.boundDialog = null; PK.env = ""; PK.draft = ""; PK.dirty = false;
        PK.hasKey = false; PK.busy = false; PK.inflight = null; PK.flash = ""; PK.flashUntil = 0; PK.seq++;
        PK.conflict = ""; PK.conflictUntil = 0; PK.providerId = "";
        PM.dialog = null; PM.field = null; PM.input = null; PM.status = null; PM.inflight = null;
        PM.providerId = ""; PM.saved = []; PM.source = ""; PM.dirty = false; PM.busy = false; PM.seq++;
        PM.flash = ""; PM.flashUntil = 0; clearTimeout(PM.nameTimer);
      }
      return;
    }
    var dialog = f.dialog;
    if (PK.dialog !== dialog) {
      PK.dialog = dialog;
      PK.env = String(f.input.value || "").trim();
      PK.draft = ""; PK.dirty = false; PK.hasKey = false; PK.busy = false; PK.inflight = null;
      PK.flash = ""; PK.flashUntil = 0; PK.reSubmitting = false;
      PK.boundInput = null; PK.boundForm = null; PK.boundDialog = null;
      PK.conflict = ""; PK.conflictUntil = 0; PK.providerId = "";
      PK.isZh = f.zh;
      PM.dialog = dialog; PM.field = null; PM.input = null; PM.status = null; PM.inflight = null;
      PM.providerId = ""; PM.saved = []; PM.source = ""; PM.dirty = false; PM.busy = false; PM.seq++;
      PM.flash = ""; PM.flashUntil = 0; clearTimeout(PM.nameTimer);
      pkLoad(PK.env);
      pmLoad();
    }
    if (PK.boundInput !== f.input) {
      PK.boundInput = f.input;
      f.input.addEventListener("input", function () {
        clearTimeout(PK.envTimer);
        PK.envTimer = setTimeout(function () { pkSyncEnvFromInput(); }, 350);
      });
      f.input.addEventListener("blur", function () { clearTimeout(PK.envTimer); pkSyncEnvFromInput(); });
    }
    if (PK.boundDialog !== dialog) {
      PK.boundDialog = dialog;
      // 名称 / URL / 环境变量变化时防抖重新解析供应商（新增供应商时填了名称后模型列表也能对应上）
      dialog.addEventListener("input", function (ev) {
        var t = ev.target;
        if (!t || t.id === "cx-provider-models-input" || t.id === "cx-provider-key-input") return;
        clearTimeout(PM.nameTimer);
        PM.nameTimer = setTimeout(function () {
          if (PK.dialog !== dialog) return;
          if (!PM.busy && !PM.inflight && !PM.dirty) pmLoad();
          if (!PK.dirty) pkSyncEnvFromInput();
        }, 400);
      }, true);
    }
    var parent = f.container.parentNode;
    var field = dialog.querySelector("#cx-provider-key-field");
    if (!field || field.parentNode !== parent || field.previousElementSibling !== f.container) {
      if (field) field.remove();
      field = pkBuildField(f);
      parent.insertBefore(field, f.container.nextSibling);
    }
    PK.field = field;
    PK.envInput = f.input;
    PK.input = field.querySelector("#cx-provider-key-input");
    PK.status = field.querySelector("#cx-provider-key-status");
    PK.clearBtn = field.querySelector("#cx-provider-key-clear");
    PK.isZh = f.zh;
    if (PK.input && document.activeElement !== PK.input) {
      var wantVal = PK.draft || "";
      if (PK.input.value !== wantVal) PK.input.value = wantVal;
    }
    var pmField = dialog.querySelector("#cx-provider-models-field");
    if (!pmField || pmField.previousElementSibling !== field) {
      if (pmField) pmField.remove();
      pmField = pmBuildField(f);
      field.parentNode.insertBefore(pmField, field.nextSibling);
      PM.input = null;
    }
    PM.field = pmField;
    PM.input = pmField.querySelector("#cx-provider-models-input");
    PM.status = pmField.querySelector("#cx-provider-models-status");
    if (PM.input && document.activeElement !== PM.input && !PM.dirty) {
      var wantModels = (PM.saved || []).join("\n");
      if (PM.input.value !== wantModels) PM.input.value = wantModels;
    }
    pkPaint();
    pmPaint();
    pkBindForm(f.dialog.querySelector("form"));
  }

  var pkTimer = null;
  function pkSchedule() {
    if (pkTimer) return;
    pkTimer = setTimeout(function () { pkTimer = null; try { pkEnsure(); } catch (e) { /* noop */ } }, 120);
  }
  try {
    new MutationObserver(pkSchedule).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["for", "id"] });
  } catch (e) { /* noop */ }
  setInterval(function () { try { pkEnsure(); } catch (e) { /* noop */ } }, 1200);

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

  setInterval(pollMood, 1200);
  setInterval(tickState, 1200);
  setTimeout(pollQuota, 3000);
  setTimeout(function () { loadQuotaPanel(false); }, 3500);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && quotaPanel && quotaPanel.getAttribute("data-on") === "1") closeQuotaPanel();
  });
  // 白龙：真正走动的帧循环（页面内）；独立窗口由 standaloneRoamTick -> /pet/window/glide 驱动
  try { requestAnimationFrame(roamFrame); } catch (e) { /* noop */ }

  window.__cxPetDebug = {
    play: play, idleVariety: idleVarietyTick, anims: anims, findAnim: findAnim,
    crawl: { begin: roamBeginStep, stop: roamStop, state: roam, sroam: sroam, pick: pickRoamPath },
    dock: { to: dockTo, clear: dockClear, reveal: dockReveal },
    read: markRead, hint: { show: showHint, hide: hideHint, text: hintText },
    sfx: sfx, state: state,
    pk: { ensure: pkEnsure, save: pkSave, clear: pkClear, state: PK, guard: pkGuard, meta: pkMeta, models: { save: pmSave, load: pmLoad, state: PM } }
  };

  if (document.body) boot();
  else document.addEventListener("DOMContentLoaded", function () { boot(); });
})();
