/* nova web client — no framework, no build step. */
(() => {
  "use strict";

  // MyGo injects this before the page scripts; the desktop draws a single
  // brand row and hides the duplicate sidebar brand. `window.mygo` is the
  // bridge itself, kept as a fallback if the preload flag is stripped.
  if (window.__novaDesktop === true || window.mygo) {
    document.body.classList.add("desktop-shell");
  }

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  // Session lives in HttpOnly cookies; the CSRF token is the only secret in JS.
  const auth = { csrf: "", user: null };

  function csrfCookie() {
    const match = document.cookie.match(/(?:^|;\s*)nova_csrf=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : "";
  }

  async function authRequest(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    // FormData must keep the browser's multipart boundary; forcing JSON here
    // makes the server reject a valid drop with "No file was dropped".
    if (options.body !== undefined && !(options.body instanceof FormData)) {
      headers["content-type"] = "application/json";
    }
    const csrf = auth.csrf || csrfCookie();
    if (csrf) headers["x-nova-csrf"] = csrf;
    const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = { error: text };
    }
    if (!response.ok) {
      const error = new Error(payload?.error || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  const state = {
    health: null,
    speaker: null,
    handoffs: [],
    models: [],
    conversations: [],
    activeId: null,
    entries: [],
    entryMap: new Map(),
    rendered: new Set(),
    feedback: { items: [], byEntry: new Map() },
    oldestId: null,
    hasMore: false,
    docs: {},
    live: null,
    busy: false,
    pendingSend: false,
    runStartedAt: 0,
    runTicker: null,
    fullRender: false,
    activeStream: null,
    globalStream: null,
    streamOpen: false,
    globalOpen: false,
    notifications: { items: [] },
    reminders: { items: [] },
    routines: { items: [] },
    goals: { items: [] },
    approvals: { items: [] },
    memory: { facts: [], items: [] },
    bots: [],
    groups: [],
    botEditing: null,
    groupEditing: null,
    botMenuOpen: false,
    channels: [],
    channelOpen: null,
    channelLinks: [],
    skills: [],
    skillDrafts: [],
    mcp: [],
    policy: null,
    sandbox: null,
    usage: null,
    adminUsers: [],
    search: { query: "", hits: [], scanned: 0, busy: false },
    archivedOpen: false,
    workspace: {
      path: "",
      entries: [],
      file: null,
      busy: false,
      loaded: false,
      editing: false,
      draft: "",
      search: { query: "", matches: [], filesScanned: 0, truncated: false, busy: false },
      preview: false,
    },
    knownNotifications: new Set(),
    canvases: { items: [], busy: false, loaded: false },
    canvasView: { open: false, id: null, title: "", opener: null },
    drawer: null,
    drawerTrigger: null,
    settingsTab: "general",
    permissionMode: "ask",
    pendingRender: false,
    drafts: new Map(),
    loadVersion: 0,
    creating: false,
    lastDay: null,
    turnTools: [],
    recorderEntry: null,
  };

  const els = {
    app: $("#app"),
    sidebar: $("#sidebar"),
    chatList: $("#chatList"),
    archivedList: $("#archivedList"),
    archivedToggle: $("#archivedToggle"),
    archivedLabel: $("#archivedLabel"),
    chatTitle: $("#chatTitle"),
    messageList: $("#messageList"),
    messages: $("#messages"),
    emptyState: $("#emptyState"),
    emptyRobot: $("#emptyRobot"),
    emptyWordmark: $("#emptyWordmark"),
    input: $("#input"),
    composerMembers: $("#composerMembers"),
    composerBox: $("#composerBox"),
    composerDrop: $("#composerDrop"),
    sendBtn: $("#sendBtn"),
    voiceBtn: $("#voiceBtn"),
    stopBtn: $("#stopBtn"),
    modelSelect: $("#modelSelect"),
    modelMenuBtn: $("#modelMenuBtn"),
    modelButtonLabel: $("#modelButtonLabel"),
    modelMenu: $("#modelMenu"),
    permissionModeBtn: $("#permissionModeBtn"),
    permissionModeLabel: $("#permissionModeLabel"),
    permissionModeIcon: $("#permissionModeIcon"),
    permissionMenu: $("#permissionMenu"),
    compactBtn: $("#compactBtn"),
    statusDot: $("#statusDot"),
    statusLabel: $("#statusLabel"),
    statusBtn: $("#settingsBtn"),
    memoryCount: $("#memoryCount"),
    reminderCount: $("#reminderCount"),
    routineCount: $("#routineCount"),
    goalCount: $("#goalCount"),
    channelCount: $("#channelCount"),
    skillCount: $("#skillCount"),
    canvasCount: $("#canvasCount"),
    notificationCount: $("#notificationCount"),
    drawer: $("#drawer"),
    drawerTitle: $("#drawerTitle"),
    drawerBody: $("#drawerBody"),
    overlay: $("#overlay"),
    canvasViewer: $("#canvasViewer"),
    canvasFrame: $("#canvasFrame"),
    canvasTitle: $("#canvasViewerTitle"),
    canvasOpenTab: $("#canvasOpenTab"),
    canvasClose: $("#canvasClose"),
    toasts: $("#toasts"),
    activity: $("#activity"),
    runLabel: $("#runLabel"),
    jump: $("#jumpLatest"),
    approvalBar: $("#approvalBar"),
    topbar: $("#topbar"),
    nav: $("#nav"),
    navPill: $("#navPill"),
    chatSearch: $("#chatSearch"),
    srStatus: $("#srStatus"),
    botRail: $("#botRail"),
    botList: $("#botList"),
    botManage: $("#botManage"),
    botSwitch: $("#botSwitch"),
    botSwitchBtn: $("#botSwitchBtn"),
    botSwitchAvatar: $("#botSwitchAvatar"),
    botSwitchList: $("#botSwitchList"),
    botSwitchLabel: $("#botSwitchLabel"),
  };

  const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  const dayFmt = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
  const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const ICON_PATHS = {
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    archive: '<path d="M3 5h18v4H3zM5 9v10h14V9M10 13h4"/>',
    reply: '<path d="m10 5-7 6 7 6v-4c6 0 8 1 11 5-1-7-4-10-11-10z"/>',
    trash: '<path d="M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13"/>',
    clock: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 1.5"/>',
    arrow: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    repeat: '<path d="M4 8h12a4 4 0 0 1 4 4v0"/><path d="M7 5L4 8l3 3"/><path d="M20 16H8a4 4 0 0 1-4-4v0"/><path d="M17 19l3-3-3-3"/>',
    target: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>',
    layout: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9.5h17M9.5 9.5v10"/>',
    chevron: '<path d="M9 6l6 6-6 6"/>',
  };

  const CHANNEL_ACCENTS = {
    feishu: "#3370ff",
    telegram: "#229ed9",
    discord: "#5865f2",
    dingtalk: "#1677ff",
    qq: "#12b7f5",
    wechat: "#07c160",
    whatsapp: "#25d366",
  };

  function iconSvg(name) {
    return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`;
  }

  // Audit rows are read by a person, not by a log parser. Unknown actions keep
  // their raw name so a new server-side action is visible before it is labelled.
  // A scope is the answer to "who can recall this later", so the drawer names
  // the audience rather than the storage key.
  const SCOPE_LABELS = {
    account: "全账号",
    bot: "仅 Bot",
    group: "仅群聊",
    conversation: "仅本对话",
    // Older items still carry the pre-multi-bot name; show it as the account
    // scope it means instead of a raw `global`.
    global: "全账号",
  };

  function scopeLabel(scope) {
    return SCOPE_LABELS[scope] || scope;
  }

  const AUDIT_LABELS = {
    login: "登录",
    login_failed: "登录失败",
    logout: "退出登录",
    session_start: "会话开始",
    session_end: "会话结束",
    register: "注册账号",
    shard_created: "创建工作区",
    legacy_data_adopted: "接管旧数据",
    reset_password: "重置密码",
    disable: "禁用账号",
    enable: "启用账号",
    registration_toggle: "注册开关",
    model_config: "模型配置",
    model_test: "模型测试",
    host_close: "关闭工作区进程",
  };

  function auditLabel(action) {
    return AUDIT_LABELS[action] || action;
  }

  function prefersReducedMotion() {
    return document.documentElement.dataset.motion === "reduce" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function canUseViewTransition() {
    return Boolean(document.startViewTransition) && document.visibilityState === "visible" && !prefersReducedMotion();
  }

  // Pin the reading position only while the reader is following the answer.
  // Both markdown reflow and changes to the composer can resize the viewport.
  let following = true;
  function followLatest() {
    following = true;
    els.jump.hidden = true;
    $("span", els.jump).hidden = true;
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function syncReadingPosition() {
    const { scrollTop, clientHeight, scrollHeight } = els.messages;
    const distance = scrollHeight - scrollTop - clientHeight;
    following = distance <= 36;
    els.jump.hidden = following || !clientHeight || !els.emptyState.hidden;
    if (following) $("span", els.jump).hidden = true;
    els.topbar.classList.toggle("scrolled", scrollTop > 8);
  }

  const readingObserver = new ResizeObserver(() => {
    if (following) followLatest();
    else syncReadingPosition();
  });
  readingObserver.observe(els.messageList);
  readingObserver.observe(els.messages);
  // Mobile viewport changes can reset scrollTop before ResizeObserver fires.
  window.addEventListener("resize", () => {
    if (following) followLatest();
  }, { passive: true });
  els.jump.addEventListener("click", () => {
    followLatest();
    if (matchMedia("(pointer: fine)").matches) els.input.focus({ preventScroll: true });
  });

  function inlineMarkdown(text) {
    const escaped = escapeHtml(text);
    const codes = [];
    let output = escaped.replace(/`([^`\n]+)`/g, (_m, inner) => {
      const idx = codes.push(`<code>${inner}</code>`) - 1;
      return `\uE000CODE${idx}\uE001`;
    });
    output = output.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
      return `<a href="${url}" target="_blank" rel="noreferrer noopener">${label}</a>`;
    });
    output = output.replace(/\*\*(.+?)\*\*/g, (_m, inner) => `<strong>${inner.trim()}</strong>`);
    output = output.replace(/__(.+?)__/g, (_m, inner) => `<strong>${inner.trim()}</strong>`);
    output = output.replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    output = output.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    return output.replace(/\uE000CODE(\d+)\uE001/g, (_m, idx) => codes[Number(idx)] ?? "");
  }

  const CODE_LANG_LABELS = {
    py: "Python",
    python: "Python",
    js: "JavaScript",
    javascript: "JavaScript",
    ts: "TypeScript",
    typescript: "TypeScript",
    tsx: "TSX",
    jsx: "JSX",
    sh: "Bash",
    bash: "Bash",
    shell: "Shell",
    zsh: "Zsh",
    json: "JSON",
    html: "HTML",
    xml: "XML",
    css: "CSS",
    sql: "SQL",
    go: "Go",
    rs: "Rust",
    rust: "Rust",
    yaml: "YAML",
    yml: "YAML",
    md: "Markdown",
    markdown: "Markdown",
    c: "C",
    cpp: "C++",
    java: "Java",
  };

  function highlightCode(rawCode, lang) {
    const escaped = escapeHtml(rawCode);
    const l = (lang || "").toLowerCase();
    const isHashComment = ["py", "python", "sh", "bash", "shell", "zsh", "yaml", "yml"].includes(l);
    const isSql = l === "sql";
    const kwSets = {
      python: "def|class|return|if|elif|else|for|while|in|not|and|or|import|from|as|try|except|finally|with|lambda|pass|break|continue|True|False|None|async|await|yield|raise",
      js: "function|const|let|var|return|if|else|for|while|of|in|class|extends|new|import|export|from|default|try|catch|finally|async|await|true|false|null|undefined|typeof|switch|case|break|throw|interface|type",
      bash: "if|then|else|elif|fi|for|do|done|while|case|esac|function|export|local|return|echo|cd|ls|rm|mkdir|cp|mv|cat|grep|sed|awk|curl|git|npm|node|python|python3|sudo",
      sql: "SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|DROP|ALTER|JOIN|LEFT|RIGHT|INNER|ON|GROUP|BY|ORDER|LIMIT|AS|AND|OR|NOT|NULL|DISTINCT|COUNT|SUM|AVG",
      go: "func|package|import|return|if|else|for|range|type|struct|interface|var|const|go|defer|chan|map|select|case|default|true|false|nil|switch|break|continue",
      rust: "fn|let|mut|pub|struct|enum|impl|trait|for|in|while|loop|if|else|match|return|use|mod|crate|async|await|true|false|Some|None|Ok|Err|const|type|where",
    };
    const kwGroup =
      l === "py" || l === "python"
        ? kwSets.python
        : ["js", "javascript", "ts", "typescript", "jsx", "tsx"].includes(l)
          ? kwSets.js
          : ["sh", "bash", "shell", "zsh"].includes(l)
            ? kwSets.bash
            : isSql
              ? kwSets.sql
              : l === "go"
                ? kwSets.go
                : l === "rs" || l === "rust"
                  ? kwSets.rust
                  : `${kwSets.python}|${kwSets.js}`;

    const commentPart = isHashComment
      ? "(#[^\\n]*)"
      : isSql
        ? "(--[^\\n]*)"
        : "(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)";
    const tokenRe = new RegExp(
      `${commentPart}|(&quot;(?:\\\\.|[^&]|&(?!quot;))*?&quot;|&#39;(?:\\\\.|[^&]|&(?!#39;))*?&#39;|\`[^\`]*\`)|\\b(${kwGroup})\\b|\\b(\\d+(?:\\.\\d+)?)\\b|\\b([a-zA-Z_]\\w*)(?=\\s*\\()`,
      isSql ? "gi" : "g",
    );
    return escaped.replace(tokenRe, (m, cmt, str, kw, num, fn) => {
      if (cmt) return `<span class="hl-cmt">${cmt}</span>`;
      if (str) return `<span class="hl-str">${str}</span>`;
      if (kw) return `<span class="hl-kw">${kw}</span>`;
      if (num) return `<span class="hl-num">${num}</span>`;
      if (fn) return `<span class="hl-fn">${fn}</span>`;
      return m;
    });
  }

  function codeBlockHtml(code, lang) {
    const language = (lang || "").replace(/[^\w+-]/g, "").slice(0, 20);
    const displayLang = CODE_LANG_LABELS[language.toLowerCase()] || (language ? language.toUpperCase() : "纯文本");
    const highlighted = highlightCode(code, language);
    return `<div class="code-wrap${language ? " has-lang" : ""}">
      <div class="code-head">
        <span class="code-lang"><svg class="code-lang-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 9l-3 3 3 3M16 9l3 3-3 3M14 5l-4 14"/></svg>${escapeHtml(displayLang)}</span>
        <button class="copy-code" type="button" title="复制代码" aria-label="复制代码"><svg class="copy-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span>复制</span></button>
      </div>
      <pre><code>${highlighted}</code></pre>
    </div>`;
  }

  function renderMarkdown(source) {
    const lines = String(source ?? "").replace(/\r\n/g, "\n").split("\n");
    const html = [];
    let paragraph = [];
    let index = 0;

    const flushParagraph = () => {
      if (paragraph.length === 0) return;
      html.push(`<p>${paragraph.map(inlineMarkdown).join("<br>")}</p>`);
      paragraph = [];
    };

    while (index < lines.length) {
      const line = lines[index];

      if (/^\s*```/.test(line)) {
        flushParagraph();
        const lang = line.replace(/^\s*```/, "").trim();
        const code = [];
        index++;
        while (index < lines.length && !/^\s*```/.test(lines[index])) {
          code.push(lines[index]);
          index++;
        }
        index++;
        html.push(codeBlockHtml(code.join("\n"), lang));
        continue;
      }

      if (/^\s*$/.test(line)) {
        flushParagraph();
        index++;
        continue;
      }

      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        flushParagraph();
        const level = heading[1].length;
        html.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
        index++;
        continue;
      }

      if (/^\s*([-*_])\s*\1\s*\1[\s-*_]*$/.test(line)) {
        flushParagraph();
        html.push("<hr>");
        index++;
        continue;
      }

      if (/^\s*>\s?/.test(line)) {
        flushParagraph();
        const quote = [];
        while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
          quote.push(lines[index].replace(/^\s*>\s?/, ""));
          index++;
        }
        html.push(`<blockquote>${quote.map(inlineMarkdown).join("<br>")}</blockquote>`);
        continue;
      }

      if (/^\s*[-*+]\s+/.test(line)) {
        flushParagraph();
        const items = [];
        while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
          items.push(lines[index].replace(/^\s*[-*+]\s+/, ""));
          index++;
        }
        html.push(`<ul>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</ul>`);
        continue;
      }

      if (/^\s*\d+[.)]\s+/.test(line)) {
        flushParagraph();
        const items = [];
        while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) {
          items.push(lines[index].replace(/^\s*\d+[.)]\s+/, ""));
          index++;
        }
        html.push(`<ol>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join("")}</ol>`);
        continue;
      }

      if (line.includes("|") && index + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[index + 1])) {
        flushParagraph();
        const parseRow = (row) =>
          row
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((cell) => cell.trim());
        const header = parseRow(line);
        index += 2;
        const rows = [];
        while (index < lines.length && lines[index].includes("|")) {
          rows.push(parseRow(lines[index]));
          index++;
        }
        html.push(
          `<table><thead><tr>${header.map((cell) => `<th>${inlineMarkdown(cell)}</th>`).join("")}</tr></thead><tbody>${rows
            .map((row) => `<tr>${row.map((cell) => `<td>${inlineMarkdown(cell)}</td>`).join("")}</tr>`)
            .join("")}</tbody></table>`,
        );
        continue;
      }

      if (line.startsWith("@@CODE")) {
        flushParagraph();
        index++;
        continue;
      }

      paragraph.push(line);
      index++;
    }
    flushParagraph();
    return html.join("\n");
  }

  function contentText(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.filter((part) => part && part.type === "text").map((part) => part.text).join("");
  }

  function entryTimestamp(entry) {
    const message = entry?.model?.[0];
    if (message && typeof message.timestamp === "number") return message.timestamp;
    if (entry?.data && typeof entry.data === "object") {
      if (typeof entry.data.firedAt === "number") return entry.data.firedAt;
      if (typeof entry.data.createdAt === "number") return entry.data.createdAt;
      if (typeof entry.data.at === "number") return entry.data.at;
    }
    return Date.now();
  }

  function dayKey(timestamp) {
    const date = new Date(timestamp);
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  }

  function dayLabel(timestamp) {
    const date = new Date(timestamp);
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const key = dayKey(timestamp);
    if (key === dayKey(now.getTime())) return "今天";
    if (key === `${yesterday.getFullYear()}-${yesterday.getMonth() + 1}-${yesterday.getDate()}`) return "昨天";
    return dayFmt.format(date);
  }

  function toolContentText(entry) {
    const message = entry?.model?.[0];
    if (!message) return "";
    const parts = [];
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block.type === "text") parts.push(block.text);
      else parts.push(`[${block.type}]`);
    }
    return parts.join("\n");
  }

  function dateSeparator(timestamp) {
    const separator = document.createElement("div");
    separator.className = "date-sep";
    separator.textContent = dayLabel(timestamp);
    state.lastDay = dayKey(timestamp);
    return separator;
  }

  function buildToolCard(name, bodyText, isError, args) {
    const card = document.createElement("details");
    card.className = `tool-call${isError ? " error" : ""}`;
    const summary = document.createElement("summary");
    const label = document.createElement("span");
    label.className = "tool-name";
    label.textContent = name || "tool";
    const stateLabel = document.createElement("span");
    stateLabel.className = "tool-state";
    if (isError) {
      stateLabel.textContent = "错误";
      summary.append(label, stateLabel);
    } else {
      summary.append(label);
    }
    const body = document.createElement("div");
    body.className = "tool-body";
    if (args && typeof args === "object" && Object.keys(args).length > 0) {
      const argsLine = document.createElement("div");
      argsLine.className = "tool-args";
      argsLine.textContent = JSON.stringify(args);
      body.append(argsLine);
    }
    body.append(document.createTextNode(String(bodyText || "(空)").slice(0, 8000)));
    card.append(summary, body);
    return card;
  }

  function assistantAvatar(wrapper) {
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    const speaker = state.speaker
      ? state.bots.find((bot) => bot.id === state.speaker.botId) || state.speaker
      : activeBot();
    if (speaker && !speaker.isDefault) {
      avatar.classList.add("face");
      const shape = speaker.avatarShape || faceOf(speaker);
      if (shape && window.NovaFaces?.faceSvg) {
        avatar.innerHTML = window.NovaFaces.faceSvg(shape, speaker.color);
      } else {
        avatar.innerHTML = `<img src="/brand.svg" alt="" class="avatar-brand" />`;
      }
      avatar.title = speaker.name || "nova";
      wrapper.dataset.speaker = speaker.name || "";
    } else {
      avatar.classList.add("face");
      avatar.innerHTML = `<img src="/brand.svg" alt="" class="avatar-brand" />`;
      avatar.title = speaker?.name || "nova";
      wrapper.dataset.speaker = speaker?.name || "";
    }
    return avatar;
  }

  function draftAction(text, quote) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "draft-action web-only";
    button.title = quote ? "引用这条回复" : "重新编辑";
    button.setAttribute("aria-label", button.title);
    button.innerHTML = iconSvg(quote ? "reply" : "repeat");
    button.addEventListener("click", () => {
      if (els.input.disabled) return;
      const value = quote ? text.replace(/^/gm, "> ") + "\n\n" : text;
      appendDraft(state.activeId, value);
      els.input.setSelectionRange(els.input.value.length, els.input.value.length);
    });
    return button;
  }

  function createEntryElement(entry) {
    if (!entry || typeof entry !== "object") return null;
    if (entry.kind === "pi.system") return null;

    // The marker before each group turn carries the speaker's identity. It has
    // no visible body; the assistant renderer reads it for the face and name.
    if (entry.kind === "app.speaker") {
      state.speaker = entry.data && typeof entry.data === "object" ? entry.data : null;
      return null;
    }

    if (entry.kind === "pi.user") {
      state.turnTools = [];
      const message = entry.model?.[0];
      const text = contentText(message?.content);
      if (!text) return null;
      const wrapper = document.createElement("div");
      wrapper.className = "message user";
      const inner = document.createElement("div");
      inner.className = "user-inner";
      const bubble = document.createElement("div");
      bubble.className = "bubble";
      bubble.textContent = text;
      const meta = document.createElement("div");
      meta.className = "msg-meta";
      const time = document.createElement("div");
      time.className = "time";
      time.textContent = timeFmt.format(new Date(entryTimestamp(entry)));
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "copy-msg";
      copyBtn.dataset.copyText = text;
      copyBtn.title = "复制这条消息";
      copyBtn.setAttribute("aria-label", "复制这条消息");
      copyBtn.innerHTML = `<svg class="copy-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span class="copy-label">复制</span>`;
      meta.append(time, copyBtn, draftAction(text, false));
      inner.append(bubble, meta);
      wrapper.append(inner);
      return wrapper;
    }

    if (entry.kind === "pi.assistant") {
      const message = entry.model?.[0];
      if (!message || !Array.isArray(message.content)) return null;
      const text = contentText(message.content);
      const thinking = message.content.filter((block) => block.type === "thinking").map((block) => block.thinking).join("\n");
      // Intermediate tool-calling turns have no user-facing reply text; keep them
      // out of the chat transcript so raw tool/thinking loops do not clutter the view.
      if (!text) return null;

      const wrapper = document.createElement("div");
      wrapper.className = "message assistant";
      const avatar = assistantAvatar(wrapper);
      const body = document.createElement("div");
      body.className = "body";

      if (state.turnTools.length) {
        body.append(toolSummary(state.turnTools));
        state.turnTools = [];
      }
      if (thinking) {
        const details = document.createElement("details");
        details.className = "thinking";
        const summary = document.createElement("summary");
        summary.textContent = "思考";
        const thinkingText = document.createElement("div");
        thinkingText.className = "thinking-text";
        thinkingText.textContent = thinking;
        details.append(summary, thinkingText);
        body.append(details);
      }

      const prose = document.createElement("div");
      prose.className = "prose";
      prose.innerHTML = renderMarkdown(text);
      body.append(prose);

      const meta = document.createElement("div");
      meta.className = "msg-meta";
      const time = document.createElement("div");
      time.className = "time";
      time.textContent = timeFmt.format(new Date(entryTimestamp(entry)));
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "copy-msg";
      copyBtn.dataset.copyText = text;
      copyBtn.title = "复制这条消息";
      copyBtn.setAttribute("aria-label", "复制这条消息");
      copyBtn.innerHTML = `<svg class="copy-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span class="copy-label">复制</span>`;
      meta.append(time, copyBtn, draftAction(text, true), buildFeedbackRow(entry.id));
      body.append(meta);
      wrapper.append(avatar, body);
      return wrapper;
    }

    if (entry.kind === "pi.tool-result") {
      const result = entry.model?.[0];
      if (result) state.turnTools.push({ id: entry.id, name: result.toolName, error: result.isError === true });
      return null;
    }

    if (entry.kind === "app.routine") {
      const data = entry.data || {};
      const card = document.createElement("div");
      card.className = "reminder-card";
      const icon = document.createElement("div");
      icon.className = "reminder-icon";
      icon.innerHTML = iconSvg("repeat");
      const content = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = data.title || "日常";
      const meta = document.createElement("span");
      meta.textContent = fullFmt.format(new Date(data.runAt || Date.now()));
      content.append(title, meta);
      card.append(icon, content);
      return card;
    }

    if (entry.kind === "app.reminder") {
      const data = entry.data || {};
      const card = document.createElement("div");
      card.className = "reminder-card";
      const icon = document.createElement("div");
      icon.className = "reminder-icon";
      icon.innerHTML = iconSvg("clock");
      const content = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = data.text || "提醒";
      const meta = document.createElement("span");
      meta.textContent = `提醒时间 ${fullFmt.format(new Date(data.dueAt || Date.now()))}`;
      content.append(title, meta);
      card.append(icon, content);
      return card;
    }

    if (entry.kind === "app.goal") {
      const data = entry.data || {};
      const card = document.createElement("div");
      card.className = "reminder-card goal-entry";
      const icon = document.createElement("div");
      icon.className = "reminder-icon";
      icon.innerHTML = iconSvg("target");
      const content = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = data.title || "目标";
      const meta = document.createElement("span");
      const status = data.status ? goalStatusLabel[data.status] || data.status : undefined;
      const parts = [status, data.note].filter(Boolean);
      meta.textContent = parts.length > 0 ? parts.join(" · ") : "目标已记录";
      content.append(title, meta);
      card.append(icon, content);
      return card;
    }

    if (entry.kind === "app.canvas") {
      const data = entry.data || {};
      const card = document.createElement("div");
      card.className = "reminder-card canvas-entry";
      const icon = document.createElement("div");
      icon.className = "reminder-icon";
      icon.innerHTML = iconSvg("layout");
      const content = document.createElement("div");
      content.className = "canvas-entry-copy";
      const title = document.createElement("strong");
      title.textContent = data.title || "画布";
      const meta = document.createElement("span");
      meta.textContent = [data.description, data.path].filter(Boolean).join(" · ") || "画布已保存到工作区";
      content.append(title, meta);
      card.append(icon, content);
      if (data.id) {
        const open = document.createElement("button");
        open.type = "button";
        open.className = "btn small canvas-entry-open";
        open.textContent = "打开";
        open.title = "在隔离的沙箱中打开这个画布";
        open.addEventListener("click", () => openCanvas(data.id, data.title));
        card.append(open);
      }
      return card;
    }

    if (entry.kind === "app.handoff") {
      const data = entry.data || {};
      const card = document.createElement("div");
      card.className = "handoff-card";
      const from = document.createElement("span");
      from.className = "handoff-face";
      const fromBot = state.bots.find((bot) => bot.id === data.from || bot.name === data.from);
      from.innerHTML = fromBot ? botAvatar(fromBot, "sm") : "";
      const to = document.createElement("span");
      to.className = "handoff-face";
      const toBot = state.bots.find((bot) => bot.name === data.to || bot.id === data.to);
      to.innerHTML = toBot ? botAvatar(toBot, "sm") : "";
      const body = document.createElement("div");
      body.className = "handoff-body";
      const title = document.createElement("div");
      title.className = "handoff-title";
      const fromName = fromBot?.name || data.from;
      title.textContent =
        data.status === "running"
          ? `${fromName} 把任务交给 ${data.to}`
          : data.status === "done"
            ? `${data.to} 完成了任务`
            : data.status === "cancelled"
              ? "委派已取消"
              : `${data.to} 未能完成任务`;
      const meta = document.createElement("div");
      meta.className = "handoff-meta";
      const bits = [{ running: "委派中", done: "已完成", failed: "未完成", cancelled: "已取消" }[data.status] || data.status];
      if (typeof data.durationMs === "number") bits.push(`历时 ${(data.durationMs / 1000).toFixed(1)}s`);
      if (typeof data.totalTokens === "number" && data.totalTokens > 0) bits.push(`${data.totalTokens} tok`);
      if (typeof data.costUsd === "number" && data.costUsd > 0) bits.push(`$${data.costUsd.toFixed(4)}`);
      if (data.summary) bits.push(String(data.summary).slice(0, 160));
      meta.textContent = bits.join(" · ");
      body.append(title, meta);
      card.append(from, body);
      if (toBot) card.append(to);
      if (data.status !== "running" && data.toConversationId) {
        const evidence = document.createElement("button");
        evidence.type = "button";
        evidence.className = "btn small handoff-evidence";
        evidence.textContent = "证据";
        evidence.title = "查看接收方这次任务的会话";
        evidence.addEventListener("click", () => {
          closeDrawer();
          void loadConversation(data.toConversationId);
        });
        card.append(evidence);
      }
      return card;
    }

    if (entry.kind === "pi.reset") {
      const notice = document.createElement("div");
      notice.className = "notice";
      notice.textContent = "开始了新的上下文";
      return notice;
    }

    if (entry.kind === "pi.compaction") {
      const notice = document.createElement("div");
      notice.className = "notice";
      notice.textContent = "较早的对话已压缩为摘要";
      return notice;
    }

    if (entry.data !== undefined) {
      return null;
    }

    return null;
  }

  function appendRenderedEntry(entry, prependInto) {
    if (state.rendered.has(entry.id)) return;
    const element = createEntryElement(entry);
    state.rendered.add(entry.id);
    if (!element) return;
    element.dataset.entryId = String(entry.id);
    const timestamp = entryTimestamp(entry);
    const container = prependInto || els.messageList;
    if (!prependInto && state.lastDay && state.lastDay !== dayKey(timestamp)) {
      container.append(dateSeparator(timestamp));
    } else if (!prependInto && !state.lastDay) {
      container.append(dateSeparator(timestamp));
    }
    container.append(element);
  }

  function prependEntries(entries) {
    const fragment = document.createDocumentFragment();
    for (const entry of entries) {
      if (state.rendered.has(entry.id)) continue;
      const element = createEntryElement(entry);
      state.rendered.add(entry.id);
      if (element) {
        element.dataset.entryId = String(entry.id);
        fragment.append(element);
      }
    }
    const first = els.messageList.querySelector(".message, .reminder-card, .tool-call, .notice, .date-sep");
    els.messageList.insertBefore(fragment, first || null);
  }

  function rebuildMessages() {
    els.messageList.classList.add("no-anim");
    els.messageList.replaceChildren();
    state.rendered.clear();
    state.speaker = null;
    state.turnTools = [];
    state.lastDay = null;
    const earlier = document.createElement("button");
    earlier.className = "load-earlier";
    earlier.id = "loadEarlier";
    earlier.type = "button";
    earlier.textContent = "加载更早的消息";
    earlier.hidden = !state.hasMore;
    els.messageList.append(earlier);
    for (const entry of state.entries) appendRenderedEntry(entry);
    state.fullRender = false;
    setTimeout(() => els.messageList.classList.remove("no-anim"), 0);
  }

  function renderLive() {
    const generation = state.live?.generation;
    const text = contentText(generation?.message?.content);
    let element = $("#streamingMessage");
    if (!text) {
      element?.remove();
      return;
    }
    if (!element) {
      element = document.createElement("div");
      element.id = "streamingMessage";
      element.className = "message assistant streaming";
      element.innerHTML = '<div class="body"><div class="prose"></div></div>';
      element.prepend(assistantAvatar(element));
      els.messageList.append(element);
    }
    // Keep completed paragraphs and code blocks in place during streaming.
    // This preserves text selection and the horizontal offset of wide tables.
    if (element.renderedText === text) return;
    const prose = $(".prose", element);
    const template = document.createElement("template");
    template.innerHTML = renderMarkdown(text);
    const next = template.content;
    let prior = prose.firstChild;
    while (prior && next.firstChild && prior.isEqualNode(next.firstChild)) {
      next.firstChild.remove();
      prior = prior.nextSibling;
    }
    while (prose.lastChild && prior) {
      if (prior === prose.lastChild) prior = null;
      prose.lastChild.remove();
    }
    prose.append(next);
    element.renderedText = text;
    if (!following) $("span", els.jump).hidden = false;
  }

  // Only surface facts supplied by the active stream. The recorder retains
  // the detailed trace; raw parameters and tool output stay out of the chat.
  const toolLabels = new Map(Object.entries({
    read_file: "阅读文件", list_files: "查看工作区", search_files: "查找文件",
    write_file: "写入文件", edit_file: "编辑文件", ask_bot: "与助手协作",
    run_command: "运行命令", web_search: "搜索网页", web_fetch: "阅读网页",
    memory_search: "检索记忆", create_canvas: "创建画布", mcp_call: "使用扩展工具",
  }));

  function toolLabel(name) {
    return toolLabels.get(name) || "使用工具";
  }

  function toolSummary(tools) {
    const button = document.createElement("button");
    const failures = tools.filter((tool) => tool.error);
    const text = document.createElement("span");
    button.type = "button";
    button.className = "tool-summary web-only";
    button.title = "查看执行记录";
    const count = tools.length;
    const label = count === 1 ? toolLabel(tools[0].name) : "调用工具 " + count + " 次";
    text.textContent = failures.length ? label + " · " + failures.length + " 次出错" : label;
    button.classList.toggle("has-errors", !!failures.length);
    button.innerHTML = iconSvg("clock");
    button.append(text);
    button.insertAdjacentHTML("beforeend", iconSvg("chevron"));
    button.addEventListener("click", () => {
      state.recorderEntry = (failures[0] || tools.at(-1)).id;
      openDrawer("recorder", button);
    });
    return button;
  }

  function runPhase() {
    const live = state.live;
    if (!live?.run) return state.busy ? ["thinking", "正在思考"] : ["idle", ""];
    if (state.approvals.items?.some((a) => a.status === "pending" && a.conversationId === state.activeId)) {
      return ["approval", "等待你的确认"];
    }
    if (live.generation?.retry) return ["retry", "正在重试"];
    if (live.compactions?.some((c) => c.blocking)) return ["working", "整理上下文"];
    const tools = [...(live.tools || []), ...(live.nestedTools || [])].filter((t) => t.status !== "done");
    if (tools.length) {
      const label = tools.length > 1 ? "运行 " + tools.length + " 个工具" : toolLabel(tools[0].name);
      return ["working", label];
    }
    if (live.run.afterRun) return ["working", "整理结果"];
    if ($("#streamingMessage")) return ["writing", "正在回复"];
    return ["thinking", live.run.turns ? "整理思路" : "正在思考"];
  }

  function liveThinkingText() {
    const content = state.live?.generation?.message?.content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((block) => block && block.type === "thinking")
      .map((block) => block.thinking || "")
      .join("");
  }

  function thinkingPreview(text) {
    const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const last = lines[lines.length - 1] || "";
    return last.length > 160 ? "…" + last.slice(-160) : last;
  }

  function formatElapsed(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "";
    if (ms < 60_000) return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + "s";
    return Math.floor(ms / 60_000) + "m " + String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0") + "s";
  }

  function updateRunTimer() {
    const elapsed = state.busy && state.runStartedAt ? formatElapsed(Date.now() - state.runStartedAt) : "";
    const runElapsed = $("#runElapsed");
    if (runElapsed) {
      runElapsed.textContent = elapsed;
      runElapsed.hidden = !elapsed;
    }
    const thinkingTimer = $("#thinkingMessage .bloub-thinking-timer");
    if (thinkingTimer) thinkingTimer.textContent = elapsed;
  }

  function syncRunTicker() {
    if (state.busy && !state.runTicker) {
      state.runTicker = setInterval(updateRunTimer, 200);
    } else if (!state.busy && state.runTicker) {
      clearInterval(state.runTicker);
      state.runTicker = null;
    }
    updateRunTimer();
  }

  function renderPhase() {
    const [phase, label] = runPhase();
    if (document.body.dataset.phase !== phase) document.body.dataset.phase = phase;
    const showInStream = (phase === "thinking" || phase === "working" || phase === "retry") && !$("#streamingMessage");
    els.activity.hidden = phase === "idle" || phase === "approval" || showInStream;
    if (els.runLabel.textContent !== label) els.runLabel.textContent = label;
    let thinkingEl = $("#thinkingMessage");
    if (showInStream) {
      if (!thinkingEl) {
        thinkingEl = document.createElement("div");
        thinkingEl.id = "thinkingMessage";
        thinkingEl.className = "message assistant bloub-thinking-row";
        thinkingEl.innerHTML = `<button type="button" class="bloub-thinking-pill" title="查看本次对话的执行记录">
          <span class="bloub-thinking-avatar">${botAvatar(activeBot(), "sm")}</span>
          <span class="bloub-thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span>
          <span class="bloub-thinking-label"></span>
          <span class="bloub-thinking-timer"></span>
        </button>
        <div class="bloub-thinking-preview" hidden></div>`;
        thinkingEl.querySelector(".bloub-thinking-pill")?.addEventListener("click", () => {
          $("#runDetail")?.click();
        });
        els.messageList.append(thinkingEl);
        if (following) followLatest();
      } else if (els.messageList.lastElementChild !== thinkingEl) {
        // A real transcript entry (or its date separator) can be appended after
        // the optimistic user bubble. Keep the live thinking row below it so the
        // order is always: user turn, thinking/answer, never thinking above
        // the message that caused it.
        els.messageList.append(thinkingEl);
        if (following) followLatest();
      }
      const labelEl = thinkingEl.querySelector(".bloub-thinking-label");
      if (labelEl && labelEl.textContent !== label) labelEl.textContent = label;
      // Show the model's reasoning as it streams so a long think never looks
      // stalled; the full block still lands in the collapsed details on the
      // final message.
      const preview = thinkingEl.querySelector(".bloub-thinking-preview");
      const previewText = thinkingPreview(liveThinkingText());
      if (preview) {
        if (preview.textContent !== previewText) preview.textContent = previewText;
        preview.hidden = !previewText;
      }
    } else {
      thinkingEl?.remove();
    }
    syncRunTicker();
    const announcement = label ? activeBot().name + " · " + label : "";
    if (els.srStatus.textContent !== announcement) els.srStatus.textContent = announcement;
  }

  function renderRunState() {
    const failure = state.live?.runFailure;
    let notice = $("#runFailure");
    if (failure) {
      if (!notice) {
        notice = document.createElement("div");
        notice.id = "runFailure";
        notice.className = "notice warn";
        els.messageList.append(notice);
      }
      const stopped = failure.reason === "aborted";
      notice.classList.toggle("stopped", stopped);
      const label = { no_model: "还没有配置模型", interrupted: "连接中断", turn_limit: "达到本轮上限", model_error: "模型请求失败" };
      notice.textContent = stopped ? "已停止回复" : "本轮未完成 · " + (label[failure.reason] || failure.reason) + (failure.detail ? " — " + failure.detail : "");
    } else {
      notice?.remove();
    }
    els.stopBtn.hidden = !state.busy;
    els.emptyState.hidden = state.busy || !!failure || !!els.messageList.querySelector("[data-entry-id], #streamingMessage");
    renderPhase();
  }

  function renderMessages(forceFull = false) {
    if (forceFull || state.fullRender) rebuildMessages();
    const earlier = $("#loadEarlier");
    if (earlier) earlier.hidden = !state.hasMore;
    const last = state.entries[state.entries.length - 1];
    if (last && !state.rendered.has(last.id)) {
      if (!following) $("span", els.jump).hidden = false;
      for (const entry of state.entries) {
        if (entry.id <= (last.id || 0)) appendRenderedEntry(entry);
      }
    }
    renderLive();
    renderRunState();
    if (following) followLatest();
  }

  function appendOptimisticUser(text) {
    removeOptimisticUser();
    const wrapper = document.createElement("div");
    wrapper.className = "message user no-anim";
    wrapper.id = "optimisticUser";
    const inner = document.createElement("div");
    inner.className = "user-inner";
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = text;
    const meta = document.createElement("div");
    meta.className = "msg-meta";
    const time = document.createElement("div");
    time.className = "time";
    time.textContent = timeFmt.format(new Date());
    meta.append(time);
    inner.append(bubble, meta);
    wrapper.append(inner);
    els.messageList.append(wrapper);
    els.emptyState.hidden = true;
  }

  function removeOptimisticUser() {
    $("#optimisticUser")?.remove();
  }

  function mergeEntries(entries) {
    let changed = false;
    for (const entry of entries || []) {
      if (!entry || typeof entry.id !== "number") continue;
      if (!state.entryMap.has(entry.id)) {
        state.entryMap.set(entry.id, entry);
        state.entries.push(entry);
        changed = true;
      }
    }
    if (changed) {
      state.entries.sort((a, b) => a.id - b.id);
      state.oldestId = state.entries[0]?.id ?? null;
    }
    return changed;
  }

  function feedbackKey(conversationId, entryId) {
    return `${conversationId}:${entryId}`;
  }

  function applyFeedback(items) {
    state.feedback.items = items || [];
    const byEntry = new Map();
    for (const item of state.feedback.items) {
      if (!item || item.conversationId === undefined || item.entryId === undefined) continue;
      byEntry.set(feedbackKey(item.conversationId, item.entryId), item);
    }
    state.feedback.byEntry = byEntry;
    updateFeedbackControls();
  }

  function currentFeedback(entryId) {
    if (!state.activeId) return undefined;
    return state.feedback.byEntry.get(feedbackKey(state.activeId, entryId));
  }

  function updateFeedbackControls() {
    for (const row of els.messageList.querySelectorAll(".feedback-row")) {
      const entryId = Number(row.dataset.feedbackEntry);
      if (!Number.isFinite(entryId)) continue;
      const item = currentFeedback(entryId);
      for (const button of row.querySelectorAll(".feedback-btn")) {
        const active = item?.value === button.dataset.feedbackValue;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
      }
      let saved = row.querySelector(".feedback-saved");
      if (item) {
        if (!saved) {
          saved = document.createElement("span");
          saved.className = "feedback-saved";
          row.append(saved);
        }
        saved.textContent = item.version > 1 ? `已更新 v${item.version}` : "已记录";
      } else {
        saved?.remove();
      }
    }
  }

  function buildFeedbackRow(entryId) {
    const row = document.createElement("div");
    row.className = "feedback-row";
    row.dataset.feedbackEntry = String(entryId);
    const item = currentFeedback(entryId);
    for (const value of ["helpful", "not_helpful"]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "feedback-btn";
      button.dataset.feedbackValue = value;
      button.setAttribute("aria-label", value === "helpful" ? "有帮助" : "没帮助");
      button.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 10l4-7c1-1 3 .5 3 2.5L14 9h5a2 2 0 0 1 2 2.5l-2 7A2 2 0 0 1 17 20H8zm0 0H4v10h4"/></svg>';
      button.title = value === "helpful" ? "标记这条回答有帮助" : "标记这条回答没帮助";
      button.setAttribute("aria-pressed", String(item?.value === value));
      if (item?.value === value) button.classList.add("active");
      button.addEventListener("click", () => void submitFeedback(entryId, value));
      row.append(button);
    }
    if (item) {
      const saved = document.createElement("span");
      saved.className = "feedback-saved";
      saved.textContent = item.version > 1 ? `已更新 v${item.version}` : "已记录";
      row.append(saved);
    }
    return row;
  }

  async function submitFeedback(entryId, value) {
    if (!state.activeId) return;
    const existing = currentFeedback(entryId);
    const requestId = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      const data = await api(
        `/api/conversations/${encodeURIComponent(state.activeId)}/messages/${entryId}/feedback`,
        {
          method: "PUT",
          body: JSON.stringify({ value, requestId, expectedVersion: existing?.version ?? 0 }),
        },
      );
      const items = state.feedback.items.filter(
        (item) => !(item.conversationId === state.activeId && item.entryId === entryId),
      );
      items.push(data.feedback);
      applyFeedback(items);
    } catch (error) {
      if (error.status === 409) {
        toast("反馈版本冲突", "另一个页面已经更新了这条反馈，请刷新后再试。", "error");
        return;
      }
      toast("反馈失败", error.message, "error");
    }
  }

  function scheduleRender(forceFull = false) {
    if (forceFull) state.fullRender = true;
    if (state.pendingRender) return;
    state.pendingRender = true;
    // A background or minimized tab must still receive durable updates;
    // requestAnimationFrame can be paused there, so defer with a task.
    setTimeout(() => {
      state.pendingRender = false;
      // A token changes the transcript, not the sidebar, a focused menu,
      // or the approval buttons. Replacing those nodes loses local state.
      renderMessages();
      renderStatus();
    }, 0);
  }

  function renderAll() {
    renderSidebar();
    renderBots();
    renderHeader();
    renderMessages();
    renderCounts();
    renderStatus();
    renderApprovals();
  }

  function renderApprovals() {
    renderPhase();
    const pending = (state.approvals.items || []).filter((item) => item.status === "pending");
    if (pending.length === 0) {
      els.approvalBar.hidden = true;
      els.approvalBar.replaceChildren();
      return;
    }
    const item = pending.find((approval) => approval.conversationId === state.activeId) || pending[0];
    const origin = item.conversationId !== state.activeId
      ? state.conversations.find((chat) => chat.id === item.conversationId)?.title || "其他对话"
      : "";
    els.approvalBar.hidden = false;
    // Show what the agent wants, what it applies to, and that it is one action.
    // The previous one-line form silenced the other pending approvals; a count
    // with "+N" makes the queue visible without turning the bar into a list.
    const extra = pending.length > 1 ? `<span class="approval-more">还有 ${pending.length - 1} 项</span>` : "";
    const target = item.arguments && typeof item.arguments === "object"
      ? item.arguments.path || item.arguments.command || item.arguments.url || ""
      : "";
    const via = item.viaBotId
      ? `<span class="approval-via">委派任务 · ${escapeHtml(item.viaBotId)} 需要你决定</span>`
      : "";
    const onceOnly = ["run_command", "delete_skill", "mcp_call"].includes(item.tool);
    let summary = item.summary || item.tool;
    if (target && item.tool === "write_file") summary = item.arguments.append ? "向文件追加内容" : "覆盖已有文件";
    if (target && item.tool === "edit_file") summary = "修改文件";
    els.approvalBar.innerHTML = `
      <div class="approval-text">
        <div class="approval-copy">
          <span class="approval-scope"><i class="approval-dot"></i>${origin ? escapeHtml(origin) + " · " : ""}等待确认${extra}</span>
          <strong>${escapeHtml(summary)}</strong>
          ${target ? `<span class="approval-target" dir="auto">${escapeHtml(String(target))}</span>` : ""}${via}
        </div>
      </div>
      <div class="approval-actions">
        <select class="approval-choice" aria-label="授权范围">
          <option value="once">仅这一次</option>
          <option value="session">服务重启前</option>
          ${onceOnly ? "" : '<option value="always">始终允许</option>'}
        </select>
        <button class="btn" type="button" data-approval="deny">拒绝</button>
        <button class="btn primary" type="button" data-approval="allow">允许一次</button>
      </div>
      <div class="approval-hint" role="status" hidden></div>`;
    const choice = $(".approval-choice", els.approvalBar);
    const permit = $('[data-approval="allow"]', els.approvalBar);
    const hint = $(".approval-hint", els.approvalBar);
    choice.addEventListener("change", () => {
      const once = choice.value === "once";
      const permanent = choice.value === "always";
      permit.textContent = once ? "允许一次" : permanent ? "始终允许" : "授权工具";
      hint.hidden = once;
      hint.textContent = once ? "" : `${permanent ? "长期生效" : "服务重启前生效"}，所有对话使用 ${item.tool} 都将免确认。`;
    });
    $$("[data-approval]", els.approvalBar).forEach((button) => {
      button.addEventListener("click", async () => {
        const allow = button.getAttribute("data-approval") === "allow";
        const scope = allow ? choice.value : "once";
        choice.disabled = true;
        for (const option of $$("[data-approval]", els.approvalBar)) option.disabled = true;
        try {
          const result = await api(`/api/approvals/${encodeURIComponent(item.id)}/decision`, {
            method: "POST",
            body: JSON.stringify({ allow, scope, actionId: item.actionId }),
          });
          item.status = result.status;
          if (result.trusted) {
            toast("已记下", scope === "always" ? `以后不再询问 ${result.trusted}` : `服务重启前不再询问 ${result.trusted}`, "success");
          }
          renderApprovals();
        } catch (error) {
          toast("审批失败", error.message, "error");
          renderApprovals();
        }
      });
    });
  }

  /**
   * The compact identity a conversation row shows: the group if the chat is a
   * group, otherwise its bot, otherwise the implicit default assistant.
   *
   * Group rows show the member count rather than a glyph, so a group can never
   * be confused with one bot that happens to sit in it.
   */
  function chatAgent(conversation) {
    if (conversation?.group) {
      return {
        kind: 'group',
        name: conversation.group.name,
        glyph: String(conversation.group.memberCount ?? 0),
        members: conversation.group.members || [],
        color: '',
      };
    }
    if (conversation?.bot) {
      const full = state.bots.find((b) => b.id === conversation.bot.id) || conversation.bot;
      const shape = faceOf(full) || "nova";
      return {
        kind: 'bot',
        name: full.name,
        glyph: full.avatarEmoji || (full.name || 'n').trim().slice(0, 1).toUpperCase(),
        shape,
        color: /^#[0-9a-f]{6}$/i.test(full.color || '') ? full.color : '#2563eb',
      };
    }
    return { kind: 'default', name: 'nova', shape: 'nova', glyph: 'n', color: '#2563eb' };
  }

  function renderSidebar() {
    const conversations = state.conversations
      .filter((conversation) => !conversation.archived && !conversation.internal)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    els.chatList.replaceChildren();
    for (const conversation of conversations) {
      const button = document.createElement("div");
      button.setAttribute("role", "button");
      button.tabIndex = 0;
      button.className = `chat-item${conversation.id === state.activeId ? " active" : ""}`;
      button.dataset.id = conversation.id;
      if (conversation.id === state.activeId) button.setAttribute("aria-current", "true");
      if (conversation.id !== state.activeId && state.drafts.has(conversation.id)) button.classList.add("has-draft");
      // The row carries the identity too: with several bots and groups, the
      // title alone does not say who is going to answer.
      const agent = chatAgent(conversation);
      const avatar = document.createElement('span');
      avatar.className = agent.kind === 'group' ? 'chat-agent group' : 'chat-agent';
      avatar.title = agent.name;
      if (agent.kind === 'group' && agent.members?.length) {
        avatar.classList.add("stacked");
        avatar.innerHTML = groupFaces({ botIds: agent.members.map((member) => member.id) });
      } else if (agent.shape) {
        avatar.classList.add('face');
        avatar.dataset.face = agent.shape;
        avatar.innerHTML = window.NovaFaces?.faceSvg?.(agent.shape, agent.color) ?? '';
      } else {
        avatar.textContent = agent.glyph;
      }
      if (agent.color) avatar.style.setProperty('--bot-color', agent.color);
      const title = document.createElement("span");
      title.className = "chat-title";
      title.textContent = displayTitle(conversation);
      title.title = title.textContent;
      const meta = document.createElement("span");
      meta.className = "chat-meta";
      const updated = new Date(conversation.updatedAt);
      meta.textContent = `${dayLabel(conversation.updatedAt)} · ${timeFmt.format(updated)}`;
      button.append(avatar, title, meta);
      const archive = document.createElement("button");
      archive.type = "button";
      archive.className = "chat-archive";
      archive.title = "归档";
      archive.setAttribute("aria-label", "归档对话");
      archive.innerHTML = iconSvg("archive");
      archive.addEventListener("click", (event) => {
        event.stopPropagation();
        void archiveConversation(conversation.id);
      });
      button.append(archive);
      button.addEventListener("click", () => {
        if (conversation.id !== state.activeId) void loadConversation(conversation.id);
        else closeSidebar();
      });
      button.addEventListener("keydown", (event) => {
        if (event.target !== button) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          if (conversation.id !== state.activeId) void loadConversation(conversation.id);
        }
      });
      els.chatList.append(button);
    }
    renderArchived();
  }

  function renderArchived() {
    const archived = state.conversations
      .filter((conversation) => conversation.archived && !conversation.internal)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    els.archivedToggle.hidden = archived.length === 0;
    els.archivedLabel.textContent = `已归档 ${archived.length}`;
    els.archivedToggle.classList.toggle("open", state.archivedOpen === true);
    els.archivedList.hidden = archived.length === 0 || state.archivedOpen !== true;
    els.archivedList.replaceChildren();
    for (const conversation of archived) {
      const row = document.createElement("div");
      row.className = "chat-item archived";
      const agent = chatAgent(conversation);
      const avatar = document.createElement('span');
      avatar.className = agent.kind === 'group' ? 'chat-agent group' : 'chat-agent';
      avatar.title = agent.name;
      if (agent.kind === 'group' && agent.members?.length) {
        avatar.classList.add("stacked");
        avatar.innerHTML = groupFaces({ botIds: agent.members.map((member) => member.id) });
      } else if (agent.shape) {
        avatar.classList.add('face');
        avatar.dataset.face = agent.shape;
        avatar.innerHTML = window.NovaFaces?.faceSvg?.(agent.shape, agent.color) ?? '';
      } else {
        avatar.textContent = agent.glyph;
      }
      if (agent.color) avatar.style.setProperty('--bot-color', agent.color);
      const title = document.createElement("span");
      title.className = "chat-title";
      title.textContent = displayTitle(conversation);
      title.title = title.textContent;
      const restore = document.createElement("button");
      restore.type = "button";
      restore.className = "chat-restore";
      restore.textContent = "恢复";
      restore.title = "恢复到对话列表";
      restore.addEventListener("click", (event) => {
        event.stopPropagation();
        void restoreConversation(conversation.id);
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "chat-delete";
      del.textContent = "删除";
      del.title = "彻底删除这条归档对话";
      del.addEventListener("click", (event) => {
        event.stopPropagation();
        void deleteConversation(conversation.id);
      });
      row.append(avatar, title, restore, del);
      els.archivedList.append(row);
    }
  }

  async function deleteConversation(id) {
    const conversation = state.conversations.find((entry) => entry.id === id);
    if (!conversation) return;
    if (!window.confirm(`彻底删除「${conversation.title || "未命名对话"}」？删除后无法恢复。`)) return;
    try {
      await api(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
      state.conversations = state.conversations.filter((entry) => entry.id !== id);
      renderSidebar();
      toast("已彻底删除", conversation.title || "未命名对话");
    } catch (error) {
      toast("删除失败", error.message, "error");
    }
  }

  function displayTitle(chat) {
    if (chat?.title === "Home") return "主页";
    if (chat?.title === "New chat") return "新对话";
    return chat?.title || "未命名对话";
  }

  function activeConversation() {
    return state.conversations.find((conversation) => conversation.id === state.activeId) ?? null;
  }

  function defaultBotView() {
    return {
      id: "default",
      name: "nova",
      description: "默认助手",
      color: "#111827",
      isDefault: true,
    };
  }

  function activeBot() {
    const conversation = activeConversation();
    const bound = conversation?.bot;
    if (!bound) return defaultBotView();
    return state.bots.find((bot) => bot.id === bound.id) || { ...defaultBotView(), ...bound };
  }

  function faceOf(bot) {
    const faces = window.NovaFaces ?? {};
    if (bot.avatarShape && faces.isFaceId?.(bot.avatarShape)) return bot.avatarShape;
    if (bot.avatarEmoji) return null; // legacy emoji still wins when set
    return faces.faceIdForName?.(bot.name) ?? null;
  }

  function botAvatar(bot, size = "") {
    const color = /^#[0-9a-f]{6}$/i.test(bot.color || "") ? bot.color : (bot.isDefault ? "#2563eb" : "#111827");
    if (bot.isDefault) {
      return `<span class="bot-avatar face brand-face ${size}" style="--bot-color:${color}" data-face="nova" aria-hidden="true">${(window.NovaFaces?.faceSvg?.("nova", color) ?? "")}</span>`;
    }
    const shape = faceOf(bot);
    if (shape) {
      return `<span class="bot-avatar face ${size}" style="--bot-color:${color}" data-face="${escapeHtml(shape)}" aria-hidden="true">${(window.NovaFaces?.faceSvg?.(shape, color) ?? "")}</span>`;
    }
    const glyph = bot.avatarEmoji || (bot.isDefault ? "n" : (bot.name || "n").trim().slice(0, 1).toUpperCase());
    return `<span class="bot-avatar ${size}" style="--bot-color:${color}" aria-hidden="true">${escapeHtml(glyph)}</span>`;
  }

  /**
   * A group shows up to three member faces stacked, with the count on the last
   * tile. That is the group's identity at chat size: the members, not a number.
   */
  function groupFaces(group, size = "") {
    const members = (group.botIds || [])
      .map((id) => state.bots.find((bot) => bot.id === id))
      .filter(Boolean);
    if (members.length === 0) {
      return `<span class="group-stack ${size}" aria-hidden="true"></span>`;
    }
    const shown = members.slice(0, 3);
    const tiles = shown
      .map((member, index) => `<span class="group-stack-tile${index > 0 ? " overlap" : ""}">${botAvatar(member, "sm")}</span>`)
      .join("");
    const extra = members.length > 3 ? `<span class="group-stack-more">+${members.length - 3}</span>` : "";
    return `<span class="group-stack ${size}" aria-label="${escapeHtml(members.map((member) => member.name).join("、"))}">${tiles}${extra}</span>`;
  }

  /**
   * The bot rail is the product's primary identity surface: one row per
   * assistant, and clicking a row retargets the open conversation. It is kept
   * separate from the conversation list so "who am I talking to" never depends
   * on scroll position.
   */
  function renderBots() {
    if (!els.botList) return;
    const active = activeBot();
    els.botList.replaceChildren();
    for (const group of state.groups) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "bot-row group-row";
      row.dataset.groupId = group.id;
      row.title = `${group.name} · ${group.botIds.length} 个成员`;
      const isActive = activeGroup()?.id === group.id;
      row.setAttribute("aria-pressed", String(isActive));
      if (isActive) row.classList.add("active");
      row.innerHTML = `${groupFaces(group)}<span class="bot-name">${escapeHtml(group.name)}</span><span class="group-label">群聊</span>`;
      row.addEventListener("click", () => void bindGroup(group.id));
      els.botList.append(row);
    }
    for (const bot of state.bots.length > 0 ? state.bots : [defaultBotView()]) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "bot-row";
      row.dataset.botId = bot.id;
      row.title = bot.description || bot.name;
      const isActive = !activeGroup() && bot.id === active.id;
      row.setAttribute("aria-pressed", String(isActive));
      if (isActive) row.classList.add("active");
      row.innerHTML = `${botAvatar(bot)}<span class="bot-name">${escapeHtml(bot.name)}</span>${
        bot.isDefault ? "" : '<span class="bot-dot" aria-hidden="true"></span>'
      }`;
      row.addEventListener("click", () => void bindBot(bot.id));
      els.botList.append(row);
    }
    renderBotSwitch();
  }

  function renderBotSwitch() {
    if (!els.botSwitchLabel || !els.botSwitchAvatar) return;
    const active = activeBot();
    const group = activeGroup();
    const label = group ? group.name : active.name;
    els.botSwitchLabel.textContent = label;
    els.botSwitchAvatar.classList.toggle("group", Boolean(group));
    if (group) {
      els.botSwitchAvatar.classList.remove("face");
      els.botSwitchAvatar.innerHTML = groupFaces(group);
      els.botSwitchAvatar.style.setProperty("--bot-color", "#0f766e");
    } else if (active.isDefault) {
      els.botSwitchAvatar.classList.add("face");
      els.botSwitchAvatar.innerHTML = `<img src="/brand.svg" alt="" class="avatar-brand" />`;
      els.botSwitchAvatar.style.setProperty("--bot-color", "#2563eb");
    } else {
      const shape = faceOf(active) || "nova";
      const color = /^#[0-9a-f]{6}$/i.test(active.color || "") ? active.color : "#2563eb";
      els.botSwitchAvatar.classList.add("face");
      els.botSwitchAvatar.innerHTML = window.NovaFaces?.faceSvg?.(shape, color) ?? `<img src="/brand.svg" alt="" class="avatar-brand" />`;
      els.botSwitchAvatar.style.setProperty("--bot-color", color);
    }
    if (!els.botSwitchList) return;
    els.botSwitchList.innerHTML = (state.groups.length > 0 ? state.groups : [])
      .map(
        (item) => `<button type="button" class="bot-switch-row${item.id === group?.id ? " active" : ""}" role="option" aria-selected="${item.id === group?.id}" data-switch-group="${escapeHtml(item.id)}">
          ${groupFaces(item, "sm")}
          <span class="bot-switch-meta"><strong>${escapeHtml(item.name)}</strong><span>群聊 · ${item.botIds.length} 个成员</span></span>
          ${item.id === group?.id ? '<span class="bot-check" aria-hidden="true">✓</span>' : ""}
        </button>`,
      )
      .join("") +
      (state.bots.length > 0 ? state.bots : [defaultBotView()])
      .map(
        (bot) => `<button type="button" class="bot-switch-row${!group && bot.id === active.id ? " active" : ""}" role="option" aria-selected="${!group && bot.id === active.id}" data-switch-bot="${escapeHtml(bot.id)}">
          ${botAvatar(bot, "sm")}
          <span class="bot-switch-meta"><strong>${escapeHtml(bot.name)}</strong><span>${escapeHtml(bot.description || "")}</span></span>
          ${!group && bot.id === active.id ? '<span class="bot-check" aria-hidden="true">✓</span>' : ""}
        </button>`,
      )
      .join("");
    $$("[data-switch-group]", els.botSwitchList).forEach((button) => {
      button.addEventListener("click", () => {
        closeBotMenu();
        void bindGroup(button.getAttribute("data-switch-group"));
      });
    });
    $$("[data-switch-bot]", els.botSwitchList).forEach((button) => {
      button.addEventListener("click", () => {
        closeBotMenu();
        const id = button.getAttribute("data-switch-bot");
        void bindBot(id);
      });
    });
  }

  function openBotMenu() {
    if (!els.botSwitchList) return;
    state.botMenuOpen = true;
    els.botSwitchList.hidden = false;
    els.botSwitchBtn?.setAttribute("aria-expanded", "true");
  }

  function closeBotMenu() {
    state.botMenuOpen = false;
    if (els.botSwitchList) els.botSwitchList.hidden = true;
    els.botSwitchBtn?.setAttribute("aria-expanded", "false");
  }

  async function bindBot(botId) {
    if (!state.activeId) {
      toast("先打开一个对话", "Bot 是绑定在对话上的", "error");
      return;
    }
    const conversation = activeConversation();
    try {
      const data = await api(`/api/conversations/${encodeURIComponent(state.activeId)}/bot`, {
        method: "PUT",
        body: JSON.stringify({ botId: botId === "default" ? "" : botId }),
      });
      if (conversation) {
        delete conversation.group;
        if (data.bot) {
          conversation.bot = { id: data.bot.id, name: data.bot.name, color: data.bot.color, avatarEmoji: data.bot.avatarEmoji };
          if (data.bot.provider && data.bot.modelId) {
            conversation.agent.provider = data.bot.provider;
            conversation.agent.modelId = data.bot.modelId;
            conversation.agent.modelName =
              state.models.find((model) => model.provider === data.bot.provider && model.id === data.bot.modelId)?.name ||
              data.bot.modelId;
          }
        } else {
          delete conversation.bot;
        }
      }
      if (conversation !== activeConversation()) return;
      renderBots();
      renderHeader();
      renderSidebar();
      toast("已切换 Bot", data.bot?.name || activeBot().name);
    } catch (error) {
      toast("切换失败", error.message, "error");
    }
  }

  async function bindGroup(groupId) {
    if (!state.activeId) {
      toast("先打开一个对话", "群聊是绑定在对话上的", "error");
      return;
    }
    const conversation = activeConversation();
    try {
      const data = await api(`/api/conversations/${encodeURIComponent(state.activeId)}/group`, {
        method: "PUT",
        body: JSON.stringify({ groupId: groupId || "" }),
      });
      if (conversation) {
        if (data.group) {
          conversation.group = {
            id: data.group.id,
            name: data.group.name,
            memberCount: data.group.botIds?.length ?? data.group.memberCount,
          };
        } else {
          delete conversation.group;
        }
        if (data.bot) {
          conversation.bot = { id: data.bot.id, name: data.bot.name, color: data.bot.color, avatarEmoji: data.bot.avatarEmoji };
          if (data.bot.provider && data.bot.modelId) {
            conversation.agent.provider = data.bot.provider;
            conversation.agent.modelId = data.bot.modelId;
          }
        } else {
          delete conversation.bot;
        }
      }
      if (conversation !== activeConversation()) return;
      renderBots();
      renderHeader();
      renderSidebar();
      toast(data.group ? "已切到群聊" : "已退出群聊", data.group?.name || "");
    } catch (error) {
      toast("切换失败", error.message, "error");
    }
  }

  function activeGroup() {
    const conversation = activeConversation();
    if (!conversation?.group) return null;
    return state.groups.find((group) => group.id === conversation.group.id) || { ...conversation.group, botIds: [] };
  }

  /**
   * The member strip above the composer is the group's `@` picker.
   *
   * Clicking a chip inserts `@name ` instead of sending, because the user
   * still has something to say; the chip only removes the memory burden of
   * spelling the name exactly.
   */
  function renderComposerMembers(group) {
    const host = els.composerMembers;
    if (!host) return;
    const members = group.botIds
      .map((id) => state.bots.find((bot) => bot.id === id))
      .filter(Boolean);
    if (members.length === 0) {
      host.hidden = true;
      host.replaceChildren();
      return;
    }
    host.hidden = false;
    host.replaceChildren();
    const speaker = activeBot();
    for (const member of members) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "member-chip";
      if (member.id === speaker.id) chip.classList.add("speaking");
      chip.title = member.id === speaker.id ? `当前发言人：${member.name}` : `让 ${member.name} 回答`;
      chip.innerHTML = `${botAvatar(member, "sm")}<span>${escapeHtml(member.name)}</span>`;
      chip.addEventListener("click", () => {
        const current = els.input.value.replace(/^\s+/, "");
        const prefix = `@${member.name} `;
        els.input.value = prefix + current.replace(/^@[^\s，,:：]+[\s，,:：]*/, "");
        els.input.focus();
        els.input.setSelectionRange(els.input.value.length, els.input.value.length);
        resizeInput();
      });
      host.append(chip);
    }
  }

  function renderHeader() {
    const conversation = activeConversation();
    const evidence = Boolean(conversation?.internal);
    els.chatTitle.textContent = conversation ? (evidence ? "证据 · " : "") + displayTitle(conversation) : "nova";
    els.chatTitle.title = els.chatTitle.textContent;
    const name = activeBot().name;
    const group = activeGroup();
    const hero = $(".empty-hero");
    const question = $(".start-question", hero);
    const hour = new Date().getHours();
    const greeting = hour < 5 ? "夜深了" : hour < 11 ? "早上好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : "晚上好";
    hero.classList.toggle("is-default", !evidence && !group && activeBot().isDefault);
    question.textContent = group ? "今天想和大家聊什么？" : activeBot().isDefault ? greeting + "，想做点什么？" : "今天想一起做点什么？";
    els.emptyRobot.setAttribute("aria-label", "和 " + (group?.name || name) + " 打个招呼");
    if (evidence) {
      // Read-only: a receiver session is opened to inspect the evidence of a
      // handed-off task, not to become another chat the person types into.
      els.input.disabled = true;
      els.input.placeholder = "委派证据 · 只读（切回其他对话继续）";
      if (els.composerBox) els.composerBox.classList.add("evidence");
      if (els.composerMembers) {
        els.composerMembers.hidden = true;
        els.composerMembers.replaceChildren();
      }
      if (els.emptyWordmark) els.emptyWordmark.querySelector("span").textContent = "证据";
      if (els.emptyRobot) {
        els.emptyRobot.innerHTML = window.NovaFaces?.faceSvg?.("zen", "#334155") ?? "";
      }
    } else {
      els.input.disabled = false;
      if (els.composerBox) els.composerBox.classList.remove("evidence");
      if (group) {
        const members = group.botIds
          .map((id) => state.bots.find((bot) => bot.id === id)?.name)
          .filter(Boolean);
        if (els.emptyWordmark) els.emptyWordmark.querySelector("span").textContent = group.name;
        if (els.emptyRobot) {
          const lead = state.bots.find((b) => b.id === group.defaultBotId) || state.bots[0];
          const shape = lead?.isDefault ? "nova" : (faceOf(lead) || "nova");
          const color = /^#[0-9a-f]{6}$/i.test(lead?.color || "") ? lead.color : "#2563eb";
          els.emptyRobot.innerHTML = window.NovaFaces?.faceSvg?.(shape, color) ?? "";
        }
        els.input.placeholder = members.length > 0 ? `在群里发消息，@${members[0]} 指定回答` : "在群里发消息";
        renderComposerMembers(group);
      } else {
        if (els.emptyWordmark) els.emptyWordmark.querySelector("span").textContent = name;
        if (els.emptyRobot) {
          const activeBot = conversation?.bot
            ? (state.bots.find((b) => b.id === conversation.bot.id) || conversation.bot)
            : (state.bots.find((b) => b.isDefault) || { isDefault: true, color: "#2563eb" });
          const shape = activeBot.isDefault ? "nova" : (faceOf(activeBot) || "nova");
          const color = /^#[0-9a-f]{6}$/i.test(activeBot.color || "") ? activeBot.color : "#2563eb";
          els.emptyRobot.innerHTML = window.NovaFaces?.faceSvg?.(shape, color) ?? "";
        }
        els.input.placeholder = `给 ${name} 发消息`;
        if (els.composerMembers) {
          els.composerMembers.hidden = true;
          els.composerMembers.replaceChildren();
        }
      }
    }
    if (conversation) {
      const value = `${conversation.agent.provider}|${conversation.agent.modelId}`;
      if (els.modelSelect.value !== value && $$("option", els.modelSelect).some((option) => option.value === value)) {
        els.modelSelect.value = value;
      }
    }
    renderModelButton();
    renderBotSwitch();
    els.sendBtn.disabled = evidence || !state.activeId || !els.input.value.trim();
  }

  function renderCounts() {
    const goals = state.goals.items.filter((goal) => goal.status !== "done" && goal.status !== "cancelled").length;
    if (els.goalCount) {
      els.goalCount.textContent = String(goals);
      els.goalCount.dataset.zero = String(goals === 0);
    }
    const scheduled = state.reminders.items.filter((item) => item.status === "scheduled").length;
    const unread = state.notifications.items.filter((item) => !item.read).length;
    const memories = state.memory.items?.length ?? state.memory.facts?.length ?? 0;
    const connectedChannels = (state.channels || []).filter((item) => item.status === "connected").length;
    const enabledChannels = (state.channels || []).filter((item) => item.enabled).length;
    if (els.memoryCount) {
      els.memoryCount.textContent = String(memories);
      els.memoryCount.dataset.zero = String(memories === 0);
    }
    if (els.reminderCount) {
      els.reminderCount.textContent = String(scheduled);
      els.reminderCount.dataset.zero = String(scheduled === 0);
    }
    if (els.channelCount) {
      els.channelCount.textContent = `${connectedChannels}/${enabledChannels}`;
      els.channelCount.dataset.zero = String(enabledChannels === 0);
      els.channelCount.title = `${connectedChannels} connected, ${enabledChannels} enabled`;
    }
    if (els.skillCount) {
      els.skillCount.textContent = String((state.skills || []).length);
      els.skillCount.dataset.zero = String((state.skills || []).length === 0);
    }
    if (els.notificationCount) {
      els.notificationCount.textContent = String(unread);
      els.notificationCount.dataset.count = String(unread);
      els.notificationCount.dataset.zero = String(unread === 0);
    }
  }

  function renderStatus() {
    document.body.dataset.agentState = state.busy ? "speaking" : "idle";
    if (els.statusLabel) els.statusLabel.textContent = "设置";
    els.statusBtn.title = "设置";
    els.statusBtn.setAttribute("aria-label", "设置");
  }

  const api = authRequest;

  const eventUrl = (path) => path;

  function toast(title, body, kind = "info") {
    const element = document.createElement("div");
    element.className = `toast${kind === "error" ? " error" : ""}`;
    element.innerHTML = '<span class="toast-icon"></span><div class="toast-content"><strong></strong><p></p></div><button type="button" class="toast-close" aria-label="关闭"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>';
    $("strong", element).textContent = title;
    const p = $("p", element);
    if (body) p.textContent = body;
    else p.hidden = true;
    let dismissed = false;
    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      clearTimeout(timer);
      element.style.opacity = "0";
      element.style.transform = "translate3d(0, 6px, 0) scale(0.97)";
      setTimeout(() => element.remove(), 200);
    };
    let timer = setTimeout(dismiss, 4200);
    element.addEventListener("mouseenter", () => clearTimeout(timer));
    element.addEventListener("mouseleave", () => {
      if (!dismissed) timer = setTimeout(dismiss, 2200);
    });
    $(".toast-close", element)?.addEventListener("click", (e) => {
      e.stopPropagation();
      dismiss();
    });
    els.toasts.append(element);
  }

  function browserNotify(title, body) {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    try {
      new Notification(title, { body, icon: "/favicon.svg" });
    } catch {
      // ignore
    }
  }

  // ---------------------------------------------------------------- auth gate

  const authEls = {
    gate: $("#authGate"),
    form: $("#authForm"),
    username: $("#authUsername"),
    password: $("#authPassword"),
    displayRow: $("#authDisplayRow"),
    displayName: $("#authDisplayName"),
    error: $("#authError"),
    submit: $("#authSubmit"),
    switchBtn: $("#authSwitch"),
    switchText: $("#authSwitchText"),
    subtitle: $("#authSubtitle"),
    note: $("#authNote"),
    app: $("#app"),
  };

  const authView = { mode: "login", busy: false, registrationOpen: true };

  function showAuthError(message) {
    authEls.error.textContent = message || "";
    authEls.error.hidden = !message;
  }

  function setAuthMode(mode) {
    authView.mode = mode;
    const registering = mode === "register";
    const canRegister = authView.registrationOpen;
    authEls.displayRow.hidden = !registering;
    authEls.subtitle.textContent = registering ? "创建你的工作台" : "登录你的工作台";
    authEls.submit.textContent = registering ? "注册" : "登录";
    authEls.switchText.textContent = registering
      ? "已经有账号？"
      : canRegister
        ? "还没有账号？"
        : "注册已由管理员关闭";
    authEls.switchBtn.textContent = registering ? "登录" : "注册";
    authEls.switchBtn.hidden = !registering && !canRegister;
    authEls.password.autocomplete = registering ? "new-password" : "current-password";
    showAuthError("");
  }

  async function loadAuthStatus() {
    try {
      const status = await authRequest("/api/auth/status");
      authView.registrationOpen = Boolean(status.registrationOpen) || !status.hasAccounts;
    } catch {
      authView.registrationOpen = false;
    }
  }

  function showGate(note) {
    for (const child of authEls.app.children) {
      if (child !== authEls.gate && !child.inert) {
        child.dataset.authLocked = "";
        child.inert = true;
      }
    }
    authEls.gate.hidden = false;
    authEls.app.classList.add("locked");
    authEls.note.hidden = !note;
    authEls.note.textContent = note || "";
    authEls.username.focus();
  }

  function hideGate() {
    for (const child of authEls.app.querySelectorAll(":scope > [data-auth-locked]")) {
      child.inert = false;
      delete child.dataset.authLocked;
    }
    authEls.gate.hidden = true;
    authEls.app.classList.remove("locked");
    syncSidebar();
  }

  authEls.switchBtn.addEventListener("click", () => {
    setAuthMode(authView.mode === "login" ? "register" : "login");
  });

  authEls.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (authView.busy) return;
    authView.busy = true;
    authEls.submit.disabled = true;
    showAuthError("");
    try {
      const registering = authView.mode === "register";
      const body = {
        username: authEls.username.value.trim(),
        password: authEls.password.value,
      };
      if (registering) body.displayName = authEls.displayName.value.trim();
      const result = await authRequest(registering ? "/api/auth/register" : "/api/auth/login", {
        method: "POST",
        body: JSON.stringify(body),
      });
      auth.csrf = result.csrf || "";
      auth.user = result.user || null;
      authEls.password.value = "";
      hideGate();
      await bootstrap();
    } catch (error) {
      showAuthError(error.message || "登录失败");
    } finally {
      authView.busy = false;
      authEls.submit.disabled = false;
    }
  });

  async function ensureSession() {
    try {
      const me = await authRequest("/api/auth/me");
      auth.csrf = me.csrf || csrfCookie();
      auth.user = me.user || null;
      authView.registrationOpen = Boolean(me.registrationOpen);
      hideGate();
      return true;
    } catch (error) {
      if (error.status === 401) {
        await loadAuthStatus();
        setAuthMode("login");
        showGate("");
        return false;
      }
      await loadAuthStatus();
      showGate("无法连接服务");
      return false;
    }
  }

  async function bootstrap() {
    try {
      const data = await api("/api/bootstrap");
      state.health = data.health;
      state.models = data.models || [];
      state.conversations = data.conversations || [];
      state.bots = data.bots || [];
      state.groups = data.groups || [];
      state.memory = data.memory || { facts: [], items: [] };
      state.channels = data.channels || [];
      state.channelLinks = data.channelLinks || [];
      state.skills = data.skills || [];
      state.skillDrafts = data.skillDrafts || [];
      state.mcp = data.mcp || [];
      state.policy = data.policy || null;
      state.permissionMode = data.permissionMode === "allow" || data.permissionMode === "plan" ? data.permissionMode : "ask";
      state.sandbox = data.health?.sandbox || null;
      state.reminders = data.reminders || { items: [] };
      state.routines = data.routines || { items: [] };
      state.goals = data.goals || { items: [] };
      state.approvals = data.approvals || { items: [] };
      state.handoffs = data.handoffs || [];
      applyFeedback(data.feedback || []);
      state.inbox = data.inbox || { items: [], count: 0 };
      state.notifications = data.notifications || { items: [] };
      state.usage = data.usage;
      for (const item of state.notifications.items || []) state.knownNotifications.add(item.id);
      fillModels();
      renderPermissionMode();
      let requested;
      try { requested = localStorage.getItem("nova.active"); } catch {}
      const first = state.conversations.find((conversation) => !conversation.archived && conversation.id === requested)
        || state.conversations.find((conversation) => !conversation.archived);
      if (first) await loadConversation(first.id, { animate: false });
      else await createConversation();
      connectGlobal();
      renderAll();
      renderInboxBadge();
    } catch (error) {
      if (error.status === 401) {
        setAuthMode("login");
        showGate("登录已过期，请重新登录");
        return;
      }
      if (error.status === 503) {
        renderSetupState(error.message);
        return;
      }
      els.statusDot.className = "status-dot offline";
      els.statusBtn.title = "无法连接服务";
      els.emptyState.hidden = true;
      const notice = document.createElement("div");
      notice.className = "notice warn";
      notice.textContent = `无法加载 nova：${error.message}`;
      els.messageList.append(notice);
    }
  }

  function renderSetupState(detail) {
    els.emptyState.hidden = true;
    const admin = auth.user?.role === "admin";
    const notice = document.createElement("div");
    notice.className = "notice warn setup-notice";
    notice.innerHTML = `
      <strong>还差一步：配置模型</strong>
      <p>${escapeHtml(detail || "nova 还没有可用的模型提供方。")}</p>
      <p>${
        admin
          ? "在右侧设置里填写 Provider、Model 和 API Key，保存后即可开始对话。"
          : "请联系管理员在设置里配置模型。"
      }</p>
      ${admin ? '<button class="btn" id="setupOpen">打开设置</button>' : ""}`;
    els.messageList.append(notice);
    $("#setupOpen", notice)?.addEventListener("click", () => openDrawer("settings"));
  }

  const PERMISSION_MODES = {
    ask: {
      label: "每次询问",
      short: "每次询问",
      description: "修改文件或执行命令前先征求你的同意",
      icon: '<path d="M12 3l7 3v5c0 4.4-2.8 8.4-7 10-4.2-1.6-7-5.6-7-10V6l7-3z"/><path d="M9.5 12l1.8 1.8L15 9.5"/>',
    },
    allow: {
      label: "完全访问",
      short: "完全访问",
      description: "自动执行修改和命令，不再逐项确认",
      icon: '<path d="M12 3l7 3v5c0 4.4-2.8 8.4-7 10-4.2-1.6-7-5.6-7-10V6l7-3z"/><path d="M12 8v4M12 16h.01"/>',
    },
    plan: {
      label: "规划模式",
      short: "规划",
      description: "只读分析，不修改文件、不执行命令",
      icon: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 1.5"/>',
    },
  };

  function renderModelButton() {
    const conversation = activeConversation();
    const name = conversation?.agent?.modelName || els.modelSelect.selectedOptions[0]?.textContent || "选择模型";
    if (els.modelButtonLabel) {
      els.modelButtonLabel.textContent = name;
      els.modelMenuBtn.title = "选择模型 · " + name;
    }
  }

  const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const THINKING_LABELS = {
    off: "关闭（最快）", minimal: "极简", low: "轻度（快速）", medium: "标准",
    high: "深度思考", xhigh: "超深度", max: "最大",
  };

  function thinkingModel(conversation) {
    const agent = conversation?.agent;
    if (!agent) return undefined;
    return (state.models || []).find((model) => model.provider === agent.provider && model.id === agent.modelId);
  }

  function supportedThinkingLevels(conversation) {
    const model = thinkingModel(conversation);
    if (model) {
      const levels = Array.isArray(model.supportedThinkingLevels) ? model.supportedThinkingLevels : [];
      return levels.length ? levels : ["off"];
    }
    return THINKING_LEVELS;
  }

  function thinkingOptionsHtml(conversation) {
    const current = conversation?.agent?.thinkingLevel || "low";
    const levels = supportedThinkingLevels(conversation);
    return levels
      .map((level) => `<option value="${escapeHtml(level)}"${level === current ? " selected" : ""}>${escapeHtml(THINKING_LABELS[level] || level)}</option>`)
      .join("");
  }

  function renderModelMenu() {
    if (!els.modelMenu) return;
    const conversation = activeConversation();
    const currentValue = conversation
      ? `${conversation.agent.provider}|${conversation.agent.modelId}`
      : els.modelSelect.value;
    const models = state.models || [];
    const items = models
      .map((model) => {
        const value = `${model.provider}|${model.id}`;
        const active = value === currentValue;
        return `<button class="composer-menu-item${active ? " active" : ""}" data-model-value="${escapeHtml(value)}" role="menuitemradio" aria-checked="${active}">
          <span class="menu-item-copy"><strong>${escapeHtml(model.name)}</strong><small>${escapeHtml(model.provider)} · ${Math.round((model.contextWindow || 0) / 1000)}k 上下文</small></span>
          <svg class="icon menu-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>
        </button>`;
      })
      .join("");
    els.modelMenu.innerHTML = `
      <div class="composer-menu-head">选择模型</div>
      <div class="composer-menu-list">${items || '<div class="composer-menu-empty">还没有可用模型</div>'}</div>
      <div class="composer-menu-sep"></div>
      <label class="composer-menu-field"><span>思考强度</span>
        <select id="thinkingSelect">${thinkingOptionsHtml(conversation)}</select>
      </label>`;
    for (const button of $$("[data-model-value]", els.modelMenu)) {
      button.addEventListener("click", () => {
        els.modelSelect.value = button.getAttribute("data-model-value") || "";
        els.modelSelect.dispatchEvent(new Event("change"));
        closeComposerMenus();
      });
    }
    $("#thinkingSelect", els.modelMenu)?.addEventListener("change", (event) => {
      void changeAgent({ thinkingLevel: event.target.value });
    });
  }

  function fillModels() {
    els.modelSelect.replaceChildren();
    for (const model of state.models) {
      const option = document.createElement("option");
      option.value = `${model.provider}|${model.id}`;
      option.textContent = `${model.name}`;
      option.title = `${model.provider}/${model.id} · ${Math.round(model.contextWindow / 1000)}k`;
      els.modelSelect.append(option);
    }
    renderModelMenu();
    renderModelButton();
  }

  function renderPermissionMode() {
    const mode = PERMISSION_MODES[state.permissionMode] ? state.permissionMode : "ask";
    const entry = PERMISSION_MODES[mode];
    if (els.permissionModeLabel) els.permissionModeLabel.textContent = entry.short;
    if (els.permissionModeIcon) {
      els.permissionModeIcon.innerHTML = entry.icon;
    }
    if (els.permissionModeBtn) {
      els.permissionModeBtn.dataset.mode = mode;
      els.permissionModeBtn.title = `${entry.label} · ${entry.description}`;
    }
    renderPermissionMenu();
  }

  function renderPermissionMenu() {
    if (!els.permissionMenu) return;
    els.permissionMenu.innerHTML = `
      <div class="composer-menu-head">执行权限</div>
      ${Object.entries(PERMISSION_MODES)
        .map(
          ([value, item]) => `<button class="composer-menu-item${state.permissionMode === value ? " active" : ""}" data-permission-mode="${value}" role="menuitemradio" aria-checked="${state.permissionMode === value}">
            <span class="menu-item-icon"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${item.icon}</svg></span>
            <span class="menu-item-copy"><strong>${item.label}</strong><small>${item.description}</small></span>
            <svg class="icon menu-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>
          </button>`,
        )
        .join("")}`;
    for (const button of $$("[data-permission-mode]", els.permissionMenu)) {
      button.addEventListener("click", () => {
        void setPermissionMode(button.getAttribute("data-permission-mode") || "ask");
        closeComposerMenus();
      });
    }
  }

  async function setPermissionMode(mode) {
    if (!PERMISSION_MODES[mode]) return;
    try {
      await api("/api/permission-mode", { method: "PUT", body: JSON.stringify({ mode }) });
      state.permissionMode = mode;
      renderPermissionMode();
      if (state.drawer === "settings") renderSettingsDrawer();
      toast("执行权限已切换", PERMISSION_MODES[mode].label);
    } catch (error) {
      toast("切换失败", error.message, "error");
    }
  }

  function closeComposerMenus() {
    if (els.modelMenu) els.modelMenu.hidden = true;
    if (els.permissionMenu) els.permissionMenu.hidden = true;
    els.modelMenuBtn?.setAttribute("aria-expanded", "false");
    els.permissionModeBtn?.setAttribute("aria-expanded", "false");
  }

  function toggleComposerMenu(menu) {
    const target = menu === "model" ? els.modelMenu : els.permissionMenu;
    const open = target?.hidden === false;
    closeComposerMenus();
    if (!target || open) return;
    if (menu === "model") renderModelMenu();
    else renderPermissionMenu();
    target.hidden = false;
    (menu === "model" ? els.modelMenuBtn : els.permissionModeBtn)?.setAttribute("aria-expanded", "true");
  }

  async function loadConversation(id, options = {}) {
    // Keep the current stream alive until its replacement is ready. A delayed
    // response must never take over a newer selection.
    const version = ++state.loadVersion;
    try {
      const page = await api("/api/conversations/" + encodeURIComponent(id) + "/messages?limit=80");
      if (version !== state.loadVersion) return false;
      closeStream();
      closeSidebar();
      closeBotMenu();
      closeComposerMenus();
      stopDictation();
      if (state.activeId && !els.input.disabled && els.input.value) {
        state.drafts.set(state.activeId, els.input.value);
      }
      state.activeId = id;
      state.entries = [];
      state.entryMap.clear();
      state.rendered.clear();
      state.lastDay = null;
      state.live = null;
      state.busy = false;
      state.pendingSend = false;
      state.runStartedAt = 0;
      removeOptimisticUser();
      state.docs = {};
      state.speaker = null;
      state.oldestId = null;
      state.fullRender = true;
      try { localStorage.setItem("nova.active", id); } catch {}
      const existing = activeConversation();
      if (existing) Object.assign(existing, page.conversation);
      else if (page.conversation) state.conversations.push(page.conversation);
      els.input.value = activeConversation()?.internal ? "" : state.drafts.get(id) || "";
      state.drafts.delete(id);
      mergeEntries(page.entries || []);
      state.hasMore = Boolean(page.hasMore);
      renderAll();
      resizeInput();
      openStream(id);
      followLatest();
      if (options.animate !== false && !prefersReducedMotion()) {
        const target = els.emptyState.hidden ? els.messageList : $(".empty-hero");
        target.animate?.([{ opacity: .32, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }],
          { duration: 265, easing: "cubic-bezier(.22,1,.36,1)" });
      }
      return true;
    } catch (error) {
      if (version === state.loadVersion) toast("打开对话失败", error.message, "error");
      return false;
    }
  }

  function openStream(id) {
    const source = new EventSource(eventUrl(`/api/conversations/${encodeURIComponent(id)}/stream`));
    state.activeStream = source;
    source.addEventListener("open", () => {
      if (state.activeStream !== source) return;
      state.streamOpen = true;
      renderStatus();
    });
    source.addEventListener("view", (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      if (state.activeStream !== source || state.activeId !== id) return;
      const fresh = mergeEntries(payload.entries || []);
      if ($("#optimisticUser") && (payload.entries || []).some((entry) => entry?.kind === "pi.user")) {
        removeOptimisticUser();
      }
      if (payload.mode === "full") {
        state.docs = payload.docs || {};
      } else if (payload.docs) {
        state.docs = state.docs || {};
        for (const [kind, value] of Object.entries(payload.docs)) {
          if (value === null) delete state.docs[kind];
          else state.docs[kind] = value;
        }
      }
      state.live = state.docs["pi.live"] || null;
      const hasAssistant = (payload.entries || []).some((entry) => entry?.kind === "pi.assistant");
      if (hasAssistant || state.live?.runFailure) state.pendingSend = false;
      const nextBusy = Boolean(state.live?.run) || (state.pendingSend && !hasAssistant && !state.live?.runFailure);
      if (nextBusy && !state.busy) state.runStartedAt = Date.now();
      if (!nextBusy && state.busy) state.runStartedAt = 0;
      state.busy = nextBusy;
      if (fresh && state.rendered.has(state.entries.at(-1)?.id)) state.fullRender = true;
      scheduleRender();
    });
    source.addEventListener("error", () => {
      if (state.activeStream !== source) return;
      state.streamOpen = false;
      renderStatus();
    });
  }

  function closeStream() {
    state.activeStream?.close();
    state.activeStream = null;
    state.streamOpen = false;
  }

  function connectGlobal() {
    state.globalStream?.close();
    const source = new EventSource(eventUrl("/api/events"));
    state.globalStream = source;
    source.addEventListener("open", () => {
      state.globalOpen = true;
      renderStatus();
    });
    source.addEventListener("error", () => {
      state.globalOpen = false;
      renderStatus();
    });
    source.addEventListener("doc", (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      handleDoc(payload.kind, payload.value);
    });
  }

  function handleDoc(kind, value) {
    if (kind === "nova.memory") {
      // Doc events carry the raw session document (items only). Keep the
      // derived stats and vector status that /api/bootstrap supplied, and
      // recompute stats locally so the drawer never shows stale counts.
      const all = value?.items || [];
      // The main list is confirmed knowledge; proposals belong to the review
      // block, not to the list a user reads as "what the agent knows".
      const items = all.filter((item) => item.pending !== true);
      state.memory = {
        facts: value?.facts || [],
        items,
        stats: summarizeMemory(items),
        // Pending proposals live in the same document; deriving them here keeps
        // the review block correct after any write, without a second endpoint.
        pending: all
          .filter((item) => item.pending === true)
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((item) => ({ id: item.id, text: item.text, kind: item.kind, scope: item.scope, createdAt: item.createdAt })),
        // The grouped "about me" view is derived from these items, so a doc
        // update invalidates it; refetch only while the drawer is that view.
        about: null,
        vectors: state.memory.vectors,
      };
      renderCounts();
      void refreshInbox();
      if (state.drawer === "memory") {
        api("/api/memory/about")
          .then((about) => {
            state.memory.about = about;
            if (state.drawer === "memory") renderMemoryDrawer();
          })
          .catch(() => undefined);
      }
    } else if (kind === "nova.reminders") {
      state.reminders = value || { items: [] };
      renderCounts();
    } else if (kind === "nova.routines") {
      state.routines = value || { items: [] };
      renderCounts();
      // A routine that failed is an inbox row too.
      void refreshInbox();
    } else if (kind === "nova.goals") {
      state.goals = value || { items: [] };
      renderCounts();
      // A stalled goal is an inbox row, so the projection needs the same refresh
      // a memory or approval write triggers.
      void refreshInbox();
      if (state.drawer === "goals") renderGoalsDrawer();
    } else if (kind === "nova.inbox") {
      // The inbox list is a projection over other documents, so a change here is
      // the owner's own done/snooze decision: re-read the projection.
      void refreshInbox();
    } else if (kind === "nova.approvals") {
      state.approvals = value || { items: [] };
      renderApprovals();
      void refreshInbox();
    } else if (kind === "nova.feedback") {
      applyFeedback(value?.items || []);
    } else if (kind === "nova.notifications") {
      const previous = state.notifications;
      state.notifications = value || { items: [] };
      const fresh = state.notifications.items.filter((item) => !item.read && !state.knownNotifications.has(item.id));
      for (const item of fresh) {
        state.knownNotifications.add(item.id);
        // A heartbeat carries the brief, not a reminder; the label should match
        // what the person is reading.
        const heartbeat = String(item.id).startsWith("heartbeat:");
        toast(heartbeat ? "简报" : "提醒", item.text, "info");
        browserNotify(heartbeat ? "nova 简报" : "nova 提醒", item.text);
      }
      if (!previous || previous.items.length !== state.notifications.items.length) {
        for (const item of state.notifications.items) state.knownNotifications.add(item.id);
      }
      renderCounts();
    } else if (kind === "nova.chats") {
      const metas = value?.items || [];
      for (const meta of metas) {
        const existing = state.conversations.find((conversation) => conversation.id === meta.id);
        if (existing) {
          existing.title = meta.title;
          if (existing.id === state.activeId && !existing.internal) {
            els.chatTitle.textContent = displayTitle(existing);
            els.chatTitle.title = els.chatTitle.textContent;
          }
          existing.updatedAt = meta.updatedAt;
          existing.archived = meta.archived;
        }
      }
      for (const conversation of state.conversations) {
        if (!metas.some((meta) => meta.id === conversation.id)) {
          conversation.archived = true;
        }
      }
      renderSidebar();
    }
  }

  async function createConversation() {
    if (state.creating || !authEls.gate.hidden) return;
    state.creating = true;
    $("#newChat").disabled = true;
    try {
      const data = await api("/api/conversations", { method: "POST", body: JSON.stringify({}) });
      state.conversations.push(data.conversation);
      const loaded = await loadConversation(data.conversation.id);
      if (loaded && matchMedia("(pointer:fine)").matches) els.input.focus();
    } catch (error) {
      toast("新建对话失败", error.message, "error");
    } finally {
      state.creating = false;
      $("#newChat").disabled = false;
    }
  }

  async function archiveConversation(id) {
    try {
      await api(`/api/conversations/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: true }),
      });
      const conversation = state.conversations.find((entry) => entry.id === id);
      if (conversation) conversation.archived = true;
      if (state.activeId === id) {
        const next = state.conversations.find((entry) => !entry.archived);
        if (next) await loadConversation(next.id);
        else await createConversation();
      } else {
        renderSidebar();
      }
    } catch (error) {
      toast("归档失败", error.message, "error");
    }
  }

  async function restoreConversation(id) {
    try {
      await api(`/api/conversations/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: false }),
      });
      const conversation = state.conversations.find((entry) => entry.id === id);
      if (conversation) conversation.archived = false;
      renderSidebar();
      toast("已恢复", conversation?.title || "对话已回到列表");
    } catch (error) {
      toast("恢复失败", error.message, "error");
    }
  }

  /**
   * Drag a file onto the composer: it lands in the workspace, and the message
   * carries the path so the assistant reads it instead of guessing. A drop is
   * not a paste — the file must be somewhere the agent's tools can reach.
   */
  let dropDepth = 0;

  function setDropActive(active) {
    if (!els.composerBox || !els.composerDrop) return;
    els.composerBox.classList.toggle("dropping", active);
    els.composerDrop.hidden = !active;
  }

  function workspacePathForDrop(file) {
    const stamp = new Date().toISOString().slice(0, 10);
    const safe = file.name.replace(/[\/:*?"<>|]/g, "_");
    return `uploads/${stamp}/${safe}`;
  }

  async function uploadDroppedFiles(files) {
    const id = state.activeId;
    const owner = auth.user;
    if (!id || els.input.disabled) return;
    const list = [...files].filter((file) => file && file.size > 0);
    if (list.length === 0) return;
    const paths = [];
    for (const file of list) {
      const target = workspacePathForDrop(file);
      const form = new FormData();
      form.append("path", target);
      form.append("file", file, file.name);
      try {
        const result = await api("/api/workspace/upload", { method: "POST", body: form });
        paths.push(result.path);
        toast("已放入工作区", `${result.name} · ${result.path}`);
      } catch (error) {
        toast("上传失败", error.message, "error");
      }
    }
    if (paths.length && auth.user === owner) appendDraft(id, paths.map((path) => "@" + path).join(" "), " ");
  }

  function bindComposerDrop() {
    if (!els.composerBox) return;
    els.composerBox.addEventListener("dragenter", (event) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      dropDepth += 1;
      setDropActive(true);
    });
    els.composerBox.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    });
    els.composerBox.addEventListener("dragleave", () => {
      dropDepth = Math.max(0, dropDepth - 1);
      if (dropDepth === 0) setDropActive(false);
    });
    els.composerBox.addEventListener("drop", (event) => {
      event.preventDefault();
      dropDepth = 0;
      setDropActive(false);
      const files = event.dataTransfer?.files;
      if (!files || files.length === 0) return;
      void uploadDroppedFiles(files);
    });
  }

  // The desktop hides the system caption buttons and draws its own, so the
  // strip above the app belongs to nova alone. The MyGo bridge is the only
  // window API here; in a browser these controls never render.
  function bindWindowControls() {
    const controls = window.mygo?.window;
    if (!document.body.classList.contains("desktop-shell") || !controls) return;
    const maxButton = $("#winMax");
    const syncMaximized = async () => {
      if (!maxButton) return;
      try {
        maxButton.dataset.maximized = String(await controls.isMaximized());
      } catch {
        delete maxButton.dataset.maximized;
      }
    };
    $("#winMin")?.addEventListener("click", () => void controls.minimize());
    maxButton?.addEventListener("click", async () => {
      await controls.toggleMaximize();
      await syncMaximized();
    });
    $("#winClose")?.addEventListener("click", () => void controls.close());
    window.addEventListener("resize", () => void syncMaximized());
    void syncMaximized();
  }

  function bindComposerAttach() {
    const button = $("#attachBtn");
    const input = $("#attachInput");
    if (!button || !input) return;
    button.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      const files = input.files;
      if (files && files.length > 0) void uploadDroppedFiles(files);
      input.value = "";
    });
  }

  // Drafts live only in this page, keyed by conversation. An upload or a
  // failed send can finish after the person has moved to another thread.
  function appendDraft(id, text, separator = "\n") {
    const current = id === state.activeId;
    const draft = current ? els.input.value : state.drafts.get(id) || "";
    const next = draft ? draft + separator + text : text;
    if (current) {
      els.input.value = next;
      resizeInput();
      els.input.focus();
    } else {
      state.drafts.set(id, next);
      renderSidebar();
    }
  }

  async function sendMessage(text) {
    if (activeConversation()?.internal || els.input.disabled) return;
    const id = state.activeId;
    if (!id || !text.trim() || !authEls.gate.hidden) return;
    const owner = auth.user;
    stopDictation();
    els.input.value = "";
    resizeInput();
    followLatest();
    // Show the message and the thinking row immediately; the server commit
    // and SSE frame can lag the click by a few network round trips.
    appendOptimisticUser(text);
    state.pendingSend = true;
    if (!state.busy) {
      state.busy = true;
      state.runStartedAt = Date.now();
      renderRunState();
    }
    if (following) followLatest();
    try {
      await api("/api/conversations/" + encodeURIComponent(id) + "/messages", {
        method: "POST",
        body: JSON.stringify({ text, requestId: crypto.randomUUID() }),
      });
    } catch (error) {
      if (auth.user !== owner) return;
      removeOptimisticUser();
      state.pendingSend = false;
      state.busy = Boolean(state.live?.run);
      if (!state.busy) state.runStartedAt = 0;
      renderRunState();
      appendDraft(id, text);
      toast("发送失败，已放回草稿", error.message, "error");
    }
  }

  async function stopRun() {
    if (!state.activeId) return;
    try {
      await api(`/api/conversations/${encodeURIComponent(state.activeId)}/abort`, { method: "POST" });
      toast("已停止", "当前这一轮已中止");
    } catch (error) {
      toast("停止失败", error.message, "error");
    }
  }

  async function compactConversation() {
    if (!state.activeId) return;
    try {
      await api(`/api/conversations/${encodeURIComponent(state.activeId)}/compact`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      toast("压缩已开始", "后台会总结较早的对话");
    } catch (error) {
      toast("压缩失败", error.message, "error");
    }
  }

  async function changeAgent(patch) {
    if (!state.activeId) return;
    const conversation = activeConversation();
    try {
      const result = await api(`/api/conversations/${encodeURIComponent(state.activeId)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      if (conversation) {
        const agent = result?.agent;
        if (agent) {
          const model = state.models.find((entry) => entry.id === agent.modelId && entry.provider === agent.provider);
          conversation.agent = {
            ...conversation.agent,
            provider: agent.provider,
            modelId: agent.modelId,
            modelName: model?.name ?? conversation.agent.modelName,
            thinkingLevel: agent.thinkingLevel,
          };
        } else if (patch.modelId) {
          const model = state.models.find((entry) => entry.id === patch.modelId && entry.provider === patch.provider);
          if (model) {
            conversation.agent.modelName = model.name;
            conversation.agent.modelId = model.id;
            conversation.agent.provider = model.provider;
          }
        }
        if (!agent && patch.thinkingLevel) conversation.agent.thinkingLevel = patch.thinkingLevel;
      }
      if (conversation === activeConversation()) {
        renderHeader();
        const menuThinking = $("#thinkingSelect", els.modelMenu || document);
        if (menuThinking && conversation) {
          menuThinking.innerHTML = thinkingOptionsHtml(conversation);
          menuThinking.value = conversation.agent.thinkingLevel || "";
        }
        const drawerThinking = $("#drawerThinking", els.drawerBody || document);
        if (drawerThinking && conversation) {
          drawerThinking.innerHTML = thinkingOptionsHtml(conversation);
          drawerThinking.value = conversation.agent.thinkingLevel || "";
        }
      }
    } catch (error) {
      toast("设置失败", error.message, "error");
      renderHeader();
    }
  }

  async function loadEarlier() {
    const id = state.activeId;
    const button = $("#loadEarlier");
    if (!id || !state.oldestId || button?.disabled) return;
    if (button) button.disabled = true;
    try {
      const page = await api("/api/conversations/" + encodeURIComponent(id) + "/messages?before=" + state.oldestId + "&limit=80");
      if (state.activeId !== id) return;
      const anchor = $("[data-entry-id]", els.messageList);
      const top = anchor?.getBoundingClientRect().top;
      mergeEntries(page.entries || []);
      state.hasMore = Boolean(page.hasMore);
      following = false;
      renderMessages(true);
      const restored = anchor && $('[data-entry-id="' + anchor.dataset.entryId + '"]', els.messageList);
      if (restored) els.messages.scrollTop += restored.getBoundingClientRect().top - top;
      syncReadingPosition();
    } catch (error) {
      toast("加载失败", error.message, "error");
    } finally {
      if (button) button.disabled = false;
    }
  }

  function resizeInput() {
    els.input.style.height = "auto";
    els.input.style.height = `${Math.min(180, els.input.scrollHeight)}px`;
    els.sendBtn.disabled = els.input.disabled || !state.activeId || !els.input.value.trim();
  }

  const narrowSidebar = matchMedia("(max-width: 900px)");
  function syncSidebar() {
    els.sidebar.inert = !authEls.gate.hidden || (narrowSidebar.matches
      ? !els.app.classList.contains("sidebar-open")
      : document.body.classList.contains("sidebar-collapsed"));
  }
  narrowSidebar.addEventListener("change", closeSidebar);

  function openSidebar() {
    els.app.classList.add("sidebar-open");
    $("#menuBtn").setAttribute("aria-expanded", "true");
    els.sidebar.inert = false;
    $("#sidebarClose").focus({ preventScroll: true });
  }

  function closeSidebar() {
    const wasOpen = els.app.classList.contains("sidebar-open");
    els.app.classList.remove("sidebar-open");
    $("#menuBtn").setAttribute("aria-expanded", "false");
    if (wasOpen) $("#menuBtn").focus({ preventScroll: true });
    syncSidebar();
  }

  function moveNavPill(button) {
    const pill = els.navPill;
    if (!button) {
      pill.classList.remove("visible", "moving");
      return;
    }
    const navRect = els.nav.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const x = Math.round(rect.left - navRect.left);
    const y = Math.round(rect.top - navRect.top);
    if (!pill.classList.contains("visible")) {
      pill.classList.add("instant");
      pill.style.setProperty("--nav-pill-x", `${x}px`);
      pill.style.setProperty("--nav-pill-y", `${y}px`);
      pill.classList.add("visible");
      setTimeout(() => pill.classList.remove("instant"), 0);
      return;
    }
    pill.classList.remove("moving");
    void pill.offsetWidth;
    pill.style.setProperty("--nav-pill-x", `${x}px`);
    pill.style.setProperty("--nav-pill-y", `${y}px`);
    pill.classList.add("moving");
  }

  let drawerCloseTimer = 0;

  function drawerDurationMs() {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return 150;
    if (window.matchMedia?.("(max-width: 768px)").matches) return 340;
    return 220;
  }

  function openDrawer(name, trigger) {
    if (!authEls.gate.hidden) return;
    if (state.drawer === name && !els.drawer.hidden && els.drawer.classList.contains("is-open")) return;
    if (drawerCloseTimer) {
      clearTimeout(drawerCloseTimer);
      drawerCloseTimer = 0;
    }
    state.drawer = name;
    state.drawerTrigger = trigger || null;
    closeComposerMenus();
    closeBotMenu();
    els.drawerBody.scrollTop = 0;
    renderDrawer();
    const navButton = trigger && trigger.matches?.(".nav-item[data-drawer]") ? trigger : null;
    closeSidebar();
    els.drawer.hidden = false;
    els.overlay.hidden = false;
    void els.drawer.offsetWidth;
    els.drawer.classList.add("is-open");
    els.overlay.classList.add("is-open");
    $$(".nav-item.active").forEach((item) => item.classList.remove("active"));
    if (navButton) navButton.classList.add("active");
    moveNavPill(navButton);
    els.drawerTitle.tabIndex = -1;
    const first = name === "search" ? $("#searchQuery") : null;
    (first || els.drawerTitle).focus({ preventScroll: true });
  }

  function closeDrawer() {
    if (els.drawer.hidden && !els.drawer.classList.contains("is-open")) return;
    const trigger = state.drawerTrigger;
    state.drawer = null;
    state.recorderEntry = null;
    state.drawerTrigger = null;
    $$(".nav-item.active").forEach((item) => item.classList.remove("active"));
    moveNavPill(null);
    els.drawer.classList.remove("is-open");
    els.overlay.classList.remove("is-open");
    if (drawerCloseTimer) clearTimeout(drawerCloseTimer);
    drawerCloseTimer = setTimeout(() => {
      drawerCloseTimer = 0;
      if (!els.drawer.classList.contains("is-open")) {
        els.drawer.hidden = true;
        els.overlay.hidden = true;
      }
    }, drawerDurationMs());
    const restore = trigger?.getClientRects().length && !(els.sidebar.contains(trigger) && matchMedia("(max-width:900px)").matches)
      ? trigger : els.input;
    restore?.focus?.({ preventScroll: true });
  }

  function formatRelative(timestamp) {
    return fullFmt.format(new Date(timestamp));
  }

  function summarizeMemory(items) {
    const now = Date.now();
    const byKind = {};
    let expired = 0;
    let superseded = 0;
    let pending = 0;
    for (const item of items) {
      byKind[item.kind] = (byKind[item.kind] || 0) + 1;
      if (item.validUntil !== undefined && item.validUntil <= now) expired += 1;
      if (item.supersedes !== undefined) superseded += 1;
      if (item.pending === true) pending += 1;
    }
    return { total: items.length, expired, superseded, pending, byKind };
  }

  async function renderDrawer() {
    const name = state.drawer;
    if (!name) return;
    if (name === "inbox" && !state.inbox.heartbeat) {
      // The probe is read-only: opening the drawer must not itself fire anything.
      api("/api/heartbeat")
        .then((status) => {
          state.inbox.heartbeat = status;
          if (state.drawer === "inbox") renderInboxDrawer();
        })
        .catch(() => undefined);
    }
    if (name === "memory" && !state.memory.about) {
      // One read when the drawer opens; the grouped view is a projection and
      // does not need to be kept fresh while the drawer is closed.
      api("/api/memory/about")
        .then((about) => {
          state.memory.about = about;
          if (state.drawer === "memory") renderMemoryDrawer();
        })
        .catch(() => undefined);
    }
    const titles = { search: "搜索", inbox: "收件箱", memory: "记忆", reminders: "提醒", routines: "日常", goals: "目标", channels: "渠道", skills: "技能", workspace: "工作区", canvases: "画布", notifications: "通知", recorder: "执行记录", bots: "我的 Bot", settings: "设置" };
    els.drawerTitle.textContent = titles[name] || "nova";
    if (name === "search") return renderSearchDrawer();
    if (name === "inbox") return renderInboxDrawer();
    if (name === "memory") return renderMemoryDrawer();
    if (name === "reminders") return renderReminderDrawer();
    if (name === "routines") return renderRoutineDrawer();
    if (name === "goals") return renderGoalsDrawer();
    if (name === "channels") return renderChannelsDrawer();
    if (name === "bots") return renderBotsDrawer();
    if (name === "skills") return renderSkillsDrawer();
    if (name === "workspace") {
      renderWorkspaceDrawer();
      if (!state.workspace.loaded) void openWorkspaceDir(state.workspace.path || "");
      return;
    }
    if (name === "canvases") {
      // Re-read on every open: the folder is small, and the workspace drawer
      // may have moved or deleted a page while this one was closed.
      renderCanvasDrawer();
      void loadCanvases(true);
      return;
    }
    if (name === "notifications") return renderNotificationsDrawer();
    if (name === "recorder") return renderRecorderDrawer();
    return renderSettingsDrawer();
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
  }

  function isMarkdownPath(path) {
    return /\.(md|markdown|mdx)$/i.test(String(path));
  }

  function fileNameOf(path) {
    return String(path).split("/").pop() || "download";
  }

  function renderWorkspaceDrawer() {
    const ws = state.workspace;
    const parts = ws.path ? ws.path.split("/").filter(Boolean) : [];
    const crumbs = [
      `<button class="ws-crumb" data-ws-path="">工作区</button>`,
      ...parts.map((part, index) => {
        const target = parts.slice(0, index + 1).join("/");
        return `<span class="ws-sep">/</span><button class="ws-crumb" data-ws-path="${escapeHtml(target)}">${escapeHtml(part)}</button>`;
      }),
    ].join("");
    const rows = ws.entries || [];
    els.drawerBody.innerHTML = `
      <div class="note">这是 nova 的私有工作区：它能读写这些文件，你也可以在这里查看或下载。换行保存的文本、笔记和代码都在这里。</div>
      <div class="ws-crumbs">${crumbs}</div>
      <div class="ws-search">
        <input id="wsSearchQuery" type="search" placeholder="" autocomplete="off" value="${escapeHtml(ws.search.query)}" />
        <button class="btn small" id="wsSearchRun">搜索</button>
      </div>
      <div class="ws-actions">
        <input id="wsNewName" type="text" placeholder="notes/ideas.md" autocomplete="off" />
        <button class="btn small" id="wsNewFile">新建文件</button>
      </div>
      ${renderWorkspaceSearch(ws.search)}
      <div class="ws-list">
        ${ws.busy ? '<div class="empty-note">正在读取…</div>' : ""}
        ${
          !ws.busy && rows.length === 0
            ? '<div class="empty-note">这个目录是空的。</div>'
            : rows
                .map(
                  (row) => `<div class="ws-row">
                    <button class="ws-row-main" data-ws-open="${escapeHtml(row.path)}" data-ws-type="${row.type}">
                      <span class="ws-icon">${row.type === "dir" ? "📁" : "📄"}</span>
                      <span class="ws-name">${escapeHtml(row.name)}</span>
                      <span class="ws-meta">${row.type === "dir" ? "文件夹" : formatBytes(row.size)}</span>
                    </button>
                    <span class="ws-row-actions">
                      ${row.type === "file" ? `<a class="ws-row-btn" href="/api/workspace/download?path=${encodeURIComponent(row.path)}" download="${escapeHtml(row.name)}" title="下载到本地">下载</a>` : ""}
                      <button class="ws-row-btn" data-ws-rename="${escapeHtml(row.path)}" title="重命名">改名</button>
                      <button class="ws-row-btn danger" data-ws-delete="${escapeHtml(row.path)}" data-ws-delete-type="${row.type}" title="删除">删除</button>
                    </span>
                  </div>`,
                )
                .join("")
        }
      </div>
      ${
        ws.file
          ? `<div class="ws-file">
              <div class="ws-file-head">
                <strong>${escapeHtml(ws.file.path)}</strong>
                <span class="ws-file-actions">
                  <a class="btn small" href="/api/workspace/download?path=${encodeURIComponent(ws.file.path)}" download="${escapeHtml(fileNameOf(ws.file.path))}" title="下载到本地">下载</a>
                  ${isMarkdownPath(ws.file.path) && !ws.editing ? `<button class="btn small" id="wsFilePreview">${ws.preview ? "原文" : "预览"}</button>` : ""}
                  <button class="btn small" id="wsFileEdit">${ws.editing ? "取消" : "编辑"}</button>
                  ${ws.editing ? '<button class="btn small primary" id="wsFileSave">保存</button>' : ""}
                  <button class="btn small" id="wsFileClose">关闭</button>
                </span>
              </div>
              <div class="ws-file-meta">${formatBytes(ws.file.bytes)}</div>
              ${
                ws.editing
                  ? `<textarea class="ws-file-body ws-editor" id="wsFileText" spellcheck="false">${escapeHtml(ws.draft)}</textarea>`
                  : ws.preview && isMarkdownPath(ws.file.path)
                    ? `<div class="ws-file-body ws-preview prose">${renderMarkdown(ws.file.text)}</div>`
                    : `<pre class="ws-file-body">${escapeHtml(ws.file.text)}</pre>`
              }
            </div>`
          : ""
      }`;
    $$("[data-ws-path]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => void openWorkspaceDir(button.getAttribute("data-ws-path") || ""));
    });
    $$("[data-ws-open]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => {
        const target = button.getAttribute("data-ws-open") || "";
        if (button.getAttribute("data-ws-type") === "dir") void openWorkspaceDir(target);
        else void openWorkspaceFile(target);
      });
    });
    $$("[data-ws-rename]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => void renameWorkspaceEntry(button.getAttribute("data-ws-rename") || ""));
    });
    $$("[data-ws-delete]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () =>
        void deleteWorkspaceEntry(
          button.getAttribute("data-ws-delete") || "",
          button.getAttribute("data-ws-delete-type") === "dir",
        ),
      );
    });
    $("#wsFileClose", els.drawerBody)?.addEventListener("click", () => {
      state.workspace.file = null;
      state.workspace.editing = false;
      state.workspace.draft = "";
      state.workspace.preview = false;
      renderWorkspaceDrawer();
    });
    $("#wsFilePreview", els.drawerBody)?.addEventListener("click", () => {
      state.workspace.preview = !state.workspace.preview;
      renderWorkspaceDrawer();
    });
    $("#wsFileEdit", els.drawerBody)?.addEventListener("click", () => {
      state.workspace.editing = !state.workspace.editing;
      if (state.workspace.editing) state.workspace.preview = false;
      state.workspace.draft = state.workspace.editing ? state.workspace.file?.text || "" : "";
      renderWorkspaceDrawer();
      if (state.workspace.editing) $("#wsFileText", els.drawerBody)?.focus();
    });
    $("#wsFileSave", els.drawerBody)?.addEventListener("click", () => void saveWorkspaceFile());
    $("#wsNewFile", els.drawerBody)?.addEventListener("click", () => void createWorkspaceFile());
    $("#wsSearchRun", els.drawerBody)?.addEventListener("click", () => void runWorkspaceSearch());
    $("#wsSearchQuery", els.drawerBody)?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") void runWorkspaceSearch();
      if (event.key === "Escape") void clearWorkspaceSearch();
    });
    $$("[data-ws-match]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => void openWorkspaceFile(button.getAttribute("data-ws-match") || ""));
    });
    $("#wsNewName", els.drawerBody)?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") void createWorkspaceFile();
    });
  }

  function renderWorkspaceSearch(search) {
    if (!search || (search.query === "" && !search.busy)) return "";
    const head = search.busy
      ? '<div class="empty-note">正在搜索…</div>'
      : search.matches.length === 0
        ? '<div class="empty-note">没有匹配的内容。</div>'
        : `<div class="ws-search-head">${search.matches.length} 处匹配 · 扫描 ${search.filesScanned} 个文件${search.truncated ? " · 已截断" : ""}</div>`;
    const rows = search.matches
      .map(
        (match) => `<button class="ws-match" data-ws-match="${escapeHtml(match.path)}">
          <span class="ws-match-path">${escapeHtml(match.path)}<span class="ws-match-line">:${match.line}</span></span>
          <span class="ws-match-text">${escapeHtml(match.text.trim())}</span>
        </button>`,
      )
      .join("");
    return `<div class="ws-search-results">${head}${rows}</div>`;
  }

  async function openWorkspaceDir(path) {
    state.workspace.busy = true;
    state.workspace.path = path;
    state.workspace.file = null;
    renderWorkspaceDrawer();
    try {
      const data = await api(`/api/workspace?path=${encodeURIComponent(path)}`);
      if (state.drawer !== "workspace") return;
      state.workspace = {
        path: data.path || path,
        entries: data.entries || [],
        file: null,
        busy: false,
        loaded: true,
        editing: false,
        draft: "",
        search: { query: "", matches: [], filesScanned: 0, truncated: false, busy: false },
        preview: false,
      };
    } catch (error) {
      state.workspace.busy = false;
      toast("读取工作区失败", error.message, "error");
    }
    if (state.drawer === "workspace") renderWorkspaceDrawer();
  }

  async function openWorkspaceFile(path) {
    try {
      const file = await api(`/api/workspace/file?path=${encodeURIComponent(path)}`);
      if (state.drawer !== "workspace") return;
      state.workspace.file = file;
      state.workspace.editing = false;
      state.workspace.draft = "";
      state.workspace.preview = isMarkdownPath(file.path);
      renderWorkspaceDrawer();
      $(".ws-file", els.drawerBody)?.scrollIntoView({ block: "nearest" });
    } catch (error) {
      toast("无法打开文件", error.message, "error");
    }
  }

  async function saveWorkspaceFile() {
    const file = state.workspace.file;
    const area = $("#wsFileText", els.drawerBody);
    if (!file || !area) return;
    const button = $("#wsFileSave", els.drawerBody);
    if (button) button.disabled = true;
    try {
      const saved = await api("/api/workspace/file", {
        method: "PUT",
        body: JSON.stringify({ path: file.path, text: area.value }),
      });
      if (state.drawer !== "workspace") return;
      state.workspace.file = { path: saved.file.path, text: area.value, bytes: saved.file.bytes, truncated: false };
      const row = state.workspace.entries.find((entry) => entry.path === saved.file.path);
      if (row) row.size = saved.file.bytes;
      state.workspace.editing = false;
      state.workspace.draft = "";
      state.workspace.preview = isMarkdownPath(saved.file.path);
      renderWorkspaceDrawer();
      toast("已保存", saved.file.path, "info");
    } catch (error) {
      if (button) button.disabled = false;
      toast("保存失败", error.message, "error");
    }
  }

  async function createWorkspaceFile() {
    const input = $("#wsNewName", els.drawerBody);
    const name = input?.value.trim() || "";
    if (!name) {
      input?.focus();
      return;
    }
    const dir = state.workspace.path;
    const path = dir ? `${dir}/${name.replace(/^\/+/, "")}` : name.replace(/^\/+/, "");
    try {
      await api("/api/workspace/file", { method: "PUT", body: JSON.stringify({ path, text: "" }) });
      if (state.drawer !== "workspace") return;
      await openWorkspaceDir(dir);
      await openWorkspaceFile(path);
      state.workspace.editing = true;
      state.workspace.draft = "";
      renderWorkspaceDrawer();
      $("#wsFileText", els.drawerBody)?.focus();
    } catch (error) {
      toast("新建失败", error.message, "error");
    }
  }

  async function renameWorkspaceEntry(path) {
    const next = window.prompt("新的名称或路径", path);
    if (next === null) return;
    const target = next.trim().replace(/^\/+/, "");
    if (!target || target === path) return;
    try {
      await api("/api/workspace/move", { method: "POST", body: JSON.stringify({ from: path, to: target }) });
      if (state.drawer !== "workspace") return;
      if (state.workspace.file?.path === path) state.workspace.file = null;
      await openWorkspaceDir(state.workspace.path);
      toast("已重命名", target, "info");
    } catch (error) {
      toast("重命名失败", error.message, "error");
    }
  }

  async function runWorkspaceSearch() {
    const input = $("#wsSearchQuery", els.drawerBody);
    const query = input?.value.trim() || "";
    if (!query) {
      await clearWorkspaceSearch();
      return;
    }
    const search = state.workspace.search;
    search.query = query;
    search.busy = true;
    search.matches = [];
    renderWorkspaceDrawer();
    try {
      const data = await api(
        `/api/workspace/search?q=${encodeURIComponent(query)}&path=${encodeURIComponent(state.workspace.path)}`,
      );
      if (state.drawer !== "workspace") return;
      state.workspace.search = {
        query: data.query ?? query,
        matches: data.matches || [],
        filesScanned: data.filesScanned ?? 0,
        truncated: Boolean(data.truncated),
        busy: false,
      };
    } catch (error) {
      state.workspace.search.busy = false;
      toast("搜索失败", error.message, "error");
    }
    if (state.drawer === "workspace") renderWorkspaceDrawer();
  }

  async function clearWorkspaceSearch() {
    state.workspace.search = { query: "", matches: [], filesScanned: 0, truncated: false, busy: false };
    if (state.drawer === "workspace") renderWorkspaceDrawer();
  }

  async function deleteWorkspaceEntry(path, isDir) {
    if (!window.confirm(`确定删除 ${path} 吗？`)) return;
    try {
      await api(`/api/workspace/file?path=${encodeURIComponent(path)}&recursive=${isDir ? "true" : "false"}`, {
        method: "DELETE",
      });
      if (state.drawer !== "workspace") return;
      if (state.workspace.file?.path === path) {
        state.workspace.file = null;
        state.workspace.editing = false;
        state.workspace.draft = "";
      }
      await openWorkspaceDir(state.workspace.path);
      toast("已删除", path, "info");
    } catch (error) {
      toast("删除失败", error.message, "error");
    }
  }

  /**
   * Canvases are files under canvases/ in the workspace; the drawer is a view of
   * that folder. Nothing is stored separately, so deleting the file in the
   * workspace drawer removes it here on the next refresh.
   */
  function updateCanvasCount() {
    if (!els.canvasCount) return;
    const count = state.canvases.items.length;
    els.canvasCount.textContent = String(count);
    els.canvasCount.dataset.zero = count === 0 ? "true" : "false";
  }

  async function loadCanvases(force = false) {
    if (state.canvases.busy) return;
    if (state.canvases.loaded && !force) return;
    state.canvases.busy = true;
    if (state.drawer === "canvases") renderCanvasDrawer();
    try {
      const data = await api("/api/canvases");
      state.canvases.items = Array.isArray(data.items) ? data.items : [];
      state.canvases.loaded = true;
      updateCanvasCount();
    } catch (error) {
      toast("读取画布失败", error.message, "error");
    } finally {
      state.canvases.busy = false;
    }
    if (state.drawer === "canvases") renderCanvasDrawer();
  }

  function renderCanvasDrawer() {
    const view = state.canvases;
    const items = view.items || [];
    const cards = items
      .map(
        (item) => `<button class="canvas-card" data-canvas-id="${escapeHtml(item.id)}" data-canvas-title="${escapeHtml(item.title)}">
          <span class="canvas-card-icon">${iconSvg("layout")}</span>
          <span class="canvas-card-body">
            <span class="canvas-card-title">${escapeHtml(item.title)}</span>
            <span class="canvas-card-meta">${escapeHtml(item.path)} · ${formatBytes(item.bytes)} · ${fullFmt.format(new Date(item.updatedAt))}</span>
          </span>
          <span class="canvas-card-chevron">${iconSvg("chevron")}</span>
        </button>`,
      )
      .join("");
    els.drawerBody.innerHTML = `
      <div class="note">画布是 Bot 为你做的小页面：仪表盘、计算器、清单、图表或交互报告。它们保存在工作区的 <code>canvases/</code> 里，离线运行，并在隔离的框架中打开。</div>
      <div class="canvas-toolbar">
        <span class="canvas-count">${items.length} 个画布</span>
        <button class="btn small" id="canvasRefresh">刷新</button>
      </div>
      ${
        view.busy
          ? '<div class="empty-note">正在读取…</div>'
          : items.length === 0
            ? '<div class="empty-note">还没有画布。在对话里让 Bot 做一个，例如“做一个出差预算计算器”。</div>'
            : `<div class="canvas-grid">${cards}</div>`
      }`;
    $("#canvasRefresh", els.drawerBody)?.addEventListener("click", () => void loadCanvases(true));
    $$("[data-canvas-id]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () =>
        openCanvas(button.getAttribute("data-canvas-id") || "", button.getAttribute("data-canvas-title") || ""),
      );
    });
  }

  function openCanvas(id, title) {
    const clean = String(id || "").trim();
    if (clean.length === 0) return;
    state.canvasView = { open: true, id: clean, title: title || "画布", opener: document.activeElement };
    const src = `/api/canvases/preview?id=${encodeURIComponent(clean)}`;
    els.canvasTitle.textContent = state.canvasView.title;
    els.canvasFrame.src = src;
    els.canvasOpenTab.href = src;
    els.canvasViewer.hidden = false;
    document.body.classList.add("canvas-open");
    els.canvasClose.focus({ preventScroll: true });
  }

  function closeCanvas() {
    if (!state.canvasView.open) return;
    const opener = state.canvasView.opener;
    state.canvasView = { open: false, id: null, title: "", opener: null };
    els.canvasViewer.hidden = true;
    els.canvasFrame.removeAttribute("src");
    document.body.classList.remove("canvas-open");
    opener?.focus?.({ preventScroll: true });
  }

  function renderSearchDrawer() {
    const search = state.search;
    const conversationTitle = (id) =>
      state.conversations.find((conversation) => conversation.id === id)?.title || "未命名对话";
    const highlight = (text) => {
      const terms = (search.query.toLowerCase().match(/"[^"]+"|\S+/g) || [])
        .map((term) => term.replace(/^"|"$/g, "").trim())
        .filter(Boolean);
      if (terms.length === 0) return escapeHtml(text);
      const pattern = new RegExp(`(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
      return String(text)
        .split(pattern)
        .map((part, index) => (index % 2 === 1 ? `<mark class="search-mark">${escapeHtml(part)}</mark>` : escapeHtml(part)))
        .join("");
    };
    els.drawerBody.innerHTML = `
      <div class="field">
        <label for="searchQuery">在所有对话里找一句话</label>
        <input id="searchQuery" type="search" placeholder="" value="${escapeHtml(search.query)}" />
      </div>
      <div class="note">搜索你自己账号下的全部对话记录，只匹配你说过和 nova 回复过的内容，不碰工具输出。空格分隔的词需要同时出现，引号里的内容按整句匹配。</div>
      <div class="search-status" id="searchStatus"></div>
      <div id="searchResults"></div>`;
    const input = $("#searchQuery", els.drawerBody);
    const status = $("#searchStatus", els.drawerBody);
    const results = $("#searchResults", els.drawerBody);
    const paint = () => {
      const hits = state.search.hits || [];
      status.textContent = state.search.busy
        ? "正在搜索…"
        : state.search.query
          ? `找到 ${hits.length} 条${state.search.scanned ? ` · 扫描了 ${state.search.scanned} 个对话` : ""}`
          : "";
      results.innerHTML =
        state.search.query && !state.search.busy && hits.length === 0
          ? '<div class="empty-note">没有匹配的内容。</div>'
          : hits
              .map(
                (hit) => `<button class="search-hit" data-search-conversation="${escapeHtml(
                  hit.conversationId,
                )}" data-search-entry="${hit.entryId}"><span class="search-hit-top"><span class="tag kind">${
                  hit.kind === "user" ? "你" : "nova"
                }</span><span class="search-hit-chat">${escapeHtml(
                  conversationTitle(hit.conversationId),
                )}</span></span><span class="search-hit-text">${highlight(hit.excerpt)}</span></button>`,
              )
              .join("");
      $$("[data-search-conversation]", results).forEach((button) => {
        button.addEventListener("click", () => {
          void jumpToEntry(button.getAttribute("data-search-conversation"), Number(button.getAttribute("data-search-entry")));
        });
      });
    };
    let timer;
    const run = async () => {
      const query = input.value.trim();
      state.search.query = query;
      if (!query) {
        state.search = { query: "", hits: [], scanned: 0, busy: false };
        paint();
        return;
      }
      state.search.busy = true;
      paint();
      try {
        const data = await api(`/api/search?q=${encodeURIComponent(query)}&limit=40`);
        if (state.drawer !== "search" || state.search.query !== query) return;
        state.search = { query, hits: data.hits || [], scanned: data.scanned || 0, busy: false };
        paint();
      } catch (error) {
        if (state.drawer !== "search") return;
        state.search.busy = false;
        paint();
        toast("搜索失败", error.message, "error");
      }
    };
    input?.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => void run(), 260);
    });
    input?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
      clearTimeout(timer);
      void run();
    });
    paint();
    input?.focus();
    if (search.query) input?.setSelectionRange(search.query.length, search.query.length);
  }

  async function jumpToEntry(conversationId, entryId) {
    closeDrawer();
    if (state.activeId !== conversationId && !await loadConversation(conversationId)) return;
    let target = els.messageList.querySelector(`[data-entry-id="${entryId}"]`);
    if (!target) {
      try {
        const page = await api(
          `/api/conversations/${encodeURIComponent(conversationId)}/messages?before=${entryId + 1}&limit=80`,
        );
        if (state.activeId !== conversationId) return;
        mergeEntries(page.entries || []);
        state.hasMore = Boolean(page.hasMore);
        state.fullRender = true;
        renderAll();
        target = els.messageList.querySelector(`[data-entry-id="${entryId}"]`);
      } catch (error) {
        toast("定位消息失败", error.message, "error");
        return;
      }
    }
    if (!target) {
      toast("已打开对话", "这条消息太早，向上加载更早的消息即可看到", "info");
      return;
    }
    following = false;
    target.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    target.classList.add("search-flash");
    setTimeout(() => target.classList.remove("search-flash"), 1600);
  }

  function renderMemoryDrawer() {
    const items = state.memory.items || [];
    const pending = state.memory.pending || [];
    const stats = state.memory.stats || summarizeMemory(items);
    const vectors = state.memory.vectors || { enabled: false };
    const rankingLabel = vectors.ranking === "rrf" ? " · RRF" : "";
    const rerankLabel = vectors.rerank === "remote" ? " · 重排" : "";
    const degradedLabel = vectors.error ? " · 向量降级" : "";
    const kindLabels = { fact: "事实", preference: "偏好", person: "人物", project: "项目", decision: "决定", procedure: "流程", event: "事件" };
    els.drawerBody.innerHTML = `
      <div class="memory-summary">
        <span class="tag ${vectors.enabled ? "kind" : ""}">${vectors.enabled ? `混合检索 · ${vectors.kind === "semantic" ? "语义" : "词法"}向量 ${vectors.indexed}${rankingLabel}${rerankLabel}${degradedLabel}` : `关键词检索${rerankLabel}`}</span>
        <span>共 ${stats.total} 条</span>
        ${stats.expired ? `<span>已过期 ${stats.expired}</span>` : ""}
        ${stats.superseded ? `<span>已替换 ${stats.superseded}</span>` : ""}
        ${stats.pending ? `<span>待确认 ${stats.pending}</span>` : ""}
        ${auth.user?.role === "admin" ? '<button class="btn small" id="memorySettingsOpen">检索设置</button>' : ""}
      </div>
      ${
        (pending || []).length === 0
          ? ""
          : `<div class="section-title">待你确认 (${pending.length})</div>
      <div class="note">这些是助手提议记住的内容，确认后才会进入召回；拒绝即删除。</div>
      <div id="memoryPending">${(pending || [])
        .map(
          (item) => `<div class="memory-card pending"><div class="memory-text">${escapeHtml(item.text)}</div><div class="memory-meta"><span class="tag kind">${escapeHtml(
            kindLabels[item.kind] || item.kind,
          )}</span><span>${escapeHtml(scopeLabel(item.scope))}</span></div><div class="field-row"><button class="btn primary" data-accept-memory="${escapeHtml(
            item.id,
          )}">保留</button><button class="btn" data-reject-memory="${escapeHtml(item.id)}">拒绝</button></div></div>`,
        )
        .join("")}</div>`
      }
      <div class="section-title">关于我</div>
      <div class="note">这里按“人物 / 偏好 / 项目”汇总全账号记忆，改一条即生成新版本，旧版本留作审计。</div>
      <div id="memoryAbout">${renderAboutBlocks(state.memory.about)}</div>
      <div class="field-row">
        <button class="btn" id="exportMemory">导出 JSON</button>
        <button class="btn" id="importMemory">导入 JSON</button>
        <input id="importMemoryFile" type="file" accept="application/json,.json" hidden />
      </div>
      <div class="note">导出的是你自己的记忆：纯 JSON，可读、可改、可备份。导入按文本去重，同一份文件导两次不会重复。</div>
      <div class="field">
        <label for="memoryText">新增一条长期记忆</label>
        <textarea id="memoryText" placeholder=""></textarea>
      </div>
      <div class="field-row">
        <div class="field">
          <label for="memoryKind">类型</label>
          <select id="memoryKind">
            <option value="preference">偏好</option>
            <option value="fact">事实</option>
            <option value="person">人物</option>
            <option value="project">项目</option>
            <option value="decision">决定</option>
            <option value="procedure">流程</option>
            <option value="event">事件</option>
          </select>
        </div>
        <div class="field">
          <label for="memoryScope">范围</label>
          <select id="memoryScope">
            <option value="account">全账号（所有助手可读）</option>
            <option value="bot">仅当前 Bot</option>
            <option value="group">仅当前群聊</option>
            <option value="conversation">仅当前对话</option>
          </select>
        </div>
      </div>
      <div class="field">
        <label for="memoryTags">标签（逗号分隔，可选）</label>
        <input id="memoryTags" placeholder="" />
      </div>
      <button class="btn primary" id="addMemory">保存记忆</button>
      <div class="section-title">已保存 ${items.length} 条</div>
      <div id="memoryList">${
        items.length === 0
          ? '<div class="empty-note">暂无</div>'
          : items
              .map(
                (item) => `<div class="memory-card${item.validUntil !== undefined && item.validUntil <= Date.now() ? " expired" : ""}"><div class="memory-text">${escapeHtml(item.text)}</div><div class="memory-meta"><span class="tag kind">${escapeHtml(
                  kindLabels[item.kind] || item.kind,
                )}</span>${(item.tags || [])
                  .map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`)
                  .join("")}<span>${escapeHtml(scopeLabel(item.scope))} · ${escapeHtml(formatRelative(item.updatedAt))}</span>${item.validUntil !== undefined && item.validUntil <= Date.now() ? `<span class="tag warn">已过期</span>` : ""}${item.revision > 1 ? `<span>v${item.revision}</span>` : ""}</div><button class="row-x" data-delete-memory="${escapeHtml(
                  item.id,
                )}" title="删除">${iconSvg("close")}</button></div>`,
              )
              .join("")
      }</div>`;
    $("#addMemory", els.drawerBody)?.addEventListener("click", async () => {
      const text = $("#memoryText", els.drawerBody).value.trim();
      const tags = $("#memoryTags", els.drawerBody)
        .value.split(/[,，]/)
        .map((tag) => tag.trim())
        .filter(Boolean);
      if (!text) return;
      const body = {
        text,
        tags,
        kind: $("#memoryKind", els.drawerBody).value,
        scope: $("#memoryScope", els.drawerBody).value,
      };
      const conversation = activeConversation();
      if (body.scope === "conversation") body.conversationId = state.activeId;
      if (body.scope === "bot" && conversation?.bot?.id) body.botId = conversation.bot.id;
      if (body.scope === "group" && conversation?.group?.id) body.groupId = conversation.group.id;
      try {
        const data = await api("/api/memory", { method: "POST", body: JSON.stringify(body) });
        state.memory.items = state.memory.items || [];
        state.memory.items.unshift(data.item);
        renderMemoryDrawer();
        renderCounts();
      } catch (error) {
        toast("保存失败", error.message, "error");
      }
    });
    $("#memorySettingsOpen", els.drawerBody)?.addEventListener("click", () => {
      openDrawer("settings");
    });
    $("#exportMemory", els.drawerBody)?.addEventListener("click", () => {
      window.location.href = "/api/memory/export";
    });
    const importFile = $("#importMemoryFile", els.drawerBody);
    $("#importMemory", els.drawerBody)?.addEventListener("click", () => importFile?.click());
    importFile?.addEventListener("change", async () => {
      const file = importFile.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const payload = JSON.parse(text);
        const data = await api("/api/memory/import", { method: "POST", body: JSON.stringify(payload) });
        const fresh = await api("/api/memory?limit=500");
        state.memory = fresh;
        renderMemoryDrawer();
        renderCounts();
        toast("导入完成", `新增 ${data.imported} 条，跳过 ${data.skipped} 条`, "success");
      } catch (error) {
        toast("导入失败", error.message, "error");
      } finally {
        importFile.value = "";
      }
    });
    $$("[data-delete-memory]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-delete-memory");
        try {
          await api(`/api/memory/${encodeURIComponent(id)}`, { method: "DELETE" });
          state.memory.items = (state.memory.items || []).filter((item) => item.id !== id);
          renderMemoryDrawer();
          renderCounts();
        } catch (error) {
          toast("删除失败", error.message, "error");
        }
      });
    });
    // A proposal has two outcomes, and both need a fresh read: accepting clears
    // `pending` in place, rejecting removes the item. Rather than patch the
    // client state by hand, re-read the store so stats and the review list agree.
    $$("[data-about-edit]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-about-edit");
        const row = button.closest(".about-row");
        if (!row || row.querySelector("input")) return;
        const current = row.querySelector(".about-text")?.textContent || "";
        const input = document.createElement("input");
        input.value = current;
        input.className = "about-input";
        row.querySelector(".about-text")?.replaceWith(input);
        input.focus();
        input.addEventListener("keydown", async (event) => {
          if (event.key !== "Enter") return;
          try {
            await api(`/api/memory/${encodeURIComponent(id)}`, {
              method: "PATCH",
              body: JSON.stringify({ text: input.value.trim() }),
            });
            const about = await api("/api/memory/about");
            state.memory.about = about;
            renderMemoryDrawer();
          } catch (error) {
            toast("修改失败", error.message, "error");
          }
        });
        input.addEventListener("blur", () => {
          if (state.drawer === "memory") renderMemoryDrawer();
        });
      });
    });

    $$("[data-accept-memory], [data-reject-memory]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-accept-memory") || button.getAttribute("data-reject-memory");
        const action = button.hasAttribute("data-accept-memory") ? "accept" : "reject";
        try {
          await api(`/api/memory/${encodeURIComponent(id)}/${action}`, { method: "POST" });
          const fresh = await api("/api/memory?limit=500");
          state.memory = fresh;
          renderMemoryDrawer();
          renderCounts();
          toast(action === "accept" ? "已保留" : "已拒绝", action === "accept" ? "这条记忆现在参与召回" : "已从记忆库删除", "success");
        } catch (error) {
          toast(action === "accept" ? "保留失败" : "拒绝失败", error.message, "error");
        }
      });
    });
  }

  /**
   * The activity inbox.
   *
   * A list, not a dashboard: each row is one thing that needs the owner, and the
   * two actions are "done" and "snooze". Approval and memory rows link back to
   * the surface that owns the decision rather than duplicating it here.
   */
  function renderInboxDrawer() {
    const items = state.inbox.items || [];
    const brief = state.inbox.brief;
    const briefLine = brief
      ? `<div class="brief-line">${[
          brief.reminders.length ? `今天 ${brief.reminders.length} 个提醒` : "",
          brief.goals.length ? `${brief.goals.length} 个目标进行中` : "",
          brief.routines.length ? `昨天跑了 ${brief.routines.length} 个日常` : "",
          brief.waiting.approvals ? `${brief.waiting.approvals} 个待审批` : "",
          brief.waiting.memories ? `${brief.waiting.memories} 条记忆待确认` : "",
        ].filter(Boolean).join(" · ") || "今天没有安排。"}</div>`
      : "";
    const beat = state.inbox.heartbeat;
    const beatLine = beat
      ? `<div class="beat-line"><span>心跳 ${beat.enabled ? `每 ${Math.round(beat.intervalMs / 60_000)} 分钟` : "已关闭"} · 安静 ${beat.quietHours.start}–${beat.quietHours.end} 点 · 今日 $${beat.spentTodayUsd.toFixed(2)} / $${beat.dailyBudgetUsd.toFixed(2)}</span><button class="btn" id="beatNow">立即检查</button></div>`
      : "";
    els.drawerBody.innerHTML = `
      <div class="memory-summary">
        <span>${items.length === 0 ? "没有待处理事项" : `${items.length} 项需要你`}</span>
      </div>
      ${briefLine}
      ${beatLine}
      <div class="note">收件箱只显示需要你决定或知道的事：待审批、待确认的记忆、失败的例行任务、卡住的目标、未读提醒。处理完或暂缓后会从这里消失。</div>
      <div class="inbox-list">${
        items.length === 0
          ? '<div class="empty-note">干净了。</div>'
          : items
              .map(
                (item) => `<div class="inbox-row" data-inbox-kind="${escapeHtml(item.kind)}">
                  <div class="inbox-main">
                    <div class="inbox-title">${escapeHtml(item.title)}</div>
                    ${item.detail ? `<div class="inbox-detail">${escapeHtml(item.detail)}</div>` : ""}
                    <div class="inbox-meta"><span class="tag kind">${escapeHtml(inboxKindLabel(item.kind))}</span><span>${escapeHtml(formatRelative(item.at))}</span></div>
                  </div>
                  <div class="inbox-actions">
                    ${
                      // A decision is made where it is read, and "done" on a
                      // memory proposal would hide it without deciding it: the
                      // proposal would still be pending in the store. So each
                      // actionable kind carries its own two answers.
                      item.kind === "approval"
                        ? `<button class="btn" data-inbox-deny="${escapeHtml(item.id.slice("approval:".length))}">拒绝</button>
                           <button class="btn primary" data-inbox-allow="${escapeHtml(item.id.slice("approval:".length))}">允许</button>`
                        : item.kind === "memory"
                          ? `<button class="btn" data-inbox-reject-memory="${escapeHtml(item.id.slice("memory:".length))}">拒绝</button>
                             <button class="btn primary" data-inbox-accept-memory="${escapeHtml(item.id.slice("memory:".length))}">保留</button>`
                          : item.kind === "handoff"
                            ? `<button class="btn primary" data-inbox-open="${escapeHtml(item.conversationId ?? "")}">查看</button>`
                            : `<button class="btn" data-inbox-done="${escapeHtml(item.id)}">完成</button>
                               <button class="btn" data-inbox-snooze="${escapeHtml(item.id)}">1 小时后</button>`
                    }
                  </div>
                </div>`,
              )
              .join("")
      }</div>`;
    $("#beatNow", els.drawerBody)?.addEventListener("click", async () => {
      const button = $("#beatNow", els.drawerBody);
      button.disabled = true;
      try {
        const result = await api("/api/heartbeat", { method: "POST" });
        toast(result.fired ? "已提醒" : "没有要说的", result.reason, result.fired ? "success" : "info");
        const [inbox, status] = await Promise.all([api("/api/inbox"), api("/api/heartbeat")]);
        state.inbox = inbox;
        state.inbox.heartbeat = status;
        renderInboxDrawer();
        renderInboxBadge();
      } catch (error) {
        toast("检查失败", error.message, "error");
        button.disabled = false;
      }
    });
    $$("[data-inbox-allow], [data-inbox-deny]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const allow = button.hasAttribute("data-inbox-allow");
        const id = allow ? button.getAttribute("data-inbox-allow") : button.getAttribute("data-inbox-deny");
        button.disabled = true;
        try {
          await api(`/api/approvals/${encodeURIComponent(id)}/decision`, {
            method: "POST",
            body: JSON.stringify({ allow }),
          });
          void refreshInbox();
          toast(allow ? "已允许" : "已拒绝", "", "success");
        } catch (error) {
          toast("审批失败", error.message, "error");
          button.disabled = false;
        }
      });
    });
    $$("[data-inbox-accept-memory], [data-inbox-reject-memory]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const accept = button.hasAttribute("data-inbox-accept-memory");
        const id = accept ? button.getAttribute("data-inbox-accept-memory") : button.getAttribute("data-inbox-reject-memory");
        button.disabled = true;
        try {
          await api(`/api/memory/${encodeURIComponent(id)}/${accept ? "accept" : "reject"}`, { method: "POST" });
          void refreshInbox();
          toast(accept ? "已保留" : "已拒绝", accept ? "这条记忆现在参与召回" : "已从记忆库删除", "success");
        } catch (error) {
          toast("处理失败", error.message, "error");
          button.disabled = false;
        }
      });
    });
    $$("[data-inbox-open]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => {
        const id = button.getAttribute("data-inbox-open");
        if (!id) return;
        closeDrawer();
        void loadConversation(id);
      });
    });
    $$("[data-inbox-done]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-inbox-done");
        try {
          const data = await api(`/api/inbox/${encodeURIComponent(id)}/done`, { method: "POST" });
          // The response is the inbox projection, which does not carry the
          // heartbeat probe: keep the status line the drawer is showing.
          const heartbeat = state.inbox.heartbeat;
          state.inbox = data.inbox;
          state.inbox.heartbeat = heartbeat;
          renderInboxDrawer();
          renderInboxBadge();
        } catch (error) {
          toast("标记失败", error.message, "error");
        }
      });
    });
    $$("[data-inbox-snooze]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-inbox-snooze");
        try {
          const until = Date.now() + 60 * 60_000;
          const data = await api(`/api/inbox/${encodeURIComponent(id)}/snooze`, {
            method: "POST",
            body: JSON.stringify({ until }),
          });
          const heartbeat = state.inbox.heartbeat;
          state.inbox = data.inbox;
          state.inbox.heartbeat = heartbeat;
          renderInboxDrawer();
          renderInboxBadge();
        } catch (error) {
          toast("暂缓失败", error.message, "error");
        }
      });
    });
  }

  /**
   * "About me": account memory grouped the way a person thinks about themselves.
   *
   * A flat kind list answers "what is stored"; this answers "what does it know
   * about me", which is the question the drawer is opened for.
   */
  function renderAboutBlocks(about) {
    if (!about) return '<div class="empty-note">正在汇总…</div>';
    const groups = [
      ["人物", about.person || []],
      ["偏好", about.preference || []],
      ["项目", about.project || []],
      ["其他", about.other || []],
    ].filter(([, list]) => list.length > 0);
    if (groups.length === 0) return '<div class="empty-note">还没有关于你的长期记忆。</div>';
    return groups
      .map(
        ([label, list]) => `<div class="about-group"><div class="about-label">${escapeHtml(label)}</div>${list
          .map(
            (item) => `<div class="about-row"><div class="about-text">${escapeHtml(item.text)}</div><button class="btn" data-about-edit="${escapeHtml(item.id)}">改</button></div>`,
          )
          .join("")}</div>`,
      )
      .join("");
  }

  function inboxKindLabel(kind) {
    const labels = { approval: "审批", handoff: "委派", memory: "记忆", reminder: "提醒", routine: "日常", goal: "目标", error: "错误" };
    return labels[kind] || kind;
  }

  function renderInboxBadge() {
    const badge = $("#inboxBadge");
    if (!badge) return;
    const count = state.inbox?.count ?? (state.inbox?.items || []).length;
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.hidden = count === 0;
  }

  /**
   * Re-reads the inbox projection.
   *
   * The list is derived from several documents, so a single doc event is not
   * enough to patch state locally; one GET is cheaper than subscribing to every
   * source and reconciling by hand.
   */
  let inboxRefresh = null;
  async function refreshInbox() {
    if (inboxRefresh) return inboxRefresh;
    inboxRefresh = (async () => {
      try {
        // One GET for the list and the brief; the heartbeat probe is a second
        // read, so a refresh cannot drop the status line the drawer just showed.
        const [inbox, heartbeat] = await Promise.all([
          api("/api/inbox"),
          api("/api/heartbeat").catch(() => state.inbox.heartbeat),
        ]);
        state.inbox = inbox;
        state.inbox.heartbeat = heartbeat;
        renderInboxBadge();
        if (state.drawer === "inbox") renderInboxDrawer();
      } catch {
        // A failed refresh keeps the last known badge rather than clearing it.
      } finally {
        inboxRefresh = null;
      }
    })();
    return inboxRefresh;
  }

  function channelStatusLabel(status) {
    const labels = {
      connected: "已连接",
      starting: "连接中",
      error: "错误",
      qr_required: "等待扫码",
      disabled: "未启用",
      stopped: "已停止",
    };
    return labels[status] || status;
  }

  const BOT_COLORS = [
    "#111827",
    "#2563eb",
    "#7c3aed",
    "#0f766e",
    "#b45309",
    "#be123c",
    "#c2410c",
    "#a16207",
    "#15803d",
    "#0e7490",
    "#4338ca",
    "#a21caf",
    "#78716c",
    "#be185d",
  ];
  /** The glyph grid is a short closed set instead of a free emoji field. */
  const BOT_GLYPHS = ["✳", "✎", "◆", "▲", "●", "◐", "★", "☾", "⚑", "⌘", "▣", "✚"];

  function botModelLabel(bot) {
    if (!bot.provider || !bot.modelId) return "跟随对话模型";
    const model = state.models.find((entry) => entry.provider === bot.provider && entry.id === bot.modelId);
    return model?.name || `${bot.provider}/${bot.modelId}`;
  }

  function botCard(bot) {
    const active = activeBot().id === bot.id;
    return `<div class="bot-card${active ? " active" : ""}" data-bot="${escapeHtml(bot.id)}">
      <div class="bot-card-top">
        ${botAvatar(bot, "md")}
        <div class="bot-card-main">
          <div class="bot-card-title"><strong>${escapeHtml(bot.name)}</strong>${
            bot.isDefault ? '<span class="tag">默认</span>' : ""
          }${active ? '<span class="tag kind">当前</span>' : ""}</div>
          <div class="bot-card-desc">${escapeHtml(bot.description || "还没有写简介")}</div>
          <div class="bot-card-meta">${escapeHtml(botModelLabel(bot))}${bot.promptMode === "replace" ? " · 独立人设" : ""}${bot.delegate ? " · 可委派" : ""}</div>
        </div>
      </div>
      <div class="bot-card-actions">
        <button class="btn small" data-bot-start="${escapeHtml(bot.id)}">开始对话</button>
        ${
          bot.isDefault
            ? ""
            : `<button class="btn small" data-bot-edit="${escapeHtml(bot.id)}">编辑</button>
               <button class="btn small danger" data-bot-delete="${escapeHtml(bot.id)}">删除</button>`
        }
      </div>
    </div>`;
  }

  function faceIdForDraft(draft) {
    const faces = window.NovaFaces ?? {};
    if (draft.avatarShape && faces.isFaceId?.(draft.avatarShape)) return draft.avatarShape;
    if (draft.avatarEmoji) return "";
    return faces.faceIdForName?.(draft.name) ?? "";
  }

  function botEditor(bot) {
    // The draft passed for "new" is a plain placeholder without an id, so the
    // edit flag has to come from the id, not from the object being truthy.
    const editing = Boolean(bot?.id && !bot.isDefault);
    const draft = bot || { color: BOT_COLORS[state.bots.length % BOT_COLORS.length], promptMode: "append" };
    const color = /^#[0-9a-f]{6}$/i.test(draft.color || "") ? draft.color : BOT_COLORS[0];
    const hasAdvancedPersona = Boolean(draft.soul || draft.agents || draft.tools);
    const hasAdvancedConfig = Boolean(draft.promptMode === "replace" || draft.delegate || (draft.delegateTools && draft.delegateTools.length));
    return `<div class="bot-editor apple-subview" id="botEditor">
      <div class="subview-nav">
        <button type="button" class="subview-back" id="botBack" aria-label="返回我的 Bot">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
          <span>我的 Bot</span>
        </button>
        <div class="section-title subview-title">${editing ? "编辑 Bot" : "新建 Bot"}</div>
      </div>

      <div class="bot-identity-studio">
        <div class="bot-preview-stage">
          <div class="bot-preview" id="botPreview" style="--bot-color:${color}">
            ${botAvatar({ ...draft, avatarShape: draft.avatarShape || faceIdForDraft(draft), color })}
          </div>
        </div>
        <div class="bot-studio-controls">
          <div class="bot-glyphs" role="radiogroup" aria-label="头像形象">
            ${(window.NovaFaces?.FACES ?? []).map(
              (face) => `<button type="button" class="bot-glyph${face.id === (draft.avatarShape || faceIdForDraft(draft)) ? " selected" : ""}" data-bot-shape="${escapeHtml(
                face.id,
              )}" aria-label="${escapeHtml(face.name)}" title="${escapeHtml(face.name)}">${(window.NovaFaces?.faceSvg?.(face.id, face.color) ?? "")}</button>`,
            ).join("")}
          </div>
          <div class="bot-swatches" role="radiogroup" aria-label="头像颜色">
            ${BOT_COLORS.map(
              (value) =>
                `<button type="button" class="bot-swatch${value.toLowerCase() === color.toLowerCase() ? " selected" : ""}" data-bot-swatch="${value}" style="--swatch:${value}" aria-label="${value}"></button>`,
            ).join("")}
            <label class="bot-swatch custom" title="自定义颜色">
              <input type="color" id="botColor" value="${color}" aria-label="自定义颜色" />
            </label>
          </div>
        </div>
        <input type="hidden" id="botShape" value="${escapeHtml(draft.avatarShape || "")}" />
        <input type="hidden" id="botEmoji" value="${escapeHtml(draft.avatarEmoji || "")}" />
      </div>

      <div class="apple-form-group">
        <div class="field">
          <label for="botName">名字</label>
          <input id="botName" maxlength="40" value="${escapeHtml(draft.name || "")}" placeholder="" />
        </div>
        <div class="field">
          <label for="botDescription">简介</label>
          <input id="botDescription" maxlength="160" value="${escapeHtml(draft.description || "")}" placeholder="" />
        </div>
        <div class="field">
          <label for="botModel">模型</label>
          <select id="botModel">
            <option value="">跟随对话模型</option>
            ${state.models
              .map((model) => {
                const value = `${model.provider}|${model.id}`;
                const selected = draft.provider && draft.modelId && value === `${draft.provider}|${draft.modelId}`;
                return `<option value="${escapeHtml(value)}"${selected ? " selected" : ""}>${escapeHtml(model.name)}</option>`;
              })
              .join("")}
          </select>
        </div>
      </div>

      <div class="apple-form-group">
        <div class="field">
          <label for="botIdentity">角色设定</label>
          <textarea id="botIdentity" rows="3" maxlength="20000" placeholder="">${escapeHtml(draft.identity || "")}</textarea>
        </div>
      </div>

      <details class="apple-disclosure"${hasAdvancedPersona ? " open" : ""}>
        <summary>
          <span>性格与工作方式</span>
          <svg class="icon disclosure-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </summary>
        <div class="apple-disclosure-body">
          <div class="field">
            <label for="botSoul">性格与风格</label>
            <textarea id="botSoul" rows="2" maxlength="20000" placeholder="">${escapeHtml(draft.soul || "")}</textarea>
          </div>
          <div class="field">
            <label for="botAgents">工作方式</label>
            <textarea id="botAgents" rows="2" maxlength="20000" placeholder="">${escapeHtml(draft.agents || "")}</textarea>
          </div>
          <div class="field">
            <label for="botTools">工具偏好</label>
            <textarea id="botTools" rows="2" maxlength="20000" placeholder="">${escapeHtml(draft.tools || "")}</textarea>
          </div>
        </div>
      </details>

      <details class="apple-disclosure"${hasAdvancedConfig ? " open" : ""}>
        <summary>
          <span>协作与规则</span>
          <svg class="icon disclosure-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </summary>
        <div class="apple-disclosure-body">
          <div class="field">
            <label for="botPromptMode">平台规则</label>
            <select id="botPromptMode">
              <option value="append"${draft.promptMode !== "replace" ? " selected" : ""}>追加内置规则</option>
              <option value="replace"${draft.promptMode === "replace" ? " selected" : ""}>替换内置人设</option>
            </select>
          </div>
          <div class="field">
            <label class="apple-check-row"><input type="checkbox" id="botDelegate"${draft.delegate ? " checked" : ""} /><span>允许委派任务给其他 Bot</span></label>
          </div>
          <div class="field">
            <label for="botDelegateTools">委派工具</label>
            <input id="botDelegateTools" value="${escapeHtml((draft.delegateTools || []).join(", "))}" placeholder="" />
          </div>
        </div>
      </details>

      <div class="subview-footer">
        <button class="btn" id="botCancel">取消</button>
        <button class="btn primary" id="botSave">${editing ? "保存" : "创建并开始对话"}</button>
      </div>
    </div>`;
  }

  function groupCard(group) {
    const members = group.botIds
      .map((id) => state.bots.find((bot) => bot.id === id))
      .filter(Boolean);
    // The host is the default speaker only when it may delegate; otherwise the
    // group has a first responder, not a coordinator.
    const defaultMember = members.find((member) => member.id === group.defaultBotId);
    const hostLabel = defaultMember?.delegate ? `主持人 ${defaultMember.name}` : "";
    const isActive = activeGroup()?.id === group.id;
    return `<div class="bot-card group-card${isActive ? " active" : ""}" data-group="${escapeHtml(group.id)}">
      <div class="bot-card-top">
        ${groupFaces(group, "md")}
        <div class="bot-card-main">
          <div class="bot-card-title"><strong>${escapeHtml(group.name)}</strong>
            <span class="tag">群聊</span>${isActive ? '<span class="tag kind">当前</span>' : ""}</div>
          <div class="bot-card-desc">${escapeHtml(group.description || "还没有写简介")}</div>
          <div class="bot-card-meta">${members.map((member) => escapeHtml(member.name)).join(" · ")}${hostLabel ? ` · ${escapeHtml(hostLabel)}` : ""}</div>
        </div>
      </div>
      <div class="bot-card-actions">
        <button class="btn small" data-group-start="${escapeHtml(group.id)}">开始对话</button>
        <button class="btn small" data-group-edit="${escapeHtml(group.id)}">编辑</button>
        <button class="btn small danger" data-group-delete="${escapeHtml(group.id)}">删除</button>
      </div>
    </div>`;
  }

  function groupEditor(group) {
    const editing = Boolean(group);
    const draft = group || { name: "", description: "", botIds: [], defaultBotId: "" };
    const selected = new Set(draft.botIds || []);
    const selectedBots = state.bots.filter((bot) => selected.has(bot.id));
    return `<div class="bot-editor apple-subview" id="groupEditor">
      <div class="subview-nav">
        <button type="button" class="subview-back" id="groupBack" aria-label="返回我的 Bot">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>
          <span>我的 Bot</span>
        </button>
        <div class="section-title subview-title">${editing ? "编辑群聊" : "新建群聊"}</div>
      </div>

      <div class="apple-form-group">
        <div class="field">
          <label for="groupName">名称</label>
          <input id="groupName" maxlength="40" value="${escapeHtml(draft.name || "")}" placeholder="" />
        </div>
        <div class="field">
          <label for="groupDescription">简介</label>
          <input id="groupDescription" maxlength="160" value="${escapeHtml(draft.description || "")}" placeholder="" />
        </div>
      </div>

      <div class="apple-form-group">
        <div class="field">
          <div class="field-head-row">
            <label>选择成员</label>
            <span class="field-meta">至少 2 位</span>
          </div>
          <div class="group-members">
            ${
              state.bots.length === 0
                ? '<div class="empty-note">先创建一个 Bot，再建群聊。</div>'
                : state.bots
                    .map(
                      (bot) => `<label class="group-member${selected.has(bot.id) ? " is-selected" : ""}">
                        <span class="group-member-avatar">${botAvatar(bot, "sm")}</span>
                        <span class="group-member-info">
                          <span class="group-member-name">${escapeHtml(bot.name)}</span>
                          ${bot.delegate ? '<span class="apple-pill-tag accent">可委派</span>' : ""}
                        </span>
                        <input type="checkbox" class="group-member-check" data-group-member="${escapeHtml(bot.id)}" ${
                          selected.has(bot.id) ? "checked" : ""
                        }/>
                      </label>`,
                    )
                    .join("")
            }
          </div>
        </div>
      </div>

      <div class="apple-form-group">
        <div class="field">
          <label for="groupDefault">默认发言人</label>
          <select id="groupDefault">
            ${
              selectedBots.length === 0
                ? '<option value="">请先在上方勾选成员</option>'
                : selectedBots
                    .map(
                      (bot) => `<option value="${escapeHtml(bot.id)}"${bot.id === draft.defaultBotId ? " selected" : ""}>${escapeHtml(bot.name)}</option>`,
                    )
                    .join("")
            }
          </select>
        </div>
      </div>

      <div class="subview-footer">
        <button class="btn" id="groupCancel">取消</button>
        <button class="btn primary" id="groupSave">${editing ? "保存" : "创建群聊"}</button>
      </div>
    </div>`;
  }

  function renderBotsDrawer() {
    const bots = state.bots.length > 0 ? state.bots : [defaultBotView()];
    const editing = bots.find((bot) => bot.id === state.botEditing) || null;
    const creating = state.botEditing === "new";
    const editingGroup = state.groups.find((group) => group.id === state.groupEditing) || null;
    const creatingGroup = state.groupEditing === "new";
    const inBotEditor = Boolean(creating || editing);
    const inGroupEditor = Boolean(creatingGroup || editingGroup);

    if (inBotEditor) {
      els.drawerBody.innerHTML = botEditor(editing || { color: BOT_COLORS[state.bots.length % BOT_COLORS.length], promptMode: "append" });
    } else if (inGroupEditor) {
      els.drawerBody.innerHTML = groupEditor(editingGroup);
    } else {
      els.drawerBody.innerHTML = `
        <div class="bot-list-view apple-subview">
          <div class="bot-drawer-head">
            <span class="bot-drawer-count">${bots.filter((bot) => !bot.isDefault).length} 个 Bot${state.groups.length ? ` · ${state.groups.length} 个群聊` : ""}</span>
            <span class="bot-drawer-actions">
              <button class="btn small" id="groupNew">新建群聊</button>
              <button class="btn primary small" id="botNew">新建 Bot</button>
            </span>
          </div>
          ${state.groups.length > 0 ? `<div class="bot-cards group-cards">${state.groups.map(groupCard).join("")}</div>` : ""}
          <div class="bot-cards">${bots.map(botCard).join("")}</div>
        </div>`;
    }
    els.drawerBody.scrollTop = 0;

    $("#botNew", els.drawerBody)?.addEventListener("click", () => {
      state.botEditing = "new";
      state.groupEditing = null;
      renderBotsDrawer();
      $("#botName", els.drawerBody)?.focus();
    });
    $("#groupNew", els.drawerBody)?.addEventListener("click", () => {
      state.groupEditing = "new";
      state.botEditing = null;
      renderBotsDrawer();
      $("#groupName", els.drawerBody)?.focus();
    });
    const exitBotEditor = () => {
      state.botEditing = null;
      renderBotsDrawer();
    };
    const exitGroupEditor = () => {
      state.groupEditing = null;
      renderBotsDrawer();
    };
    $("#botCancel", els.drawerBody)?.addEventListener("click", exitBotEditor);
    $("#botBack", els.drawerBody)?.addEventListener("click", exitBotEditor);
    $("#groupCancel", els.drawerBody)?.addEventListener("click", exitGroupEditor);
    $("#groupBack", els.drawerBody)?.addEventListener("click", exitGroupEditor);
    $$("[data-group-member]", els.drawerBody).forEach((box) => {
      box.addEventListener("change", () => {
        box.closest(".group-member")?.classList.toggle("is-selected", box.checked);
      });
    });
    $$("[data-bot-edit]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => {
        state.botEditing = button.getAttribute("data-bot-edit");
        renderBotsDrawer();
      });
    });
    $$("[data-bot-start]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => void startBotConversation(button.getAttribute("data-bot-start")));
    });
    $$("[data-bot-delete]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-bot-delete");
        const bot = state.bots.find((item) => item.id === id);
        if (!bot) return;
        if (!window.confirm(`删除「${bot.name}」？绑定到它的对话会回到默认助手。`)) return;
        try {
          await api(`/api/bots/${encodeURIComponent(id)}`, { method: "DELETE" });
          state.bots = state.bots.filter((item) => item.id !== id);
          state.conversations.forEach((conversation) => {
            if (conversation.bot?.id === id) delete conversation.bot;
          });
          state.botEditing = null;
          renderBotsDrawer();
          renderBots();
          toast("已删除", bot.name);
        } catch (error) {
          toast("删除失败", error.message, "error");
        }
      });
    });
    $("#botSave", els.drawerBody)?.addEventListener("click", () => void saveBot(editing));
    $$("[data-bot-shape]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => {
        const shape = button.getAttribute("data-bot-shape");
        $("#botShape", els.drawerBody).value = shape;
        $$("[data-bot-shape]", els.drawerBody).forEach((entry) => entry.classList.toggle("selected", entry === button));
        refreshBotPreview();
      });
    });
    $$("[data-bot-swatch]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => {
        const value = button.getAttribute("data-bot-swatch");
        $("#botColor", els.drawerBody).value = value;
        $$("[data-bot-swatch]", els.drawerBody).forEach((entry) => entry.classList.toggle("selected", entry === button));
        refreshBotPreview();
      });
    });
    $("#botColor", els.drawerBody)?.addEventListener("input", () => {
      $$("[data-bot-swatch]", els.drawerBody).forEach((entry) => entry.classList.remove("selected"));
      refreshBotPreview();
    });
    $("#botName", els.drawerBody)?.addEventListener("input", refreshBotPreview);
    $("#groupSave", els.drawerBody)?.addEventListener("click", () => void saveGroup(editingGroup));
    $$("[data-group-member]", els.drawerBody).forEach((input) => {
      input.addEventListener("change", () => {
        const members = $$("[data-group-member]:checked", els.drawerBody).map((box) => box.getAttribute("data-group-member"));
        const select = $("#groupDefault", els.drawerBody);
        if (!select) return;
        const previous = select.value;
        select.innerHTML = state.bots
          .filter((bot) => members.includes(bot.id))
          .map((bot) => `<option value="${escapeHtml(bot.id)}">${escapeHtml(bot.name)}</option>`)
          .join("");
        if (members.includes(previous)) select.value = previous;
      });
    });
    $$("[data-group-start]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => void startGroupConversation(button.getAttribute("data-group-start")));
    });
    $$("[data-group-edit]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => {
        state.groupEditing = button.getAttribute("data-group-edit");
        state.botEditing = null;
        renderBotsDrawer();
      });
    });
    $$("[data-group-delete]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-group-delete");
        const group = state.groups.find((item) => item.id === id);
        if (!group) return;
        if (!window.confirm(`删除群聊「${group.name}」？使用它的对话会回到单个 Bot。`)) return;
        try {
          await api(`/api/groups/${encodeURIComponent(id)}`, { method: "DELETE" });
          state.groups = state.groups.filter((item) => item.id !== id);
          state.conversations.forEach((conversation) => {
            if (conversation.group?.id === id) delete conversation.group;
          });
          state.groupEditing = null;
          renderBotsDrawer();
          renderBots();
          toast("群聊已删除", group.name);
        } catch (error) {
          toast("删除失败", error.message, "error");
        }
      });
    });
  }

  /**
   * Keeps the live preview in step with the name, glyph and colour without a
   * re-render, because a re-render would drop focus from the name field while
   * the user is still typing.
   */
  function refreshBotPreview() {
    const host = $("#botPreview", els.drawerBody);
    if (!host) return;
    const name = $("#botName", els.drawerBody).value.trim();
    const shape = $("#botShape", els.drawerBody).value || (window.NovaFaces?.faceIdForName?.(name) ?? "");
    host.style.setProperty("--bot-color", $("#botColor", els.drawerBody).value);
    host.innerHTML = shape
      ? (window.NovaFaces?.faceSvg?.(shape, $("#botColor", els.drawerBody).value) ?? "")
      : escapeHtml(name ? name.slice(0, 1).toUpperCase() : "n");
  }

  async function saveBot(existing) {
    const name = $("#botName", els.drawerBody).value.trim();
    if (!name) {
      toast("缺少名字", "Bot 需要一个名字", "error");
      return;
    }
    const [provider, modelId] = ($("#botModel", els.drawerBody).value || "").split("|");
    const body = {
      name,
      description: $("#botDescription", els.drawerBody).value.trim(),
      identity: $("#botIdentity", els.drawerBody).value.trim(),
      soul: $("#botSoul", els.drawerBody).value.trim(),
      agents: $("#botAgents", els.drawerBody).value.trim(),
      tools: $("#botTools", els.drawerBody).value.trim(),
      promptMode: $("#botPromptMode", els.drawerBody).value,
      delegate: Boolean($("#botDelegate", els.drawerBody)?.checked),
      delegateTools: ($("#botDelegateTools", els.drawerBody).value || "")
        .split(/[，,]/)
        .map((tool) => tool.trim())
        .filter(Boolean),
      avatarShape: $("#botShape", els.drawerBody).value.trim(),
      avatarEmoji: $("#botEmoji", els.drawerBody).value.trim(),
      color: $("#botColor", els.drawerBody).value,
      ...(provider && modelId ? { provider, modelId } : {}),
    };
    try {
      const data = existing
        ? await api(`/api/bots/${encodeURIComponent(existing.id)}`, { method: "PUT", body: JSON.stringify(body) })
        : await api("/api/bots", { method: "POST", body: JSON.stringify(body) });
      const saved = data.bot;
      const index = state.bots.findIndex((bot) => bot.id === saved.id);
      if (index >= 0) state.bots[index] = saved;
      else state.bots.push(saved);
      state.botEditing = null;
      renderBotsDrawer();
      renderBots();
      if (existing) {
        toast("Bot 已更新", saved.name);
        return;
      }
      toast("Bot 已创建", saved.name);
      await startBotConversation(saved.id);
    } catch (error) {
      toast("保存失败", error.message, "error");
    }
  }

  async function startBotConversation(botId) {
    const bot = state.bots.find((item) => item.id === botId);
    try {
      const created = await api("/api/conversations", {
        method: "POST",
        body: JSON.stringify({ title: bot ? `与 ${bot.name} 的对话` : "" }),
      });
      state.conversations.push(created.conversation);
      if (bot && bot.id !== "default") {
        await api(`/api/conversations/${encodeURIComponent(created.conversation.id)}/bot`, {
          method: "PUT",
          body: JSON.stringify({ botId: bot.id }),
        });
      }
      closeDrawer();
      await loadConversation(created.conversation.id);
    } catch (error) {
      toast("新建对话失败", error.message, "error");
    }
  }

  async function saveGroup(existing) {
    const name = $("#groupName", els.drawerBody).value.trim();
    const botIds = $$("[data-group-member]:checked", els.drawerBody).map((input) => input.getAttribute("data-group-member"));
    if (!name) {
      toast("缺少名字", "群聊需要一个名字", "error");
      return;
    }
    if (botIds.length < 2) {
      toast("至少两个成员", "群聊需要至少两个 Bot；一对一请直接选 Bot", "error");
      return;
    }
    const body = {
      name,
      description: $("#groupDescription", els.drawerBody).value.trim(),
      botIds,
      defaultBotId: $("#groupDefault", els.drawerBody).value || botIds[0],
    };
    try {
      const data = existing
        ? await api(`/api/groups/${encodeURIComponent(existing.id)}`, { method: "PUT", body: JSON.stringify(body) })
        : await api("/api/groups", { method: "POST", body: JSON.stringify(body) });
      const saved = data.group;
      const index = state.groups.findIndex((group) => group.id === saved.id);
      if (index >= 0) state.groups[index] = saved;
      else state.groups.push(saved);
      state.groupEditing = null;
      renderBotsDrawer();
      renderBots();
      if (existing) {
        toast("群聊已更新", saved.name);
        return;
      }
      toast("群聊已创建", saved.name);
      await startGroupConversation(saved.id);
    } catch (error) {
      toast("保存失败", error.message, "error");
    }
  }

  async function startGroupConversation(groupId) {
    const group = state.groups.find((item) => item.id === groupId);
    try {
      const created = await api("/api/conversations", {
        method: "POST",
        body: JSON.stringify({ title: group ? `${group.name} 群聊` : "" }),
      });
      state.conversations.push(created.conversation);
      await api(`/api/conversations/${encodeURIComponent(created.conversation.id)}/group`, {
        method: "PUT",
        body: JSON.stringify({ groupId }),
      });
      closeDrawer();
      await loadConversation(created.conversation.id);
    } catch (error) {
      toast("新建群聊失败", error.message, "error");
    }
  }

  function sandboxSummary(sandbox) {
    const mode = sandbox?.mode || "none";
    const labels = {
      docker: "Docker 持久容器",
      microsandbox: "microVM 隔离",
      opensandbox: "远程容器隔离",
      local: "本地（非隔离）",
      none: "关闭",
    };
    const text = labels[mode] || mode;
    if (mode !== "none" && sandbox?.available === false) {
      return `${text} · 不可用`;
    }
    return text;
  }

  function sandboxRow(sandbox) {
    if (!sandbox) return "";
    const unavailable = sandbox.mode !== "none" && sandbox.available === false;
    const tone = sandbox.mode === "none" ? "" : sandbox.isolated ? " ok" : " warn";
    const detail = unavailable && sandbox.detail ? ` title="${escapeHtml(sandbox.detail)}"` : "";
    const network =
      sandbox.mode === "docker" || sandbox.mode === "microsandbox" || sandbox.mode === "opensandbox"
        ? ` · 网络${sandbox.network === "allow" ? "放行" : "拒绝"}`
        : "";
    return `<div class="kv"><span>命令沙箱</span><span><span class="sandbox-badge${tone}"${detail}>${escapeHtml(
      sandboxSummary(sandbox),
    )}</span>${escapeHtml(network)}</span></div>`;
  }

  function channelFieldInput(channelId, field, value) {
    const id = `channel-${channelId}-${field.key}`;
    if (field.type === "boolean") {
      return `<label class="switch-row"><input id="${id}" type="checkbox" ${value ? "checked" : ""}/><span>${escapeHtml(field.label)}</span></label>`;
    }
    if (field.type === "textarea") {
      return `<div class="field"><label for="${id}">${escapeHtml(field.label)}</label><textarea id="${id}" placeholder="${escapeHtml(field.placeholder || "")}">${escapeHtml(value ?? "")}</textarea></div>`;
    }
    if (field.type === "password") {
      return `<div class="field"><label for="${id}">${escapeHtml(field.label)}</label><input id="${id}" type="password" autocomplete="off" value="${value === "***" ? "" : escapeHtml(value ?? "")}" placeholder="${value === "***" ? "已保存，留空保持不变" : escapeHtml(field.placeholder || "")}"/></div>`;
    }
    return `<div class="field"><label for="${id}">${escapeHtml(field.label)}</label><input id="${id}" type="${field.type === "number" ? "number" : "text"}" value="${escapeHtml(String(value ?? ""))}" placeholder="${escapeHtml(field.placeholder || "")}"/></div>`;
  }

  /**
   * A channel row stays collapsed until it is picked, because seven fully
   * expanded credential forms is a wall, not a settings screen. The summary
   * still shows the state that matters: whether nova is reachable there.
   */
  function channelRow(channel, isOpen) {
    const identity = channel.enabled ? channelStatusLabel(channel.status) : "未连接";
    return `<div class="channel-card${isOpen ? " open" : ""}" data-channel="${escapeHtml(channel.id)}">
      <button class="channel-row" type="button" data-channel-open="${escapeHtml(channel.id)}" aria-expanded="${isOpen}">
        <span class="channel-avatar" style="--channel-color:${CHANNEL_ACCENTS[channel.id] || "#6b7280"}">${escapeHtml(
          channel.label.slice(0, 1),
        )}</span>
        <span class="channel-row-main">
          <span class="channel-row-title">${escapeHtml(channel.label)}</span>
          <span class="channel-row-sub">${escapeHtml(channel.description)}</span>
        </span>
        <span class="channel-status ${escapeHtml(channel.status)}">${escapeHtml(identity)}</span>
        <svg class="icon chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 10l4 4 4-4"/></svg>
      </button>
      ${isOpen ? channelForm(channel) : ""}
    </div>`;
  }

  function channelForm(channel) {
    return `<div class="channel-body">
      ${channel.docsUrl ? `<a class="channel-docs" href="${escapeHtml(channel.docsUrl)}" target="_blank" rel="noreferrer">去哪里拿凭据 ↗</a>` : ""}
      ${channel.riskNotice ? `<div class="notice warn small">${escapeHtml(channel.riskNotice)}</div>` : ""}
      ${channel.error ? `<div class="notice warn small">${escapeHtml(channel.error)}</div>` : ""}
      ${channel.qrDataUrl ? `<img class="channel-qr" src="${channel.qrDataUrl}" alt="QR code"/>` : ""}
      <div class="channel-form">
        ${channel.fields
          .filter((field) => field.key !== "enabled")
          .map((field) => channelFieldInput(channel.id, field, channel.config[field.key]))
          .join("")}
      </div>
      ${channelAgentPicker(channel)}
      <div class="channel-probe" data-channel-probe-result></div>
      <div class="field-row">
        <button class="btn primary" data-channel-probe>连接</button>
        <button class="btn" data-channel-save>仅保存</button>
        <button class="btn" data-channel-toggle>${channel.enabled ? "停止" : "启动"}</button>
        ${channel.supportsQr ? '<button class="btn" data-channel-qr>二维码</button>' : ""}
      </div>
      <div class="section-title">测试发送</div>
      <div class="field-row"><input data-channel-test-id placeholder="chat id"/><button class="btn" data-channel-test>发送测试</button></div>
    </div>`;
  }

  /**
   * Which assistant answers on this channel.
   *
   * A channel keeps its own conversation, so picking a group here is how a
   * user reaches the whole roster from Telegram without opening the web UI.
   * The empty option is the default assistant.
   */
  function channelAgentPicker(channel) {
    const current = typeof channel.config.agentId === "string" ? channel.config.agentId : "";
    const options = ['<option value="">默认助手（nova）</option>'];
    for (const group of state.groups) {
      options.push(
        `<option value="group:${escapeHtml(group.id)}"${current === `group:${group.id}` ? " selected" : ""}>群聊 · ${escapeHtml(group.name)}</option>`,
      );
    }
    for (const bot of state.bots) {
      if (bot.isDefault) continue;
      options.push(
        `<option value="bot:${escapeHtml(bot.id)}"${current === `bot:${bot.id}` ? " selected" : ""}>Bot · ${escapeHtml(bot.name)}</option>`,
      );
    }
    return `<div class="field">
      <label for="channel-${escapeHtml(channel.id)}-agentId">由谁回答</label>
      <select id="channel-${escapeHtml(channel.id)}-agentId" data-channel-agent>${options.join("")}</select>
    </div>`;
  }

  function renderChannelsDrawer() {
    const channels = state.channels || [];
    const connected = channels.filter((channel) => channel.status === "connected").length;
    const open = state.channelOpen && channels.some((channel) => channel.id === state.channelOpen) ? state.channelOpen : null;
    els.drawerBody.innerHTML = `
      <div class="note">把 nova 接到你已经在用的聊天软件：填入凭据后先点「连接」验证，验证通过才会保存并开始接收消息。每个渠道绑定一个专用对话；首次发消息的账号会成为该渠道的 owner。</div>
      <div class="channel-summary">
        <span class="channel-summary-count">${connected} / ${channels.length}</span>
        <span>个渠道已连接</span>
      </div>
      ${sandboxRow(state.sandbox)}
      <div class="channel-list">${channels.map((channel) => channelRow(channel, open === channel.id)).join("")}</div>`;
    const cardOf = (event) => event.target.closest("[data-channel]");
    const readForm = (card) => {
      const id = card.getAttribute("data-channel");
      const definition = channels.find((channel) => channel.id === id);
      const config = { enabled: $("[data-channel-enabled]", card).checked };
      for (const field of definition?.fields || []) {
        const input = $(`#channel-${id}-${field.key}`, card);
        if (!input) continue;
        if (field.type === "boolean") config[field.key] = input.checked;
        else if (field.type === "password") {
          if (input.value.trim().length > 0) config[field.key] = input.value.trim();
        } else config[field.key] = input.value.trim();
      }
      const agent = $("[data-channel-agent]", card);
      if (agent) config.agentId = agent.value;
      return config;
    };
    $$("[data-channel-open]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => {
        const id = button.getAttribute("data-channel-open");
        state.channelOpen = state.channelOpen === id ? null : id;
        renderChannelsDrawer();
      });
    });
    $$("[data-channel-save]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const card = cardOf({ target: button });
        try {
          const data = await api(`/api/channels/${encodeURIComponent(card.getAttribute("data-channel"))}`, {
            method: "PUT",
            body: JSON.stringify(readForm(card)),
          });
          state.channels = state.channels.map((channel) => (channel.id === data.channel.id ? data.channel : channel));
          renderChannelsDrawer();
          renderCounts();
          toast("渠道已更新", data.channel.label);
        } catch (error) {
          toast("保存失败", error.message, "error");
        }
      });
    });
    $$("[data-channel-probe]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const card = cardOf({ target: button });
        const id = card.getAttribute("data-channel");
        const result = $("[data-channel-probe-result]", card);
        const label = channels.find((channel) => channel.id === id)?.label || id;
        button.disabled = true;
        if (result) {
          result.className = "channel-probe pending";
          result.textContent = "正在验证凭据…";
        }
        try {
          const data = await api(`/api/channels/${encodeURIComponent(id)}/probe`, {
            method: "POST",
            body: JSON.stringify(readForm(card)),
          });
          const probe = data.probe || {};
          if (!probe.ok) {
            if (result) {
              result.className = "channel-probe error";
              result.textContent = probe.error || "验证失败";
            }
            toast(`${label} 未通过`, probe.error || "验证失败", "error");
            return;
          }
          if (result) {
            result.className = "channel-probe ok";
            result.textContent = probe.identity ? `已验证：${probe.identity}` : "凭据已验证";
          }
          const form = readForm(card);
          form.enabled = true;
          const saved = await api(`/api/channels/${encodeURIComponent(id)}`, {
            method: "PUT",
            body: JSON.stringify(form),
          });
          state.channels = state.channels.map((channel) => (channel.id === saved.channel.id ? saved.channel : channel));
          renderChannelsDrawer();
          renderCounts();
          const fresh = state.channels.find((channel) => channel.id === id);
          if (fresh?.status === "error") toast(`${label} 已保存`, fresh.error || "启动失败，查看上方错误", "error");
          else toast(`${label} 已连接`, probe.identity || "已开始接收消息");
        } catch (error) {
          if (result) {
            result.className = "channel-probe error";
            result.textContent = error.message;
          }
          toast("连接失败", error.message, "error");
        } finally {
          button.disabled = false;
        }
      });
    });
    $$("[data-channel-toggle]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const card = cardOf({ target: button });
        const id = card.getAttribute("data-channel");
        const channel = channels.find((item) => item.id === id);
        if (!channel) return;
        try {
          const action = channel.enabled ? "stop" : "start";
          const data = await api(`/api/channels/${encodeURIComponent(id)}/${action}`, { method: "POST" });
          state.channels = state.channels.map((item) => (item.id === id ? data.channel : item));
          renderChannelsDrawer();
          renderCounts();
        } catch (error) {
          toast("操作失败", error.message, "error");
        }
      });
    });
    $$("[data-channel-qr]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const card = cardOf({ target: button });
        const id = card.getAttribute("data-channel");
        try {
          const data = await api(`/api/channels/${encodeURIComponent(id)}/qr`);
          const channel = state.channels.find((item) => item.id === id);
          if (channel) channel.qrDataUrl = data.qr?.dataUrl;
          renderChannelsDrawer();
        } catch (error) {
          toast("无法获取二维码", error.message, "error");
        }
      });
    });
    $$("[data-channel-test]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const card = cardOf({ target: button });
        const id = card.getAttribute("data-channel");
        const chatId = $("[data-channel-test-id]", card).value.trim();
        if (!chatId) return;
        try {
          await api(`/api/channels/${encodeURIComponent(id)}/test`, {
            method: "POST",
            body: JSON.stringify({ chatId, text: "nova test message" }),
          });
          toast("已发送测试消息", chatId);
        } catch (error) {
          toast("测试失败", error.message, "error");
        }
      });
    });
  }

  function renderSkillsDrawer() {
    if (!state.skills) state.skills = [];
    if (!state.skillDrafts) state.skillDrafts = [];
    const pending = state.skillDrafts.filter((draft) => draft.status === "pending");
    els.drawerBody.innerHTML = `
      <div class="note">技能是 <code>SKILL.md</code> 指令包。Agent 先看到技能列表，需要时再加载全文，不会一次性塞进上下文。</div>
      ${
        pending.length === 0
          ? ""
          : `<div class="section-title">待审核草稿 ${pending.length}</div>
             <div>${pending
               .map(
                 (draft) => `<div class="memory-card draft"><div class="memory-text">${escapeHtml(draft.name)}</div><div class="memory-meta"><span class="tag kind">草稿</span><span>${escapeHtml(
                   draft.description,
                 )}</span></div><div class="draft-actions"><button class="btn small primary" data-approve-draft="${escapeHtml(
                   draft.id,
                 )}">启用</button><button class="btn small" data-discard-draft="${escapeHtml(draft.id)}">丢弃</button></div></div>`,
               )
               .join("")}</div>`
      }
      <div class="field"><label for="skillName">名称</label><input id="skillName" placeholder=""/></div>
      <div class="field"><label for="skillDescription">描述</label><input id="skillDescription" placeholder=""/></div>
      <div class="field"><label for="skillInstructions">指令正文</label><textarea id="skillInstructions" placeholder=""></textarea></div>
      <div class="field"><label for="skillTags">标签</label><input id="skillTags" placeholder=""/></div>
      <button class="btn primary" id="addSkill">创建技能</button>
      <div class="section-title">已安装 ${state.skills.length} 个</div>
      <div>${
        state.skills.length === 0
          ? '<div class="empty-note">暂无技能</div>'
          : state.skills
              .map(
                (skill) => `<div class="memory-card"><div class="memory-text">${escapeHtml(skill.name)}</div><div class="memory-meta">${(skill.tags || [])
                  .map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`)
                  .join("")}<span>${escapeHtml(skill.description)}</span></div><button class="row-x" data-delete-skill="${escapeHtml(skill.id)}" title="删除">${iconSvg("close")}</button></div>`,
              )
              .join("")
      }</div>`;
    $("#addSkill", els.drawerBody)?.addEventListener("click", async () => {
      const name = $("#skillName", els.drawerBody).value.trim();
      const description = $("#skillDescription", els.drawerBody).value.trim();
      const instructions = $("#skillInstructions", els.drawerBody).value.trim();
      const tags = $("#skillTags", els.drawerBody).value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
      if (!name || !description || !instructions) {
        toast("缺少字段", "名称、描述和正文都需要填写", "error");
        return;
      }
      try {
        const data = await api("/api/skills", { method: "POST", body: JSON.stringify({ name, description, instructions, tags }) });
        state.skills.push(data.skill);
        renderSkillsDrawer();
        renderCounts();
      } catch (error) {
        toast("创建失败", error.message, "error");
      }
    });
    $$("[data-delete-skill]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-delete-skill");
        try {
          await api(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" });
          state.skills = state.skills.filter((skill) => skill.id !== id);
          renderSkillsDrawer();
          renderCounts();
        } catch (error) {
          toast("删除失败", error.message, "error");
        }
      });
    });
    $$("[data-approve-draft]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-approve-draft");
        try {
          const data = await api(`/api/skill-drafts/${encodeURIComponent(id)}/approve`, { method: "POST" });
          state.skillDrafts = state.skillDrafts.map((draft) => (draft.id === id ? data.draft : draft));
          state.skills = (await api("/api/skills")).skills || [];
          renderSkillsDrawer();
          renderCounts();
          toast("技能已启用", data.draft.approvedSkillId || id);
        } catch (error) {
          toast("启用失败", error.message, "error");
        }
      });
    });
    $$("[data-discard-draft]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-discard-draft");
        try {
          const data = await api(`/api/skill-drafts/${encodeURIComponent(id)}/discard`, { method: "POST" });
          state.skillDrafts = state.skillDrafts.map((draft) => (draft.id === id ? data.draft : draft));
          renderSkillsDrawer();
          renderCounts();
        } catch (error) {
          toast("丢弃失败", error.message, "error");
        }
      });
    });
  }

  const goalStatusLabel = { active: "进行中", paused: "暂停", done: "已完成", failed: "失败", cancelled: "已取消" };

  function goalProgress(goal) {
    const criteria = goal.criteria || [];
    const done = criteria.filter((item) => item.done).length;
    const total = criteria.length;
    return { done, total, percent: total === 0 ? 0 : Math.floor((done / total) * 100) };
  }

  function renderGoalCard(goal) {
    const progress = goal.progress || goalProgress(goal);
    const budget = goal.budget || {};
    const turnsLeft = budget.turns === undefined ? null : Math.max(0, budget.turns - (goal.turnsUsed || 0));
    const criteria = (goal.criteria || [])
      .map(
        (criterion) => `<label class="criterion${criterion.done ? " done" : ""}"><input type="checkbox" data-criterion="${
          escapeHtml(criterion.id)
        }" data-goal="${escapeHtml(goal.id)}"${criterion.done ? " checked" : ""}${
          goal.status === "done" || goal.status === "cancelled" ? " disabled" : ""
        } /><span>${escapeHtml(criterion.text)}</span></label>`,
      )
      .join("");
    const evidence = (goal.evidence || [])
      .slice(-4)
      .map((item) => `<div class="evidence-row"><span class="tag kind">${escapeHtml(item.kind)}</span>${escapeHtml(item.text)}</div>`)
      .join("");
    const terminal = goal.status === "done" || goal.status === "failed" || goal.status === "cancelled";
    return `<div class="goal-card ${escapeHtml(goal.status)}">
      <div class="goal-head">
        <div class="goal-title">${escapeHtml(goal.title)}</div>
        <span class="tag status-${escapeHtml(goal.status)}">${escapeHtml(goalStatusLabel[goal.status] || goal.status)}</span>
      </div>
      <div class="goal-objective">${escapeHtml(goal.objective)}</div>
      <div class="goal-meter"><span style="width:${progress.percent}%"></span></div>
      <div class="goal-meta">
        <span>${progress.done}/${progress.total} 项</span>
        <span>${goal.turnsUsed || 0} 轮${turnsLeft === null ? "" : ` · 余 ${turnsLeft}`}</span>
        <span>${(goal.evidence || []).length} 条证据</span>
      </div>
      ${criteria ? `<div class="criterion-list">${criteria}</div>` : ""}
      ${evidence ? `<div class="evidence-list">${evidence}</div>` : ""}
      ${
        terminal
          ? `<div class="goal-actions"><button class="btn" data-reopen-goal="${escapeHtml(goal.id)}">重新打开</button><button class="btn danger" data-delete-goal="${escapeHtml(
              goal.id,
            )}">删除</button></div>`
          : `<div class="goal-actions">
              <button class="btn" data-pause-goal="${escapeHtml(goal.id)}" data-status="${goal.status === "paused" ? "active" : "paused"}">${
                goal.status === "paused" ? "继续" : "暂停"
              }</button>
              <button class="btn" data-finish-goal="${escapeHtml(goal.id)}"${progress.total > 0 && progress.done < progress.total ? " disabled" : ""}>完成</button>
              <button class="btn" data-fail-goal="${escapeHtml(goal.id)}">放弃</button>
            </div>`
      }
    </div>`;
  }

  function renderGoalsDrawer() {
    const items = state.goals?.items || [];
    const active = items.filter((item) => item.status === "active" || item.status === "paused");
    const finished = items.filter((item) => !active.includes(item));
    els.drawerBody.innerHTML = `
      <div class="field"><label for="goalTitle">标题</label><input id="goalTitle" placeholder="" /></div>
      <div class="field"><label for="goalObjective">目标</label><textarea id="goalObjective" placeholder=""></textarea></div>
      <div class="field"><label for="goalCriteria">完成条件</label><textarea id="goalCriteria" placeholder=""></textarea></div>
      <div class="field-row">
        <div class="field"><label for="goalTurns">轮数上限</label><input id="goalTurns" type="number" min="1" max="500" placeholder="不限" /></div>
        <div class="field"><label for="goalMinutes">分钟上限</label><input id="goalMinutes" type="number" min="1" max="43200" placeholder="不限" /></div>
      </div>
      <button class="btn primary" id="addGoal">创建目标</button>
      <div class="section-title">进行中 ${active.length}</div>
      <div>${active.length === 0 ? '<div class="empty-note">暂无</div>' : active.map(renderGoalCard).join("")}</div>
      <div class="section-title">已结束 ${finished.length}</div>
      <div>${finished.length === 0 ? '<div class="empty-note">暂无</div>' : finished.slice(0, 20).map(renderGoalCard).join("")}</div>`;

    $("#addGoal", els.drawerBody)?.addEventListener("click", async () => {
      const title = $("#goalTitle", els.drawerBody).value.trim();
      const objective = $("#goalObjective", els.drawerBody).value.trim();
      if (!title || !objective) {
        toast("缺少字段", "标题和目标都需要填写", "error");
        return;
      }
      const criteria = $("#goalCriteria", els.drawerBody)
        .value.split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const turns = Number($("#goalTurns", els.drawerBody).value);
      const minutes = Number($("#goalMinutes", els.drawerBody).value);
      try {
        const data = await api("/api/goals", {
          method: "POST",
          body: JSON.stringify({
            title,
            objective,
            criteria,
            conversationId: state.activeId,
            ...(Number.isFinite(turns) && turns > 0 ? { turns } : {}),
            ...(Number.isFinite(minutes) && minutes > 0 ? { minutes } : {}),
          }),
        });
        state.goals.items.unshift(data.goal);
        renderGoalsDrawer();
        renderCounts();
        toast("目标已创建", title);
      } catch (error) {
        toast("创建失败", error.message, "error");
      }
    });

    const patchGoal = async (id, path, body) => {
      try {
        const data = await api(`/api/goals/${encodeURIComponent(id)}/${path}`, { method: "POST", body: JSON.stringify(body) });
        const index = state.goals.items.findIndex((item) => item.id === id);
        if (index >= 0) {
          // The mutation endpoints return the stored goal, not the derived
          // progress/budget view. Drop the cached derivation so the card
          // recomputes from the new criteria instead of showing a stale meter.
          const { progress, turnsLeft, minutesLeft, exhausted, ...stored } = state.goals.items[index];
          state.goals.items[index] = { ...stored, ...data.goal };
        }
        renderGoalsDrawer();
        renderCounts();
      } catch (error) {
        toast("操作失败", error.message, "error");
      }
    };

    $$("[data-criterion]", els.drawerBody).forEach((input) => {
      input.addEventListener("change", () =>
        void patchGoal(input.getAttribute("data-goal"), "criterion", {
          criterionId: input.getAttribute("data-criterion"),
          done: input.checked,
        }),
      );
    });
    $$("[data-pause-goal]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () =>
        void patchGoal(button.getAttribute("data-pause-goal"), "status", { status: button.getAttribute("data-status") }),
      );
    });
    $$("[data-finish-goal]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => void patchGoal(button.getAttribute("data-finish-goal"), "status", { status: "done" }));
    });
    $$("[data-fail-goal]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () =>
        void patchGoal(button.getAttribute("data-fail-goal"), "status", { status: "cancelled", note: "用户放弃" }),
      );
    });
    $$("[data-reopen-goal]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", () => void patchGoal(button.getAttribute("data-reopen-goal"), "status", { status: "active" }));
    });
    $$("[data-delete-goal]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-delete-goal");
        try {
          await api(`/api/goals/${encodeURIComponent(id)}`, { method: "DELETE" });
          state.goals.items = state.goals.items.filter((item) => item.id !== id);
          renderGoalsDrawer();
          renderCounts();
        } catch (error) {
          toast("删除失败", error.message, "error");
        }
      });
    });
  }

  function eventTitle(item) {
    if (item.toolName) return toolLabel(item.toolName) + (item.isError ? " · 出错" : "");
    if (item.toolCalls?.length && item.title?.startsWith("thinking ·")) return "请求调用 " + item.toolCalls.length + " 个工具";
    if (!item.detail && item.title === "thinking") return "思考";
    if (!item.detail && /^\(empty (user|assistant) turn\)$/.test(item.title)) return "没有文字内容";
    return item.title;
  }

  async function renderRecorderDrawer() {
    const id = state.activeId;
    if (!id) {
      els.drawerBody.innerHTML = '<div class="empty-note">先打开一个对话。</div>';
      return;
    }
    els.drawerBody.innerHTML = '<div class="empty-note">正在读取…</div>';
    let data;
    try {
      data = await api(`/api/conversations/${encodeURIComponent(id)}/timeline?limit=2000`);
    } catch (error) {
      els.drawerBody.innerHTML = `<div class="notice warn">读取失败：${escapeHtml(error.message)}</div>`;
      return;
    }
    if (state.drawer !== "recorder" || state.activeId !== id) return;
    const counts = data.counts || {};
    const items = data.items || [];
    const roles = { user: "你", assistant: "助手", tool: "工具", system: "系统", event: "事件" };
    els.drawerBody.innerHTML = `
      <div class="recorder-intro">从任意一条消息开启分支，原对话会保留。</div>
      <div class="recorder-stats">
        <div class="usage-cell"><strong>${counts.total || 0}</strong><span>条目</span></div>
        <div class="usage-cell"><strong>${counts.user || 0}</strong><span>用户</span></div>
        <div class="usage-cell"><strong>${counts.assistant || 0}</strong><span>助手</span></div>
        <div class="usage-cell"><strong>${counts.tool || 0}</strong><span>工具</span></div>
        <div class="usage-cell"><strong>${counts.errors || 0}</strong><span>错误</span></div>
      </div>
      <div class="field-row">
        <button class="btn" id="forgeFromChat">生成技能草稿</button>
        <button class="btn" id="recorderRefresh">刷新</button>
      </div>
      <div class="run-filters" role="group" aria-label="筛选执行记录">
        <button type="button" data-filter="all" aria-pressed="true">全部</button>
        <button type="button" data-filter="tool" aria-pressed="false">工具</button>
        <button type="button" data-filter="error" aria-pressed="false">错误</button>
      </div>
      <div id="emptyTimeline" class="empty-note" hidden>没有匹配的记录</div>
      <div class="timeline">${
        items.length === 0
          ? '<div class="empty-note">还没有条目</div>'
          : [...items].reverse()
              .map(
                (item) => `<div data-record="${item.entryId}" class="timeline-row role-${escapeHtml(item.role)}${item.isError ? " error" : ""}">
                  <div class="timeline-dot"></div>
                  <div class="timeline-body">
                    <div class="timeline-head">
                      <span class="tag kind">${escapeHtml(roles[item.role] || item.role)}</span>
                      <span class="timeline-title">${escapeHtml(eventTitle(item))}</span>
                      <span class="timeline-time" title="${escapeHtml(formatRelative(item.at))}">${escapeHtml(dayLabel(item.at))} ${escapeHtml(timeFmt.format(new Date(item.at)))}</span>
                    </div>
                    ${item.toolCalls && item.toolCalls.length ? `<div class="timeline-tools">${item.toolCalls.map((name) => `<span class="tag">${escapeHtml(name)}</span>`).join("")}</div>` : ""}
                    ${item.detail ? `<details class="timeline-detail"><summary>展开</summary><pre>${escapeHtml(item.detail)}</pre></details>` : ""}
                    ${item.forkable ? `<button class="btn small" data-fork-at="${item.entryId}">从这里开分支</button>` : ""}
                  </div>
                </div>`,
              )
              .join("")
      }</div>`;

    const rows = $$(".timeline-row", els.drawerBody);
    const filters = $$(".run-filters button", els.drawerBody);
    for (const filter of filters) {
      filter.addEventListener("click", () => {
        const key = filter.dataset.filter;
        filters.forEach((item) => item.setAttribute("aria-pressed", String(item === filter)));
        let visible = 0;
        for (const row of rows) {
          row.hidden = key !== "all" && !row.classList.contains(key === "tool" ? "role-tool" : "error");
          if (!row.hidden) visible++;
        }
        $("#emptyTimeline", els.drawerBody).hidden = !rows.length || visible > 0;
      });
    }
    if (state.recorderEntry != null) {
      const target = rows.find((row) => Number(row.dataset.record) === state.recorderEntry);
      if (target) {
        target.classList.add("current-record");
        target.scrollIntoView({ block: "nearest" });
      }
    }
    $("#recorderRefresh", els.drawerBody)?.addEventListener("click", () => {
      state.recorderEntry = null;
      void renderRecorderDrawer();
    });
    $("#forgeFromChat", els.drawerBody)?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const result = await api(`/api/conversations/${encodeURIComponent(id)}/forge-skill`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        state.skillDrafts = [result.draft, ...state.skillDrafts.filter((draft) => draft.id !== result.draft.id)];
        toast("技能草稿已生成", "去「技能」里审核后启用");
      } catch (error) {
        toast("生成失败", error.message, "error");
      } finally {
        button.disabled = false;
      }
    });
    $$("[data-fork-at]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const result = await api(`/api/conversations/${encodeURIComponent(id)}/fork`, {
            method: "POST",
            body: JSON.stringify({ at: Number(button.getAttribute("data-fork-at")) }),
          });
          state.conversations.unshift(result.conversation);
          closeDrawer();
          await loadConversation(result.conversation.id);
          toast("已创建分支", "原对话保持不变");
        } catch (error) {
          toast("分叉失败", error.message, "error");
        } finally {
          button.disabled = false;
        }
      });
    });
  }

  function renderReminderDrawer() {
    const items = state.reminders.items || [];
    const scheduled = items.filter((item) => item.status === "scheduled").sort((a, b) => a.dueAt - b.dueAt);
    const others = items.filter((item) => item.status !== "scheduled").slice(0, 30);
    const defaultTime = new Date(Date.now() + 60 * 60 * 1000);
    const pad = (value) => String(value).padStart(2, "0");
    const localValue = `${defaultTime.getFullYear()}-${pad(defaultTime.getMonth() + 1)}-${pad(defaultTime.getDate())}T${pad(defaultTime.getHours())}:${pad(defaultTime.getMinutes())}`;
    els.drawerBody.innerHTML = `
      <div class="field">
        <label for="reminderText">提醒内容</label>
        <input id="reminderText" placeholder="" />
      </div>
      <div class="field">
        <label for="reminderAt">时间</label>
        <input id="reminderAt" type="datetime-local" value="${localValue}" />
      </div>
      <button class="btn primary" id="addReminder">设置提醒</button>
      <div class="section-title">待触发 ${scheduled.length} 条</div>
      <div>${
        scheduled.length === 0
          ? '<div class="empty-note">暂无</div>'
          : scheduled
              .map(
                (item) => `<div class="reminder-row"><div class="reminder-time">${escapeHtml(formatRelative(item.dueAt))}</div><div class="reminder-text">${escapeHtml(
                  item.text,
                )}</div><div class="reminder-meta"><span>${escapeHtml(item.status)}</span></div><button class="row-x" data-cancel-reminder="${escapeHtml(
                  item.id,
                )}" title="取消">${iconSvg("close")}</button></div>`,
              )
              .join("")
      }</div>
      <div class="section-title">最近</div>
      <div>${
        others.length === 0
          ? '<div class="empty-note">暂无</div>'
          : others
              .map(
                (item) => `<div class="reminder-row ${item.status}"><div class="reminder-time">${escapeHtml(
                  item.status === "fired" ? "已触发" : "已取消",
                )} · ${escapeHtml(formatRelative(item.firedAt || item.dueAt))}</div><div class="reminder-text">${escapeHtml(item.text)}</div></div>`,
              )
              .join("")
      }</div>`;
    $("#addReminder", els.drawerBody)?.addEventListener("click", async () => {
      const text = $("#reminderText", els.drawerBody).value.trim();
      const at = $("#reminderAt", els.drawerBody).value;
      const dueAt = new Date(at).getTime();
      if (!text || !Number.isFinite(dueAt)) return;
      try {
        const data = await api("/api/reminders", {
          method: "POST",
          body: JSON.stringify({ conversationId: state.activeId, text, dueAt }),
        });
        state.reminders.items.push(data.reminder);
        renderReminderDrawer();
        renderCounts();
        toast("提醒已设置", formatRelative(dueAt));
      } catch (error) {
        toast("设置失败", error.message, "error");
      }
    });
    $$("[data-cancel-reminder]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-cancel-reminder");
        try {
          await api(`/api/reminders/${encodeURIComponent(id)}/cancel`, { method: "POST" });
          const item = state.reminders.items.find((entry) => entry.id === id);
          if (item) item.status = "cancelled";
          renderReminderDrawer();
          renderCounts();
        } catch (error) {
          toast("取消失败", error.message, "error");
        }
      });
    });
  }

  function routineScheduleLabel(schedule) {
    if (!schedule) return "";
    if (schedule.kind === "interval") return `每 ${schedule.minutes} 分钟`;
    if (schedule.kind === "daily") return `每天 ${schedule.time}`;
    return `一次 · ${fullFmt.format(new Date(schedule.at))}`;
  }

  function renderRoutineDrawer() {
    const items = state.routines.items || [];
    const active = items.filter((item) => item.status === "active");
    const others = items.filter((item) => item.status !== "active").slice(0, 30);
    els.drawerBody.innerHTML = `
      <div class="field">
        <label for="routineTitle">名称</label>
        <input id="routineTitle" placeholder="" />
      </div>
      <div class="field">
        <label for="routinePrompt">每次执行的指令</label>
        <textarea id="routinePrompt" placeholder=""></textarea>
      </div>
      <div class="field">
        <label for="routineFrequency">频率</label>
        <select id="routineFrequency">
          <option value="daily">每天</option>
          <option value="interval">间隔</option>
          <option value="once">一次</option>
        </select>
      </div>
      <div class="field" id="routineDaily">
        <label for="routineTime">时间</label>
        <input id="routineTime" type="time" value="08:00" />
      </div>
      <div class="field" id="routineInterval" hidden>
        <label for="routineMinutes">间隔分钟</label>
        <input id="routineMinutes" type="number" min="5" max="10080" value="120" />
      </div>
      <div class="field" id="routineOnce" hidden>
        <label for="routineAt">执行时间</label>
        <input id="routineAt" type="datetime-local" />
      </div>
      <button class="btn primary" id="addRoutine">创建日常</button>
      <div class="section-title">进行中的日常 ${active.length} 条</div>
      <div>${
        active.length === 0
          ? '<div class="empty-note">暂无</div>'
          : active
              .map(
                (item) => `<div class="reminder-row"><div class="reminder-time">${escapeHtml(
                  routineScheduleLabel(item.schedule),
                )}${item.nextRunAt ? ` · 下次 ${escapeHtml(formatRelative(item.nextRunAt))}` : ""}</div><div class="reminder-text">${escapeHtml(
                  item.title,
                )}</div><div class="reminder-meta"><span>${escapeHtml(item.prompt.slice(0, 100))}</span></div><button class="row-x" data-cancel-routine="${escapeHtml(
                  item.id,
                )}" title="取消">${iconSvg("close")}</button></div>`,
              )
              .join("")
      }</div>
      <div class="section-title">最近</div>
      <div>${
        others.length === 0
          ? '<div class="empty-note">暂无</div>'
          : others
              .map(
                (item) => `<div class="reminder-row ${item.status}"><div class="reminder-time">${escapeHtml(
                  item.status === "cancelled" ? "已取消" : "已完成",
                )}${item.lastRunAt ? ` · ${escapeHtml(formatRelative(item.lastRunAt))}` : ""}</div><div class="reminder-text">${escapeHtml(
                  item.title,
                )}</div></div>`,
              )
              .join("")
      }</div>`;
    const frequency = $("#routineFrequency", els.drawerBody);
    const syncFields = () => {
      $("#routineDaily", els.drawerBody).hidden = frequency.value !== "daily";
      $("#routineInterval", els.drawerBody).hidden = frequency.value !== "interval";
      $("#routineOnce", els.drawerBody).hidden = frequency.value !== "once";
    };
    frequency.addEventListener("change", syncFields);
    syncFields();
    $("#addRoutine", els.drawerBody)?.addEventListener("click", async () => {
      const title = $("#routineTitle", els.drawerBody).value.trim();
      const prompt = $("#routinePrompt", els.drawerBody).value.trim();
      if (!title || !prompt) return;
      let schedule;
      if (frequency.value === "daily") {
        schedule = { kind: "daily", time: $("#routineTime", els.drawerBody).value || "08:00" };
      } else if (frequency.value === "interval") {
        schedule = { kind: "interval", minutes: Number($("#routineMinutes", els.drawerBody).value) };
      } else {
        const at = new Date($("#routineAt", els.drawerBody).value).getTime();
        if (!Number.isFinite(at)) {
          toast("时间无效", "请选择执行时间", "error");
          return;
        }
        schedule = { kind: "once", at };
      }
      try {
        const data = await api("/api/routines", {
          method: "POST",
          body: JSON.stringify({ conversationId: state.activeId, title, prompt, schedule }),
        });
        state.routines.items.push(data.routine);
        renderRoutineDrawer();
        renderCounts();
        toast("日常已创建", data.routine.nextRunAt ? formatRelative(data.routine.nextRunAt) : title);
      } catch (error) {
        toast("创建失败", error.message, "error");
      }
    });
    $$("[data-cancel-routine]", els.drawerBody).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-cancel-routine");
        try {
          await api(`/api/routines/${encodeURIComponent(id)}/cancel`, { method: "POST" });
          const item = state.routines.items.find((entry) => entry.id === id);
          if (item) item.status = "cancelled";
          renderRoutineDrawer();
          renderCounts();
        } catch (error) {
          toast("取消失败", error.message, "error");
        }
      });
    });
  }

  async function renderNotificationsDrawer() {
    const items = state.notifications.items || [];
    els.drawerBody.innerHTML = `
      <div class="field-row"><button class="btn" id="enableNotifications">开启桌面通知</button><button class="btn" id="markRead">全部标为已读</button></div>
      <div class="section-title">最近通知</div>
      <div id="notificationList">${
        items.length === 0
          ? '<div class="empty-note">暂无</div>'
          : items
              .map(
                (item) => `<div class="notification-row ${item.read ? "" : "unread"}"><div class="notification-text">${escapeHtml(item.text)}</div><div class="notification-meta"><span>${escapeHtml(
                  formatRelative(item.dueAt),
                )}</span><span>${item.read ? "已读" : "未读"}</span></div></div>`,
              )
              .join("")
      }</div>`;
    $("#enableNotifications", els.drawerBody)?.addEventListener("click", async () => {
      if (typeof Notification === "undefined") {
        toast("不支持通知", "这个浏览器没有桌面通知 API", "error");
        return;
      }
      const permission = await Notification.requestPermission();
      toast(permission === "granted" ? "桌面通知已开启" : "未开启", permission);
    });
    $("#markRead", els.drawerBody)?.addEventListener("click", async () => {
      try {
        await api("/api/notifications/read", { method: "POST" });
        state.notifications.items.forEach((item) => {
          item.read = true;
        });
        renderNotificationsDrawer();
        renderCounts();
      } catch (error) {
        toast("操作失败", error.message, "error");
      }
    });
    if (items.some((item) => !item.read)) {
      try {
        await api("/api/notifications/read", { method: "POST" });
        items.forEach((item) => {
          item.read = true;
        });
        renderCounts();
      } catch {
        // ignore
      }
    }
  }

  async function refreshMcpStatus() {
    const data = await api("/api/mcp");
    state.mcp = data.servers || [];
    renderSettingsDrawer();
  }

  function renderSettingsDrawer() {
    const usage = state.usage || {};
    const models = usage.models || {};
    const totals = Object.values(models).reduce(
      (sum, entry) => {
        sum.input += entry.input || 0;
        sum.output += entry.output || 0;
        sum.cost += entry.cost?.total || 0;
        return sum;
      },
      { input: 0, output: 0, cost: 0 },
    );
    const mcp = state.mcp || [];
    const user = auth.user;
    const isAdmin = user?.role === "admin";
    const tabs = [
      { id: "general", label: "通用" },
      { id: "usage", label: "用量" },
      { id: "api", label: "API 接入" },
      { id: "mcp", label: "MCP" },
      { id: "policy", label: "策略" },
    ];
    if (isAdmin) tabs.push({ id: "admin", label: "管理" });
    if (!tabs.some((t) => t.id === state.settingsTab)) {
      state.settingsTab = "general";
    }
    const tab = state.settingsTab;
    const tabBarHtml = `<div class="settings-tabs" role="tablist">
      ${tabs
        .map(
          (t) =>
            `<button type="button" class="settings-tab${t.id === tab ? " active" : ""}" role="tab" aria-selected="${
              t.id === tab ? "true" : "false"
            }" data-settings-tab="${t.id}">${t.label}</button>`,
        )
        .join("")}
    </div>`;

    let bodyHtml = "";
    if (tab === "general") {
      bodyHtml = `
        <div class="section-title">我的账号</div>
        <div class="nano-list">
          <div class="nano-row">
            <div class="nano-row-label">
              <strong>${escapeHtml(user ? (user.displayName || user.username) : "未登录")}</strong>
              <span>${escapeHtml(user ? `@${user.username}` : "点击下方登录")}</span>
            </div>
            <button class="btn small" id="logoutBtn">退出登录</button>
          </div>
        </div>
        <section class="appearance web-only" aria-label="外观">
          <div class="section-title">外观</div>
          <div class="theme-options" role="group" aria-label="主题">
            <button type="button" data-theme-choice="auto"><i aria-hidden="true"></i>跟随系统</button>
            <button type="button" data-theme-choice="light"><i aria-hidden="true"></i>浅色</button>
            <button type="button" data-theme-choice="dark"><i aria-hidden="true"></i>深色</button>
          </div>
          <div class="display-options apple-seg-list">
            <div class="apple-seg-row">
              <span class="apple-seg-label">光效</span>
              <div class="apple-seg" role="radiogroup" aria-label="光效">
                <button type="button" data-appearance-key="light" data-appearance-val="vivid">流光</button>
                <button type="button" data-appearance-key="light" data-appearance-val="soft">柔和</button>
                <button type="button" data-appearance-key="light" data-appearance-val="off">关闭</button>
              </div>
            </div>
            <div class="apple-seg-row">
              <span class="apple-seg-label">动效</span>
              <div class="apple-seg" role="radiogroup" aria-label="动效">
                <button type="button" data-appearance-key="motion" data-appearance-val="auto">跟随系统</button>
                <button type="button" data-appearance-key="motion" data-appearance-val="reduce">减少</button>
              </div>
            </div>
            <div class="apple-seg-row">
              <span class="apple-seg-label">字号</span>
              <div class="apple-seg" role="radiogroup" aria-label="字号">
                <button type="button" data-appearance-key="size" data-appearance-val="compact">紧凑</button>
                <button type="button" data-appearance-key="size" data-appearance-val="regular">标准</button>
                <button type="button" data-appearance-key="size" data-appearance-val="large">偏大</button>
              </div>
            </div>
          </div>
        </section>
        <div class="section-title">对话偏好</div>
        <div class="nano-list">
          <div class="nano-row">
            <label for="drawerModel" class="nano-row-label">
              <strong>当前模型</strong>
              <span>本次对话使用的 AI 模型</span>
            </label>
            <select id="drawerModel" class="nano-select"></select>
          </div>
          <div class="nano-row">
            <label for="drawerThinking" class="nano-row-label">
              <strong>思考深度</strong>
              <span>越高越仔细，回复稍慢</span>
            </label>
            <select id="drawerThinking" class="nano-select">
              <option value="off">关闭（最快）</option><option value="minimal">极简</option><option value="low">轻度（快速）</option>
              <option value="medium">标准</option><option value="high">深度思考</option><option value="xhigh">超深度</option><option value="max">最大</option>
            </select>
          </div>
        </div>`;
    } else if (tab === "usage") {
      const totalTokens = totals.input + totals.output;
      const inPct = totalTokens > 0 ? Math.round((totals.input / totalTokens) * 100) : 50;
      const outPct = totalTokens > 0 ? 100 - inPct : 50;
      const fmtTokens = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)}万` : n.toLocaleString());
      const dailyAvg = Math.round(totalTokens / 30);
      const modelEntries = Object.entries(models);
      const cols = 16;
      const rows = 5;
      const cellCount = cols * rows;
      const activeLevel = totalTokens > 50000 ? 4 : totalTokens > 15000 ? 3 : totalTokens > 3000 ? 2 : totalTokens > 0 ? 1 : 0;
      const heatCells = Array.from({ length: cellCount }, (_, idx) => {
        const lvl = idx === cellCount - 1 ? activeLevel : idx >= cellCount - 5 && activeLevel > 0 ? Math.max(1, activeLevel - 2) : 0;
        return `<span class="heat-cell lvl-${lvl}" aria-hidden="true"></span>`;
      }).join("");
      bodyHtml = `
        <div class="nova-token-card">
          <div class="nova-token-head">
            <span class="nova-token-title">Token 活动</span>
            <span class="nova-token-sub">近 30 天</span>
          </div>
          <div class="nova-token-hero">${fmtTokens(totalTokens)}</div>
          <div class="nova-heat-grid" style="--heat-cols:${cols}">${heatCells}</div>
          <div class="nova-heat-foot">
            <span class="heat-legend">少 <i class="heat-cell lvl-0"></i><i class="heat-cell lvl-1"></i><i class="heat-cell lvl-2"></i><i class="heat-cell lvl-3"></i><i class="heat-cell lvl-4"></i> 多</span>
          </div>
          <div class="nova-token-divider"></div>
          <div class="nova-token-kpis">
            <span>日均 <b>${fmtTokens(dailyAvg)}</b></span>
            <span>输入 <b>${fmtTokens(totals.input)}</b></span>
            <span>费用 <b>$${totals.cost.toFixed(4)}</b></span>
          </div>
          <div class="usage-bar usage-bar-thin nova-token-bar" aria-label="输入与输出占比">
            <div class="usage-bar-in" style="width:${inPct}%"></div>
            <div class="usage-bar-out" style="width:${outPct}%"></div>
          </div>
          <div class="nano-usage-legend">
            <span><i class="dot dot-in"></i>输入 ${inPct}%</span>
            <span><i class="dot dot-out"></i>输出 ${outPct}%</span>
          </div>
        </div>
        <div class="section-title">按模型明细</div>
        <div class="nano-list">
          ${
            modelEntries.length === 0
              ? '<div class="empty-note">暂无用量记录</div>'
              : modelEntries
                  .map(([name, entry]) => {
                    const mIn = entry.input || 0;
                    const mOut = entry.output || 0;
                    const mCost = entry.cost?.total || 0;
                    return `<div class="nano-row nano-row-compact">
                      <div class="nano-row-label">
                        <strong>${escapeHtml(name)}</strong>
                        <span>输入 ${mIn.toLocaleString()} · 输出 ${mOut.toLocaleString()}</span>
                      </div>
                      <span class="nano-usage-badge">$${mCost.toFixed(4)}</span>
                    </div>`;
                  })
                  .join("")
          }
        </div>`;
    } else if (tab === "api") {
      bodyHtml = `<div id="modelPanel"></div>`;
    } else if (tab === "mcp") {
      bodyHtml = `
        <div class="settings-tip">给 nova 安装外部工具插件（如 GitHub、Notion、文档搜索等），填好地址点「添加并连接」即可。</div>
        <div class="section-title">添加工具插件</div>
        <form class="mcp-form" id="mcpAddForm">
          <div class="field">
            <label for="mcpName">插件名称</label>
            <input id="mcpName" placeholder="" required />
          </div>
          <div class="field">
            <label for="mcpTransport">连接方式</label>
            <select id="mcpTransport">
              <option value="http">远程链接（推荐，填网址即可）</option>
              <option value="stdio">本机命令（适合高级用户）</option>
            </select>
          </div>
          <div class="field" id="mcpUrlField">
            <label for="mcpUrl">服务地址（URL）</label>
            <input id="mcpUrl" placeholder="https://example.com/mcp" />
          </div>
          <div class="field" id="mcpCmdField" hidden>
            <label for="mcpCmd">启动命令</label>
            <input id="mcpCmd" placeholder="npx" />
          </div>
          <div class="field" id="mcpArgsField" hidden>
            <label for="mcpArgs">命令参数（空格分隔）</label>
            <input id="mcpArgs" placeholder="-y @modelcontextprotocol/server-filesystem ." />
          </div>
          <div class="field">
            <label for="mcpDesc">备注（可选）</label>
            <input id="mcpDesc" placeholder="" />
          </div>
          <div class="field-row">
            <button class="btn primary" type="submit" id="mcpAddSubmit">添加并连接</button>
          </div>
          <div class="note" id="mcpAddStatus"></div>
        </form>
        <div class="section-title">已添加的插件</div>
        <div class="mcp-list">
          ${
            mcp.length === 0
              ? '<div class="empty-note">还没有添加任何插件，在上方填好信息即可一键接入。</div>'
              : mcp
                  .map((server) => {
                    const statusText = server.connected
                      ? "已连接"
                      : server.needsSignIn
                        ? "需要登录授权"
                        : server.enabled
                          ? "未连接"
                          : "已停用";
                    const statusClass = server.connected ? "ok" : server.needsSignIn ? "warn" : "";
                    return `<div class="mcp-card">
                      <div class="mcp-card-head">
                        <div class="mcp-card-title">
                          <strong>${escapeHtml(server.name)}</strong>
                          <span class="mcp-status ${statusClass}">${statusText}</span>
                        </div>
                        <div class="mcp-card-actions">
                          <button type="button" class="btn small" data-mcp-connect="${escapeHtml(server.name)}">${
                            server.connected ? "重连" : "连接"
                          }</button>
                          <button type="button" class="btn small danger" data-mcp-delete="${escapeHtml(server.name)}">删除</button>
                        </div>
                      </div>
                      ${
                        server.error && !server.needsSignIn
                          ? `<div class="mcp-card-err">${escapeHtml(server.error)}</div>`
                          : ""
                      }
                      ${
                        server.needsSignIn
                          ? `<div class="mcp-signin" data-mcp="${escapeHtml(server.name)}">
                              <button type="button" class="btn small" data-mcp-signin="${escapeHtml(server.name)}">去登录 ${escapeHtml(server.name)}</button>
                              <div class="field">
                                <label>登录完成后，把浏览器地址栏的完整链接粘贴到这里</label>
                                <input data-mcp-callback="${escapeHtml(server.name)}" placeholder="http://127.0.0.1:.../callback?code=..." />
                              </div>
                              <button type="button" class="btn small" data-mcp-complete="${escapeHtml(server.name)}">完成登录</button>
                              <div class="note" data-mcp-result="${escapeHtml(server.name)}"></div>
                            </div>`
                          : ""
                      }
                    </div>`;
                  })
                  .join("")
          }
        </div>`;
    } else if (tab === "policy") {
      bodyHtml = `
        <div class="settings-tip">控制 nova 执行文件修改、联网或工具调用前是否需要你点头确认。</div>
        <div id="policyPanel"></div>
        <div id="personaPanel"></div>`;
    } else if (tab === "admin" && isAdmin) {
      bodyHtml = `
        <div class="field-row">
          <button class="btn" id="adminRefresh">刷新成员与记录</button>
        </div>
        <div id="adminPanel"></div>
        <div id="memorySettingsPanel"></div>
        <div id="runtimePanel"></div>
        <div id="auditPanel"></div>`;
    }

    els.drawerBody.innerHTML = `${tabBarHtml}<div class="settings-tab-panel">${bodyHtml}</div>`;

    for (const btn of els.drawerBody.querySelectorAll("[data-settings-tab]")) {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-settings-tab");
        if (next && next !== state.settingsTab) {
          state.settingsTab = next;
          renderSettingsDrawer();
          if (next === "usage") {
            api("/api/usage")
              .then((fresh) => {
                if (!fresh) return;
                state.usage = fresh;
                if (state.drawer === "settings" && state.settingsTab === "usage") renderSettingsDrawer();
              })
              .catch(() => {});
          }
        }
      });
    }

    if (tab === "general") {
      for (const option of $$("[data-theme-choice]", els.drawerBody)) {
        option.setAttribute("aria-pressed", String(option.dataset.themeChoice === appearance.theme));
        option.addEventListener("click", () => setAppearance("theme", option.dataset.themeChoice, option));
      }
      for (const btn of $$("[data-appearance-key]", els.drawerBody)) {
        const key = btn.dataset.appearanceKey;
        const val = btn.dataset.appearanceVal;
        const active = appearance[key] === val;
        btn.setAttribute("aria-pressed", String(active));
        btn.classList.toggle("is-active", active);
        btn.addEventListener("click", () => {
          setAppearance(key, val, btn);
          for (const sibling of $$(`[data-appearance-key="${key}"]`, els.drawerBody)) {
            const isNow = sibling.dataset.appearanceVal === val;
            sibling.setAttribute("aria-pressed", String(isNow));
            sibling.classList.toggle("is-active", isNow);
          }
        });
      }
      const modelSelect = $("#drawerModel", els.drawerBody);
      for (const model of state.models) {
        const option = document.createElement("option");
        option.value = `${model.provider}|${model.id}`;
        option.textContent = model.name;
        modelSelect.append(option);
      }
      const conversation = activeConversation();
      if (conversation) {
        modelSelect.value = `${conversation.agent.provider}|${conversation.agent.modelId}`;
        const thinkingSelect = $("#drawerThinking", els.drawerBody);
        if (thinkingSelect) {
          thinkingSelect.innerHTML = thinkingOptionsHtml(conversation);
          thinkingSelect.value = conversation.agent.thinkingLevel;
        }
      }
      modelSelect.addEventListener("change", () => {
        const [provider, ...rest] = modelSelect.value.split("|");
        void changeAgent({ provider, modelId: rest.join("|") });
      });
      $("#drawerThinking", els.drawerBody).addEventListener("change", (event) => {
        void changeAgent({ thinkingLevel: event.target.value });
      });
      $("#logoutBtn", els.drawerBody)?.addEventListener("click", () => void signOut());
    } else if (tab === "api") {
      void loadModelPanel();
    } else if (tab === "mcp") {
      const transportSel = $("#mcpTransport", els.drawerBody);
      const urlField = $("#mcpUrlField", els.drawerBody);
      const cmdField = $("#mcpCmdField", els.drawerBody);
      const argsField = $("#mcpArgsField", els.drawerBody);
      const syncTransport = () => {
        const isStdio = transportSel?.value === "stdio";
        if (urlField) urlField.hidden = isStdio;
        if (cmdField) cmdField.hidden = !isStdio;
        if (argsField) argsField.hidden = !isStdio;
      };
      transportSel?.addEventListener("change", syncTransport);
      syncTransport();

      $("#mcpAddForm", els.drawerBody)?.addEventListener("submit", async (event) => {
        event.preventDefault();
        const name = ($("#mcpName", els.drawerBody)?.value || "").trim();
        const transport = transportSel?.value === "stdio" ? "stdio" : "http";
        const url = ($("#mcpUrl", els.drawerBody)?.value || "").trim();
        const command = ($("#mcpCmd", els.drawerBody)?.value || "").trim();
        const args = ($("#mcpArgs", els.drawerBody)?.value || "").trim();
        const description = ($("#mcpDesc", els.drawerBody)?.value || "").trim();
        const statusEl = $("#mcpAddStatus", els.drawerBody);
        const submitBtn = $("#mcpAddSubmit", els.drawerBody);
        if (!name) {
          if (statusEl) statusEl.textContent = "请先填写插件名称";
          return;
        }
        if (transport === "http" && !url) {
          if (statusEl) statusEl.textContent = "请先填写服务地址（URL）";
          return;
        }
        if (transport === "stdio" && !command) {
          if (statusEl) statusEl.textContent = "请先填写启动命令";
          return;
        }
        if (submitBtn) submitBtn.disabled = true;
        if (statusEl) statusEl.textContent = "正在保存并连接…";
        try {
          const payload = await api("/api/mcp/servers", {
            method: "PUT",
            body: JSON.stringify({
              name,
              transport,
              description,
              ...(transport === "stdio" ? { command, args } : { url }),
            }),
          });
          state.mcp = payload.servers || [];
          if (payload.error) {
            toast("已保存，但连接失败", payload.error, "error");
          } else {
            toast("插件已添加", `${name} 连接成功`);
          }
          renderSettingsDrawer();
        } catch (error) {
          if (statusEl) statusEl.textContent = error instanceof Error ? error.message : String(error);
        } finally {
          if (submitBtn) submitBtn.disabled = false;
        }
      });

      for (const button of els.drawerBody.querySelectorAll("[data-mcp-connect]")) {
        button.addEventListener("click", async () => {
          const name = button.getAttribute("data-mcp-connect");
          button.disabled = true;
          try {
            const payload = await api(`/api/mcp/${encodeURIComponent(name)}/connect`, { method: "POST" });
            state.mcp = payload.servers || [];
            toast("已连接", name);
            renderSettingsDrawer();
          } catch (error) {
            toast("连接失败", error instanceof Error ? error.message : String(error), "error");
            button.disabled = false;
          }
        });
      }

      for (const button of els.drawerBody.querySelectorAll("[data-mcp-delete]")) {
        button.addEventListener("click", async () => {
          const name = button.getAttribute("data-mcp-delete");
          button.disabled = true;
          try {
            const payload = await api(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: "DELETE" });
            state.mcp = payload.servers || [];
            toast("已删除插件", name);
            renderSettingsDrawer();
          } catch (error) {
            toast("删除失败", error instanceof Error ? error.message : String(error), "error");
            button.disabled = false;
          }
        });
      }

      for (const button of els.drawerBody.querySelectorAll("[data-mcp-signin]")) {
        button.addEventListener("click", async () => {
          const name = button.getAttribute("data-mcp-signin");
          const result = els.drawerBody.querySelector(`[data-mcp-result="${CSS.escape(name)}"]`);
          button.disabled = true;
          if (result) result.textContent = "正在准备登录…";
          try {
            const payload = await api(`/api/mcp/${encodeURIComponent(name)}/sign-in`, { method: "POST" });
            if (payload.authorized) {
              if (result) result.textContent = "已登录并重新连接";
              await refreshMcpStatus();
            } else if (result) {
              result.innerHTML = `在浏览器打开：<a href="${escapeHtml(payload.authorizationUrl)}" target="_blank" rel="noopener">授权页面</a>`;
              window.open(payload.authorizationUrl, "_blank", "noopener");
            }
          } catch (error) {
            if (result) result.textContent = error instanceof Error ? error.message : String(error);
          } finally {
            button.disabled = false;
          }
        });
      }

      for (const button of els.drawerBody.querySelectorAll("[data-mcp-complete]")) {
        button.addEventListener("click", async () => {
          const name = button.getAttribute("data-mcp-complete");
          const input = els.drawerBody.querySelector(`[data-mcp-callback="${CSS.escape(name)}"]`);
          const result = els.drawerBody.querySelector(`[data-mcp-result="${CSS.escape(name)}"]`);
          const redirectUrl = (input?.value || "").trim();
          if (!redirectUrl) {
            if (result) result.textContent = "请先粘贴回调地址";
            return;
          }
          button.disabled = true;
          if (result) result.textContent = "正在完成登录…";
          try {
            await api(`/api/mcp/${encodeURIComponent(name)}/sign-in/complete`, {
              method: "POST",
              body: JSON.stringify({ redirectUrl }),
            });
            if (result) result.textContent = "登录完成";
            await refreshMcpStatus();
          } catch (error) {
            if (result) result.textContent = error instanceof Error ? error.message : String(error);
          } finally {
            button.disabled = false;
          }
        });
      }
    } else if (tab === "policy") {
      void loadPolicyPanel();
      void loadPersonaPanel();
    } else if (tab === "admin" && isAdmin) {
      $("#adminRefresh", els.drawerBody)?.addEventListener("click", () => {
        void loadAdminPanel();
        void loadAuditPanel();
      });
      void loadAdminPanel();
      void loadAuditPanel();
      void loadMemorySettingsPanel();
      void loadRuntimePanel();
    }
  }

  function policyRuleLabel(rule) {
    const match = rule.match || {};
    const parts = [];
    if (match.tool) parts.push(`工具 ${match.tool}`);
    if (match.pathPrefix) parts.push(`路径 ${match.pathPrefix}`);
    if (match.urlPrefix) parts.push(`URL ${match.urlPrefix}`);
    if (match.channel) parts.push(`渠道 ${match.channel}`);
    if (match.commandPattern) parts.push(`命令 /${match.commandPattern}/`);
    return parts.join(" · ") || "全部工具";
  }

  const POLICY_ACTIONS = { allow: "允许", ask: "询问", deny: "拒绝" };

  async function loadPolicyPanel() {
    const panel = $("#policyPanel", els.drawerBody);
    if (!panel) return;
    let policy;
    try {
      const data = await api("/api/policy");
      policy = data.policy;
    } catch (error) {
      panel.innerHTML = `<div class="notice warn">读取策略失败：${escapeHtml(error.message)}</div>`;
      return;
    }
    if (!policy) {
      panel.innerHTML = "";
      return;
    }
    state.policy = policy;
    const rules = policy.rules || [];
    panel.innerHTML = `
      <div class="section-title">工具策略</div>
      <div class="note">按顺序匹配，第一条命中的规则生效。拒绝会在工具执行前拦截，包括 MCP 和技能工具。</div>
      <div class="field">
        <label for="policyDefault">未命中任何规则时</label>
        <select id="policyDefault">
          ${Object.entries(POLICY_ACTIONS)
            .map(
              ([value, label]) =>
                `<option value="${value}"${policy.defaultAction === value ? " selected" : ""}>${label}（${value}）</option>`,
            )
            .join("")}
        </select>
      </div>
      <div class="policy-rules">
        ${
          rules.length === 0
            ? '<div class="empty-note">没有规则</div>'
            : rules
                .map(
                  (rule) => `<div class="policy-row">
                    <div class="policy-row-main">
                      <span class="policy-action ${escapeHtml(rule.action)}">${escapeHtml(POLICY_ACTIONS[rule.action] || rule.action)}</span>
                      <span class="policy-match">${escapeHtml(policyRuleLabel(rule))}</span>
                    </div>
                    <div class="policy-row-meta">${escapeHtml(rule.id)}${rule.reason ? ` · ${escapeHtml(rule.reason)}` : ""}</div>
                  </div>`,
                )
                .join("")
        }
      </div>
      <div class="field">
        <label for="policyJson">规则 JSON（保存前会校验）</label>
        <textarea id="policyJson" rows="8" spellcheck="false">${escapeHtml(JSON.stringify(rules, null, 2))}</textarea>
      </div>
      <div class="field-row">
        <button class="btn" id="policySave">保存策略</button>
      </div>`;

    $("#policySave", panel)?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      let parsed;
      try {
        parsed = JSON.parse($("#policyJson", panel).value || "[]");
      } catch (error) {
        toast("JSON 有误", error.message, "error");
        return;
      }
      if (!Array.isArray(parsed)) {
        toast("格式不对", "规则必须是数组", "error");
        return;
      }
      button.disabled = true;
      try {
        const saved = await api("/api/policy", {
          method: "PUT",
          body: JSON.stringify({
            policy: { version: 1, defaultAction: $("#policyDefault", panel).value, rules: parsed },
          }),
        });
        state.policy = saved.policy;
        toast("策略已保存", `${saved.policy.rules.length} 条规则，下一条消息生效`);
        await loadPolicyPanel();
      } catch (error) {
        toast("保存失败", error.message, "error");
      } finally {
        button.disabled = false;
      }
    });
  }

  async function loadPersonaPanel() {
    const panel = $("#personaPanel", els.drawerBody);
    if (!panel) return;
    let data;
    try {
      data = await api("/api/persona");
    } catch (error) {
      panel.innerHTML = `<div class="notice warn">读取人设失败：${escapeHtml(error.message)}</div>`;
      return;
    }
    const persona = data.persona || {};
    const defaults = data.defaults || {};
    panel.innerHTML = `
      <div class="section-title">我的人设</div>
      <div class="field">
        <label for="personaName">它怎么称呼你</label>
        <input id="personaName" maxlength="48" placeholder="${escapeHtml(defaults.displayName || "there")}"
          value="${escapeHtml(persona.displayName || "")}" />
      </div>
      <div class="field">
        <label for="personaInstructions">长期要求</label>
        <textarea id="personaInstructions" rows="5" maxlength="4000"
          placeholder="例如：回答简洁；先给结论；代码用 TypeScript。">${escapeHtml(persona.instructions || "")}</textarea>
      </div>
      <div class="field-row">
        <button class="btn" id="personaSave">保存人设</button>
      </div>
      <div class="empty-note">只影响你自己的账号，下一条消息就会生效。</div>`;

    $("#personaSave", panel)?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const saved = await api("/api/persona", {
          method: "PUT",
          body: JSON.stringify({
            displayName: $("#personaName", panel).value.trim(),
            instructions: $("#personaInstructions", panel).value.trim(),
          }),
        });
        toast("人设已保存", saved.persona?.displayName ? `它现在叫你 ${saved.persona.displayName}` : "已恢复默认称呼");
      } catch (error) {
        toast("保存失败", error.message, "error");
      } finally {
        button.disabled = false;
      }
    });
  }

  /**
   * Memory retrieval mode. The vector index belongs to one shard, so a save
   * closes idle shards and the next request builds a fresh provider; a busy
   * shard keeps its old mode until it is next opened.
   */
  async function loadMemorySettingsPanel() {
    const panel = $("#memorySettingsPanel", els.drawerBody);
    if (!panel) return;
    panel.innerHTML = '<div class="empty-note">正在读取记忆配置…</div>';
    let data;
    try {
      data = await api("/api/admin/memory");
    } catch (error) {
      panel.innerHTML = `<div class="notice warn">读取失败：${escapeHtml(error.message)}</div>`;
      return;
    }
    const memory = data.memory || {};
    panel.innerHTML = `
      <div class="section-title">记忆检索</div>
      <div class="note">保存后应用到当前空闲会话；正在进行的会话保持旧配置。远端嵌入和重排失败时会回退到本地排序。</div>
      <div class="field"><label for="memoryVectors">向量模式</label>
        <select id="memoryVectors">
          <option value="off"${memory.vectors === "off" ? " selected" : ""}>off（纯关键词）</option>
          <option value="lexical"${memory.vectors === "lexical" ? " selected" : ""}>lexical（本地哈希向量）</option>
          <option value="remote"${memory.vectors === "remote" ? " selected" : ""}>remote（远端 API 向量）</option>
        </select></div>
      <div class="field"><label for="memoryRanking">融合方式</label>
        <select id="memoryRanking">
          <option value="tiered"${memory.ranking === "tiered" ? " selected" : ""}>tiered（关键词优先）</option>
          <option value="rrf"${memory.ranking === "rrf" ? " selected" : ""}>rrf（倒数排名融合）</option>
        </select></div>
      <div class="field"><label for="memoryRerank">候选重排</label>
        <select id="memoryRerank">
          <option value="off"${memory.rerank === "off" ? " selected" : ""}>off</option>
          <option value="remote"${memory.rerank === "remote" ? " selected" : ""}>remote（远端 rerank）</option>
        </select></div>
      <details class="memory-settings-details"${memory.vectors === "remote" ? " open" : ""}>
        <summary>远端嵌入配置</summary>
        <div class="field"><label for="memoryEmbeddingBaseUrl">Base URL</label>
          <input id="memoryEmbeddingBaseUrl" placeholder="https://api.example.com/v1" value="${escapeHtml(memory.embeddingBaseUrl || "")}" /></div>
        <div class="field"><label for="memoryEmbeddingModel">模型</label>
          <input id="memoryEmbeddingModel" placeholder="text-embedding-3-small" value="${escapeHtml(memory.embeddingModel || "")}" /></div>
        <div class="field"><label for="memoryEmbeddingDim">维度</label>
          <input id="memoryEmbeddingDim" type="number" min="64" max="4096" value="${escapeHtml(String(memory.embeddingDim || 1536))}" /></div>
        <div class="field"><label for="memoryEmbeddingApiKey">API Key${memory.hasEmbeddingApiKey ? "（已保存，留空则不修改）" : ""}</label>
          <input id="memoryEmbeddingApiKey" type="password" autocomplete="off" placeholder="${memory.hasEmbeddingApiKey ? "••••••••" : "sk-..."}" /></div>
      </details>
      <details class="memory-settings-details"${memory.rerank === "remote" ? " open" : ""}>
        <summary>远端重排配置</summary>
        <div class="field"><label for="memoryRerankBaseUrl">Base URL</label>
          <input id="memoryRerankBaseUrl" placeholder="https://api.example.com/v1" value="${escapeHtml(memory.rerankBaseUrl || "")}" /></div>
        <div class="field"><label for="memoryRerankModel">模型</label>
          <input id="memoryRerankModel" placeholder="bge-reranker-v2-m3" value="${escapeHtml(memory.rerankModel || "")}" /></div>
        <div class="field"><label for="memoryRerankCandidates">候选数</label>
          <input id="memoryRerankCandidates" type="number" min="10" max="50" value="${escapeHtml(String(memory.rerankCandidates || 30))}" /></div>
        <div class="field"><label for="memoryRerankApiKey">API Key${memory.hasRerankApiKey ? "（已保存，留空则不修改）" : ""}</label>
          <input id="memoryRerankApiKey" type="password" autocomplete="off" placeholder="${memory.hasRerankApiKey ? "••••••••" : "sk-..."}" /></div>
      </details>
      <div class="field-row"><button class="btn" id="memorySettingsSave">保存记忆检索</button></div>`;
    $("#memorySettingsSave", panel)?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await api("/api/admin/memory", {
          method: "PUT",
          body: JSON.stringify({
            vectors: $("#memoryVectors", panel).value,
            ranking: $("#memoryRanking", panel).value,
            rerank: $("#memoryRerank", panel).value,
            embeddingBaseUrl: $("#memoryEmbeddingBaseUrl", panel).value.trim() || undefined,
            embeddingModel: $("#memoryEmbeddingModel", panel).value.trim() || undefined,
            embeddingDim: Number($("#memoryEmbeddingDim", panel).value) || undefined,
            embeddingApiKey: $("#memoryEmbeddingApiKey", panel).value || undefined,
            rerankBaseUrl: $("#memoryRerankBaseUrl", panel).value.trim() || undefined,
            rerankModel: $("#memoryRerankModel", panel).value.trim() || undefined,
            rerankCandidates: Number($("#memoryRerankCandidates", panel).value) || undefined,
            rerankApiKey: $("#memoryRerankApiKey", panel).value || undefined,
          }),
        });
        toast("记忆配置已保存", "空闲会话已应用新配置");
        await loadMemorySettingsPanel();
        await bootstrap();
      } catch (error) {
        toast("保存失败", error.message, "error");
      } finally {
        button.disabled = false;
      }
    });
  }

  /**
   * Operator runtime paths. The setting lives outside the data directory, so
   * pointing nova at another folder does not leave the choice behind; it takes
   * effect on the next boot because the shard registry is already open.
   */
  async function loadRuntimePanel() {
    const panel = $("#runtimePanel", els.drawerBody);
    if (!panel) return;
    panel.innerHTML = '<div class="empty-note">正在读取运行环境…</div>';
    let data;
    try {
      data = await api("/api/admin/runtime");
    } catch (error) {
      panel.innerHTML = `<div class="notice warn">读取失败：${escapeHtml(error.message)}</div>`;
      return;
    }
    panel.innerHTML = `
      <div class="section-title">运行环境</div>
      <div class="kv"><span>数据目录</span><span title="${escapeHtml(data.dataDir || "")}">${escapeHtml(data.dataDir || "")}</span></div>
      <div class="kv"><span>工作区</span><span title="${escapeHtml(data.workspaceDir || "")}">${escapeHtml(data.workspaceDir || "")}</span></div>
      <div class="field"><label for="runtimeDataDir">新的数据目录（绝对路径）</label>
        <input id="runtimeDataDir" placeholder="${escapeHtml(data.dataDir || "")}" value="${escapeHtml(data.settings?.dataDir || "")}" /></div>
      <div class="field"><label for="runtimeWorkspaceDir">新的工作区（绝对路径）</label>
        <input id="runtimeWorkspaceDir" placeholder="${escapeHtml(data.workspaceDir || "")}" value="${escapeHtml(data.settings?.workspaceDir || "")}" /></div>
      <div class="notice warn small">改数据目录等于换一个账号库：旧目录里的账号不会跟过去。确认新目录是空的，或已经放好了要沿用的 <code>auth.sqlite</code> 与 <code>users/</code>。保存后需要重启后端。</div>
      <div class="field-row">
        <button class="btn" id="runtimeSave">保存路径</button>
        <button class="btn danger" id="runtimeRestart">重启后端</button>
      </div>
      <div class="notice small" title="${escapeHtml(data.settingsPath || "")}">设置文件：${escapeHtml(data.settingsPath || "")}</div>`;
    $("#runtimeSave", panel)?.addEventListener("click", async () => {
      const body = {
        dataDir: $("#runtimeDataDir", panel).value.trim() || undefined,
        workspaceDir: $("#runtimeWorkspaceDir", panel).value.trim() || undefined,
      };
      try {
        await api("/api/admin/runtime", { method: "PUT", body: JSON.stringify(body) });
        toast("已保存路径", "重启后端后生效");
        await loadRuntimePanel();
      } catch (error) {
        toast("保存失败", error.message, "error");
      }
    });
    $("#runtimeRestart", panel)?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await api("/api/admin/restart", { method: "POST", body: JSON.stringify({}) });
        toast("后端正在重启", "桌面端会自动重新拉起");
      } catch (error) {
        toast("重启失败", error.message, "error");
        button.disabled = false;
      }
    });
  }

  async function loadModelPanel() {
    const panel = $("#modelPanel", els.drawerBody);
    if (!panel) return;
    panel.innerHTML = '<div class="empty-note">正在读取模型配置…</div>';
    let data;
    try {
      data = await api("/api/admin/model");
    } catch (error) {
      panel.innerHTML = `<div class="notice warn">读取失败：${escapeHtml(error.message)}</div>`;
      return;
    }
    // Presets fill provider, base URL and a starting model so the common cases
    // need one key and nothing else. Anything else stays reachable by typing.
    const presets = [
      { id: "openai", label: "OpenAI", model: "gpt-5.1", baseUrl: "https://api.openai.com/v1", wire: "openai" },
      {
        id: "openai-compatible",
        label: "OpenAI 兼容（自定义 URL）",
        provider: "openai",
        model: "",
        baseUrl: "",
        wire: "openai",
      },
      { id: "anthropic", label: "Anthropic", model: "claude-sonnet-4-5", baseUrl: "", wire: "anthropic" },
      { id: "deepseek", label: "DeepSeek", model: "deepseek-chat", baseUrl: "https://api.deepseek.com" },
      { id: "openrouter", label: "OpenRouter", model: "deepseek/deepseek-chat", baseUrl: "https://openrouter.ai/api/v1" },
      { id: "google", label: "Google", model: "gemini-2.5-pro", baseUrl: "", wire: "google" },
      { id: "moonshot", label: "Moonshot", model: "moonshot-v1-8k", baseUrl: "https://api.moonshot.cn/v1" },
      // Local runtimes speak the OpenAI-compatible wire from a loopback port
      // and need no key, so a fresh install works offline.
      { id: "ollama", label: "Ollama（本地）", model: "qwen3:8b", baseUrl: "http://127.0.0.1:11434/v1" },
      { id: "lmstudio", label: "LM Studio（本地）", model: "qwen2.5-7b-instruct", baseUrl: "http://127.0.0.1:1234/v1" },
      { id: "vllm", label: "vLLM（本地）", model: "qwen2.5-7b-instruct", baseUrl: "http://127.0.0.1:8000/v1" },
      { id: "magpie", label: "Magpie（本地网关）", provider: "magpie", model: "", baseUrl: "http://127.0.0.1:8317/v1", wire: "openai" },
    ];
    const model = data.model;
    const profiles = Array.isArray(data.profiles) ? data.profiles : [];
    const activeSig = model ? `${model.provider}|${model.model}|${model.baseUrl || ""}` : "";
    panel.innerHTML = `
      <div class="section-title">模型</div>
      ${
        data.ready
          ? `<div class="notice ok">可用：${escapeHtml(data.detail || "")}</div>`
          : `<div class="notice warn">尚未配置可用模型，所有对话都会失败。请填写下面三项。</div>`
      }
      ${
        profiles.length > 0
          ? `<div class="saved-models">
              <div class="saved-models-title">已保存的配置（点击切换）</div>
              ${profiles.map((p) => {
                const isCur = `${p.provider}|${p.model}|${p.baseUrl || ""}` === activeSig;
                return `<div class="saved-model-row${isCur ? " active" : ""}">
                  <button type="button" class="saved-model-pick" data-model-select="${escapeHtml(p.id)}">
                    <strong>${escapeHtml(p.model)}</strong>
                    <span>${escapeHtml(p.provider)}${p.baseUrl ? ` · ${escapeHtml(p.baseUrl)}` : ""}</span>
                  </button>
                  ${isCur ? '<span class="saved-model-tag">当前</span>' : ""}
                  <button type="button" class="saved-model-del" data-model-del="${escapeHtml(p.id)}" title="删除">×</button>
                </div>`;
              }).join("")}
            </div>`
          : ""
      }
      <div class="field"><label for="modelPreset">1. 选择服务商</label>
        <select id="modelPreset">
          <option value="">自定义</option>
          ${presets
            .map(
              (preset) =>
                `<option value="${escapeHtml(preset.id)}"${model?.provider === preset.id ? " selected" : ""}>${escapeHtml(preset.label)}</option>`,
            )
            .join("")}
        </select></div>
      <div class="field"><label for="modelId">2. 模型名称</label>
        <input id="modelId" placeholder="deepseek/deepseek-chat" value="${escapeHtml(model?.model || "")}" /></div>
      <div class="field"><label for="modelApiKey">3. API Key${
        model?.hasApiKey ? "（已保存，留空则不修改）" : ""
      }</label>
        <input id="modelApiKey" type="password" autocomplete="off" placeholder="${model?.hasApiKey ? "••••••••" : "sk-..."}" /></div>
      <details class="advanced-fold">
        <summary>高级选项（一般不用改）</summary>
        <div class="advanced-fold-body">
          <div class="field"><label for="modelProvider">Provider 标识</label>
            <input id="modelProvider" placeholder="openrouter" value="${escapeHtml(model?.provider || "")}" /></div>
          <div class="field"><label for="modelBaseUrl">自定义接口地址（Base URL）</label>
            <input id="modelBaseUrl" placeholder="https://openrouter.ai/api/v1" value="${escapeHtml(model?.baseUrl || "")}" /></div>
          <div class="field"><label for="modelWire">接口协议</label>
            <select id="modelWire">
              <option value=""${!model?.wire ? " selected" : ""}>自动识别</option>
              <option value="openai"${model?.wire === "openai" ? " selected" : ""}>OpenAI 兼容</option>
              <option value="anthropic"${model?.wire === "anthropic" ? " selected" : ""}>Anthropic</option>
              <option value="google"${model?.wire === "google" ? " selected" : ""}>Google Gemini</option>
            </select></div>
        </div>
      </details>
      <div class="field-row">
        <button class="btn primary" id="modelSave">保存并应用</button>
        <button class="btn" id="modelTest">测试连通性</button>
      </div>`;

    $$("[data-model-select]", panel).forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-model-select");
        try {
          await api("/api/admin/model/select", { method: "POST", body: JSON.stringify({ id }) });
          toast("已切换模型", "新对话将使用该配置");
          await loadModelPanel();
          await bootstrap();
        } catch (error) {
          toast("切换失败", error.message, "error");
        }
      });
    });
    $$("[data-model-del]", panel).forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-model-del");
        try {
          await api(`/api/admin/model/profiles/${encodeURIComponent(id)}`, { method: "DELETE" });
          await loadModelPanel();
        } catch (error) {
          toast("删除失败", error.message, "error");
        }
      });
    });
    $("#modelPreset", panel)?.addEventListener("change", (event) => {
      const preset = presets.find((entry) => entry.id === event.target.value);
      if (!preset) return;
      $("#modelProvider", panel).value = preset.provider || preset.id;
      $("#modelBaseUrl", panel).value = preset.baseUrl;
      $("#modelWire", panel).value = preset.wire || "";
      // Do not overwrite a model the operator already typed.
      const modelInput = $("#modelId", panel);
      if (!modelInput.value.trim() || presets.some((entry) => entry.model === modelInput.value.trim())) {
        modelInput.value = preset.model;
      }
    });

    $("#modelSave", panel)?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await api("/api/admin/model", {
          method: "PUT",
          body: JSON.stringify({
            provider: $("#modelProvider", panel).value.trim(),
            model: $("#modelId", panel).value.trim(),
            baseUrl: $("#modelBaseUrl", panel).value.trim() || undefined,
            apiKey: $("#modelApiKey", panel).value || undefined,
            wire: $("#modelWire", panel).value || undefined,
          }),
        });
        toast("模型已保存", "新对话会使用这个模型");
        await loadModelPanel();
        await bootstrap();
      } catch (error) {
        toast("保存失败", error.message, "error");
      } finally {
        button.disabled = false;
      }
    });
    $("#modelTest", panel)?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      const label = button.textContent;
      button.disabled = true;
      button.textContent = "测试中…";
      try {
        // Send the draft, not the stored values: the point is to catch a wrong
        // key before it is saved. An empty key keeps the stored one server-side.
        const result = await api("/api/admin/model/test", {
          method: "POST",
          body: JSON.stringify({
            provider: $("#modelProvider", panel).value.trim(),
            model: $("#modelId", panel).value.trim(),
            baseUrl: $("#modelBaseUrl", panel).value.trim() || undefined,
            apiKey: $("#modelApiKey", panel).value || undefined,
            wire: $("#modelWire", panel).value || undefined,
          }),
        });
        toast(
          result.ok ? "模型可用" : "模型不可用",
          `${result.tested || ""} ${result.detail || ""}${result.sample ? ` · ${result.sample}` : ""}`.trim(),
          result.ok ? "info" : "error",
        );
      } catch (error) {
        toast("模型不可用", error.message, "error");
      } finally {
        button.disabled = false;
        button.textContent = label;
      }
    });
  }

  async function signOut() {
    try {
      await authRequest("/api/auth/logout", { method: "POST" });
    } catch {
      // The cookie may already be gone; still return to the gate.
    }
    closeStream();
    state.globalStream?.close();
    state.globalStream = null;
    state.loadVersion++;
    state.activeId = null;
    state.drafts.clear();
    stopDictation();
    els.input.value = "";
    els.messageList.replaceChildren();
    els.chatList.replaceChildren();
    auth.csrf = "";
    auth.user = null;
    closeDrawer();
    setAuthMode("login");
    showGate("");
  }

  async function loadAdminPanel() {
    const panel = $("#adminPanel", els.drawerBody);
    if (!panel) return;
    panel.innerHTML = '<div class="empty-note">正在读取成员…</div>';
    let data;
    try {
      data = await api("/api/admin/users");
    } catch (error) {
      panel.innerHTML = `<div class="notice warn">读取失败：${escapeHtml(error.message)}</div>`;
      return;
    }
    const users = data.users || [];
    state.adminUsers = users;
    panel.innerHTML = `
      <div class="section-title">成员 ${users.length}</div>
      <label class="switch-row"><input type="checkbox" id="registrationOpen" ${
        data.registrationOpen ? "checked" : ""
      } /> 开放注册</label>
      ${users
        .map((entry) => {
          const name = escapeHtml(entry.displayName || entry.username);
          const role = entry.role === "admin" ? "管理员" : "成员";
          const lastSeen = entry.lastLoginAt
            ? `上次登录 ${new Date(entry.lastLoginAt).toLocaleString()}`
            : "尚未登录";
          const created = new Date(entry.createdAt).toLocaleDateString();
          const sessions = `${entry.sessions} 个会话`;
          return `<div class="admin-user">
            <span class="admin-identity">
              <strong>${name}</strong> <span class="tag">${role}</span>${
                entry.status === "disabled" ? ' <span class="tag">已禁用</span>' : ""
              }
              <span class="admin-meta">${escapeHtml(lastSeen)} · ${sessions} · 创建于 ${escapeHtml(created)}</span>
            </span>
            <span class="admin-actions">
              ${
                entry.id === auth.user?.id
                  ? ""
                  : `<button class="btn small" data-toggle-user="${escapeHtml(entry.id)}" data-disabled="${
                      entry.status === "disabled" ? "1" : "0"
                    }">${entry.status === "disabled" ? "启用" : "禁用"}</button>`
              }
              <button class="btn small" data-reset-user="${escapeHtml(entry.id)}">重置密码</button>
            </span>
          </div>`;
        })
        .join("")}`;

    $("#registrationOpen", panel)?.addEventListener("change", async (event) => {
      try {
        await api("/api/admin/settings", {
          method: "PATCH",
          body: JSON.stringify({ registrationOpen: event.target.checked }),
        });
        toast(event.target.checked ? "注册已开放" : "注册已关闭");
      } catch (error) {
        event.target.checked = !event.target.checked;
        toast("修改失败", error.message, "error");
      }
    });
    $$("[data-toggle-user]", panel).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-toggle-user");
        const disabled = button.getAttribute("data-disabled") === "1";
        button.disabled = true;
        try {
          await api(`/api/admin/users/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ disabled: !disabled }),
          });
          await loadAdminPanel();
        } catch (error) {
          toast("操作失败", error.message, "error");
          button.disabled = false;
        }
      });
    });
    $$("[data-reset-user]", panel).forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.getAttribute("data-reset-user");
        const password = window.prompt("输入新密码（至少 8 位）");
        if (password === null) return;
        if (password.length < 8) {
          toast("密码太短", "至少 8 位", "error");
          return;
        }
        button.disabled = true;
        try {
          await api(`/api/admin/users/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify({ password }),
          });
          toast("密码已重置", "该账号的会话已全部失效");
        } catch (error) {
          toast("重置失败", error.message, "error");
        } finally {
          button.disabled = false;
        }
      });
    });
  }

  /**
   * The audit table answers "who did that" for account and model changes. It is
   * admin-only on the server, so this panel is only rendered for admins.
   */
  async function loadAuditPanel() {
    const panel = $("#auditPanel", els.drawerBody);
    if (!panel) return;
    panel.innerHTML = '<div class="section-title">审计</div><div class="empty-note">正在读取…</div>';
    let data;
    try {
      data = await api("/api/admin/audit?limit=25");
    } catch (error) {
      panel.innerHTML = `<div class="section-title">审计</div><div class="notice warn">读取失败：${escapeHtml(error.message)}</div>`;
      return;
    }
    const entries = data.entries || [];
    if (entries.length === 0) {
      panel.innerHTML = '<div class="section-title">审计</div><div class="empty-note">暂无记录</div>';
      return;
    }
    const names = new Map((state.adminUsers || []).map((user) => [user.id, user.displayName || user.username]));
    panel.innerHTML = `
      <div class="section-title">审计 ${entries.length}</div>
      <div class="audit-list">
        ${entries
          .map((entry) => {
            const when = new Date(entry.at).toLocaleString();
            const actor = names.get(entry.actorUserId) || "系统";
            const target = entry.target ? ` → ${names.get(entry.target) || entry.target}` : "";
            const detail = entry.detail ? ` · ${escapeHtml(entry.detail)}` : "";
            return `<div class="audit-row">
              <span class="audit-action">${escapeHtml(auditLabel(entry.action))}${escapeHtml(target)}</span>
              <span class="audit-meta">${escapeHtml(actor)} · ${escapeHtml(when)}${detail}</span>
            </div>`;
          })
          .join("")}
      </div>`;
  }

  // ---- events ----

  function openNewChatPicker() {
    if ($("#botPickerModal") || !authEls.gate.hidden) return;
    const modal = document.createElement("dialog");
    modal.id = "botPickerModal";
    modal.className = "assistant-picker";
    modal.setAttribute("aria-label", "选择助手或群聊");
    modal.innerHTML = '<div class="picker-header"><h3>和谁对话？</h3><button type="button" class="icon-btn" aria-label="关闭">' +
      iconSvg("close") + '</button></div><div class="assistant-options"></div><div class="picker-footer"><button type="button" class="btn" data-add="bot">新建助手</button><button type="button" class="btn" data-add="group">新建群聊</button><button type="button" class="btn" data-add="manage">管理</button></div>';
    const choices = $(".assistant-options", modal);
    function option(avatar, title, description, start) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "bot-switch-row";
      row.innerHTML = avatar + '<span class="bot-switch-meta"><strong>' + escapeHtml(title) +
        '</strong><span>' + escapeHtml(description) + '</span></span>' + iconSvg("chevron");
      row.addEventListener("click", () => {
        modal.close();
        void start();
      });
      choices.append(row);
    }
    const main = state.bots.find((bot) => bot.isDefault) || defaultBotView();
    option(botAvatar(main), main.name, "默认助手", createConversation);
    for (const bot of state.bots.filter((bot) => !bot.isDefault)) {
      option(botAvatar(bot), bot.name, bot.description || "自定义助手", () => startBotConversation(bot.id));
    }
    for (const group of state.groups) {
      option(groupFaces(group), group.name, "群聊 · " + group.botIds.length + " 位成员", () => startGroupConversation(group.id));
    }
    $(".icon-btn", modal).addEventListener("click", () => modal.close());
    modal.addEventListener("click", (event) => {
      if (event.target === modal) {
        const box = modal.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) modal.close();
      }
      const add = event.target.closest("[data-add]")?.dataset.add;
      if (!add) return;
      modal.close();
      state.botEditing = add === "bot" ? "new" : null;
      state.groupEditing = add === "group" ? "new" : null;
      openDrawer("bots", $("#chooseAssistant"));
    });
    modal.addEventListener("close", () => modal.remove(), { once: true });
    document.body.append(modal);
    modal.showModal();
    $("button", choices)?.focus();
  }

  $("#newChat").addEventListener("click", () => {
    if (document.body.classList.contains("desktop-shell")) openNewChatPicker();
    else void createConversation();
  });
  $("#quickOpen").addEventListener("click", () => window.NovaUX?.openPalette());
  $("#chooseAssistant").addEventListener("click", openNewChatPicker);
  $("#runDetail").addEventListener("click", (event) => openDrawer("recorder", event.currentTarget));
  $("#menuBtn").addEventListener("click", openSidebar);
  $("#sidebarClose").addEventListener("click", closeSidebar);
  $("#sidebarScrim").addEventListener("click", closeSidebar);
  $("#settingsBtn").addEventListener("click", (event) => openDrawer("settings", event.currentTarget));
  els.modelMenuBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleComposerMenu("model");
  });
  els.permissionModeBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleComposerMenu("permission");
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest?.("#modelSelectWrap") && !event.target.closest?.("#permissionSelectWrap")) {
      closeComposerMenus();
    }
  });
  els.emptyRobot?.addEventListener("click", () => {
    els.emptyRobot.classList.remove("robot-poke");
    $(".nova-orbit").classList.remove("spark");
    void els.emptyRobot.offsetWidth;
    els.emptyRobot.classList.add("robot-poke");
    $(".nova-orbit").classList.add("spark");
  });
  {
    let lookRaf = 0;
    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    const orbit = $(".nova-orbit");
    const edge = $(".light-edge");
    window.addEventListener("pointermove", (e) => {
      if (lookRaf || reducedMotion.matches || document.documentElement.dataset.motion === "reduce" || e.pointerType === "touch" || !authEls.gate.hidden) return;
      const nearComposer = els.composerBox.contains(e.target);
      if (!nearComposer && els.emptyState.hidden) return;
      lookRaf = requestAnimationFrame(() => {
        lookRaf = 0;
        if (!els.emptyState.hidden) {
          const box = orbit.getBoundingClientRect();
          const x = Math.tanh((e.clientX - box.x - box.width / 2) / 300);
          const y = Math.tanh((e.clientY - box.y - box.height / 2) / 220);
          orbit.style.setProperty("--look-x", (x * 3.4).toFixed(2) + "px");
          orbit.style.setProperty("--look-y", (y * 2.6).toFixed(2) + "px");
        }
        if (nearComposer) {
          const box = els.composerBox.getBoundingClientRect();
          edge.style.setProperty("--glint", (e.clientX - box.left).toFixed(1) + "px");
        }
      });
    }, { passive: true });
  }
  els.botManage?.addEventListener("click", (event) => {
    state.botEditing = null;
    openDrawer("bots", event.currentTarget);
  });
  els.botSwitchBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (state.botMenuOpen) closeBotMenu();
    else openBotMenu();
  });
  document.addEventListener("click", (event) => {
    if (state.botMenuOpen && !event.target.closest?.("#botSwitch")) closeBotMenu();
  });
  els.archivedToggle.addEventListener("click", () => {
    state.archivedOpen = state.archivedOpen !== true;
    renderArchived();
  });
  $("#recorderBtn").addEventListener("click", (event) => openDrawer("recorder", event.currentTarget));
  // Visual preferences belong to this browser, independent of agent settings.
  const systemTheme = matchMedia("(prefers-color-scheme: dark)");
  const appearance = { theme: "auto", light: "vivid", motion: "auto", size: "regular" };
  const choices = { theme: ["auto", "dark", "light"], light: ["vivid", "soft", "off"], motion: ["auto", "reduce"], size: ["regular", "compact", "large"] };
  for (const key of Object.keys(appearance)) {
    try {
      const stored = localStorage.getItem("nova-" + key);
      if (choices[key].includes(stored)) appearance[key] = stored;
    } catch {}
  }
  function applyAppearance() {
    const root = document.documentElement;
    const theme = appearance.theme === "auto" ? (systemTheme.matches ? "dark" : "light") : appearance.theme;
    root.dataset.theme = theme;
    root.dataset.light = appearance.light;
    root.dataset.motion = appearance.motion;
    root.dataset.size = appearance.size;
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0e1016" : "#fbfcff");
    for (const button of $$("[data-theme-choice]")) {
      button.setAttribute("aria-pressed", String(button.dataset.themeChoice === appearance.theme));
    }
  }
  function setAppearance(key, value, trigger) {
    if (!choices[key].includes(value) || appearance[key] === value) return;
    appearance[key] = value;
    try { localStorage.setItem("nova-" + key, value); } catch {}
    if (key !== "theme" || !canUseViewTransition()) {
      applyAppearance();
      return;
    }
    const root = document.documentElement;
    const b = trigger.getBoundingClientRect();
    const x = b.x + b.width / 2, y = b.y + b.height / 2;
    root.style.setProperty("--reveal-origin", x + "px " + y + "px");
    root.style.setProperty("--reveal-radius", Math.ceil(Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))) + "px");
    const change = document.startViewTransition(applyAppearance);
    change.ready.catch(applyAppearance);
  }
  applyAppearance();
  systemTheme.addEventListener("change", applyAppearance);
  $("#themeToggle").addEventListener("click", (event) => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    setAppearance("theme", next, event.currentTarget);
  });

  els.chatSearch?.addEventListener("click", (event) => openDrawer("search", event.currentTarget));
  $("#inboxBtn")?.addEventListener("click", (event) => openDrawer("inbox", event.currentTarget));
  $$("[data-drawer]").forEach((button) => {
    button.addEventListener("click", () => openDrawer(button.dataset.drawer, button));
  });
  $("#drawerClose").addEventListener("click", closeDrawer);
  els.overlay.addEventListener("click", closeDrawer);
  els.canvasClose?.addEventListener("click", closeCanvas);
  els.canvasViewer?.addEventListener("click", (event) => {
    if (event.target === els.canvasViewer) closeCanvas();
  });
  $("#compactBtn").addEventListener("click", () => void compactConversation());
  els.stopBtn.addEventListener("click", () => void stopRun());
  els.sendBtn.addEventListener("click", () => void sendMessage(els.input.value));
  bindComposerDrop();
  bindComposerAttach();
  bindWindowControls();
  els.input.addEventListener("input", resizeInput);
  document.querySelector(".starters")?.addEventListener("click", (event) => {
    const starter = event.target.closest("[data-start]");
    if (!starter || els.input.disabled || els.input.value || state.busy) return;
    els.input.value = starter.dataset.start;
    els.input.dispatchEvent(new Event("input", { bubbles: true }));
    els.input.focus();
  });
  els.input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !event.repeat) {
      event.preventDefault();
      void sendMessage(els.input.value);
    }
  });
  els.modelSelect.addEventListener("change", () => {
    const [provider, ...rest] = els.modelSelect.value.split("|");
    void changeAgent({ provider, modelId: rest.join("|") });
  });
  els.messages.addEventListener("scroll", () => {
    syncReadingPosition();
  }, { passive: true });
  async function copyTextToClipboard(text) {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fall through to execCommand fallback for non-HTTPS or restricted webviews.
      }
    }
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.setAttribute("readonly", "");
    helper.style.position = "fixed";
    helper.style.opacity = "0";
    helper.style.pointerEvents = "none";
    document.body.append(helper);
    helper.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    helper.remove();
    return ok;
  }

  els.messageList.addEventListener("click", (event) => {
    const copy = event.target.closest?.(".copy-code");
    if (copy) {
      const code = copy.closest(".code-wrap")?.querySelector("code")?.textContent ?? "";
      void copyTextToClipboard(code).then((ok) => {
        if (!ok) return;
        clearTimeout(Number(copy.dataset.copyTimer || 0));
        copy.classList.add("is-copied");
        copy.innerHTML = `<svg class="copy-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg><span>已复制</span>`;
        const timer = setTimeout(() => {
          copy.classList.remove("is-copied");
          copy.innerHTML = `<svg class="copy-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span>复制</span>`;
        }, 1500);
        copy.dataset.copyTimer = String(timer);
      });
      return;
    }
    const copyMsg = event.target.closest?.(".copy-msg");
    if (copyMsg) {
      const text = copyMsg.dataset.copyText ?? "";
      void copyTextToClipboard(text).then((ok) => {
        if (!ok) {
          toast("复制失败", "请检查浏览器剪贴板权限", "error");
          return;
        }
        clearTimeout(Number(copyMsg.dataset.copyTimer || 0));
        copyMsg.classList.add("is-copied");
        copyMsg.innerHTML = `<svg class="copy-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg><span class="copy-label">已复制</span>`;
        const timer = setTimeout(() => {
          copyMsg.classList.remove("is-copied");
          copyMsg.innerHTML = `<svg class="copy-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span class="copy-label">复制</span>`;
        }, 1500);
        copyMsg.dataset.copyTimer = String(timer);
      });
      return;
    }
    if (event.target.closest?.("#loadEarlier")) void loadEarlier();
  });

  let stopDictation = () => {};
  // Browser-native Web Speech API voice input (zero paid API)
  (() => {
    const btn = els.voiceBtn;
    if (!btn) return;
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    let recognition = null;
    let recording = false;
    let baseText = "";
    stopDictation = () => {
      if (!recognition) return;
      recognition.onstart = recognition.onresult = recognition.onerror = recognition.onend = null;
      try { recognition.abort(); } catch {}
      recognition = null;
      setRecording(false);
    };

    const setRecording = (active) => {
      recording = active;
      btn.classList.toggle("is-recording", active);
      btn.setAttribute("aria-pressed", String(active));
      btn.title = active ? "点击停止语音输入" : "语音输入（浏览器本地识别，不走 API）";
    };

    btn.addEventListener("click", () => {
      if (els.input.disabled) return;
      if (!SpeechRec) {
        toast("不支持语音输入", "当前浏览器不支持本地语音识别，建议使用 Chrome 或 Edge。", "error");
        return;
      }
      if (recording && recognition) {
        try {
          recognition.stop();
        } catch {}
        return;
      }
      try {
        recognition = new SpeechRec();
        recognition.lang = navigator.language || "zh-CN";
        recognition.interimResults = true;
        recognition.continuous = false;
        baseText = els.input.value;

        recognition.onstart = () => setRecording(true);
        recognition.onresult = (event) => {
          let transcript = "";
          for (let i = 0; i < event.results.length; i += 1) {
            transcript += event.results[i][0]?.transcript || "";
          }
          const sep = baseText && !baseText.endsWith(" ") && !baseText.endsWith("\n") ? " " : "";
          els.input.value = `${baseText}${sep}${transcript}`;
          resizeInput();
        };
        recognition.onerror = (event) => {
          setRecording(false);
          if (event.error === "not-allowed" || event.error === "service-not-allowed") {
            toast("麦克风权限被拒绝", "请在浏览器地址栏允许麦克风访问后重试。", "error");
          } else if (event.error !== "no-speech" && event.error !== "aborted") {
            toast("语音识别中断", String(event.error || "请重试"), "error");
          }
        };
        recognition.onend = () => {
          setRecording(false);
          els.input.focus();
        };
        recognition.start();
      } catch (error) {
        setRecording(false);
        toast("无法启动语音输入", error instanceof Error ? error.message : String(error), "error");
      }
    });
  })();
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || !authEls.gate.hidden || $("dialog[open]")) return;
    if (event.key === "Tab" && (state.drawer || !els.canvasViewer.hidden || els.app.classList.contains("sidebar-open"))) {
      const host = !els.canvasViewer.hidden ? els.canvasViewer : state.drawer ? els.drawer : els.sidebar;
      const stops = $$('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [href], [tabindex="0"], summary, iframe', host)
        .filter((el) => el.getClientRects().length > 0 && el.tabIndex >= 0);
      if (!stops.length) return;
      const edge = event.shiftKey ? stops[0] : stops.at(-1);
      if (!stops.includes(document.activeElement) || document.activeElement === edge) {
        event.preventDefault();
        (event.shiftKey ? stops.at(-1) : stops[0]).focus();
      }
      return;
    }
    if (event.key === "Escape") {
      if (els.modelMenu?.hidden === false || els.permissionMenu?.hidden === false) {
        closeComposerMenus();
        return;
      }
      if (!els.canvasViewer.hidden) closeCanvas();
      else if (!els.drawer.hidden) closeDrawer();
      else if (state.botMenuOpen) closeBotMenu();
      else closeSidebar();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      openDrawer("search", els.chatSearch);
    }
  });
  window.addEventListener("beforeunload", () => {
    closeStream();
    state.globalStream?.close();
  });

  // Desktop collapsible sidebar toggle (persisted in localStorage)
  (() => {
    const toggleTop = $("#sidebarToggle");
    const collapseBtn = $("#sidebarCollapseBtn");
    const KEY = "nova.sidebarCollapsed";
    const apply = (collapsed) => {
      document.body.classList.toggle("sidebar-collapsed", collapsed);
      toggleTop?.setAttribute("aria-pressed", String(collapsed));
      collapseBtn?.setAttribute("aria-pressed", String(collapsed));
      syncSidebar();
    };
    const flip = () => {
      const next = !document.body.classList.contains("sidebar-collapsed");
      apply(next);
      (next ? toggleTop : collapseBtn)?.focus({ preventScroll: true });
      try {
        localStorage.setItem(KEY, next ? "1" : "0");
      } catch {}
    };
    try {
      apply(localStorage.getItem(KEY) === "1");
    } catch {}
    toggleTop?.addEventListener("click", flip);
    collapseBtn?.addEventListener("click", flip);
  })();

  resizeInput();
  if ("serviceWorker" in navigator && window.isSecureContext) {
    window.addEventListener("load", () => {
      void navigator.serviceWorker.register("/sw.js").catch(() => {
        // Installability is optional; the app works without it.
      });
    });
  }
  void (async () => {
    if (await ensureSession()) await bootstrap();
  })();
})();
