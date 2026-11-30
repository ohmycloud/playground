(() => {
  "use strict";

  const RUST_KEYWORDS = new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn",
    "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in",
    "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return",
    "self", "Self", "static", "struct", "super", "trait", "true", "type",
    "unsafe", "use", "where", "while", "yield", "gen"
  ]);

  const RUST_PRIMITIVES = new Set([
    "bool", "char", "str", "i8", "i16", "i32", "i64", "i128", "isize",
    "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64",
    "String", "Vec", "Option", "Result", "Box", "Rc", "Arc", "Cell",
    "RefCell", "HashMap", "HashSet", "BTreeMap", "BTreeSet", "Some",
    "None", "Ok", "Err", "PathBuf", "Path", "Cow", "Pin", "Future"
  ]);

  const TEMPLATES = {
    basic: `fn main() {\n    println!("Hello from Rust Playground!");\n}\n`,
    nightly: `#![feature(let_chains)]\n\nfn main() {\n    let a = Some(42);\n    let b = Some(10);\n    if let Some(x) = a && let Some(y) = b {\n        println!("sum = {}", x + y);\n    }\n}\n`,
    struct: `#[derive(Debug)]\nstruct Point {\n    x: f64,\n    y: f64,\n}\n\nimpl Point {\n    fn distance(&self) -> f64 {\n        (self.x.powi(2) + self.y.powi(2)).sqrt()\n    }\n}\n\nfn main() {\n    let p = Point { x: 3.0, y: 4.0 };\n    println!("{p:?} -> distance = {:.2}", p.distance());\n}\n`
  };

  const state = {
    info: {
      root_dir: "",
      rustc_version: "",
      toolchains: ["default"],
      has_rustfmt: false,
    },
    files: [],
    filter: "all",
    search: "",
    cells: [],
    activeCellId: null,
    execCounter: 0,
    scratchCounter: 0,
    pendingDeleteName: null,
    pendingSaveAsCellId: null,
  };

  // DOM refs
  const $sidebar = document.getElementById("sidebar");
  const $fileList = document.getElementById("file-list");
  const $fileSearch = document.getElementById("file-search");
  const $fileCount = document.getElementById("file-count");
  const $rustcBadge = document.getElementById("rustc-badge");
  const $workspacePath = document.getElementById("workspace-path");
  const $notebookCells = document.getElementById("notebook-cells");
  const $toastContainer = document.getElementById("toast-container");

  // --- Utilities ---
  function escapeHtml(str) {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function highlightRust(code) {
    // Single-pass tokenizer for Rust syntax highlighting
    const tokenRegex =
      /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#!\[[^\]]*\]|#\[[^\]]*\]|r#*"[\s\S]*?"#*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'|'[a-zA-Z_][a-zA-Z0-9_]*|\b[a-zA-Z_][a-zA-Z0-9_]*!|\b0x[0-9a-fA-F_]+\b|\b0b[01_]+\b|\b\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?(?:_[a-zA-Z0-9]+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

    let result = "";
    let lastIndex = 0;
    let match;

    while ((match = tokenRegex.exec(code)) !== null) {
      if (match.index > lastIndex) {
        result += escapeHtml(code.slice(lastIndex, match.index));
      }
      const tok = match[0];
      const escaped = escapeHtml(tok);

      if (tok.startsWith("//") || tok.startsWith("/*")) {
        result += `<span class="tok-com">${escaped}</span>`;
      } else if (tok.startsWith("#[") || tok.startsWith("#![")) {
        result += `<span class="tok-attr">${escaped}</span>`;
      } else if (tok.startsWith('"') || tok.startsWith('r"') || tok.startsWith("r#") || (tok.startsWith("'") && tok.endsWith("'") && tok.length >= 3)) {
        result += `<span class="tok-str">${escaped}</span>`;
      } else if (tok.startsWith("'")) {
        result += `<span class="tok-life">${escaped}</span>`;
      } else if (tok.endsWith("!")) {
        result += `<span class="tok-mac">${escaped}</span>`;
      } else if (/^(?:0x|0b|\d)/.test(tok)) {
        result += `<span class="tok-num">${escaped}</span>`;
      } else if (RUST_KEYWORDS.has(tok)) {
        if (tok === "true" || tok === "false") {
          result += `<span class="tok-num">${escaped}</span>`;
        } else {
          result += `<span class="tok-kw">${escaped}</span>`;
        }
      } else if (RUST_PRIMITIVES.has(tok) || /^[A-Z][a-zA-Z0-9_]*$/.test(tok)) {
        result += `<span class="tok-type">${escaped}</span>`;
      } else {
        result += escaped;
      }

      lastIndex = tokenRegex.lastIndex;
    }

    if (lastIndex < code.length) {
      result += escapeHtml(code.slice(lastIndex));
    }

    // Ensure trailing newline renders properly in <pre>
    return result.endsWith("\n") ? result + " " : result;
  }

  function showToast(message, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type === "error" ? "error" : ""}`;
    el.textContent = message;
    $toastContainer.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.2s ease";
      setTimeout(() => el.remove(), 220);
    }, 2400);
  }

  async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function detectToolchain(code) {
    if (code.includes("#![feature(") && state.info.toolchains.includes("nightly")) {
      return "nightly";
    }
    return "default";
  }

  function makeCellId() {
    return "cell-" + Math.random().toString(36).slice(2, 9);
  }

  // --- Data Loading ---
  async function loadInfo() {
    try {
      state.info = await apiFetch("/api/info");
      $rustcBadge.textContent = state.info.rustc_version;
      $workspacePath.textContent = state.info.root_dir;
      $workspacePath.title = state.info.root_dir;
    } catch (err) {
      $rustcBadge.textContent = "rustc offline";
    }
  }

  async function loadFiles() {
    try {
      state.files = await apiFetch("/api/files");
      renderSidebar();
    } catch (err) {
      showToast("加载文件列表失败: " + err.message, "error");
    }
  }

  // --- Sidebar Rendering ---
  function getOpenFileMap() {
    const map = new Map();
    for (const c of state.cells) {
      if (!c.isScratch && c.filename) {
        map.set(c.filename, c);
      }
    }
    return map;
  }

  function renderSidebar() {
    const openMap = getOpenFileMap();
    const q = state.search.trim().toLowerCase();

    const filtered = state.files.filter((f) => {
      if (q && !f.name.toLowerCase().includes(q)) return false;
      if (state.filter === "open" && !openMap.has(f.name)) return false;
      if (state.filter === "nightly" && !f.has_nightly_feature) return false;
      return true;
    });

    $fileCount.textContent = filtered.length;

    if (filtered.length === 0) {
      $fileList.innerHTML = `<div class="sidebar-empty">没有匹配的 .rs 文件</div>`;
      return;
    }

    $fileList.innerHTML = filtered
      .map((f) => {
        const openCell = openMap.get(f.name);
        const isOpen = Boolean(openCell);
        const isDirty = openCell ? openCell.code !== openCell.savedCode : false;
        return `
          <div class="file-item ${isOpen ? "is-open" : ""}" data-filename="${escapeHtml(f.name)}">
            <div class="file-item-left">
              <svg class="file-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"></path>
                <polyline points="14 2 14 8 20 8"></polyline>
              </svg>
              <span class="file-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
            </div>
            <div class="file-item-right">
              ${isDirty ? `<span class="dirty-dot" title="未保存修改"></span>` : ""}
              ${f.has_nightly_feature ? `<span class="mini-badge" title="使用 Nightly 特性">N</span>` : ""}
              <button class="file-add-btn" data-append="${escapeHtml(f.name)}" title="作为新 Cell 追加到 Notebook">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                  <line x1="12" y1="5" x2="12" y2="19"></line>
                  <line x1="5" y1="12" x2="19" y2="12"></line>
                </svg>
              </button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // --- Cell Operations ---
  async function openFile(filename, appendMode = false) {
    // If already open, scroll & focus
    const existing = state.cells.find((c) => !c.isScratch && c.filename === filename);
    if (existing) {
      setActiveCell(existing.id, true);
      return;
    }

    try {
      const data = await apiFetch(`/api/files/${encodeURIComponent(filename)}`);
      const newCell = {
        id: makeCellId(),
        filename: data.name,
        isScratch: false,
        code: data.content,
        savedCode: data.content,
        edition: "2024",
        toolchain: detectToolchain(data.content),
        running: false,
        execNumber: null,
        output: null,
      };

      if (
        !appendMode &&
        state.cells.length === 1 &&
        state.cells[0].code === state.cells[0].savedCode &&
        !state.cells[0].isScratch
      ) {
        // Smoothly replace single unmodified cell when browsing
        state.cells = [newCell];
      } else {
        state.cells.push(newCell);
      }

      state.activeCellId = newCell.id;
      renderNotebook();
      renderSidebar();
      focusCellEditor(newCell.id);
    } catch (err) {
      showToast("无法打开文件: " + err.message, "error");
    }
  }

  function addScratchCell() {
    state.scratchCounter += 1;
    const cell = {
      id: makeCellId(),
      filename: `scratch-${state.scratchCounter}.rs`,
      isScratch: true,
      code: TEMPLATES.basic,
      savedCode: "",
      edition: "2024",
      toolchain: "default",
      running: false,
      execNumber: null,
      output: null,
    };
    state.cells.push(cell);
    state.activeCellId = cell.id;
    renderNotebook();
    renderSidebar();
    focusCellEditor(cell.id);
  }

  function setActiveCell(cellId, scrollIntoView = false) {
    state.activeCellId = cellId;
    document.querySelectorAll(".cell-card").forEach((el) => {
      el.classList.toggle("active", el.dataset.cellId === cellId);
    });
    if (scrollIntoView) {
      const card = document.querySelector(`.cell-card[data-cell-id="${cellId}"]`);
      if (card) {
        card.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  }

  function focusCellEditor(cellId) {
    requestAnimationFrame(() => {
      const card = document.querySelector(`.cell-card[data-cell-id="${cellId}"]`);
      if (!card) return;
      card.scrollIntoView({ behavior: "smooth", block: "nearest" });
      const ta = card.querySelector(".editor-textarea");
      if (ta) ta.focus();
    });
  }

  async function saveCell(cellId) {
    const cell = state.cells.find((c) => c.id === cellId);
    if (!cell) return;

    if (cell.isScratch) {
      openSaveAsModal(cell.id);
      return;
    }

    try {
      await apiFetch(`/api/files/${encodeURIComponent(cell.filename)}`, {
        method: "PUT",
        body: JSON.stringify({ content: cell.code }),
      });
      cell.savedCode = cell.code;
      updateCellDirtyUI(cell);
      renderSidebar();
      showToast(`已保存 ${cell.filename}`);
    } catch (err) {
      showToast("保存失败: " + err.message, "error");
    }
  }

  async function formatCell(cellId) {
    const cell = state.cells.find((c) => c.id === cellId);
    if (!cell) return;

    try {
      const res = await apiFetch("/api/format", {
        method: "POST",
        body: JSON.stringify({ code: cell.code, edition: cell.edition }),
      });
      cell.code = res.formatted;
      syncCellEditorDOM(cell);
      updateCellDirtyUI(cell);
      renderSidebar();
      showToast("已使用 rustfmt 格式化");
    } catch (err) {
      showToast("格式化失败: " + err.message, "error");
    }
  }

  async function runCell(cellId) {
    const cell = state.cells.find((c) => c.id === cellId);
    if (!cell || cell.running) return;

    cell.running = true;
    renderCellHeaderStatus(cell);

    try {
      const result = await apiFetch("/api/run", {
        method: "POST",
        body: JSON.stringify({
          code: cell.code,
          edition: cell.edition,
          toolchain: cell.toolchain,
          release: false,
        }),
      });
      state.execCounter += 1;
      cell.execNumber = state.execCounter;
      cell.output = result;
    } catch (err) {
      state.execCounter += 1;
      cell.execNumber = state.execCounter;
      cell.output = {
        success: false,
        stage: "compile",
        compile_ms: 0,
        run_ms: 0,
        stdout: "",
        stderr: err.message,
        compiler_warnings: "",
        exit_code: null,
        timed_out: false,
      };
    } finally {
      cell.running = false;
      renderCellHeaderStatus(cell);
      renderCellOutput(cell);
    }
  }

  async function runAllCells() {
    for (const cell of state.cells) {
      await runCell(cell.id);
    }
  }

  function closeCell(cellId) {
    const idx = state.cells.findIndex((c) => c.id === cellId);
    if (idx === -1) return;
    state.cells.splice(idx, 1);
    if (state.activeCellId === cellId) {
      state.activeCellId = state.cells[Math.max(0, idx - 1)]?.id || null;
    }
    renderNotebook();
    renderSidebar();
  }

  // --- Cell Rendering ---
  function buildLineNumbers(code) {
    const count = Math.max(1, code.split("\n").length);
    let out = "";
    for (let i = 1; i <= count; i++) {
      out += i + (i < count ? "\n" : "");
    }
    return out;
  }

  function syncCellEditorDOM(cell) {
    const card = document.querySelector(`.cell-card[data-cell-id="${cell.id}"]`);
    if (!card) return;
    const ta = card.querySelector(".editor-textarea");
    const pre = card.querySelector(".editor-highlight");
    const gutter = card.querySelector(".line-numbers");

    if (ta.value !== cell.code) {
      ta.value = cell.code;
    }
    pre.innerHTML = highlightRust(cell.code);
    gutter.textContent = buildLineNumbers(cell.code);

    // Auto-resize editor to fit content cleanly
    const lines = Math.max(6, cell.code.split("\n").length);
    const heightPx = lines * 22 + 28;
    ta.style.height = heightPx + "px";
    pre.style.minHeight = heightPx + "px";
  }

  function updateCellDirtyUI(cell) {
    const card = document.querySelector(`.cell-card[data-cell-id="${cell.id}"]`);
    if (!card) return;
    const isDirty = cell.isScratch || cell.code !== cell.savedCode;
    const dirtyPill = card.querySelector(".cell-dirty-pill");
    const saveBtn = card.querySelector(".btn-save");
    if (dirtyPill) dirtyPill.style.display = !cell.isScratch && isDirty ? "inline-flex" : "none";
    if (saveBtn) saveBtn.classList.toggle("dirty", isDirty);
  }

  function renderCellHeaderStatus(cell) {
    const card = document.querySelector(`.cell-card[data-cell-id="${cell.id}"]`);
    if (!card) return;
    card.classList.toggle("is-running", cell.running);
    const badge = card.querySelector(".exec-badge");
    const runBtn = card.querySelector(".btn-run-cell");

    badge.className = "exec-badge";
    if (cell.running) {
      badge.classList.add("running");
      badge.textContent = "In [*]:";
      runBtn.disabled = true;
      runBtn.textContent = "运行中...";
    } else {
      const n = cell.execNumber !== null ? cell.execNumber : " ";
      badge.textContent = `In [${n}]:`;
      if (cell.output) {
        badge.classList.add(cell.output.success ? "ok" : "err");
      }
      runBtn.disabled = false;
      runBtn.innerHTML = `
        <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
          <polygon points="5 3 19 12 5 21 5 3"></polygon>
        </svg>
        运行
      `;
    }
  }

  function renderCellOutput(cell) {
    const card = document.querySelector(`.cell-card[data-cell-id="${cell.id}"]`);
    if (!card) return;
    const outContainer = card.querySelector(".cell-output-mount");
    if (!cell.output) {
      card.classList.remove("has-output");
      outContainer.innerHTML = "";
      return;
    }
    card.classList.add("has-output");

    const o = cell.output;
    let statusLabel = "运行成功";
    if (!o.success) {
      if (o.timed_out) statusLabel = "运行超时";
      else if (o.stage === "compile") statusLabel = "编译错误";
      else statusLabel = `退出码 ${o.exit_code ?? "异常"}`;
    }

    const timing =
      o.stage === "compile"
        ? `编译 ${o.compile_ms} ms`
        : `编译 ${o.compile_ms} ms · 运行 ${o.run_ms} ms`;

    const hasStdout = o.stdout && o.stdout.length > 0;
    const hasStderr = o.stderr && o.stderr.trim().length > 0;
    const hasWarnings = o.compiler_warnings && o.compiler_warnings.trim().length > 0;

    outContainer.innerHTML = `
      <div class="cell-output">
        <div class="output-header">
          <div class="output-header-left">
            <span class="out-label">Out [${cell.execNumber ?? ""}]:</span>
            <span class="status-pill ${o.success ? "ok" : "err"}">${statusLabel}</span>
            <span class="timing-text">${timing}</span>
          </div>
          <button class="btn btn-ghost btn-sm btn-clear-output" data-cell-id="${cell.id}">清空输出</button>
        </div>
        <div class="output-body">
          ${
            hasStdout
              ? `<pre class="output-pre output-stdout">${escapeHtml(o.stdout)}</pre>`
              : o.success
              ? `<div class="output-empty-note">(程序成功退出，无标准输出)</div>`
              : ""
          }
          ${
            hasStderr
              ? `<div class="output-stderr-box"><pre class="output-pre">${escapeHtml(o.stderr)}</pre></div>`
              : ""
          }
          ${
            hasWarnings
              ? `
                <details class="output-warn-details">
                  <summary>编译器警告 (点击展开)</summary>
                  <pre class="output-pre">${escapeHtml(o.compiler_warnings)}</pre>
                </details>
              `
              : ""
          }
        </div>
      </div>
    `;
  }

  function buildDropdownHtml(field, currentValue, options, title) {
    const itemsHtml = options
      .map(
        (opt) => `
          <button type="button" class="dropdown-item ${opt === currentValue ? "selected" : ""}" data-value="${escapeHtml(opt)}">
            <span>${escapeHtml(opt)}</span>
            <svg class="dropdown-check" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
          </button>
        `
      )
      .join("");

    return `
      <div class="custom-dropdown" data-field="${field}" title="${escapeHtml(title)}">
        <button type="button" class="dropdown-trigger" aria-haspopup="listbox" aria-expanded="false">
          <span class="dropdown-value">${escapeHtml(currentValue)}</span>
          <svg class="dropdown-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
        <div class="dropdown-menu" role="listbox">
          ${itemsHtml}
        </div>
      </div>
    `;
  }

  function closeAllDropdowns(exceptEl = null) {
    document.querySelectorAll(".custom-dropdown.open").forEach((dd) => {
      if (dd !== exceptEl) {
        dd.classList.remove("open");
        const trig = dd.querySelector(".dropdown-trigger");
        if (trig) trig.setAttribute("aria-expanded", "false");
      }
    });
  }

  function renderNotebook() {
    if (state.cells.length === 0) {
      $notebookCells.innerHTML = `
        <div class="empty-notebook">
          <h2>欢迎来到 Rust Notebook</h2>
          <p>从左侧选择一个 <code>.rs</code> 文件开始体验，或创建一个新的实验 Cell。</p>
          <button class="btn btn-primary" id="btn-empty-scratch">新建临时实验 Cell</button>
        </div>
      `;
      const btn = document.getElementById("btn-empty-scratch");
      if (btn) btn.addEventListener("click", addScratchCell);
      return;
    }

    const editions = ["2024", "2021", "2018"];
    const toolchains = state.info.toolchains;

    $notebookCells.innerHTML = state.cells
      .map((cell) => {
        const isDirty = cell.isScratch || cell.code !== cell.savedCode;
        const isActive = cell.id === state.activeCellId;
        return `
          <section class="cell-card ${isActive ? "active" : ""}" data-cell-id="${cell.id}">
            <div class="cell-header">
              <div class="cell-header-left">
                <span class="exec-badge">In [ ]:</span>
                <div class="cell-title-wrap">
                  <span class="cell-filename" title="${escapeHtml(cell.filename)}">${escapeHtml(cell.filename)}</span>
                  ${cell.isScratch ? `<span class="cell-scratch-tag">临时</span>` : ""}
                  <span class="cell-dirty-pill" style="display: ${!cell.isScratch && isDirty ? "inline-flex" : "none"};">未保存</span>
                </div>
              </div>
              <div class="cell-header-right">
                ${buildDropdownHtml("edition", cell.edition, editions, "Rust Edition")}
                ${buildDropdownHtml("toolchain", cell.toolchain, toolchains, "Toolchain")}
                ${
                  state.info.has_rustfmt
                    ? `<button class="btn btn-ghost btn-sm btn-format-cell" title="使用 rustfmt 格式化">格式化</button>`
                    : ""
                }
                <button class="btn btn-secondary btn-sm btn-save ${isDirty ? "dirty" : ""}" title="保存文件 (⌘S)">
                  ${cell.isScratch ? "另存为" : "保存"}
                </button>
                <button class="btn btn-primary btn-sm btn-run-cell" title="编译并运行 (⌘↵ 或 Shift+↵)">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                    <polygon points="5 3 19 12 5 21 5 3"></polygon>
                  </svg>
                  运行
                </button>
                ${
                  !cell.isScratch
                    ? `<button class="icon-btn danger btn-delete-file" title="删除磁盘上的文件">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                          <polyline points="3 6 5 6 21 6"></polyline>
                          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
                          <path d="M10 11v6"></path>
                          <path d="M14 11v6"></path>
                        </svg>
                      </button>`
                    : ""
                }
                <button class="icon-btn btn-close-cell" title="关闭此 Cell">✕</button>
              </div>
            </div>

            <div class="editor-container">
              <div class="line-numbers">1</div>
              <div class="editor-stage">
                <pre class="editor-highlight" aria-hidden="true"></pre>
                <textarea class="editor-textarea" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off"></textarea>
              </div>
            </div>

            <div class="cell-output-mount"></div>
          </section>
        `;
      })
      .join("");

    // Bind events and hydrate editor contents
    for (const cell of state.cells) {
      const card = document.querySelector(`.cell-card[data-cell-id="${cell.id}"]`);
      if (!card) continue;

      syncCellEditorDOM(cell);
      renderCellHeaderStatus(cell);
      renderCellOutput(cell);

      card.addEventListener("mousedown", () => setActiveCell(cell.id));

      const ta = card.querySelector(".editor-textarea");
      ta.addEventListener("input", () => {
        cell.code = ta.value;
        syncCellEditorDOM(cell);
        updateCellDirtyUI(cell);
        renderSidebar();
      });

      ta.addEventListener("keydown", (e) => {
        // Run: Cmd/Ctrl+Enter or Shift+Enter
        if ((e.metaKey || e.ctrlKey || e.shiftKey) && e.key === "Enter") {
          e.preventDefault();
          runCell(cell.id);
          return;
        }
        // Save: Cmd/Ctrl+S
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          saveCell(cell.id);
          return;
        }
        // Tab -> 4 spaces / Shift+Tab -> unindent
        if (e.key === "Tab") {
          e.preventDefault();
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          if (e.shiftKey) {
            const lineStart = ta.value.lastIndexOf("\n", start - 1) + 1;
            const linePrefix = ta.value.slice(lineStart, lineStart + 4);
            const removeLen = linePrefix.startsWith("    ")
              ? 4
              : linePrefix.match(/^ +/)?.[0].length || 0;
            if (removeLen > 0) {
              ta.value = ta.value.slice(0, lineStart) + ta.value.slice(lineStart + removeLen);
              ta.selectionStart = Math.max(lineStart, start - removeLen);
              ta.selectionEnd = Math.max(lineStart, end - removeLen);
              cell.code = ta.value;
              syncCellEditorDOM(cell);
              updateCellDirtyUI(cell);
            }
          } else {
            ta.value = ta.value.slice(0, start) + "    " + ta.value.slice(end);
            ta.selectionStart = ta.selectionEnd = start + 4;
            cell.code = ta.value;
            syncCellEditorDOM(cell);
            updateCellDirtyUI(cell);
          }
          return;
        }
        // Auto-indent on Enter
        if (e.key === "Enter") {
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          const lineStart = ta.value.lastIndexOf("\n", start - 1) + 1;
          const currentLine = ta.value.slice(lineStart, start);
          const indentMatch = currentLine.match(/^(\s*)/);
          let indent = indentMatch ? indentMatch[1] : "";
          if (currentLine.trimEnd().endsWith("{")) {
            indent += "    ";
          }
          e.preventDefault();
          const insert = "\n" + indent;
          ta.value = ta.value.slice(0, start) + insert + ta.value.slice(end);
          ta.selectionStart = ta.selectionEnd = start + insert.length;
          cell.code = ta.value;
          syncCellEditorDOM(cell);
          updateCellDirtyUI(cell);
        }
      });

      card.querySelectorAll(".custom-dropdown").forEach((dd) => {
        const field = dd.dataset.field;
        const trigger = dd.querySelector(".dropdown-trigger");
        const valueSpan = dd.querySelector(".dropdown-value");

        trigger.addEventListener("click", (e) => {
          e.stopPropagation();
          const willOpen = !dd.classList.contains("open");
          closeAllDropdowns(dd);
          dd.classList.toggle("open", willOpen);
          trigger.setAttribute("aria-expanded", String(willOpen));
        });

        dd.querySelectorAll(".dropdown-item").forEach((item) => {
          item.addEventListener("click", (e) => {
            e.stopPropagation();
            const val = item.dataset.value;
            cell[field] = val;
            valueSpan.textContent = val;
            dd.querySelectorAll(".dropdown-item").forEach((el) =>
              el.classList.toggle("selected", el.dataset.value === val)
            );
            dd.classList.remove("open");
            trigger.setAttribute("aria-expanded", "false");
          });
        });
      });
      const fmtBtn = card.querySelector(".btn-format-cell");
      if (fmtBtn) fmtBtn.addEventListener("click", () => formatCell(cell.id));
      card.querySelector(".btn-save").addEventListener("click", () => saveCell(cell.id));
      card.querySelector(".btn-run-cell").addEventListener("click", () => runCell(cell.id));
      card.querySelector(".btn-close-cell").addEventListener("click", () => closeCell(cell.id));
      const delBtn = card.querySelector(".btn-delete-file");
      if (delBtn) delBtn.addEventListener("click", () => openDeleteModal(cell.filename));
    }
  }

  // --- Modals ---
  function openModal(id) {
    document.getElementById(id).classList.remove("hidden");
  }

  function closeModal(id) {
    document.getElementById(id).classList.add("hidden");
  }

  function openSaveAsModal(cellId) {
    state.pendingSaveAsCellId = cellId;
    const input = document.getElementById("input-save-as-filename");
    input.value = "";
    openModal("modal-save-as");
    setTimeout(() => input.focus(), 30);
  }

  function openDeleteModal(filename) {
    state.pendingDeleteName = filename;
    document.getElementById("delete-target-name").textContent = filename;
    openModal("modal-delete");
  }

  // --- Global Event Listeners ---
  document.getElementById("btn-toggle-sidebar").addEventListener("click", () => {
    $sidebar.classList.toggle("collapsed");
  });

  document.getElementById("btn-new-scratch").addEventListener("click", addScratchCell);
  document.getElementById("btn-add-scratch-bottom").addEventListener("click", addScratchCell);
  document.getElementById("btn-run-all").addEventListener("click", runAllCells);

  document.getElementById("btn-new-file").addEventListener("click", () => {
    const input = document.getElementById("input-new-filename");
    input.value = "";
    openModal("modal-new-file");
    setTimeout(() => input.focus(), 30);
  });

  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.close));
  });

  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.classList.add("hidden");
    });
  });

  $fileSearch.addEventListener("input", (e) => {
    state.search = e.target.value;
    renderSidebar();
  });

  document.querySelectorAll(".filter-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".filter-tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      state.filter = tab.dataset.filter;
      renderSidebar();
    });
  });

  $fileList.addEventListener("click", (e) => {
    const appendBtn = e.target.closest("[data-append]");
    if (appendBtn) {
      e.stopPropagation();
      openFile(appendBtn.dataset.append, true);
      return;
    }
    const item = e.target.closest(".file-item");
    if (item) {
      openFile(item.dataset.filename, false);
    }
  });

  $notebookCells.addEventListener("click", (e) => {
    const clearBtn = e.target.closest(".btn-clear-output");
    if (clearBtn) {
      const cell = state.cells.find((c) => c.id === clearBtn.dataset.cellId);
      if (cell) {
        cell.output = null;
        renderCellHeaderStatus(cell);
        renderCellOutput(cell);
      }
    }
  });

  // Create new file form
  document.getElementById("form-new-file").addEventListener("submit", async (e) => {
    e.preventDefault();
    const rawName = document.getElementById("input-new-filename").value.trim();
    if (!rawName) return;
    const tplKey = document.querySelector('input[name="template"]:checked')?.value || "basic";
    const content = TEMPLATES[tplKey] || TEMPLATES.basic;

    try {
      const created = await apiFetch("/api/files", {
        method: "POST",
        body: JSON.stringify({ name: rawName, content }),
      });
      closeModal("modal-new-file");
      await loadFiles();
      await openFile(created.name, true);
      showToast(`已创建 ${created.name}`);
    } catch (err) {
      showToast("创建失败: " + err.message, "error");
    }
  });

  // Save Scratch As form
  document.getElementById("form-save-as").addEventListener("submit", async (e) => {
    e.preventDefault();
    const cell = state.cells.find((c) => c.id === state.pendingSaveAsCellId);
    if (!cell) return;
    const rawName = document.getElementById("input-save-as-filename").value.trim();
    if (!rawName) return;

    try {
      const created = await apiFetch("/api/files", {
        method: "POST",
        body: JSON.stringify({ name: rawName, content: cell.code }),
      });
      cell.filename = created.name;
      cell.isScratch = false;
      cell.savedCode = cell.code;
      closeModal("modal-save-as");
      await loadFiles();
      renderNotebook();
      renderSidebar();
      showToast(`已保存为 ${created.name}`);
    } catch (err) {
      showToast("保存失败: " + err.message, "error");
    }
  });

  // Confirm delete
  document.getElementById("btn-confirm-delete").addEventListener("click", async () => {
    const filename = state.pendingDeleteName;
    if (!filename) return;
    try {
      await apiFetch(`/api/files/${encodeURIComponent(filename)}`, { method: "DELETE" });
      closeModal("modal-delete");
      state.cells = state.cells.filter((c) => c.isScratch || c.filename !== filename);
      await loadFiles();
      renderNotebook();
      showToast(`已删除 ${filename}`);
    } catch (err) {
      showToast("删除失败: " + err.message, "error");
    }
  });

  // Close custom dropdowns when clicking outside or pressing Escape
  document.addEventListener("click", () => closeAllDropdowns());
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAllDropdowns();
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (state.activeCellId) saveCell(state.activeCellId);
    }
  });

  // --- Bootstrap ---
  async function init() {
    if (window.innerWidth <= 820) {
      $sidebar.classList.add("collapsed");
    }
    await loadInfo();
    await loadFiles();
    // Open a nice default file (prefer if-let-chains-stable.rs or first file)
    if (state.files.length > 0) {
      const preferred =
        state.files.find((f) => f.name === "if-let-chains-stable.rs") || state.files[0];
      await openFile(preferred.name, false);
    } else {
      addScratchCell();
    }
  }

  init();
})();
