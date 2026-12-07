/*
 * 博客小助手 —— 原生 JavaScript，无框架依赖。
 *
 * 在右下角注入一个浮动的问答按钮 + 面板，对接后端 Agent 链路：
 *   意图识别 → 查询优化 → ReAct 迭代检索 → 合并输出 → 质量检测
 *
 * 本文件只负责前端交互与展示，不硬编码任何回答内容。
 */
(function () {
  "use strict";

  var ASSISTANT_NAME = "博客小助手";

  // 本地预览连本机 uvicorn；生产环境走 Nginx 反代（FastAPI root_path=/api）。
  var ENDPOINT;
  if (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") {
    ENDPOINT = "http://localhost:8000/agent/chat";
  } else {
    ENDPOINT = window.RAG_SEARCH_ENDPOINT || "https://rag.zyydgrbk.top/api/agent/chat";
  }

  var TIMEOUT_MS = 180000;
  var MIN_LEN = 2;
  var MAX_HISTORY = 6;
  var SESSION_KEY = "rag_session_v2";
  var LOADING_STAGES = [
    "正在理解你的问题…",
    "正在查询博客资料…",
    "正在整理答案…",
    "正在检查回答质量…",
  ];
  var SUGGESTIONS = [
    "RAG 的检索流程是怎样的？",
    "ReAct 如何把推理和行动结合起来？",
    "LangChain 里如何接入 RAG？",
    "MCP 是什么？能解决什么问题？",
    "一文多发助手 2.0 的核心实现是什么？",
  ];
  var DIMENSION_LABELS = {
    relevance: "相关性",
    hallucination: "幻觉",
    completeness: "完整性",
    information_gap: "信息缺失",
    logic: "逻辑性",
  };

  function el(tag, cls, html) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function fmtScore(value) {
    var n = Number(value);
    return isFinite(n) ? Math.round(n * 100) + " 分" : "-";
  }

  function inlineMd(escaped) {
    return escaped
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, function (_, text, url) {
        if (!/^(https?:\/\/|\/)/i.test(url)) return text;
        return '<a href="' + url + '" target="_blank" rel="noopener">' + text + "</a>";
      })
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");
  }

  function isBlockStart(line) {
    return (
      /^\s*```/.test(line) ||
      /^#{1,6}\s+/.test(line) ||
      /^\s*>/.test(line) ||
      /^\s*[-*+]\s+/.test(line) ||
      /^\s*\d+[.)]\s+/.test(line)
    );
  }

  function renderMarkdown(text) {
    if (!text) return "";
    // 防御性清理生成端残留的引用编号 [1][2][3]
    text = String(text).replace(/\[\d+\]/g, "");
    var lines = text.replace(/\r\n/g, "\n").split("\n");
    var out = [];
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];

      // 代码块
      if (/^\s*```/.test(line)) {
        i += 1;
        var code = [];
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          code.push(lines[i]);
          i += 1;
        }
        i += 1;
        out.push('<pre class="rag-pre"><code>' + escapeHtml(code.join("\n")) + "</code></pre>");
        continue;
      }

      // 标题
      var heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (heading) {
        var level = Math.min(heading[1].length + 2, 6);
        out.push(
          "<h" + level + ' class="rag-md-h">' + inlineMd(escapeHtml(heading[2])) + "</h" + level + ">"
        );
        i += 1;
        continue;
      }

      // 引用
      if (/^\s*>\s?/.test(line)) {
        var quotes = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quotes.push(lines[i].replace(/^\s*>\s?/, ""));
          i += 1;
        }
        out.push('<blockquote class="rag-quote">' + inlineMd(escapeHtml(quotes.join(" "))) + "</blockquote>");
        continue;
      }

      // 无序列表
      if (/^\s*[-*+]\s+/.test(line)) {
        var items = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i += 1;
        }
        out.push(
          "<ul>" +
            items
              .map(function (item) {
                return "<li>" + inlineMd(escapeHtml(item)) + "</li>";
              })
              .join("") +
            "</ul>"
        );
        continue;
      }

      // 有序列表
      if (/^\s*\d+[.)]\s+/.test(line)) {
        var ordered = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          ordered.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
          i += 1;
        }
        out.push(
          "<ol>" +
            ordered
              .map(function (item) {
                return "<li>" + inlineMd(escapeHtml(item)) + "</li>";
              })
              .join("") +
            "</ol>"
        );
        continue;
      }

      if (!line.trim()) {
        i += 1;
        continue;
      }

      // 普通段落
      var paragraph = [line];
      i += 1;
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
        paragraph.push(lines[i]);
        i += 1;
      }
      out.push("<p>" + inlineMd(escapeHtml(paragraph.join(" "))) + "</p>");
    }

    return out.join("");
  }

  function renderMessage(role, html) {
    var wrap = el("div", "rag-msg " + role);
    wrap.innerHTML = html;
    return wrap;
  }

  function renderCitations(citations) {
    if (!citations || !citations.length) return "";
    var items = citations
      .map(function (citation) {
        var title = citation.heading || citation.title || citation.file_path || "博客文章";
        var meta = [citation.section, citation.page ? "第" + citation.page + "页" : ""]
          .filter(Boolean)
          .join(" · ");
        var href = citation.url || citation.path || "";
        var open = href
          ? '<a class="rag-cite" href="' + escapeHtml(href) + '" target="_blank" rel="noopener">'
          : '<span class="rag-cite">';
        var close = href ? "</a>" : "</span>";
        return (
          open +
          '<span class="rag-cite-title">' + escapeHtml(title) + "</span>" +
          (meta ? '<span class="rag-cite-meta">' + escapeHtml(meta) + "</span>" : "") +
          close
        );
      })
      .join("");
    return (
      '<div class="rag-cites"><div class="rag-cites-head">📚 参考文章</div>' + items + "</div>"
    );
  }

  function renderQuality(quality) {
    if (!quality || !quality.dimensions) return "";
    var status = quality.passed ? "通过" : "未通过";
    var cls = quality.passed ? "rag-quality-pass" : "rag-quality-fail";
    var dimensions = Object.keys(quality.dimensions)
      .map(function (name) {
        var item = quality.dimensions[name] || {};
        return (
          "<li><span>" +
          escapeHtml(DIMENSION_LABELS[name] || name) +
          "</span><span>" +
          fmtScore(item.score) +
          " · " +
          escapeHtml(item.reason || "") +
          "</span></li>"
        );
      })
      .join("");
    var suggestions = (quality.suggestions || [])
      .map(function (item) {
        return "<li>" + escapeHtml(item) + "</li>";
      })
      .join("");
    return (
      '<details class="rag-quality ' + cls + '">' +
      "<summary>质量检测：" + status + " · " + fmtScore(quality.total_score) + "</summary>" +
      (quality.feedback
        ? '<div class="rag-quality-feedback">' + escapeHtml(quality.feedback) + "</div>"
        : "") +
      '<ul class="rag-quality-dims">' + dimensions + "</ul>" +
      (suggestions ? '<div class="rag-quality-suggest">改进建议：<ul>' + suggestions + "</ul></div>" : "") +
      "</details>"
    );
  }

  function renderDiagnostics(data) {
    var intent = data.intent || {};
    var optimization = data.optimization || {};
    var changes = (optimization.changes || []).join(" / ") || "无";
    var rows = [
      ["助手判断", intent.need_retrieval ? "需要检索博客" : "直接回答"],
      ["意图类型", intent.intent_type || "-"],
      ["查询优化", changes],
      ["检索轮数", String(data.rounds || 0)],
      ["信息充足", data.sufficient ? "是" : "否"],
    ];
    return (
      '<details class="rag-diag"><summary>检索过程</summary><dl>' +
      rows
        .map(function (row) {
          return "<dt>" + escapeHtml(row[0]) + "</dt><dd>" + escapeHtml(row[1]) + "</dd>";
        })
        .join("") +
      "</dl></details>"
    );
  }

  function renderTrace(data) {
    if (!data.trace_url) return "";
    return (
      '<div class="rag-trace">🔗 <a href="' +
      escapeHtml(data.trace_url) +
      '" target="_blank" rel="noopener">在 LangSmith 查看本次 Agent Trace</a></div>'
    );
  }

  function responseHtml(data) {
    return (
      '<div class="rag-answer">' +
      (renderMarkdown(data.answer || "") || '<p class="rag-empty">助手没有返回答案，请稍后重试。</p>') +
      "</div>" +
      renderCitations(data.citations) +
      renderQuality(data.quality) +
      renderDiagnostics(data) +
      renderTrace(data)
    );
  }

  function renderWelcome() {
    var buttons = SUGGESTIONS.map(function (question) {
      return (
        '<button class="rag-suggest" type="button" data-q="' +
        escapeHtml(question) +
        '">' +
        escapeHtml(question) +
        "</button>"
      );
    }).join("");
    var wrap = el("div", "rag-welcome");
    wrap.innerHTML =
      '<div class="rag-welcome-badge">👋</div>' +
      '<div class="rag-welcome-title">你好，我是' + ASSISTANT_NAME + "</div>" +
      '<div class="rag-welcome-desc">我会基于博客里的文章回答问题，并尽量标注参考文章。</div>' +
      '<div class="rag-welcome-suggest"><div class="rag-welcome-suggest-head">💡 你可以这样问：</div>' +
      buttons +
      "</div>";
    return wrap;
  }

  function scrollMessages(messagesEl) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // ---- sessionStorage：翻页保留当前展示的对话，不做长期历史存储 ----
  function saveSession(messagesEl) {
    try {
      var msgs = [];
      var nodes = messagesEl.querySelectorAll(".rag-msg");
      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        msgs.push({
          role: node.classList.contains("user") ? "user" : "bot",
          html: node.innerHTML,
        });
      }
      sessionStorage.setItem(
        SESSION_KEY,
        JSON.stringify({ open: !panel.classList.contains("rag-hidden"), msgs: msgs })
      );
    } catch (e) {
      /* 忽略隐私模式/配额错误 */
    }
  }

  function loadSession() {
    try {
      var raw = sessionStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  var panel, messages, input, send;
  var activeController = null;
  var activeRequestId = 0;
  var conversation = [];

  function askAI(query, history, messagesEl, sendButton) {
    sendButton.disabled = true;
    var botNode = renderMessage("bot", '<span class="rag-loading">' + LOADING_STAGES[0] + "</span>");
    messagesEl.appendChild(botNode);
    scrollMessages(messagesEl);

    var requestId = ++activeRequestId;
    var controller = new AbortController();
    activeController = controller;
    var abortTimer = setTimeout(function () {
      controller.abort();
    }, TIMEOUT_MS);

    var loadingIndex = 0;
    var loadingTimer = setInterval(function () {
      loadingIndex = (loadingIndex + 1) % LOADING_STAGES.length;
      var span = botNode.querySelector(".rag-loading");
      if (span) span.textContent = LOADING_STAGES[loadingIndex];
    }, 3500);

    fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: query, history: history }),
      signal: controller.signal,
    })
      .then(function (response) {
        if (!response.ok) {
          return response.text().then(function (body) {
            throw new Error("HTTP " + response.status + (body ? "：" + body.slice(0, 200) : ""));
          });
        }
        return response.json();
      })
      .then(function (data) {
        if (requestId !== activeRequestId) return;
        botNode.innerHTML = responseHtml(data);
        conversation.push({ role: "assistant", content: data.answer || "" });
        scrollMessages(messagesEl);
      })
      .catch(function (error) {
        if (requestId !== activeRequestId) return;
        var timeout = error.name === "AbortError";
        botNode.innerHTML =
          '<div class="rag-error">' +
          (timeout
            ? "小助手响应较慢，已等待超时。首次加载模型可能较慢，请稍后重试。"
            : "小助手暂时连接不上后端：" + escapeHtml(error.message) + "。请确认后端已在 8000 端口启动。") +
          "</div>";
      })
      .finally(function () {
        if (requestId !== activeRequestId) return;
        clearTimeout(abortTimer);
        clearInterval(loadingTimer);
        activeController = null;
        sendButton.disabled = false;
        scrollMessages(messagesEl);
        saveSession(messagesEl);
      });
  }

  function buildUI() {
    if (document.getElementById("rag-fab")) return;

    var fab = el("button", "rag-fab", "💬");
    fab.id = "rag-fab";
    fab.type = "button";
    fab.title = ASSISTANT_NAME;
    fab.setAttribute("aria-label", ASSISTANT_NAME);

    panel = el("div", "rag-panel rag-hidden");
    panel.id = "rag-panel";

    var header = el("div", "rag-head");
    header.innerHTML =
      '<div class="rag-head-title"><span class="rag-head-name">' +
      ASSISTANT_NAME +
      '</span><span class="rag-head-sub">基于博客文章回答</span></div>';
    var actions = el("div", "rag-head-actions");
    var clear = el("button", "rag-clear", "清空");
    clear.type = "button";
    clear.setAttribute("aria-label", "清空对话");
    var close = el("button", "rag-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "关闭");
    actions.appendChild(clear);
    actions.appendChild(close);
    header.appendChild(actions);

    messages = el("div", "rag-msgs");
    var inputRow = el("div", "rag-input-row");
    input = el("input", "rag-input");
    input.type = "text";
    input.placeholder = "问问博客里的技术文章…";
    input.setAttribute("aria-label", "输入问题");
    send = el("button", "rag-send", "发送");
    send.type = "button";
    inputRow.appendChild(input);
    inputRow.appendChild(send);

    panel.appendChild(header);
    panel.appendChild(messages);
    panel.appendChild(inputRow);
    document.body.appendChild(fab);
    document.body.appendChild(panel);

    var restored = loadSession();
    if (restored && restored.msgs && restored.msgs.length) {
      restored.msgs.forEach(function (message) {
        messages.appendChild(renderMessage(message.role, message.html));
      });
    } else {
      messages.appendChild(renderWelcome());
    }
    if (restored && restored.open) {
      panel.classList.remove("rag-hidden");
      input.focus();
    }

    function toggle() {
      panel.classList.toggle("rag-hidden");
      if (!panel.classList.contains("rag-hidden")) input.focus();
      saveSession(messages);
    }

    function submit() {
      var query = input.value.trim();
      if (query.length < MIN_LEN || send.disabled) return;

      var history = conversation.slice(-MAX_HISTORY);
      messages.appendChild(renderMessage("user", escapeHtml(query)));
      conversation.push({ role: "user", content: query });
      input.value = "";
      askAI(query, history, messages, send);
    }

    fab.addEventListener("click", toggle);
    close.addEventListener("click", toggle);
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.isComposing) submit();
    });
    send.addEventListener("click", submit);

    // 示例问题点击即发送；事件委托保证恢复会话后依然有效。
    messages.addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest(".rag-suggest") : null;
      if (!button) return;
      input.value = button.getAttribute("data-q") || "";
      submit();
    });

    clear.addEventListener("click", function () {
      activeRequestId += 1;
      if (activeController) activeController.abort();
      activeController = null;
      conversation = [];
      sessionStorage.removeItem(SESSION_KEY);
      messages.innerHTML = "";
      messages.appendChild(renderWelcome());
      input.value = "";
      send.disabled = false;
      scrollMessages(messages);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", buildUI);
  } else {
    buildUI();
  }
})();
