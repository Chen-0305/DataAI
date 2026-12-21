"use strict";

const browserDemo = window.dataAIPreview;
const get = (id) => document.getElementById(id);
const names = { overview: "首页", data: "数据处理", knowledge: "业务知识库", images: "图片标签", datasets: "数据集管理", evaluation: "能力评测", ask: "智能问数" };
const workflowViews = new Set(["overview", "datasets", "evaluation"]);
const workflowAnchors = { "cleaning-trace": "data", "dataset-build-panel": "datasets", "dataset-delivery-panel": "datasets", "dataset-training-panel": "datasets" };
const datasetKinds = {
  orders: ["清洗后订单数据", "将已校验并入库的订单导出为结构化 JSONL。"],
  pretrain: ["预训练文本语料", "将业务内容整理为可下载的文本语料。"],
  sft: ["SFT 指令数据", "生成用于指令微调的问答材料。"],
  evaluation: ["能力评测集", "保存有标准答案的业务评测题。"],
  rag: ["知识检索语料（RAG）", "将知识文档导出为供检索使用的语料。"],
  image_labels: ["已复核图片标签", "导出已复核图片的引用、来源和正式标签。"],
};
const productionStageLinks = [
  ["清洗治理", "字段转换、去重与入库", "#data"],
  ["文档解析", "导入并检索业务文档", "#knowledge"],
  ["自动标注与复核", "生成建议并确认标签", "#images"],
  ["质量验收", "查看逐行明细与拒绝原因", "#cleaning-trace"],
];
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
const kinds = { data: "数据查询", knowledge: "知识问答", mixed: "数据与口径", unsupported: "超出数据范围" };
const statuses = { completed: "已完成", refunded: "已退款", pending: "待处理", cancelled: "已取消", canceled: "已取消", paid: "已付款" };
const number = new Intl.NumberFormat("zh-CN");
const yuan = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY", minimumFractionDigits: 0, maximumFractionDigits: 2 });
const concise = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 });
const fileSizeLimit = 10 * 1024 * 1024;
const tagSeparators = /[,，、;；\r\n]+/;
const imageReviewLabels = { none: "未提交复核", pending: "待复核", reviewed: "已复核" };
const traceOutcomes = { inserted: "新增入库", updated: "更新入库", duplicate: "重复跳过", rejected: "校验失败" };
const tracePageSize = 25;
let asking = false;
let refreshing = 0;
let documentRequest = 0;
let imageLoad = 0;
let imageLibrary = null;
let imageEdit = null;
let latestImport;
let previewImport;
let previewLoading = false;
let previewError = "";
let traceMode = null;
let traceStage = "clean";
let traceExample = null;
let tracePage = null;
let workflow = null;
let workflowStatus = null;
let workflowStage = "production";
let workflowLoading = false;
let workflowLoad = 0;
let workflowError = "";
let selectedDataset = null;
let selectedEvaluation = null;
let selectedEvaluationDataset = null;
const workflowBusy = new Set();

function element(tag, className, wording) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (wording !== undefined) node.textContent = wording;
  return node;
}

function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const shape = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  shape.setAttribute("aria-hidden", "true");
  shape.append(use);
  return shape;
}

async function request(path, payload) {
  if (browserDemo) return browserDemo.request(path, payload);
  const options = payload === undefined ? { cache: "no-store" } : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  };
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error("暂时无法连接本机服务，请确认 Demo 正在运行。");
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || `请求失败（HTTP ${response.status}）。`);
    error.status = response.status;
    throw error;
  }
  return result;
}

function route() {
  const requested = window.location.hash.slice(1);
  if (requested === "main-content") return;
  const anchorView = Object.hasOwn(workflowAnchors, requested) ? workflowAnchors[requested] : null;
  const current = anchorView || (Object.hasOwn(names, requested) ? requested : "overview");
  const previous = document.querySelector("[data-view]:not([hidden])")?.dataset.view;
  for (const section of document.querySelectorAll("[data-view]")) section.hidden = section.dataset.view !== current;
  for (const link of document.querySelectorAll("[data-nav]")) {
    if (link.dataset.nav === current) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  get("breadcrumb-current").textContent = names[current];
  document.title = `${names[current]} · DataAI`;
  if (previous !== current) {
    window.scrollTo(0, 0);
    if (current === "images") refreshImages();
    if (current === "data") renderCleaning();
  }
  if (anchorView) requestAnimationFrame(() => get(requested).scrollIntoView({ block: "start" }));
  renderWorkflowError();
  if (workflowViews.has(current) && (previous !== current || !workflow)) refreshWorkflow();
}

function showEmpty(target, message) {
  target.replaceChildren(element("p", "empty", message));
}

function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
}

function renderChart(monthly) {
  const chart = get("sales-chart");
  const values = monthly.slice(-6).filter((item) => Number.isFinite(item.revenue));
  if (!values.length) {
    chart.removeAttribute("role");
    chart.removeAttribute("aria-label");
    showEmpty(chart, "同步或导入订单后查看销售趋势。");
    return;
  }
  const amounts = values.map((item) => item.revenue);
  const minimum = Math.min(0, ...amounts);
  const maximum = Math.max(0, ...amounts);
  const range = maximum - minimum || 1;
  const grid = element("div", "chart-grid");
  const axis = element("div", "chart-axis");
  const bars = element("div", "chart-bars");
  for (let tick = 0; tick <= 3; tick += 1) axis.append(element("span", "", concise.format((maximum || (minimum ? 0 : 1)) - range * tick / 3)));
  const zero = maximum / range * 100;
  for (const value of values) {
    const item = element("div", "chart-column");
    const area = element("div", "column-area");
    const bar = element("span", `column-bar${value.revenue < 0 ? " negative" : ""}`);
    bar.style.insetBlockStart = `${value.revenue >= 0 ? zero - value.revenue / range * 100 : zero}%`;
    bar.style.blockSize = `${Math.abs(value.revenue) / range * 100}%`;
    const label = String(value.month).replace(/^(\d{4})-(\d{2})$/, "$1.$2");
    item.title = `${value.month} · ${yuan.format(value.revenue)}`;
    area.append(bar);
    item.append(area, element("span", "column-label", label));
    bars.append(item);
  }
  chart.setAttribute("role", "img");
  chart.setAttribute("aria-label", `净销售额趋势，${values.map(({ month, revenue }) => `${month} ${yuan.format(revenue)}`).join("，")}`);
  grid.append(axis, bars);
  chart.replaceChildren(grid);
}

function renderTable(target, columns, rows, emptyMessage) {
  if (!rows.length) {
    showEmpty(target, emptyMessage);
    return;
  }
  const table = element("table", "data-table");
  const headings = element("tr");
  for (const column of columns) {
    const th = element("th", "", column);
    th.scope = "col";
    headings.append(th);
  }
  const head = element("thead");
  head.append(headings);
  const body = element("tbody");
  for (const row of rows) {
    const tr = element("tr");
    for (const cell of row) tr.append(element("td", "", cell === null || cell === undefined ? "—" : String(cell)));
    body.append(tr);
  }
  table.append(head, body);
  target.replaceChildren(table);
}

function renderRecent(data) {
  const recent = data.recent || [];
  get("recent-summary").textContent = `共 ${number.format(data.orders)} 条 · 显示最近 ${number.format(recent.length)} 条`;
  const rows = recent.map((order) => [order.order_id, order.order_date, order.region, order.channel, order.product,
    Number.isFinite(order.amount) ? yuan.format(order.amount) : order.amount,
    Object.hasOwn(statuses, order.status) ? statuses[order.status] : order.status]);
  renderTable(get("recent-orders"), ["订单编号", "日期", "区域", "渠道", "商品", "订单金额", "状态"], rows, "本机还没有订单。");
}

