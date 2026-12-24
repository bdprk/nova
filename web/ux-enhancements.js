/**
 * Nova UX Enhancements
 * Implements:
 *  - Keyboard-first & command palette (Ctrl/Cmd+K, Esc, Alt+N)
 *  - Undo over confirm (timed undo toast bar with Ctrl+Z)
 *  - Edge states (offline banner + one-click retry)
 *  - Self-explanatory sandbox tooltips & progressive disclosure
 *  - Context-aware, intent-driven starter prompts
 *  - Optimistic UI feedback
 */
(() => {
  if (typeof window === "undefined" || window.__novaUxLoaded) return;
  window.__novaUxLoaded = true;

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
  const MOD = isMac ? "⌘" : "Ctrl";

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
    for (const c of children) {
      if (typeof c === "string") node.appendChild(document.createTextNode(c));
      else if (c) node.appendChild(c);
    }
    return node;
  }

  function clickIfPresent(selectors) {
    for (const sel of selectors) {
      const target = document.querySelector(sel);
      if (target && typeof target.click === "function") {
        target.click();
        return true;
      }
    }
    return false;
  }

  function focusComposer(prefill) {
    const input = document.getElementById("input");
    if (!input || input.disabled) return false;
    if (typeof prefill === "string") {
      input.value = input.value ? input.value + "\n" + prefill : prefill;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    input.focus();
    return true;
  }

  // 1. Undo-over-confirm timed toast
  let activeUndo = null;
  function toastUndo({ message, durationMs = 5000, onUndo, onCommit }) {
    if (activeUndo) {
      clearTimeout(activeUndo.timer);
      activeUndo.node.remove();
      activeUndo.onCommit?.();
      activeUndo = null;
    }
    const host = document.getElementById("toasts") || document.body;
    const progress = el("div", { class: "ux-undo-progress" });
    progress.style.animationDuration = `${durationMs}ms`;

    const undoBtn = el("button", {
      type: "button",
      class: "ux-undo-btn",
      text: `撤销 (${MOD}+Z)`,
      onclick: () => {
        if (!activeUndo) return;
        clearTimeout(activeUndo.timer);
        activeUndo.node.remove();
        const fn = activeUndo.onUndo;
        activeUndo = null;
        fn?.();
      },
    });

    const node = el("div", { class: "ux-undo-toast", role: "status" }, [
      el("span", { class: "ux-undo-msg", text: message }),
      undoBtn,
      progress,
    ]);
    host.appendChild(node);

    const timer = setTimeout(() => {
      node.remove();
      activeUndo = null;
      onCommit?.();
    }, durationMs);

    activeUndo = { node, timer, onUndo, onCommit };
  }

  // 2. Offline / edge-state banner
  let offlineBanner = null;
  function syncOnlineState() {
    if (navigator.onLine) {
      if (offlineBanner) {
        offlineBanner.remove();
        offlineBanner = null;
      }
      return;
    }
    if (offlineBanner) return;
    offlineBanner = el("div", { class: "ux-offline-banner", role: "alert" }, [
      el("span", { text: "网络已断开，恢复后会自动重连。请保留此页面，避免丢失草稿。" }),
      el("button", {
        type: "button",
        class: "ux-offline-retry",
        text: "知道了",
        onclick: () => offlineBanner?.remove(),
      }),
    ]);
    document.body.prepend(offlineBanner);
  }
  window.addEventListener("online", syncOnlineState);
  window.addEventListener("offline", syncOnlineState);

  // Search titles locally, with an explicit option for full message search.
  // Never store chat content or a search index outside this document.
  const commands = [
    ["新对话", "#newChat", "new chat", "Alt N"],
    ["搜索消息", "#chatSearch", "search history 历史记录 对话", MOD + " ⇧ F"],
    ["工作区", '[data-drawer="workspace"]', "files workspace 文件"],
    ["画布", '[data-drawer="canvases"]', "canvas 页面"],
    ["收件箱", "#inboxBtn", "inbox 审批 通知"],
    ["执行记录", "#recorderBtn", "timeline recorder 飞行记录 工具 分叉"],
    ["管理助手", "#botManage", "bot agent 群聊 机器人"],
    ["提醒", '[data-drawer="reminders"]', "reminders 待办"],
    ["目标", '[data-drawer="goals"]', "goals"],
    ["渠道", '[data-drawer="channels"]', "channels"],
    ["记忆", '[data-drawer="memory"]', "memory"],
    ["技能", '[data-drawer="skills"]', "skills"],
    ["设置", "#settingsBtn", "settings 模型 API MCP 权限", MOD + " ,"],
    ["切换深浅主题", "#themeToggle", "theme dark light 外观 深色 浅色"],
  ];
  const quickKey = document.querySelector("#quickOpen kbd");
  if (quickKey) quickKey.textContent = MOD + " K";
  let palette = null;

  function closePalette() {
    if (!palette) return;
    palette.close();
    palette.remove();
    palette = null;
  }

  function openPalette() {
    if (palette || !document.querySelector("#authGate[hidden]") || document.querySelector("dialog[open]")) return;
    if (document.querySelector(".sidebar-open")) document.getElementById("sidebarClose").click();
    const recent = Array.from(document.querySelectorAll("#chatList .chat-item"), (row) => ({
      title: row.querySelector(".chat-title")?.textContent || "未命名对话",
      type: row.classList.contains("has-draft") ? "草稿" : "对话",
      keywords: "对话 chat",
      run: () => Array.from(document.querySelectorAll("#chatList .chat-item"))
        .find((item) => item.dataset.id === row.dataset.id)?.click(),
    }));
    const actions = commands.map(([title, selector, keywords, shortcut]) => ({
      title, keywords, shortcut, selector,
      run: () => clickIfPresent([selector]),
    }));
    const prompts = [
      { title: "整理文档并导出 PDF", keywords: "文档 pdf", type: "草稿", run: () => focusComposer("请帮我把指定文档整理并转换为 PDF。") },
      { title: "提炼网页要点", keywords: "web 网页 摘要", type: "草稿", run: () => focusComposer("帮我提炼这个网页的要点和行动建议：https://") },
    ];
    const input = el("input", {
      type: "text", autocomplete: "off", role: "combobox", class: "ux-palette-input",
      placeholder: "查找对话、功能或指令", "aria-label": "快速查找", "aria-autocomplete": "list",
      "aria-expanded": "true", "aria-controls": "quickResults",
    });
    const list = el("div", { class: "ux-palette-list", id: "quickResults", role: "listbox" });
    let index = 0;
    let rows = [];
    function choose(i) {
      const prev = list.children[index];
      prev?.classList.remove("is-active");
      prev?.setAttribute("aria-selected", "false");
      index = (i + rows.length) % rows.length;
      const next = list.children[index];
      if (!next) return;
      next.classList.add("is-active");
      next.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", next.id);
      next.scrollIntoView({ block: "nearest" });
    }
    function activate(i) {
      const row = rows[i];
      if (!row) return;
      closePalette();
      row.run();
    }
    function render() {
      const value = input.value.trim();
      const q = value.toLowerCase();
      const match = (item) => (item.title + " " + item.keywords).toLowerCase().includes(q);
      rows = q
        ? [...recent.filter(match).slice(0, 12), ...actions.filter(match), ...prompts.filter(match),
           { title: "搜索消息中的「" + value + "」", type: "全文", run: () => {
             document.getElementById("chatSearch").click();
             const field = document.getElementById("searchQuery");
             if (!field) return;
             field.value = value;
             field.dispatchEvent(new Event("input", { bubbles: true }));
             field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
           }},
           { title: "放入输入框", type: "草稿", run: () => focusComposer(value) }]
        : [...actions.slice(0, 2), ...recent.slice(0, 4), ...actions.slice(2), ...prompts];
      list.replaceChildren();
      rows.forEach((item, i) => {
        const icon = item.selector && document.querySelector(item.selector + " svg")?.cloneNode(true);
        const prefix = el("span", { class: "quick-icon", "aria-hidden": "true" });
        if (icon) prefix.append(icon);
        else prefix.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-8l-6 3v-4a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3Z"/></svg>';
        const row = el("button", {
          type: "button", id: "quickResult" + i, class: "ux-palette-item", role: "option",
          "aria-selected": "false", tabindex: "-1", onclick: () => activate(i),
        }, [prefix, el("span", { class: "ux-palette-item-title", text: item.title }),
          item.shortcut ? el("kbd", { class: "ux-kbd", text: item.shortcut }) : el("small", { text: item.type || "" })]);
        list.append(row);
      });
      list.scrollTop = 0;
      choose(0);
    }
    input.addEventListener("input", render);
    input.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        choose(index + (event.key === "ArrowDown" ? 1 : -1));
      } else if (event.key === "Enter") {
        event.preventDefault();
        activate(index);
      }
    });
    const close = el("button", { type: "button", class: "ux-kbd", text: "Esc", "aria-label": "关闭", onclick: closePalette });
    palette = el("dialog", { class: "ux-palette-dialog", "aria-label": "快速查找" }, [
      el("div", { class: "ux-palette-header" }, [input, close]), list,
      el("div", { class: "ux-palette-footer", text: "↑ ↓ 选择　 ↵ 打开" }),
    ]);
    palette.addEventListener("cancel", (event) => { event.preventDefault(); closePalette(); });
    palette.addEventListener("click", (event) => {
      if (event.target === palette) closePalette();
    });
    document.body.append(palette);
    render();
    palette.showModal();
    input.focus();
  }

  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || !document.querySelector("#authGate[hidden]")) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (palette) {
      if (mod && key === "k") {
        e.preventDefault();
        closePalette();
      }
      return;
    }
    if (document.querySelector('dialog[open], #canvasViewer:not([hidden]), #drawer.is-open')) return;
    const editable = e.target?.matches?.("input, textarea, select") || e.target?.isContentEditable;
    if (mod && key === "k") {
      e.preventDefault();
      openPalette();
    } else if (mod && key === ",") {
      e.preventDefault();
      clickIfPresent(["#settingsBtn"]);
    } else if (mod && key === "z" && activeUndo && !editable) {
      e.preventDefault();
      activeUndo.node.querySelector(".ux-undo-btn")?.click();
    } else if (e.altKey && key === "n" && !e.repeat) {
      e.preventDefault();
      clickIfPresent(["#newChat"]);
    } else if (key === "/" && !editable && !mod && !e.altKey) {
      e.preventDefault();
      focusComposer();
    }
  });

  // 4. Self-explanatory sandbox badge tooltips
  function enrichSandboxBadges() {
    document.querySelectorAll(".sandbox-badge").forEach((badge) => {
      if (badge.dataset.uxEnriched) return;
      badge.dataset.uxEnriched = "1";
      const txt = (badge.textContent || "").trim();
      if (txt.includes("Docker")) {
        badge.title = "每个 Bot 运行在独立的常驻 Docker 容器内，仅挂载工作区与独立 home 卷，不接触宿主机凭证。";
      } else if (txt.includes("关闭")) {
        badge.title = "命令执行已关闭（最安全默认）。如需启用容器执行，请在服务端配置 NOVA_SANDBOX=docker。";
      } else if (txt.includes("本地")) {
        badge.title = "警告：本地模式直接在宿主机执行命令，无容器隔离，仅建议单人本机开发使用。";
      }
    });
  }

  // Observe DOM lightly for sandbox badges
  const observer = new MutationObserver(() => enrichSandboxBadges());
  window.addEventListener("DOMContentLoaded", () => {
    syncOnlineState();
    enrichSandboxBadges();
    const drawer = document.getElementById("drawerBody");
    if (drawer) observer.observe(drawer, { childList: true, subtree: true });
  });

  window.NovaUX = {
    openPalette,
    closePalette,
    toastUndo,
    focusComposer,
  };
})();
