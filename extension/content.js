// DSH Page Bridge —— 读页面 + 执行操作
//
// 做两件事：
//  1. 把当前页推给本机 127.0.0.1:8765（正文变了才推，页面切换立刻推）；
//  2. 长轮询 /cmd 领操作指令（点击/填写/按键/滚动/跳转…），执行完回 /cmd/result。
//
// 只推「正在看的那一个标签」；页面在后台时不推也不领指令。
(() => {
  const BASE = "http://127.0.0.1:8765";
  const PUSH_INTERVAL = 5000;
  const CMD_WAIT = 25000;
  const VERSION = "1.5.0";

  let pushing = false;
  let lastKey = "";

  // ---------- 右下角小徽标：让人一眼看出扩展有没有真的插进这一页 ----------
  let badge = null;
  let badgeText = null;

  function ensureBadge() {
    if (badge && document.documentElement.contains(badge)) return badge;
    badge = document.createElement("div");
    badge.id = "__dsh_page_bridge_badge__";
    badge.style.cssText = [
      "position:fixed",
      "right:12px",
      "bottom:12px",
      "z-index:2147483647",
      "padding:4px 8px",
      "border-radius:6px",
      "font:12px/1.4 -apple-system,Segoe UI,sans-serif",
      "color:#fff",
      "background:#666",
      "opacity:0.85",
      "pointer-events:none",
      "box-shadow:0 1px 4px rgba(0,0,0,.3)"
    ].join(";");
    badgeText = document.createElement("span");
    badge.appendChild(badgeText);
    document.documentElement.appendChild(badge);
    return badge;
  }

  function setBadge(text, color) {
    try {
      ensureBadge();
      badgeText.textContent = `DSH ${VERSION} · ${text}`;
      badge.style.background = color;
    } catch {
      /* 页面极端情况插不进就算了 */
    }
  }

  const keyOf = (url, text) => `${url}|${text.length}|${text.slice(0, 80)}`;

  /**
   * 把同源 iframe 的 document 也收进来。
   *
   * 很多后台系统（比如超星）导航和正文都在 iframe 里，只看顶层 document
   * 只能拿到 79 个字的壳子，点「课程」也点不到真东西。
   * 跨域 iframe 读不到，会抛异常，直接跳过。
   */
  function allDocuments(doc = document, depth = 0, out = []) {
    out.push(doc);
    if (depth >= 3) return out;
    let frames = [];
    try {
      frames = [...doc.querySelectorAll("iframe,frame")];
    } catch {
      return out;
    }
    for (const frame of frames) {
      try {
        const inner = frame.contentDocument;
        if (inner && inner.documentElement) allDocuments(inner, depth + 1, out);
      } catch {
        /* 跨域，跳过 */
      }
    }
    return out;
  }

  function collectText() {
    const parts = [];
    for (const doc of allDocuments()) {
      try {
        const t = doc.body ? doc.body.innerText || "" : "";
        if (t.trim()) parts.push(t.trim());
      } catch {
        /* 忽略 */
      }
    }
    return parts.join("\n\n");
  }

  async function push(force = false) {
    if (pushing || document.visibilityState === "hidden") return;
    const text = collectText();
    if (text.trim().length < 5) return;
    const key = keyOf(location.href, text);
    if (!force && key === lastKey) return;

    pushing = true;
    try {
      const payload = {
        ts: Date.now(),
        title: document.title || "",
        url: location.href,
        text,
        html: (document.documentElement ? document.documentElement.outerHTML : "").slice(0, 300000)
      };
      // 网络请求交给后台 service worker 代发：
      // 页面上下文直接 fetch 127.0.0.1 会被 Chromium 的本地网络访问策略拦成 TypeError。
      const result = await sendToBackground({ type: "push", payload });
      if (result?.ok) {
        lastKey = key;
        setBadge("已推送到 DSH", "#2e7d32");
      } else {
        setBadge(`后台转发失败${result?.status ? ` ${result.status}` : ""}`, "#c62828");
      }
    } catch (err) {
      setBadge(`后台没响应（${String((err && err.message) || err).slice(0, 24)}）`, "#c62828");
    } finally {
      pushing = false;
    }
  }

  /** 给后台发消息，包一层 Promise（扩展被重载后 runtime 可能失效，这里会抛）。 */
  function sendToBackground(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (reply) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve(reply);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  // ---------- 操作执行 ----------

  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * 把所有「文字匹配」的候选都找出来（带位置），让调用方自己挑。
   *
   * 为什么要候选：一个页面里「课程」可能同时出现在左侧导航、顶部菜单、正文里，
   * 只取第一个经常点错地方。带上 rect 就能按"最左/最上"挑，按 index 挑也行。
   */
  function collectMatches(target, { selector = null } = {}) {
    const want = norm(target);
    const out = [];

    const push = (el, doc) => {
      let rect = { left: 0, top: 0, width: 0, height: 0 };
      try {
        rect = el.getBoundingClientRect();
      } catch {
        /* 忽略 */
      }
      out.push({
        el,
        doc,
        tag: el.tagName,
        cls: String(el.className || "").slice(0, 60),
        text: norm(el.innerText || el.value || el.getAttribute("aria-label") || "").slice(0, 40),
        href: el.getAttribute ? String(el.getAttribute("href") || "").slice(0, 80) : "",
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height)
      });
    };

    const docs = allDocuments();

    if (selector) {
      for (const doc of docs) {
        try {
          for (const el of doc.querySelectorAll(selector)) push(el, doc);
        } catch {
          /* 选择器非法就忽略 */
        }
      }
      return out;
    }

    if (!want) return out;
    const primary = "a,button,[role=button],input[type=submit],input[type=button],li,label";
    const secondary = "span,div,p,td,th,h1,h2,h3,h4";
    for (const sel of [primary, secondary]) {
      for (const doc of docs) {
        let nodes = [];
        try {
          nodes = [...doc.querySelectorAll(sel)];
        } catch {
          continue;
        }
        for (const el of nodes) {
          const t = norm(el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("title") || "");
          if (!t) continue;
          if (t === want || (t.includes(want) && t.length <= want.length + 12)) push(el, doc);
        }
      }
      if (out.length > 0) break; // 有精确/近似命中就不再往更泛的标签找
    }
    return out;
  }

  function byText(text) {
    const matches = collectMatches(text);
    return matches.length > 0 ? matches[0].el : null;
  }

  /** 找到元素后，往上爬到真正可点的那个（a / button / 带 onclick 的容器）。 */
  function clickableOf(el) {
    let node = el;
    for (let i = 0; i < 5 && node; i += 1) {
      if (node.tagName === "A" || node.tagName === "BUTTON") return node;
      if (node.getAttribute && (node.getAttribute("onclick") || node.getAttribute("role") === "button")) return node;
      node = node.parentElement;
    }
    return el;
  }

  /** 按命令挑一个元素：selector 优先，其次文字；支持 index / leftmost。 */
  function pickElement(cmd) {
    if (cmd.selector) {
      const bySel = collectMatches(cmd.target, { selector: cmd.selector });
      if (bySel.length === 0) return null;
      return applyPick(bySel, cmd).el;
    }
    if (!cmd.target) return null;
    const matches = collectMatches(cmd.target);
    if (matches.length === 0) return null;
    return applyPick(matches, cmd).el;
  }

  function applyPick(matches, cmd) {
    if (Number.isFinite(cmd.index) && cmd.index >= 0 && cmd.index < matches.length) {
      return matches[cmd.index];
    }
    if (cmd.leftmost) {
      return matches.reduce((a, b) => (b.left < a.left ? b : a), matches[0]);
    }
    return matches[0];
  }

  function locate(cmd) {
    if (!cmd.target && !cmd.selector) return null;
    if (!cmd.selector) {
      for (const doc of allDocuments()) {
        try {
          const el = doc.querySelector(cmd.target);
          if (el) return el;
        } catch {
          break; // 不是合法选择器，直接按文字找
        }
      }
    }
    return byText(cmd.target);
  }

  function pressKey(el, key) {
    const target = el || document.activeElement || document.body;
    const opts = { key, code: key, bubbles: true, cancelable: true };
    target.dispatchEvent(new KeyboardEvent("keydown", opts));
    target.dispatchEvent(new KeyboardEvent("keypress", opts));
    target.dispatchEvent(new KeyboardEvent("keyup", opts));
  }

  // 让 React/Vue 的受控输入组件认账：用原生 setter 赋值再派发 input 事件
  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function run(cmd) {
    const { op, text, times } = cmd;

    // 找候选：把页面上所有同名元素（带坐标/href）列出来，供调用方挑选
    if (op === "find") {
      const matches = collectMatches(cmd.target, { selector: cmd.selector });
      if (matches.length === 0) return `没有匹配「${cmd.target || cmd.selector}」的元素`;
      const lines = matches.slice(0, 12).map((m, i) => {
        const where = `x=${m.left},y=${m.top},${m.w}x${m.h}`;
        return `${i}. <${m.tag.toLowerCase()}>「${m.text}」${m.href ? ` href=${m.href}` : ""} ${where}${m.cls ? ` class=${m.cls}` : ""}`;
      });
      return `共 ${matches.length} 个候选：\n${lines.join("\n")}`;
    }

    if (op === "goto") {
      location.href = text;
      return `已跳转到 ${text}`;
    }
    if (op === "back") {
      history.back();
      return "已后退";
    }
    if (op === "reload") {
      location.reload();
      return "已重载";
    }
    if (op === "scroll") {
      const dir = (text || "down").toLowerCase();
      const n = Math.max(1, Math.min(20, Number(times) || 1));
      for (let i = 0; i < n; i += 1) {
        if (dir === "top") window.scrollTo({ top: 0 });
        else if (dir === "bottom") window.scrollTo({ top: document.body.scrollHeight });
        else if (dir === "up") window.scrollBy({ top: -window.innerHeight * 0.9 });
        else window.scrollBy({ top: window.innerHeight * 0.9 });
        await sleep(120);
      }
      return `已滚动 ${dir} × ${n}`;
    }
    if (op === "key") {
      const el = locate(cmd);
      pressKey(el, text || "Enter");
      return `已按下 ${text || "Enter"}`;
    }

    const el = pickElement(cmd);
    if (!el) return `没找到「${cmd.target || cmd.selector || ""}」——先用 op=find 看有哪些候选`;

    try {
      el.scrollIntoView({ block: "center" });
    } catch {
      /* iframe 里偶尔不支持 */
    }
    await sleep(60);

    if (op === "click") {
      const target = clickableOf(el);
      const href = target.getAttribute && target.getAttribute("href");
      const view = target.ownerDocument.defaultView;
      const rect = target.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const base = { bubbles: true, cancelable: true, view, clientX: cx, clientY: cy, button: 0 };

      // 完整指针序列：很多 SPA / 菜单组件只监听 pointerdown 或 mousedown，
      // 单纯 el.click() 它们根本不认。
      for (const [Ctor, types] of [
        [PointerEvent, ["pointerover", "pointerenter", "pointerdown", "pointerup"]],
        [MouseEvent, ["mouseover", "mouseenter", "mousemove", "mousedown", "mouseup"]]
      ]) {
        for (const type of types) {
          try {
            target.dispatchEvent(new Ctor(type, base));
          } catch {
            /* 老浏览器没有 PointerEvent，忽略 */
          }
        }
      }
      try {
        target.dispatchEvent(new MouseEvent("click", base));
      } catch {
        /* 忽略 */
      }
      const label = norm(target.innerText || target.value || cmd.target).slice(0, 40);
      return `已点击「${label}」${href ? `（href=${String(href).slice(0, 60)}）` : ""} @(${Math.round(cx)},${Math.round(cy)})`;
    }
    if (op === "hover") {
      for (const type of ["mouseover", "mouseenter", "mousemove"]) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
      }
      return "已悬停";
    }
    if (op === "type") {
      if (el.focus) el.focus();
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        setNativeValue(el, text ?? "");
      } else if (el.isContentEditable) {
        el.textContent = text ?? "";
        el.dispatchEvent(new InputEvent("input", { bubbles: true }));
      } else {
        return `「${cmd.target}」不是输入框`;
      }
      return `已填入 ${String(text ?? "").slice(0, 40)}`;
    }
    if (op === "select") {
      if (el.tagName !== "SELECT") return `「${cmd.target}」不是下拉框`;
      const want = norm(text);
      const opt = [...el.options].find((o) => norm(o.text) === want || norm(o.value) === want);
      if (!opt) return `下拉框里没有「${text}」`;
      el.value = opt.value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return `已选择「${opt.text}」`;
    }
    return `不认识的 op：${op}`;
  }

  // ---------- 接收指令（由后台 service worker 按 frame 逐个转发） ----------

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== "cmd") return false;
    const cmd = message.cmd || {};

    // 先判断这一帧里有没有目标元素：没有就立刻回 handled:false，
    // 让后台去问下一个 frame（跨域 iframe 的内容只在这一帧里看得到）。
    if (cmd.target || cmd.selector) {
      const probe = pickElement(cmd);
      if (!probe) {
        sendResponse({ handled: false });
        return false;
      }
    }

    (async () => {
      let ok = true;
      let result;
      try {
        result = await run(cmd);
      } catch (err) {
        ok = false;
        result = String((err && err.message) || err);
      }
      setBadge(ok ? "已执行一条指令" : "指令执行失败", ok ? "#2e7d32" : "#c62828");
      try {
        await sendToBackground({ type: "result", payload: { id: message.id, ok, result } });
      } catch {
        /* 后台没了就算了 */
      }
      sendResponse({ handled: true, ok, result });
      setTimeout(() => push(true), 400);
    })();
    return true; // 异步响应
  });

  // ---------- 启动 ----------
  for (const fn of ["pushState", "replaceState"]) {
    const orig = history[fn];
    if (typeof orig === "function") {
      history[fn] = function (...args) {
        const out = orig.apply(this, args);
        setTimeout(() => push(true), 300);
        return out;
      };
    }
  }
  window.addEventListener("popstate", () => setTimeout(() => push(true), 300));

  push(true);
  setInterval(() => push(false), PUSH_INTERVAL);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") push(true);
  });
  // 告诉后台"我在这一页"，后台据此把指令派给最近活跃的标签
  try {
    chrome.runtime.sendMessage({ type: "hello", url: location.href }, () => void chrome.runtime.lastError);
  } catch {
    /* 扩展上下文失效（比如刚被重载），下一轮 push 会重建 */
  }
})();