function renderImport(job, showActual = false) {
  latestImport = job;
  if (showActual) {
    traceMode = "actual";
    traceStage = "clean";
    traceExample = null;
    if (tracePage?.offset !== 0 || tracePage?.importId !== job?.trace?.import_id) tracePage = null;
    get("trace-show-changes").checked = true;
  }
  renderCleaning();
}

function renderImportSummary(job) {
  get("trace-legacy-hint").textContent = job
    ? "这次记录保存了处理汇总。重新同步订单或导入 CSV 后可查看字段明细。"
    : "同步订单或导入 CSV 后，这里会显示本次处理的数量与字段明细。";
  const stats = get("import-stats");
  stats.replaceChildren();
  if (!job) return;
  for (const [label, key] of [["收到记录", "received"], ["新增或更新", "accepted"], ["重复跳过", "duplicates"], ["校验失败", "rejected"]]) {
    const tile = element("div", "import-stat");
    tile.append(element("span", "", label), element("strong", "", number.format(job[key])));
    stats.append(tile);
  }
}

function selectTraceMode(mode) {
  traceMode = mode;
  traceStage = "clean";
  traceExample = null;
  tracePage = null;
  get("trace-show-changes").checked = true;
  if (mode === "demo" && !previewImport) previewError = "";
  renderCleaning();
}

async function loadCleaningPreview() {
  if (previewLoading) return;
  previewLoading = true;
  previewError = "";
  renderCleaning();
  try {
    const result = await request("/api/demo/cleaning");
    if (!result.import?.trace) throw new Error("演示未返回清洗记录。");
    previewImport = result.import;
  } catch (error) {
    previewError = error.message;
  } finally {
    previewLoading = false;
    renderCleaning();
  }
}

function renderCleaning() {
  const mode = traceMode || (latestImport === undefined || latestImport?.trace ? "actual" : "demo");
  const demo = mode === "demo";
  if (demo && !previewImport && !previewLoading && !previewError && !get("view-data").hidden) {
    loadCleaningPreview();
    return;
  }
  const job = demo ? previewImport : latestImport;
  get("trace-actual").setAttribute("aria-pressed", String(!demo));
  get("trace-demo").setAttribute("aria-pressed", String(demo));
  get("import-source").textContent = demo ? "内置样例 · 在独立临时环境运行" : job?.source || "等待同步或上传";
  const timestamp = !demo && job ? formatDate(job.imported_at) : "";
  get("import-time").textContent = timestamp;
  get("import-time").hidden = !timestamp;
  get("trace-loading").hidden = !demo || !previewLoading;
  get("trace-preview-message").textContent = previewError;
  get("trace-preview-error").hidden = !demo || !previewError;
  get("trace-legacy").hidden = demo || Boolean(job?.trace);
  get("trace-content").hidden = !job?.trace;
  if (job?.trace) renderTrace(job, demo);
  else if (!demo) renderImportSummary(job);
  const errors = get("import-errors");
  errors.replaceChildren(...(job?.errors || []).map((error) => element("li", "", error)));
  get("trace-errors").hidden = !errors.childElementCount;
}

function renderTrace(job, demo) {
  const { counts } = job.trace;
  get("trace-content").dataset.stage = traceStage;
  const count = (value) => number.format(value);
  get("trace-raw-count").textContent = `${count(job.received)} 行`;
  get("trace-clean-count").textContent = `${count(job.received - job.rejected)} 行通过`;
  get("trace-clean-note").textContent = `${count(counts.normalized)} 行发生转换 · ${count(job.rejected)} 行未通过`;
  get("trace-write-count").textContent = `${count(counts.inserted + counts.updated)} 行写入`;
  get("trace-write-note").textContent = `新增 ${count(counts.inserted)} · 更新 ${count(counts.updated)} · 跳过 ${count(job.duplicates)}`;
  const captions = {
    raw: "对照原始字段和值，查看同一行的处理结果。",
    clean: "对照字段映射、值转换和校验结果。",
    write: `同批重复 ${count(counts.batch_duplicates)} 行，与库内记录重复 ${count(counts.existing_duplicates)} 行。`,
  };
  get("trace-stage-caption").textContent = `${captions[traceStage]} 阶段数量按本次全量数据统计。`;
  for (const button of get("trace-stages").querySelectorAll("[data-trace-stage]")) {
    button.setAttribute("aria-pressed", String(button.dataset.traceStage === traceStage));
  }
  renderTraceRows(job, demo);
}

async function loadTracePage() {
  const page = tracePage;
  if (!page || page.loading || page.importId === null) return;
  page.loading = true;
  page.error = "";
  renderCleaning();
  try {
    const result = await request(`/api/imports/${encodeURIComponent(page.importId)}/trace?offset=${page.offset}&limit=${tracePageSize}`);
    if (tracePage !== page) return;
    if (!Array.isArray(result.rows) || !Number.isInteger(result.total) || result.total < 0) {
      throw new Error("未收到此页的清洗明细。");
    }
    page.rows = result.rows;
    page.total = result.total;
  } catch (error) {
    if (tracePage === page) page.error = error.message;
  } finally {
    if (tracePage === page) {
      page.loading = false;
      renderCleaning();
    }
  }
}

function moveTracePage(direction) {
  if (!tracePage) return;
  const offset = tracePage.offset + direction * tracePageSize;
  if (offset < 0 || offset >= tracePage.total) return;
  tracePage = { ...tracePage, offset, rows: null, loading: false, error: "" };
  traceExample = null;
  get("trace-examples").scrollTop = 0;
  renderCleaning();
}

function renderTraceRows(job, demo) {
  const importId = Number.isInteger(job.trace.import_id) ? job.trace.import_id : null;
  const stored = importId === null ? job.trace.examples || [] : [];
  const key = importId !== null ? `import:${importId}` : demo ? "demo" : `legacy:${job.imported_at}:${job.source}`;
  if (tracePage?.key !== key) {
    const total = importId === null ? stored.length : job.trace.total_rows ?? job.received;
    tracePage = { key, importId, total, offset: 0, rows: null, loading: false, error: "" };
    traceExample = null;
  }
  const page = tracePage;
  if (importId !== null && page.total && !page.rows && !page.loading && !page.error && !get("view-data").hidden) {
    loadTracePage();
    return;
  }
  const legacy = importId === null && !demo;
  const kept = legacy && stored.length < job.received;
  const count = (value) => number.format(value);
  const legacyNote = get("trace-row-legacy-note");
  const retained = `旧批次已保留 ${count(stored.length)} / ${count(job.received)} 行。`;
  legacyNote.textContent = retained + (kept ? "重新导入原文件后可查看全量明细。" : "");
  legacyNote.hidden = !legacy;
  const pageCount = Math.ceil(page.total / tracePageSize);
  const currentPage = page.offset / tracePageSize + 1;
  get("trace-pagination").hidden = pageCount <= 1;
  get("trace-previous-page").disabled = page.offset === 0;
  get("trace-next-page").disabled = currentPage >= pageCount;
  const summary = [];
  if (pageCount > 1) summary.push(`第 ${count(currentPage)} / ${count(pageCount)} 页`);
  if (!legacy) summary.push(`共 ${count(page.total)} 行明细`);
  get("trace-page-summary").textContent = summary.join(" · ");
  get("trace-rows-loading").hidden = !page.loading;
  get("trace-rows-message").textContent = page.error;
  get("trace-rows-error").hidden = !page.error;
  const rows = importId === null ? stored.slice(page.offset, page.offset + tracePageSize) : page.rows || [];
  const active = rows.find((example) => example.row === traceExample?.row) || rows[0];
  const list = get("trace-examples");
  list.hidden = page.loading || Boolean(page.error);
  list.classList.toggle("paged", rows.length > 10);
  const scroll = list.scrollTop;
  const buttons = rows.map((example) => {
    const button = element("button", "trace-example");
    button.type = "button";
    button.dataset.traceRow = String(example.row);
    button.setAttribute("aria-pressed", String(example === active));
    button.append(element("span", "", `第 ${example.row} 行`), element("span", `trace-outcome ${example.outcome}`, traceOutcomes[example.outcome]));
    button.addEventListener("click", () => {
      renderTraceFields(example);
      for (const button of list.children) button.setAttribute("aria-pressed", String(button.dataset.traceRow === String(example.row)));
    });
    return button;
  });
  if (buttons.length) {
    list.replaceChildren(...buttons);
    list.scrollTop = scroll;
  } else {
    showEmpty(list, "这批暂无可查看的清洗明细。");
  }
  renderTraceFields(active);
}

