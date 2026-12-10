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
    const input = document.querySelector("#input, textarea");
    if (!input) return false;
    if (typeof prefill === "string") {
      const prev = input.value;
      input.value = prefill;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      if (prev && prev !== prefill) {
        toastUndo({
          message: "已填入意图模板",
          durationMs: 5000,
          onUndo: () => {
            input.value = prev;
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.focus();
          },
        });
      }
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
      el("span", { text: "当前处于离线状态 — 消息将在恢复连接后可用，本地草稿已保留。" }),
      el("button", {
        type: "button",
        class: "ux-offline-retry",
        text: "重试连接",
        onclick: () => window.location.reload(),
      }),
    ]);
    document.body.prepend(offlineBanner);
  }
  window.addEventListener("online", syncOnlineState);
  window.addEventListener("offline", syncOnlineState);

  // 3. Command Palette (Keyboard-first & command-driven)
  const COMMANDS = [
    {
      id: "new-chat",
      title: "新建对话",
      hint: "从空白上下文开始一个新任务",
      shortcut: "Alt+N",
      keywords: "new chat conversation 新建 对话",
      run: () => clickIfPresent(["#newChat"]),
    },
    {
      id: "focus-input",
      title: "聚焦输入框",
      hint: "直接开始输入指令",
      shortcut: "/",
      keywords: "focus input composer 输入",
      run: () => focusComposer(),
    },
    {
      id: "search-chats",
      title: "搜索历史对话",
      hint: "按关键词过滤左侧对话列表",
      shortcut: "",
      keywords: "search chat history 搜索 历史",
      run: () => {
        const box = document.getElementById("chatSearch");
        if (box) box.focus();
      },
    },
    {
      id: "open-settings",
      title: "打开设置与沙箱状态",
      hint: "查看模型、Docker 持久容器与安全策略",
      shortcut: `${MOD}+,`,
      keywords: "settings sandbox docker model 设置 沙箱",
      run: () => clickIfPresent(["#settingsBtn"]),
    },
    {
      id: "manage-bots",
      title: "管理 Bot 与独立电脑",
      hint: "创建、编辑或切换 Bot 身份与工作区",
      shortcut: "",
      keywords: "bots manage agent computer 助手 管理",
      run: () => clickIfPresent(["#botManage", "#botSwitchBtn"]),
    },
    {
      id: "open-inbox",
      title: "打开收件箱与审批",
      hint: "查看待处理审批、提醒和异步通知",
      shortcut: "",
      keywords: "inbox approvals notifications 收件箱 审批",
      run: () => clickIfPresent(["#inboxBtn"]),
    },
    {
      id: "toggle-theme",
      title: "切换深浅主题",
      hint: "在明亮与暗色外观之间切换",
      shortcut: "",
      keywords: "theme dark light 主题 深色 浅色",
      run: () => clickIfPresent(["#themeToggle"]),
    },
    {
      id: "intent-audit",
      title: "意图：检查沙箱与当前 Bot 电脑状态",
      hint: "询问当前隔离模式、网络策略和可用工具",
      shortcut: "",
      keywords: "sandbox status docker bot computer 沙箱 状态",
      run: () => focusComposer("请调用 sandbox_status 检查当前沙箱隔离模式、工作区路径和网络策略。"),
    },
    {
      id: "intent-doc",
      title: "意图：整理文档并导出 PDF",
      hint: "使用容器内 pandoc / LibreOffice 转换工作区文档",
      shortcut: "",
      keywords: "document pdf pandoc libreoffice 文档 转换",
      run: () => focusComposer("请列出工作区里的 Markdown/Office 文档，并帮我把指定文档转换为 PDF。"),
    },
    {
      id: "intent-web",
      title: "意图：抓取网页并生成结构化摘要",
      hint: "安全抓取公开网页并提炼要点",
      shortcut: "",
      keywords: "web fetch browser summary 网页 摘要",
      run: () => focusComposer("请抓取这个网页并整理成 3 点核心结论与行动建议：https://"),
    },
    {
      id: "reload-page",
      title: "刷新状态",
      hint: "重新同步后端会话与服务健康状态",
      shortcut: "",
      keywords: "refresh reload 刷新 同步",
      run: () => window.location.reload(),
    },
  ];

  let paletteBackdrop = null;
  let selectedIndex = 0;
  let filteredCommands = COMMANDS.slice();

  function closePalette() {
    if (!paletteBackdrop) return;
    paletteBackdrop.remove();
    paletteBackdrop = null;
  }

  function openPalette() {
    if (paletteBackdrop) {
      closePalette();
      return;
    }
    selectedIndex = 0;
    filteredCommands = COMMANDS.slice();

    const searchInput = el("input", {
      type: "text",
      class: "ux-palette-input",
      placeholder: `输入指令或意图…（↑↓ 选择，Enter 执行，Esc 关闭）`,
      "aria-label": "命令面板搜索",
    });
    const list = el("div", { class: "ux-palette-list", role: "listbox" });

    function renderList() {
      list.innerHTML = "";
      if (filteredCommands.length === 0) {
        list.appendChild(
          el("div", { class: "ux-palette-empty", text: "没有匹配的指令，按 Enter 直接将该文本填入输入框。" }),
        );
        return;
      }
      filteredCommands.forEach((cmd, idx) => {
        const item = el(
          "button",
          {
            type: "button",
            class: `ux-palette-item${idx === selectedIndex ? " is-active" : ""}`,
            role: "option",
            "aria-selected": idx === selectedIndex ? "true" : "false",
            onclick: () => {
              closePalette();
              cmd.run();
            },
          },
          [
            el("div", { class: "ux-palette-item-main" }, [
              el("span", { class: "ux-palette-item-title", text: cmd.title }),
              el("span", { class: "ux-palette-item-hint", text: cmd.hint }),
            ]),
            cmd.shortcut ? el("kbd", { class: "ux-kbd", text: cmd.shortcut }) : null,
          ],
        );
        list.appendChild(item);
      });
    }

    searchInput.addEventListener("input", () => {
      const q = searchInput.value.trim().toLowerCase();
      filteredCommands = q
        ? COMMANDS.filter((c) => `${c.title} ${c.hint} ${c.keywords}`.toLowerCase().includes(q))
        : COMMANDS.slice();
      selectedIndex = 0;
      renderList();
    });

    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        selectedIndex = filteredCommands.length ? (selectedIndex + 1) % filteredCommands.length : 0;
        renderList();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        selectedIndex = filteredCommands.length
          ? (selectedIndex - 1 + filteredCommands.length) % filteredCommands.length
          : 0;
        renderList();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const chosen = filteredCommands[selectedIndex];
        const raw = searchInput.value.trim();
        closePalette();
        if (chosen) chosen.run();
        else if (raw) focusComposer(raw);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePalette();
      }
    });

    const dialog = el("div", { class: "ux-palette-dialog", role: "dialog", "aria-modal": "true" }, [
      el("div", { class: "ux-palette-header" }, [searchInput, el("kbd", { class: "ux-kbd", text: "Esc" })]),
      list,
      el("div", { class: "ux-palette-footer" }, [
        el("span", { text: `快捷键：${MOD}+K 打开面板 · Alt+N 新建对话` }),
      ]),
    ]);

    paletteBackdrop = el(
      "div",
      {
        class: "ux-palette-backdrop",
        onclick: (e) => {
          if (e.target === paletteBackdrop) closePalette();
        },
      },
      [dialog],
    );

    renderList();
    document.body.appendChild(paletteBackdrop);
    searchInput.focus();
  }

  // Global keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    const tag = (e.target?.tagName || "").toLowerCase();
    const inEditable = tag === "input" || tag === "textarea" || e.target?.isContentEditable;

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openPalette();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && activeUndo && !inEditable) {
      e.preventDefault();
      clearTimeout(activeUndo.timer);
      activeUndo.node.remove();
      const fn = activeUndo.onUndo;
      activeUndo = null;
      fn?.();
      return;
    }
    if (e.altKey && e.key.toLowerCase() === "n") {
      e.preventDefault();
      clickIfPresent(["#newChat"]);
      return;
    }
    if (e.key === "/" && !inEditable && !paletteBackdrop) {
      e.preventDefault();
      focusComposer();
      return;
    }
    if (e.key === "Escape" && paletteBackdrop) {
      e.preventDefault();
      closePalette();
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
    observer.observe(document.body, { childList: true, subtree: true });
  });

  window.NovaUX = {
    openPalette,
    closePalette,
    toastUndo,
    focusComposer,
  };
})();