function traceValue(value, cents = false) {
  if (value === null || value === undefined) return "（空）";
  if (typeof value === "string") return JSON.stringify(value);
  return `${value}${cents ? " 分" : ""}`;
}

function renderTraceFields(example) {
  traceExample = example;
  get("trace-detail").hidden = !example;
  if (!example) return;
  get("trace-selected-title").textContent = `第 ${example.row} 行 · ${traceOutcomes[example.outcome]}`;
  get("trace-selected-reason").textContent = example.reason;
  get("trace-selected-reason").classList.toggle("rejected", example.outcome === "rejected");
  const target = get("trace-field-list");
  const changedOnly = get("trace-show-changes").checked;
  const fields = changedOnly ? example.fields.filter((field) => field.changed || field.invalid) : example.fields;
  if (!fields.length) {
    showEmpty(target, changedOnly ? "本行没有变化字段。取消勾选即可查看全部字段。" : "本行没有可展示的字段明细。");
    return;
  }
  const table = element("table", "trace-table");
  const thead = element("thead");
  const headings = element("tr");
  for (const text of ["原始字段和值", "清洗后字段和值", "处理规则"]) {
    const th = element("th", "", text);
    th.scope = "col";
    headings.append(th);
  }
  thead.append(headings);
  const tbody = element("tbody");
  for (const field of fields) {
    const row = element("tr", field.invalid ? "invalid" : field.changed ? "changed" : "");
    const original = element("td");
    original.append(element("code", "trace-field-key", field.source || "原始字段缺失"), element("code", "trace-field-value", traceValue(field.before)));
    const canonical = element("td");
    canonical.append(element("code", "trace-field-key", field.target), element("code", "trace-field-value", traceValue(field.after, field.target.endsWith("_cents"))));
    const rule = element("td");
    rule.append(element("span", "trace-rule-label", field.label), document.createTextNode(field.rule));
    if (field.invalid || field.changed) rule.append(element("span", "trace-field-flag", field.invalid ? "校验未通过" : "已转换"));
    row.append(original, canonical, rule);
    tbody.append(row);
  }
  table.append(thead, tbody);
  target.replaceChildren(table);
}

function renderDocuments(target, records) {
  if (!records.length) {
    showEmpty(target, "知识库中还没有可用文档。");
    return;
  }
  const items = records.map((record) => {
    const button = element("button", "document-row");
    button.type = "button";
    const glyph = element("span", "tile-icon cyan");
    glyph.append(icon("file"));
    const label = element("span", "document-label");
    label.append(element("strong", "", record.title), element("small", "", record.source));
    button.append(glyph, label, icon("chevron"));
    button.addEventListener("click", () => openDocument(record));
    return button;
  });
  target.replaceChildren(...items);
}

async function openDocument(record) {
  const version = ++documentRequest;
  const dialog = get("document-dialog");
  get("document-dialog-title").textContent = record.title;
  get("document-dialog-source").textContent = record.source;
  get("document-dialog-body").textContent = "正在打开文档…";
  dialog.showModal();
  try {
    const doc = await request(`/api/documents/${encodeURIComponent(record.id)}`);
    if (version === documentRequest && dialog.open) {
      const origin = [doc.source, formatDate(doc.updated_at)].filter(Boolean).join(" · ");
      get("document-dialog-source").textContent = origin;
      get("document-dialog-body").textContent = doc.content;
    }
  } catch (error) {
    if (version === documentRequest && dialog.open) get("document-dialog-body").textContent = error.message;
  }
}

async function refreshStatus() {
  const version = ++refreshing;
  try {
    const status = await request("/api/status");
    if (version !== refreshing) return;
    const state = get("model-state");
    state.classList.toggle("is-ready", !!browserDemo || !!status.configured);
    state.classList.toggle("needs-config", !browserDemo && !status.configured);
    if (browserDemo) {
      get("model-state-label").textContent = "在线演示 · 刷新后重置";
      get("ask-model-name").textContent = "浏览器本地计算";
    } else {
      get("model-state-label").textContent = status.configured ? `千问 · ${status.model}` : "千问待配置";
      get("ask-model-name").textContent = status.model ? `阿里云百炼 · ${status.model}` : "阿里云百炼";
    }
    const data = status.data;
    workflowStatus = { configured: status.configured, model: status.model, syncMode: status.sync_mode, import: data.last_import };
    renderWorkflowOverview();
    get("metric-revenue").textContent = yuan.format(data.revenue);
    get("metric-orders").textContent = number.format(data.orders);
    get("metric-completed").textContent = number.format(data.completed);
    get("metric-regions").textContent = number.format(data.regions);
    if (data.date_min && data.date_max) {
      get("data-scope").textContent = data.date_min === data.date_max ? data.date_min : `${data.date_min} 至 ${data.date_max}`;
    }
    const live = status.sync_mode === "live";
    get("sync-heading").textContent = live ? "同步业务系统" : "同步模拟业务系统";
    get("sync-description").textContent = live ? "从已配置的业务系统读取最新订单。" : "拉取内置的样例销售订单，演示数据接入流程。";
    get("sync-label").textContent = live ? "同步业务订单" : "同步样例订单";
    renderChart(data.monthly || []);
    renderRecent(data);
    renderImport(data.last_import);
    const documents = status.documents || [];
    get("document-count").textContent = `共 ${number.format(documents.length)} 份`;
    renderDocuments(get("documents"), documents);
    renderDocuments(get("overview-documents"), documents.slice(0, 3));
    get("global-error").hidden = true;
  } catch (error) {
    if (version !== refreshing) return;
    const notice = get("global-error");
    notice.querySelector("span").textContent = error.message;
    notice.hidden = false;
  }
}

function setNotice(target, message, failure = false) {
  target.textContent = message;
  target.classList.toggle("notice-error", failure);
  target.hidden = !message;
}

function encodeFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
    reader.onerror = () => reject(new Error("无法读取文件，请重新选择。"));
    reader.readAsDataURL(file);
  });
}

async function importOrders(file) {
  const sync = get("sync-orders");
  const upload = get("import-orders");
  const notice = get("order-action-status");
  sync.disabled = true;
  upload.disabled = true;
  setNotice(notice, file ? "正在处理订单文件…" : "正在同步订单…");
  try {
    const result = file
      ? await request("/api/import/orders", { filename: file.name, content_b64: await encodeFile(file) })
      : await request("/api/sync", {});
    const job = result.import;
    await refreshStatus();
    renderImport(job, true);
    setNotice(notice, `处理完成。收到 ${job.received} 条，新增或更新 ${job.accepted} 条，${job.duplicates} 条重复，${job.rejected} 条校验失败。`);
  } catch (error) {
    setNotice(notice, error.message, true);
  } finally {
    sync.disabled = false;
    upload.disabled = false;
  }
}

function showImportProgress(notices, headline, entries, failed = false) {
  for (const notice of notices) {
    setNotice(notice, headline, failed);
    if (entries.length) {
      const list = element("ul", "import-feedback");
      for (const entry of entries) list.append(element("li", entry.failed ? "failed" : "", entry.message));
      notice.append(list);
    }
  }
}

async function importDocuments(files) {
  const buttons = [get("import-document"), get("data-import-documents")];
  const notices = [get("document-action-status"), get("data-document-status")];
  const entries = [];
  let successful = 0;
  for (const button of buttons) button.disabled = true;
  try {
    for (const [index, file] of files.entries()) {
      showImportProgress(notices, `正在处理 ${index + 1} / ${files.length}：${file.name}`, entries);
      try {
        if (file.size > fileSizeLimit) throw new Error("单个文档超过 10 MiB。");
        const result = await request("/api/import/documents", { filename: file.name, content_b64: await encodeFile(file) });
        successful += 1;
        entries.push({ failed: false, message: `已入库 · ${file.name} → ${result.document.title}` });
      } catch (error) {
        entries.push({ failed: true, message: `导入失败 · ${file.name} · ${error.message}` });
      }
    }
    if (successful) await refreshStatus();
    showImportProgress(notices, `文档处理完成，${successful} 份已入库，${files.length - successful} 份失败。`, entries, !successful);
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

function imagePreview(container, image, description = "") {
  container.replaceChildren(icon("image"));
  const path = `/api/images/${encodeURIComponent(image.id)}/preview`;
  if (image.preview_url !== path) return;
  const picture = element("img");
  picture.alt = description;
  if (!description) picture.loading = "lazy";
  picture.addEventListener("error", () => picture.remove(), { once: true });
  picture.src = browserDemo ? browserDemo.imageUrl(image.id) : path;
  container.append(picture);
}

function renderImageFilters() {
  const filter = get("image-filter");
  const previous = filter.value;
  const tags = [...new Set(imageLibrary.flatMap((image) => image.tags))].sort((left, right) => left.localeCompare(right, "zh-CN"));
  filter.replaceChildren(new Option("全部标签", "all"), new Option("未打标签", "untagged"), ...tags.map((tag) => new Option(tag, `tag:${tag}`)));
  if ([...filter.options].some((option) => option.value === previous)) filter.value = previous;
}

function imageReviewState(image) {
  if (image.review_status === "reviewed") return "reviewed";
  if (image.review_status === "pending" || image.business_sources?.length) return "pending";
  return "none";
}

function imageReviewPill(image) {
  const state = imageReviewState(image);
  return element("span", `review-pill ${state}`, imageReviewLabels[state]);
}

function renderImageCard(image) {
  const card = element("article", "image-card");
  const preview = element("div", "image-preview");
  imagePreview(preview, image);
  const details = element("div", "image-card-info");
  const metadata = element("div", "image-card-meta");
  metadata.append(element("p", "", `${image.width} × ${image.height}`), imageReviewPill(image));
  const businesses = [...new Set((image.business_sources || []).map((source) => source.source_system))];
  const origin = businesses.length ? `业务系统 · ${businesses.join("、")}` : "本机上传";
  details.append(element("h3", "", image.filename), metadata, element("p", "", origin));
  if (image.tags.length) {
    const list = element("ul", "tag-list");
    for (const tag of image.tags) {
      const item = element("li");
      item.append(element("span", "tag-pill", tag));
      list.append(item);
    }
    details.append(list);
  } else {
    const list = element("div", "tag-list");
    list.append(element("span", "tag-pill empty-tag", "未保存正式标签"));
    details.append(list);
  }
  const edit = element("button", "button button-outline");
  edit.type = "button";
  edit.dataset.imageId = image.id;
  edit.setAttribute("aria-label", `编辑 ${image.filename} 的标签`);
  edit.append(icon("tag"), document.createTextNode(imageReviewState(image) === "pending" ? "复核标签" : "编辑标签"));
  edit.addEventListener("click", () => openImageEditor(image));
  details.append(edit);
  card.append(preview, details);
  return card;
}

function renderImages() {
  if (!imageLibrary) return;
  const keyword = get("image-search").value.trim().toLocaleLowerCase("zh-CN");
  const tag = get("image-filter").value;
  const review = get("image-review-filter").value;
  const visible = imageLibrary.filter((image) => {
    const matchesTag = tag === "all" || (tag === "untagged" ? !image.tags.length : image.tags.includes(tag.slice(4)));
    const matchesReview = review === "all" || review === imageReviewState(image);
    const sources = (image.business_sources || []).flatMap((source) => [source.source_system, source.external_id]);
    const searchable = [image.filename, ...image.tags, ...(image.business_tags || []), ...(image.suggested_tags || []), ...sources];
    return matchesTag && matchesReview && searchable.some((value) => String(value).toLocaleLowerCase("zh-CN").includes(keyword));
  });
  const formatted = number.format(visible.length);
  get("image-count").textContent = visible.length === imageLibrary.length ? `共 ${formatted} 张` : `显示 ${formatted} / ${number.format(imageLibrary.length)} 张`;
  const gallery = get("image-gallery");
  if (visible.length) gallery.replaceChildren(...visible.map(renderImageCard));
  else showEmpty(gallery, imageLibrary.length ? "没有符合条件的图片。" : "上传第一张业务图片，开始添加标签。");
}

async function refreshImages() {
  const version = ++imageLoad;
  const errorBox = get("image-load-error");
  const triggers = [get("image-retry"), get("image-refresh")];
  for (const trigger of triggers) trigger.disabled = true;
  try {
    const result = await request("/api/images");
    if (version !== imageLoad) return false;
    imageLibrary = result.images;
    renderImageFilters();
    renderImages();
    errorBox.hidden = true;
    return true;
  } catch (error) {
    if (version !== imageLoad) return false;
    errorBox.querySelector("span").textContent = error.message;
    errorBox.hidden = false;
    if (!imageLibrary) showEmpty(get("image-gallery"), "暂时无法读取图片。");
    return false;
  } finally {
    if (version === imageLoad) for (const trigger of triggers) trigger.disabled = false;
  }
}

function updateImages(changed) {
  const existing = imageLibrary || [];
  const replacements = new Map(changed.map((image) => [image.id, image]));
  const existingIds = new Set(existing.map((image) => image.id));
  const added = [...replacements.values()].filter((image) => !existingIds.has(image.id)).reverse();
  imageLibrary = [...added, ...existing.map((image) => replacements.get(image.id) || image)];
  imageLoad += 1;
  get("image-retry").disabled = false;
  get("image-refresh").disabled = false;
  get("image-load-error").hidden = true;
  renderImageFilters();
  renderImages();
}

async function uploadImages(files) {
  const button = get("image-upload");
  const notices = [get("image-upload-status")];
  const entries = [];
  const uploaded = [];
  button.disabled = true;
  try {
    for (const [index, file] of files.entries()) {
      showImportProgress(notices, `正在上传 ${index + 1} / ${files.length}：${file.name}`, entries);
      try {
        if (file.size > fileSizeLimit) throw new Error("单张图片超过 10 MiB。");
        const result = await request("/api/images", { filename: file.name, content_b64: await encodeFile(file) });
        uploaded.push(result.image);
        entries.push({ failed: false, message: `已上传 · ${result.image.filename}` });
      } catch (error) {
        entries.push({ failed: true, message: `上传失败 · ${file.name} · ${error.message}` });
      }
    }
    if (uploaded.length) updateImages(uploaded);
    showImportProgress(notices, `图片上传完成，${uploaded.length} 张成功，${files.length - uploaded.length} 张失败。`, entries, !uploaded.length);
  } finally {
    button.disabled = false;
  }
}

function renderDraftTags() {
  const list = get("image-draft-tags");
  const items = imageEdit.tags.map((tag, index) => {
    const item = element("li");
    const button = element("button", "tag-pill");
    button.type = "button";
    button.setAttribute("aria-label", `移除标签 ${tag}`);
    button.append(element("span", "", tag), icon("close"));
    button.addEventListener("click", () => {
      imageEdit.tags.splice(index, 1);
      renderDraftTags();
      get("image-tag-input").focus();
    });
    item.append(button);
    return item;
  });
  if (!items.length) {
    const item = element("li");
    item.append(element("span", "tag-pill empty-tag", "未打标签"));
    items.push(item);
  }
  list.replaceChildren(...items);
  for (const button of get("image-tags-form").querySelectorAll("[data-candidate-tag]")) {
    button.setAttribute("aria-pressed", String(imageEdit.tags.includes(button.dataset.candidateTag)));
  }
}

function renderImageCandidates(target, tags, emptyMessage) {
  if (!tags.length) {
    target.replaceChildren(element("p", "empty", emptyMessage));
    return;
  }
  const buttons = tags.map((tag) => {
    const button = element("button", "tag-pill candidate-tag");
    button.type = "button";
    button.dataset.candidateTag = tag;
    button.setAttribute("aria-pressed", String(imageEdit.tags.includes(tag)));
    const add = icon("plus");
    add.classList.add("candidate-add");
    const checked = icon("check");
    checked.classList.add("candidate-checked");
    button.append(element("span", "", tag), add, checked);
    button.addEventListener("click", () => {
      if (imageEdit.tags.includes(tag)) imageEdit.tags = imageEdit.tags.filter((selected) => selected !== tag);
      else imageEdit.tags.push(tag);
      renderDraftTags();
    });
    return button;
  });
  target.replaceChildren(...buttons);
}

function renderImageReview() {
  const { image } = imageEdit;
  const origin = get("image-editor-source");
  const sources = image.business_sources || [];
  origin.replaceChildren(imageReviewPill(image));
  if (sources.length) {
    for (const source of sources) origin.append(element("p", "", `业务系统 · ${source.source_system} · ${source.external_id}`));
  } else {
    origin.append(element("p", "", "本机上传"));
  }
  if (imageReviewState(image) === "reviewed" && image.reviewed_at) origin.append(element("p", "", `复核时间 · ${formatDate(image.reviewed_at)}`));
  renderImageCandidates(get("image-business-tags"), image.business_tags || [], "暂无来自业务系统的标签。");
  renderImageCandidates(get("image-suggested-tags"), image.suggested_tags || [], "暂无千问建议。");
  const suggestionInfo = [image.suggested_model, formatDate(image.suggested_at)].filter(Boolean);
  get("image-suggest-meta").textContent = suggestionInfo.join(" · ");
  get("image-suggest-meta").hidden = !suggestionInfo.length;
  get("image-editor-title").textContent = imageReviewState(image) === "pending" ? "复核图片标签" : "编辑图片标签";
}

function collectImageTags(commitTail) {
  if (!imageEdit || imageEdit.busy) return;
  const input = get("image-tag-input");
  const values = input.value.split(tagSeparators);
  if (!commitTail && values.length < 2) return;
  input.value = commitTail ? "" : values.pop();
  imageEdit.tags = [...new Set([...imageEdit.tags, ...values.map((tag) => tag.trim()).filter(Boolean)])];
  renderDraftTags();
}

function syncImageEditorControls() {
  const { busy, stale, image } = imageEdit;
  const locked = Boolean(busy);
  const saveText = imageReviewState(image) === "pending" ? "确认复核并保存" : "保存标签";
  get("image-tag-input").disabled = locked;
  get("image-add-tag").disabled = locked;
  get("image-save-tags").disabled = locked || stale;
  get("image-save-tags").textContent = busy === "save" ? "保存中…" : saveText;
  get("image-suggest-tags").disabled = locked || stale;
  get("image-suggest-label").textContent = busy === "suggest" ? "生成中…" : "千问生成建议";
  get("image-reload-tags").hidden = !stale;
  get("image-reload-tags").disabled = locked;
  get("image-reload-tags").textContent = busy === "reload" ? "读取中…" : "重新读取标签";
  for (const button of get("image-tags-form").querySelectorAll("button.tag-pill")) button.disabled = locked;
}

function openImageEditor(image) {
  imageEdit = { image, tags: [...image.tags], busy: "", stale: false };
  get("image-editor-name").textContent = image.filename;
  imagePreview(get("image-editor-preview"), image, image.filename);
  get("image-tag-input").value = "";
  setNotice(get("image-edit-error"), "");
  setNotice(get("image-suggest-status"), "");
  renderImageReview();
  renderDraftTags();
  syncImageEditorControls();
  get("image-editor").showModal();
  get("image-tag-input").focus();
}

async function suggestImageTags() {
  const edit = imageEdit;
  if (!edit || edit.busy || edit.stale) return;
  edit.busy = "suggest";
  syncImageEditorControls();
  setNotice(get("image-suggest-status"), "");
  setNotice(get("image-edit-error"), "");
  try {
    const result = await request(`/api/images/${encodeURIComponent(edit.image.id)}/suggest`, { revision: edit.image.revision });
    updateImages([result.image]);
    if (imageEdit !== edit || !get("image-editor").open) return;
    edit.image = result.image;
    renderImageReview();
    setNotice(get("image-suggest-status"), "建议已生成。请选择适用的标签，再确认保存。");
  } catch (error) {
    if (imageEdit !== edit || !get("image-editor").open) return;
    edit.stale = error.status === 409;
    if (edit.stale) setNotice(get("image-edit-error"), "图片标签已有更新，请重新读取后核对。", true);
    else setNotice(get("image-suggest-status"), error.message, true);
  } finally {
    edit.busy = "";
    if (imageEdit === edit && get("image-editor").open) {
      syncImageEditorControls();
      if (!edit.stale) get("image-suggest-tags").focus();
      else get("image-reload-tags").focus();
    }
  }
}

async function saveImageTags(event) {
  event.preventDefault();
  const edit = imageEdit;
  if (!edit || edit.busy || edit.stale) return;
  collectImageTags(true);
  edit.busy = "save";
  syncImageEditorControls();
  setNotice(get("image-edit-error"), "");
  try {
    const reviewing = imageReviewState(edit.image) === "pending";
    const payload = { tags: edit.tags, revision: edit.image.revision };
    if (reviewing) payload.review = true;
    const result = await request(`/api/images/${encodeURIComponent(edit.image.id)}/tags`, payload);
    updateImages([result.image]);
    if (imageEdit === edit && get("image-editor").open) {
      get("image-editor").close();
      const nextFocus = [...get("image-gallery").querySelectorAll("[data-image-id]")].find((button) => button.dataset.imageId === edit.image.id);
      (nextFocus || get("image-search")).focus();
    }
    const message = reviewing ? `已复核并保存 ${result.image.filename} 的标签。` : `已保存 ${result.image.filename} 的标签。`;
    setNotice(get("image-tag-status"), message);
  } catch (error) {
    if (imageEdit !== edit || !get("image-editor").open) return;
    edit.stale = error.status === 409;
    const message = edit.stale ? "图片标签已有更新，请重新读取后核对。" : error.message;
    setNotice(get("image-edit-error"), message, true);
  } finally {
    edit.busy = "";
    if (imageEdit === edit && get("image-editor").open) syncImageEditorControls();
  }
}

async function reloadImageTags() {
  const edit = imageEdit;
  if (!edit || edit.busy) return;
  edit.busy = "reload";
  syncImageEditorControls();
  const loaded = await refreshImages();
  if (imageEdit !== edit || !get("image-editor").open) return;
  edit.busy = "";
  const latest = loaded && imageLibrary.find((item) => item.id === edit.image.id);
  if (latest) {
    const added = edit.tags.filter((tag) => !edit.image.tags.includes(tag));
    const removed = new Set(edit.image.tags.filter((tag) => !edit.tags.includes(tag)));
    edit.image = latest;
    edit.tags = [...new Set([...latest.tags.filter((tag) => !removed.has(tag)), ...added])];
    edit.stale = false;
    renderImageReview();
    renderDraftTags();
    setNotice(get("image-edit-error"), "");
    setNotice(get("image-suggest-status"), "");
  } else {
    setNotice(get("image-edit-error"), "未能读取最新标签，请重试。", true);
  }
  syncImageEditorControls();
  if (latest) get("image-tag-input").focus();
}

function renderAnswerText(target, text) {
  const paragraphs = String(text).trim().split(/\r?\n\s*\r?\n/);
  const content = paragraphs.map((paragraph) => {
    const section = element("p");
    const plain = paragraph.replace(/^#{1,6}\s+/gm, "");
    let cursor = 0;
    for (const match of plain.matchAll(/\*\*([^*\n]+)\*\*|`([^`\n]+)`/g)) {
      section.append(document.createTextNode(plain.slice(cursor, match.index)));
      section.append(element(match[1] ? "strong" : "code", "", match[1] || match[2]));
      cursor = match.index + match[0].length;
    }
    section.append(document.createTextNode(plain.slice(cursor)));
    return section;
  });
  target.replaceChildren(...content);
}

function renderAnswer(answer) {
  renderAnswerText(get("answer-text"), answer.answer);
  const label = get("answer-type");
  label.textContent = Object.hasOwn(kinds, answer.kind) ? kinds[answer.kind] : "查询完成";
  label.hidden = false;
  const columns = answer.columns || [];
  const rows = answer.rows || [];
  get("answer-result").hidden = !columns.length;
  renderTable(get("answer-table"), columns, rows, "在所选条件下未查到记录。");
  const sources = (answer.sources || []).map((source) => {
    const block = element("article", "source-card");
    const origin = [source.source, source.locator].filter(Boolean).join(" · ");
    block.append(element("strong", "", source.title), element("small", "", origin), element("p", "", source.excerpt));
    return block;
  });
  get("sources-list").replaceChildren(...sources);
  get("answer-sources").hidden = !sources.length;
  get("answer-query").hidden = !answer.sql;
  get("answer-query").open = false;
  get("answer-sql").textContent = answer.sql || "";
  get("answer-content").hidden = false;
}

async function ask(question) {
  const value = question.trim();
  if (!value || asking) return;
  asking = true;
  if (window.location.hash !== "#ask") window.location.hash = "ask";
  get("ask-question").value = value;
  get("answer-question").textContent = value;
  get("answer-panel").hidden = false;
  get("answer-progress").hidden = false;
  get("answer-error").hidden = true;
  get("answer-content").hidden = true;
  get("answer-type").hidden = true;
  const triggers = document.querySelectorAll("[data-question], #run-query, #hero-form button");
  for (const trigger of triggers) trigger.disabled = true;
  try {
    renderAnswer(await request("/api/ask", { question: value }));
  } catch (error) {
    setNotice(get("answer-error"), error.message, true);
  } finally {
    get("answer-progress").hidden = true;
    for (const trigger of triggers) trigger.disabled = false;
    asking = false;
  }
}

function linkUpload(trigger, input, callback) {
  get(trigger).addEventListener("click", () => get(input).click());
  get(input).addEventListener("change", (event) => {
    const [file] = event.target.files;
    event.target.value = "";
    if (file) callback(file);
  });
}

function workflowStageContent(stage) {
  const sources = workflow?.sources;
  const value = (key) => number.format(sources?.[key] || 0);
  const sourceCounts = sources ? `${value("orders")} 条订单、${value("documents")} 份业务文档、${value("images")} 张图片` : "业务订单、文档和图片";
  const intake = workflowStatus?.import;
  const entry = workflowStatus?.syncMode === "live" ? "同步已连接的业务系统，或导入订单 CSV。" : "同步内置样例，或导入业务系统导出的订单 CSV。";
  const model = workflowStatus?.configured ? `已配置 ${workflowStatus.model}。` : "可查看当前服务配置。";
  const stages = {
    sources: ["数据来源", `当前工作台汇集${sourceCounts}。`, [["订单记录", "查看已入库订单", "#data"], ["业务文档", "查看知识库", "#knowledge"], ["业务图片", "查看图片来源与标签", "#images"]]],
    intake: ["同步接入", intake ? `${entry} 最近一次接收 ${number.format(intake.received)} 行。` : entry, [["接入与导入", "同步订单或选择 CSV", "#data"], ["导入文件", "上传业务文档", "#knowledge"], ["图片接入", "查看业务系统图片接口", "#images"]]],
    production: ["数据生产", "整理结构化记录、解析业务文档，并复核图片标签。", productionStageLinks],
    datasets: ["数据集管理", "将本机数据生成固定版本，查看实际样本并按用途导出。", [["生成数据集", "选择清洗后订单、知识语料等用途", "#dataset-build-panel"]]],
    delivery: ["数据集交付", "登记指定版本，下载对应 JSONL 文件。", [["查看交付记录", "按版本核对交付文件", "#dataset-delivery-panel"], ["选择数据集版本", "预览后登记交付", "#datasets"]]],
    training: ["模型开发与训练", "从 SFT 数据集准备训练用 JSONL 与配置清单。", [["查看训练材料", "下载训练用文件", "#dataset-training-panel"], ["选择 SFT 版本", "准备训练材料", "#datasets"]]],
    evaluation: ["能力评测", "使用标准答案对照千问实际作答，记录通过率和典型案例。", [["运行评测", "选择已经生成的评测集", "#evaluation"]]],
    deployment: ["业务部署", `当前服务入口为 ${window.location.origin}。${model}`, [["智能问数", "用订单与知识库回答业务问题", "#ask"], ["图片标签", "在工作台复核图片", "#images"], ["查看服务状态", "读取当前服务响应", "/api/status"]]],
  };
  if (browserDemo) {
    stages.evaluation = ["能力评测", "查看已保存的千问作答，逐题对照参考答案。", [["回放评测", "查看示例题与指标", "#evaluation"]]];
    stages.deployment = ["业务部署", "在线演示运行在浏览器中。下载源码可以在本机运行完整服务。", [
      ["智能问数", "查询订单和业务口径", "#ask"], ["图片标签", "用自己的百炼账号生成建议", "#images"],
      ["GitHub 仓库", "查看完整代码和启动说明", browserDemo.repository],
    ]];
  }
  return stages[stage];
}

function renderWorkflowOverview() {
  const data = workflow;
  const source = data?.sources;
  const latest = workflowStatus?.import;
  const summaries = {
    sources: source ? `${number.format(source.orders)} 条订单 · ${number.format(source.documents)} 份文档 · ${number.format(source.images)} 张图片` : "—",
    intake: latest ? `最近接入 ${number.format(latest.received)} 行` : "同步或文件导入",
    production: source ? `${number.format(source.reviewed_images)} 张图片已复核` : "清洗、解析与标注",
    datasets: data ? `${number.format(data.datasets.length)} 个版本` : "—",
    delivery: data ? `${number.format(data.deliveries.length)} 条交付记录` : "—",
    training: data ? `${number.format(data.training.length)} 份训练材料` : "—",
    evaluation: data ? `${number.format(data.evaluations.length)} 次评测` : "—",
    deployment: "当前工作台入口",
  };
  for (const item of document.querySelectorAll("[data-workflow-summary]")) item.textContent = summaries[item.dataset.workflowSummary];
  const [title, text, destinations] = workflowStageContent(workflowStage);
  const links = element("div", "workflow-links");
  for (const [caption, detail, url] of destinations) {
    const link = element("a", "workflow-link");
    link.href = url;
    if (url === "/api/status" || url === browserDemo?.repository) {
      link.target = "_blank";
      link.rel = "noopener";
    }
    const wording = element("span");
    wording.append(element("strong", "", caption), element("small", "", detail));
    link.append(wording, icon("chevron"));
    links.append(link);
  }
  get("workflow-stage-detail").replaceChildren(element("h3", "", title), element("p", "", text), links);
  get("workflow-refresh").disabled = workflowLoading;
  get("workflow-refresh-label").textContent = workflowLoading ? "正在刷新…" : "刷新进度";
}

function renderWorkflowError() {
  const current = document.querySelector("[data-view]:not([hidden])")?.dataset.view;
  get("workflow-error-message").textContent = workflowError;
  get("workflow-error").hidden = !workflowError || !workflowViews.has(current);
}

function renderWorkflow() {
  renderWorkflowOverview();
  renderWorkflowDatasets();
  renderWorkflowEvaluations();
  renderWorkflowError();
}

async function refreshWorkflow() {
  const version = ++workflowLoad;
  workflowLoading = true;
  renderWorkflow();
  try {
    const data = await request("/api/workflow");
    if (version !== workflowLoad) return;
    workflow = data;
    workflowError = "";
  } catch (error) {
    if (version !== workflowLoad) return;
    workflowError = error.message;
  } finally {
    if (version === workflowLoad) {
      workflowLoading = false;
      renderWorkflow();
    }
  }
}

function artifactLink(link, value) {
  if (browserDemo) return browserDemo.attachDownload(link, value);
  if (typeof value !== "string" || !value || !URL.canParse(value, window.location.origin)) return false;
  const url = new URL(value, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) return false;
  link.href = url.pathname + url.search;
  return true;
}

function datasetMeta(item) {
  return [item.version ? `版本 ${item.version}` : "", Number.isFinite(item.count) ? `${number.format(item.count)} 条` : "", formatDate(item.created_at)].filter(Boolean).join(" · ");
}

function renderWorkflowReceipts(id, items, training) {
  const target = get(id);
  if (!items.length) {
    showEmpty(target, training ? "选择一个 SFT 版本后可准备训练材料。" : "选择数据集并登记后即可查看交付记录。");
    return;
  }
  target.replaceChildren(...items.map((item) => {
    const row = element("article", "workflow-list-item");
    const status = training && item.status === "prepared" ? "已准备 · " : "";
    row.append(element("strong", "", item.dataset_name), element("small", "", status + datasetMeta(item)));
    const links = element("div", "workflow-artifact-actions");
    const download = element("a", "button button-outline", "下载 JSONL");
    download.download = "";
    if (artifactLink(download, item.download_url)) links.append(download);
    if (training) {
      const manifest = element("a", "button button-outline", "训练清单");
      manifest.download = "";
      if (artifactLink(manifest, item.manifest_url)) links.append(manifest);
    }
    if (links.childElementCount) row.append(links);
    return row;
  }));
}

function renderDatasetKind() {
  const selected = get("dataset-kind").value;
  get("dataset-kind-help").textContent = datasetKinds[selected][1];
}

function renderWorkflowDatasets() {
  const datasets = workflow?.datasets || [];
  const active = datasets.find((item) => String(item.id) === selectedDataset) || datasets[0];
  selectedDataset = active ? String(active.id) : null;
  const target = get("dataset-list");
  get("dataset-list-count").textContent = workflow ? `共 ${number.format(datasets.length)} 个版本` : "";
  if (datasets.length) {
    target.replaceChildren(...datasets.map((item) => {
      const button = element("button", "workflow-list-item");
      button.type = "button";
      button.dataset.datasetId = String(item.id);
      button.setAttribute("aria-pressed", String(item === active));
      button.append(element("strong", "", item.name), element("small", "", datasetMeta(item)));
      button.addEventListener("click", () => {
        selectedDataset = String(item.id);
        renderWorkflowDatasets();
        [...target.children].find((candidate) => candidate.dataset.datasetId === selectedDataset)?.focus();
      });
      return button;
    }));
  } else {
    showEmpty(target, workflowLoading ? "正在读取数据集版本…" : "生成后可查看已保存的数据集版本。");
  }
  const preview = get("dataset-preview");
  const busy = ["dataset", "delivery", "training"].some((key) => workflowBusy.has(key));
  get("dataset-build").disabled = busy;
  get("dataset-kind").disabled = busy;
  get("dataset-artifact-actions").hidden = !active;
  if (!active) {
    get("dataset-preview-description").textContent = "选择一个版本查看样本。";
    preview.replaceChildren();
  } else {
    const kind = datasetKinds[active.kind]?.[0];
    get("dataset-preview-description").textContent = [active.name, kind !== active.name ? kind : null, datasetMeta(active)].filter(Boolean).join(" · ");
    get("dataset-download").hidden = !artifactLink(get("dataset-download"), active.download_url);
    get("dataset-deliver").disabled = busy;
    get("dataset-training").hidden = active.kind !== "sft";
    get("dataset-training").disabled = busy;
    get("dataset-review-link").hidden = active.kind !== "evaluation";
    if (active.preview?.length) preview.replaceChildren(element("pre", "workflow-json", JSON.stringify(active.preview, null, 2)));
    else showEmpty(preview, "该版本没有样本预览。");
  }
  renderWorkflowReceipts("dataset-delivery-list", workflow?.deliveries || [], false);
  renderWorkflowReceipts("dataset-training-list", workflow?.training || [], true);
}

function workflowFieldValue(value) {
  if (value === null || value === undefined) return "—";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function renderEvaluationCase(item) {
  const record = element("article", "workflow-case");
  const heading = element("div", "workflow-case-header");
  const result = item.error ? "运行错误" : item.passed ? "通过" : "未通过";
  heading.append(element("h3", "", item.question), element("span", `trace-outcome${result === "通过" ? "" : " rejected"}`, result));
  const answers = element("div", "workflow-answers");
  for (const [label, value] of [["预期答案", item.expected], ["千问实际回答", item.predicted]]) {
    const answer = element("div");
    answer.append(element("strong", "", label), element("p", "", workflowFieldValue(value)));
    answers.append(answer);
  }
  record.append(heading, answers);
  if (item.error) record.append(element("p", "workflow-case-error", item.error));
  return record;
}

function renderWorkflowEvaluations() {
  const datasets = (workflow?.datasets || []).filter((item) => item.kind === "evaluation");
  const selector = get("evaluation-dataset");
  selector.replaceChildren(...(datasets.length ? datasets.map((item) => new Option(`${item.name} · ${datasetMeta(item)}`, String(item.id))) : [new Option("请先生成评测集", "")]));
  if (datasets.some((item) => String(item.id) === selectedEvaluationDataset)) selector.value = selectedEvaluationDataset;
  selectedEvaluationDataset = selector.value || null;
  const busy = workflowBusy.has("evaluation");
  selector.disabled = busy || !datasets.length;
  get("evaluation-run").disabled = busy || !datasets.length;
  const runs = workflow?.evaluations || [];
  const current = runs.find((item) => String(item.id) === selectedEvaluation) || runs[0];
  selectedEvaluation = current ? String(current.id) : null;
  const history = get("evaluation-history");
  history.replaceChildren(...runs.map((item) => new Option(`${item.dataset_name} · ${datasetMeta(item)}`, String(item.id))));
  history.value = selectedEvaluation || "";
  get("evaluation-history-control").hidden = runs.length <= 1;
  const result = get("evaluation-cases");
  const scores = get("evaluation-scores");
  scores.replaceChildren();
  if (!current) {
    get("evaluation-result-description").textContent = "";
    showEmpty(result, workflowLoading ? "正在读取评测记录…" : "运行评测后可查看指标和逐题结果。");
    return;
  }
  get("evaluation-result-description").textContent = [current.dataset_name, datasetMeta(current), current.model].filter(Boolean).join(" · ");
  const errorCount = Array.isArray(current.errors) ? current.errors.length : current.errors;
  const scoreRows = [["题目数", current.total, number], ["通过数", current.passed, number], ["准确率", current.accuracy, percent], ["精确率", current.precision, percent], ["召回率", current.recall, percent], ["F1", current.f1, percent], ["运行错误", errorCount, number]];
  for (const [label, value, format] of scoreRows) {
    const score = element("div", "import-stat");
    score.append(element("span", "", label), element("strong", "", Number.isFinite(value) ? format.format(value) : "—"));
    scores.append(score);
  }
  if (current.results?.length) result.replaceChildren(...current.results.map(renderEvaluationCase));
  else showEmpty(result, "该次评测没有逐题结果。");
}

async function runWorkflowAction(key, path, payload, noticeId, collection, field, progress, success) {
  if (workflowBusy.has(key)) return;
  const notice = get(noticeId);
  workflowBusy.add(key);
  setNotice(notice, progress);
  renderWorkflow();
  try {
    const response = await request(path, payload);
    const item = response[field];
    if (!item || item.id === undefined || item.id === null) throw new Error("服务未返回操作记录，请刷新后查看。");
    if (!workflow) workflow = { sources: null, datasets: [], deliveries: [], training: [], evaluations: [] };
    workflow[collection] = [item, ...workflow[collection].filter((existing) => String(existing.id) !== String(item.id))];
    if (collection === "datasets") selectedDataset = String(item.id);
    if (collection === "evaluations") selectedEvaluation = String(item.id);
    workflowLoad += 1;
    workflowLoading = false;
    setNotice(notice, success);
    if (!workflow.sources || workflowError) refreshWorkflow();
  } catch (error) {
    setNotice(notice, error.message, true);
  } finally {
    workflowBusy.delete(key);
    renderWorkflow();
  }
}

for (const button of document.querySelectorAll("[data-workflow-stage]")) {
  button.addEventListener("click", () => {
    workflowStage = button.dataset.workflowStage;
    for (const stage of document.querySelectorAll("[data-workflow-stage]")) stage.setAttribute("aria-pressed", String(stage === button));
    renderWorkflowOverview();
  });
}
get("workflow-refresh").addEventListener("click", () => Promise.all([refreshStatus(), refreshWorkflow()]));
get("workflow-retry").addEventListener("click", refreshWorkflow);
get("dataset-kind").addEventListener("change", renderDatasetKind);
get("dataset-build-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const kind = get("dataset-kind").value;
  runWorkflowAction("dataset", "/api/workflow/datasets", { kind }, "workflow-dataset-notice", "datasets", "dataset", "正在生成数据集版本…", "版本已生成，可查看样本或下载。");
});
get("dataset-deliver").addEventListener("click", () => {
  if (selectedDataset) runWorkflowAction("delivery", `/api/workflow/datasets/${encodeURIComponent(selectedDataset)}/deliver`, {}, "workflow-dataset-notice", "deliveries", "delivery", "正在登记交付…", "已登记交付，可在交付记录中下载 JSONL。");
});
get("dataset-training").addEventListener("click", () => {
  if (selectedDataset) runWorkflowAction("training", `/api/workflow/datasets/${encodeURIComponent(selectedDataset)}/training`, {}, "workflow-dataset-notice", "training", "training", "正在准备训练材料…", "训练材料已准备，可下载 JSONL 和训练清单。");
});
get("dataset-review-link").addEventListener("click", () => {
  selectedEvaluationDataset = selectedDataset;
});
get("evaluation-dataset").addEventListener("change", (event) => {
  selectedEvaluationDataset = event.target.value;
});
get("evaluation-history").addEventListener("change", (event) => {
  selectedEvaluation = event.target.value;
  renderWorkflowEvaluations();
  get("evaluation-history").focus();
});
get("evaluation-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!selectedEvaluationDataset) return;
  const item = workflow?.datasets.find((dataset) => String(dataset.id) === selectedEvaluationDataset);
  if (item) runWorkflowAction("evaluation", "/api/workflow/evaluations", { dataset_id: item.id }, "workflow-evaluation-notice", "evaluations", "evaluation",
    browserDemo ? "正在载入示例作答…" : "评测进行中，千问正在逐题作答…",
    browserDemo ? "已回放示例评测，可查看指标和逐题结果。" : "评测已结束，可查看指标与逐题结果。");
});
renderDatasetKind();

const documentPicker = get("document-file");
for (const trigger of [get("import-document"), get("data-import-documents")]) {
  trigger.addEventListener("click", () => documentPicker.click());
}
documentPicker.addEventListener("change", () => {
  const files = Array.from(documentPicker.files);
  documentPicker.value = "";
  if (files.length) importDocuments(files);
});

const imagePicker = get("image-file");
get("image-upload").addEventListener("click", () => imagePicker.click());
imagePicker.addEventListener("change", () => {
  const files = Array.from(imagePicker.files);
  imagePicker.value = "";
  if (files.length) uploadImages(files);
});
get("image-search").addEventListener("input", renderImages);
get("image-filter").addEventListener("change", renderImages);
get("image-review-filter").addEventListener("change", renderImages);
get("image-retry").addEventListener("click", refreshImages);
get("image-refresh").addEventListener("click", refreshImages);
get("image-tags-form").addEventListener("submit", saveImageTags);
get("image-suggest-tags").addEventListener("click", suggestImageTags);
get("image-editor").addEventListener("close", () => {
  if (!get("image-editor").open) imageEdit = null;
});
get("image-reload-tags").addEventListener("click", reloadImageTags);
get("image-add-tag").addEventListener("click", () => {
  collectImageTags(true);
  get("image-tag-input").focus();
});
get("image-tag-input").addEventListener("input", (event) => {
  if (!event.isComposing) collectImageTags(false);
});
get("image-tag-input").addEventListener("compositionend", () => collectImageTags(false));
get("image-tag-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) {
    event.preventDefault();
    collectImageTags(true);
  }
});

window.addEventListener("hashchange", route);
get("reload-status").addEventListener("click", refreshStatus);
get("sync-orders").addEventListener("click", () => importOrders());
get("trace-actual").addEventListener("click", () => selectTraceMode("actual"));
get("trace-demo").addEventListener("click", () => selectTraceMode("demo"));
get("trace-preview-retry").addEventListener("click", loadCleaningPreview);
get("trace-rows-retry").addEventListener("click", loadTracePage);
get("trace-previous-page").addEventListener("click", () => moveTracePage(-1));
get("trace-next-page").addEventListener("click", () => moveTracePage(1));
get("trace-show-changes").addEventListener("change", () => renderTraceFields(traceExample));
for (const button of get("trace-stages").querySelectorAll("[data-trace-stage]")) {
  button.addEventListener("click", () => {
    traceStage = button.dataset.traceStage;
    get("trace-show-changes").checked = traceStage !== "raw";
    renderCleaning();
  });
}
linkUpload("import-orders", "orders-file", importOrders);
for (const form of [get("hero-form"), get("ask-form")]) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    ask(form.elements.question.value);
  });
}
for (const prompt of document.querySelectorAll("[data-question]")) {
  prompt.addEventListener("click", () => ask(prompt.dataset.question));
}
route();
refreshStatus();
