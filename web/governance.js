"use strict";

// The same screens read SQLite over HTTP or the Pages demo's in-memory adapter.
function createGovernance() {
  const modules = {
    standards: ["规范管理", "book", "维护命名、指标口径、质量和安全规范。问答查询只引用已启用的规范。", renderStandards],
    rules: ["治理规则", "sliders", "选择参与质控的检查项。开关只影响质控报告，不改变导入校验和入库结果。", renderRules],
    tags: ["标签适用范围", "tag", "查看每个标签覆盖的图片数，同一张图片可同时有多种来源的标签。", renderTags],
    tests: ["测试库", "check", "用固定样例验证治理规则，包括已停用的规则。测试不会改动业务数据。", renderTests],
    quality: ["数据质控", "monitor", "按启用的规则检查最近一批订单、全部知识文档和图片。", renderQuality],
    insights: ["数据洞察", "chart", "对比最近一批订单的处理结果，查看当前业务资料和各类数据集的最新版本。", renderInsights],
  };
  const categories = ["命名规范", "指标口径", "质量要求", "数据安全"];
  const scopes = ["业务订单", "知识文档", "业务图片", "全部数据"];
  const content = get("gov-content");
  const actions = get("gov-actions");
  const notice = get("gov-notice");
  const dialog = get("gov-dialog");
  const dialogBody = get("gov-dialog-body");
  const mainLink = document.querySelector('[data-nav="governance"]');
  const url = (section) => section === "standards" ? "#governance" : "#governance/" + section;
  let current, catalog, status, images, checks;
  let version = 0;
  let saving = false;
  let testResults = null;
  let filters = { keyword: "", category: "", state: "" };

  function link(text, href, className = "text-link") {
    const node = element("a", className, text);
    node.href = href;
    return node;
  }

  function button(text, fn, className = "subtle-button", symbol) {
    const node = element("button", className, text);
    node.type = "button";
    if (symbol) node.prepend(icon(symbol));
    node.addEventListener("click", fn);
    return node;
  }

  for (const [key, [name, symbol]] of Object.entries(modules)) {
    const item = link(name, url(key), "gov-nav-item");
    item.prepend(icon(symbol));
    get("gov-links").append(item);
    get("gov-mobile").append(item.cloneNode(true));
  }
  mainLink.addEventListener("click", (event) => {
    if (!current || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        !window.matchMedia("(min-width: 736px)").matches) return;
    event.preventDefault();
    const menu = get("gov-links");
    menu.hidden = !menu.hidden;
    mainLink.setAttribute("aria-expanded", String(!menu.hidden));
  });

  function navigate(requested) {
    version++;
    if (dialog.open) dialog.close();
    get("gov-links").hidden = !requested;
    mainLink.setAttribute("aria-expanded", String(!!requested));
    if (!requested) {
      current = null;
      return;
    }
    const section = requested.split("/")[1];
    current = Object.hasOwn(modules, section) ? section : "standards";
    for (const item of document.querySelectorAll(".gov-nav-item")) {
      if (item.hash === url(current)) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
    get("breadcrumb-current").replaceChildren(element("span", "gov-crumb", "数据治理 / "), document.createTextNode(modules[current][0]));
    document.title = modules[current][0] + " · 数据治理 · DataAI";
    get("gov-run").lastChild.textContent = current === "quality" ? "重新质检" : "运行质检";
    window.scrollTo(0, 0);
    refresh();
  }

  async function refresh() {
    const ticket = ++version;
    const reload = get("gov-refresh");
    reload.disabled = true;
    get("gov-panel").hidden = true;
    get("gov-summary").replaceChildren();
    setNotice(notice, "正在读取治理数据…");
    try {
      const [state, snapshot, library] = await Promise.all([
        request("/api/governance"), request("/api/status"), request("/api/images"),
      ]);
      if (ticket !== version) return;
      catalog = state;
      status = snapshot;
      images = library.images;
      setNotice(notice, "");
      render();
    } catch (error) {
      if (ticket === version) setNotice(notice, error.message + " 请点击刷新重试。", true);
    } finally {
      if (ticket === version) reload.disabled = false;
    }
  }

  async function save(payload, message, errorBox = notice) {
    if (saving) return;
    saving = true;
    const ticket = version;
    const controls = [...document.querySelectorAll("#gov-panel button, #gov-form button, #gov-refresh")];
    controls.forEach((control) => control.disabled = true);
    setNotice(errorBox, "");
    try {
      const state = await request("/api/governance", { ...payload, revision: catalog.revision });
      if (ticket !== version) return;
      catalog = state;
      if (dialog.open) dialog.close();
      if (payload.standard && errorBox !== notice) filters = { keyword: "", category: "", state: "" };
      render();
      setNotice(notice, message);
    } catch (error) {
      if (ticket === version) setNotice(errorBox, error.message, true);
    } finally {
      controls.forEach((control) => control.disabled = false);
      saving = false;
    }
  }

  function render() {
    checks = governanceChecks(status, images, catalog.disabled_rules);
    const enabled = checks.rules.filter((item) => item.enabled);
    const failures = enabled.reduce((n, item) => n + item.failed, 0);
    const batch = status.data.last_import;
    const active = catalog.standards.filter((item) => item.enabled).length;
    const stats = [
      ["已启用规范", active + " / " + catalog.standards.length, "book", "cyan", "standards"],
      ["质控规则", enabled.length + " / " + checks.rules.length, "sliders", "blue", "rules"],
      ["订单校验通过率", batch?.received ? percent.format(1 - batch.rejected / batch.received) : "—", "chart", "aqua", "insights"],
      ["质控问题", enabled.some((item) => item.total) ? number.format(failures) : "—", "shield", failures ? "gov-amber" : "cyan", "quality"],
    ];
    get("gov-summary").replaceChildren(...stats.map(([name, value, symbol, color, section]) => {
      const tile = link("", url(section), "gov-stat");
      const mark = element("span", "tile-icon " + color);
      mark.append(icon(symbol));
      const label = element("span");
      label.append(element("small", "", name), element("strong", "", value));
      tile.append(mark, label);
      return tile;
    }));
    const [title, symbol, info, draw] = modules[current];
    get("gov-heading").replaceChildren(icon(symbol), document.createTextNode(title));
    get("gov-info").textContent = info;
    get("gov-panel").hidden = false;
    content.replaceChildren();
    actions.replaceChildren();
    draw();
  }

  function table(target, columns, rows, empty = "暂无记录。") {
    if (!rows.length) return showEmpty(target, empty);
    const frame = element("div", "table-scroll");
    const grid = element("table", "data-table gov-table");
    const head = grid.createTHead().insertRow();
    for (const title of columns) {
      const th = element("th", "", title);
      th.scope = "col";
      head.append(th);
    }
    const body = grid.createTBody();
    for (const cells of rows) {
      const row = body.insertRow();
      cells.forEach((value, index) => {
        const cell = row.insertCell();
        cell.dataset.label = columns[index];
        cell.append(value instanceof Node ? value : String(value));
      });
    }
    frame.append(grid);
    target.replaceChildren(frame);
  }

  function badge(label, tone = "") {
    return element("span", "gov-badge " + tone, label);
  }

  function select(label, values, prompt) {
    const field = element("select");
    field.setAttribute("aria-label", label);
    if (prompt) field.add(new Option(prompt, ""));
    for (const value of values) field.add(new Option(value, value));
    return field;
  }

  function search(placeholder) {
    const field = element("input");
    field.type = "search";
    field.placeholder = placeholder;
    field.setAttribute("aria-label", placeholder);
    const wrapper = element("label", "gov-search");
    wrapper.append(icon("search"), field);
    return [wrapper, field];
  }

  function renderStandards() {
    actions.append(button("问答查询", queryStandards, "button button-outline", "spark"),
      button("新增规范", () => editStandard(), "button button-primary", "plus"));
    const toolbar = element("div", "gov-tools");
    const [wrapper, query] = search("搜索规范名称、说明或适用范围");
    const category = select("规范分类", categories, "全部分类");
    const state = select("规范状态", ["已启用", "已停用"], "全部状态");
    const count = element("span", "section-hint");
    const results = element("div");
    query.value = filters.keyword;
    category.value = filters.category;
    state.value = filters.state;
    toolbar.append(wrapper, category, state, count);
    content.append(toolbar, results);
    function draw() {
      filters = { keyword: query.value, category: category.value, state: state.value };
      const keyword = query.value.trim().toLowerCase();
      const rows = catalog.standards.filter((item) =>
        (!category.value || category.value === item.category) &&
        (!state.value || (state.value === "已启用") === item.enabled) &&
        [item.name, item.description, item.scope, item.category].some((field) => field.toLowerCase().includes(keyword)));
      count.textContent = "共 " + rows.length + " 条规范";
      table(results, ["规范", "分类", "状态", "适用范围", "说明", "操作"], rows.map((item) => {
        const controls = element("div", "gov-row-actions");
        const toggle = item.enabled ? "停用" : "启用";
        controls.append(button("编辑", () => editStandard(item)),
          button(toggle, () => save({ standard: { ...item, enabled: !item.enabled } }, "已" + toggle + "《" + item.name + "》。")));
        return [element("strong", "gov-name", item.name), badge(item.category, "blue"),
          item.enabled ? badge("已启用", "good") : badge("已停用"), item.scope,
          element("span", "gov-description", item.description), controls];
      }), "没有符合条件的规范，请更换关键词或筛选条件。");
    }
    toolbar.addEventListener("input", draw);
    draw();
  }

  function showDialog(title, ...children) {
    get("gov-dialog-title").textContent = title;
    dialogBody.replaceChildren(...children);
    dialog.showModal();
  }

  function editStandard(item) {
    const form = element("form");
    form.id = "gov-form";
    function field(label, input, initial) {
      const wrapper = element("label", "field-label");
      wrapper.append(document.createTextNode(label), input);
      if (initial !== undefined) input.value = initial;
      input.required = true;
      form.append(wrapper);
      return input;
    }
    const name = field("规范名称", element("input"), item?.name);
    name.maxLength = 50;
    name.placeholder = "例如 客户编号命名规则";
    const category = field("分类", select("分类", categories), item?.category);
    const scope = field("适用范围", select("适用范围", scopes), item?.scope);
    const description = field("规范说明", element("textarea"), item?.description);
    description.maxLength = 500;
    description.rows = 4;
    description.placeholder = "写明适用对象、处理要求或计算口径";
    const enabled = element("input");
    enabled.type = "checkbox";
    enabled.checked = item?.enabled ?? true;
    const label = element("label", "gov-checkbox");
    label.append(enabled, document.createTextNode("启用规范，供问答查询引用"));
    const error = element("div", "notice");
    error.setAttribute("role", "alert");
    error.hidden = true;
    const controls = element("div", "gov-actions");
    const submit = element("button", "button button-primary", "保存规范");
    submit.type = "submit";
    controls.append(button("取消", () => dialog.close(), "button button-outline"), submit);
    form.append(label, error, controls);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const standard = { ...item, name: name.value.trim(), category: category.value, scope: scope.value,
        description: description.value.trim(), enabled: enabled.checked };
      save({ standard }, "已保存《" + standard.name + "》。", error);
    });
    showDialog(item ? "编辑规范" : "新增规范", form);
    name.focus();
  }

  function queryStandards() {
    const [wrapper, query] = search("输入问题，例如净销售额怎么算？");
    const tip = element("p", "gov-hint", "在已启用的规范中按关键词检索，直接引用匹配的原文。");
    const prompts = element("div", "gov-actions");
    const answers = element("div", "gov-answers");
    answers.setAttribute("aria-live", "polite");
    function lookup() {
      const q = query.value.toLowerCase().replace(/[\s?？,，。]/g, "");
      answers.replaceChildren();
      if (!q) return;
      const terms = new Set([...q].slice(1).map((char, i) => q[i] + char));
      if (q.length === 1) terms.add(q);
      const hits = catalog.standards.filter((s) => s.enabled).map((s) => {
        const score = [...terms].reduce((total, word) => total +
          (s.name.toLowerCase().includes(word) ? 4 : (s.description + s.scope).toLowerCase().includes(word) ? 1 : 0), 0);
        return { s, score };
      }).filter(({ score }) => score).sort((a, b) => b.score - a.score);
      for (const { s } of hits.slice(0, 3)) {
        const article = element("article");
        article.append(element("strong", "", s.name), badge(s.scope, "blue"), element("p", "", s.description));
        answers.append(article);
      }
      if (!hits.length) showEmpty(answers, "没有找到相关的已启用规范，请换个关键词。");
    }
    for (const question of ["净销售额怎么算？", "订单号如何去重？", "图片标签需要复核吗？"]) {
      prompts.append(button(question, () => { query.value = question; lookup(); }, "gov-prompt"));
    }
    query.maxLength = 100;
    query.addEventListener("input", lookup);
    showDialog("规范问答查询", tip, wrapper, prompts, answers);
    query.focus();
  }

  function renderRules() {
    table(content, ["规则", "检查范围", "检查逻辑", "状态", "操作"], checks.rules.map((rule) => {
      const toggle = rule.enabled ? "停用" : "启用";
      return [element("strong", "gov-name", rule.name), rule.scope, element("span", "gov-description", rule.description),
        rule.enabled ? badge("已启用", "good") : badge("已停用"),
        button(toggle, () => save({ rule: rule.id, enabled: !rule.enabled }, "已" + toggle + "“" + rule.name + "”。"))];
    }));
    actions.append(link("查看测试库", url("tests"), "button button-outline"));
  }

  function renderTags() {
    const toolbar = element("div", "gov-tools");
    const [wrapper, query] = search("搜索标签");
    const source = select("标签来源", ["业务系统", "千问建议", "正式标签", "已复核"], "全部来源");
    const keys = ["", "business", "suggested", "official", "reviewed"];
    const results = element("div");
    const count = element("span", "section-hint");
    toolbar.append(wrapper, source, count);
    content.append(toolbar, results);
    actions.append(link("管理图片标签", "#images", "button button-outline"));
    function draw() {
      const matches = checks.tags.filter((item) => (!source.value || item[keys[source.selectedIndex]]) &&
        item.name.toLowerCase().includes(query.value.trim().toLowerCase()));
      count.textContent = matches.length + " 个标签 · " + images.length + " 张图片";
      table(results, ["标签", "业务系统", "千问建议", "正式标签", "已复核", "操作"],
        matches.map((item) => [badge(item.name, "blue"), item.business, item.suggested, item.official, item.reviewed,
          button("查看图片", () => showGovernedImages(item.name))]), "没有匹配的标签。可在图片标签页复核或补充标签。");
    }
    toolbar.addEventListener("input", draw);
    draw();
  }

  function renderTests() {
    const cases = [
      ["无效订单日期", "2026-11-31", "拒绝", "order_date"],
      ["非法订单金额", "未知", "拒绝", "amount"],
      ["订单号缺失", "空值", "拒绝", "order_id"],
      ["批内订单重复", "第二次提交相同订单号", "跳过", "duplicate"],
      ["知识文档缺少来源", "仅填写文档标题", "提示问题", "documents"],
      ["图片尚未复核", "仅有千问建议", "提示问题", "images"],
      ["已确认的图片", "已复核且有正式标签", "通过", "reviewed"],
    ];
    const report = element("div");
    const count = element("span", "section-hint");
    const run = button("运行测试", async () => {
      run.disabled = true;
      count.textContent = "正在测试…";
      const ticket = version;
      try {
        const result = await request("/api/demo/cleaning");
        if (ticket !== version) return;
        const rows = result.import.trace.examples;
        const fixture = governanceChecks({ documents: [{ title: "样例文档" }] }, [
          { filename: "pending.jpg", review_status: "pending", suggested_tags: ["水果"] },
          { filename: "reviewed.jpg", review_status: "reviewed", tags: ["水果"] },
        ]);
        const issues = (id) => fixture.rules.find((r) => r.id === id).issues;
        testResults = cases.map(([, , , id]) => {
          if (id === "documents") return issues(id).length ? "提示问题" : "通过";
          if (id === "images" || id === "reviewed") {
            const filename = id === "images" ? "pending.jpg" : "reviewed.jpg";
            return issues("images").some((i) => i.label === filename) ? "提示问题" : "通过";
          }
          if (id === "duplicate") return rows.some(isBatchDuplicate) ? "跳过" : "未命中";
          const rejected = rows.find((r) => r.outcome === "rejected" && r.fields.some((f) => f.invalid && f.target === id));
          return rejected ? "拒绝" : "未命中";
        });
        draw();
      } catch (error) {
        if (ticket === version) count.textContent = error.message;
      } finally {
        run.disabled = false;
      }
    }, "button button-primary", "check");
    actions.append(count, run);
    content.append(report, element("p", "gov-hint", browserDemo
      ? "订单用例核对内置样例的清洗记录，文档与图片用例实时执行。"
      : "订单用例在独立临时数据库执行，文档与图片用例使用内置测试数据。"));
    function draw() {
      const passed = cases.filter((row, i) => row[2] === testResults?.[i]).length;
      count.textContent = testResults ? passed + " / " + cases.length + " 项符合预期" : "共 " + cases.length + " 项";
      table(report, ["测试用例", "输入", "预期处理", "实际处理", "结果"], cases.map(([name, input, expected], i) =>
        [element("strong", "", name), input, expected, testResults?.[i] ?? "—", !testResults ? badge("待测试") :
          testResults[i] === expected ? badge("通过", "good") : badge("不符合", "warn")]));
    }
    draw();
  }

  function isBatchDuplicate(row) {
    // Imports before governance stored only the human-readable duplicate reason.
    return row.outcome === "duplicate" && (row.duplicate_type === "batch" ||
      (!row.duplicate_type && row.reason?.includes("本批")));
  }

  function renderQuality() {
    const enabled = checks.rules.filter((r) => r.enabled);
    actions.append(link("配置规则", url("rules"), "button button-outline"));
    if (!enabled.length) return showEmpty(content, "还没有启用治理规则，请先在治理规则中启用检查项。");
    const batch = status.data.last_import;
    const results = element("div", "gov-quality");
    for (const rule of enabled) {
      const panel = element("div", "gov-result");
      const bar = element("div", "gov-bar");
      const ratio = rule.total ? (rule.total - rule.failed) / rule.total : 0;
      const fill = element("span");
      fill.style.width = ratio * 100 + "%";
      bar.append(fill);
      panel.append(element("h3", "", rule.name), element("strong", "", rule.total ? percent.format(ratio) : "—"),
        bar, element("small", "", rule.total ? "已检 " + number.format(rule.total) + " · 问题 " + number.format(rule.failed) : "暂无可检数据"));
      if (rule.failed) panel.classList.add("has-issues");
      results.append(panel);
    }
    const source = batch ? "最近批次 · " + batch.source + " · " + formatDate(batch.imported_at) : "还没有订单导入记录";
    const caption = element("div", "gov-caption");
    caption.append(element("span", "", source), link("查看清洗过程", "#cleaning-trace"));
    const toolbar = element("div", "gov-tools");
    const filter = select("问题类型", enabled.map((r) => r.name), "全部问题");
    const count = element("span", "section-hint");
    const details = element("div");
    toolbar.append(element("h3", "", "问题明细"), filter, count);
    content.append(results, caption, toolbar, details);
    const issues = [];
    for (const rule of enabled) {
      for (const issue of rule.issues) issues.push({ ...issue, rule });
    }
    const byId = new Map(enabled.map((item) => [item.id, item]));
    const expected = (byId.get("acceptance")?.failed || 0) + (byId.get("duplicate")?.failed || 0);
    let page = 0;
    const limit = 15;
    let incomplete = false;
    function draw() {
      const matches = issues.filter((issue) => !filter.value || filter.value === issue.rule.name);
      count.textContent = "共 " + number.format(matches.length) + " 条";
      const target = element("div");
      details.replaceChildren(target);
      table(target, ["检查项", "问题位置", "问题原因", "操作"], matches.slice(page * limit, (page + 1) * limit).map((issue) => {
        let action;
        if (issue.row) action = button("定位原行", () => showOrderIssue(batch, issue.row));
        else if (issue.rule.id === "images") action = button("查看图片", () => showGovernedImages(issue.label));
        else action = link("查看文档", "#knowledge");
        return [badge(issue.rule.name, "warn"), element("strong", "gov-name", issue.label),
          element("span", "gov-description", issue.reason), action];
      }), incomplete ? "部分明细不可用。" : enabled.some((r) => (!filter.value || r.name === filter.value) && r.total)
        ? "当前筛选范围没有发现问题。" : "暂无可检数据，请先接入业务数据。");
      if (matches.length > limit) {
        const paging = element("div", "gov-actions gov-pages");
        const back = button("上一页", () => { page--; draw(); }, "button button-outline");
        const next = button("下一页", () => { page++; draw(); }, "button button-outline");
        back.disabled = !page;
        next.disabled = (page + 1) * limit >= matches.length;
        paging.append(back, element("span", "section-hint", (page + 1) + " / " + Math.ceil(matches.length / limit)), next);
        details.append(paging);
      }
    }
    filter.addEventListener("change", () => { page = 0; draw(); });
    if (!expected) return draw();
    const ticket = version;
    const progress = element("div", "gov-hint");
    toolbar.after(progress);
    filter.disabled = true;
    async function collectRows() {
      let found = 0;
      try {
        const id = batch.trace?.import_id;
        if (!id) throw new Error("该历史批次未保留全量明细。");
        for (let offset = 0; offset < batch.received && found < expected; offset += 100) {
          progress.textContent = "正在检查订单明细 " + offset + " / " + batch.received;
          const { rows } = await request("/api/imports/" + id + "/trace?offset=" + offset + "&limit=100");
          if (version !== ticket) return;
          for (const row of rows) {
            const rule = row.outcome === "rejected" ? byId.get("acceptance") : isBatchDuplicate(row) ? byId.get("duplicate") : null;
            if (!rule) continue;
            const field = row.fields.find((f) => f.invalid || (rule.id === "duplicate" && f.target === "order_id"));
            const label = "第 " + row.row + " 行" + (field ? " · " + field.label + " " + traceValue(field.before) : "");
            issues.push({ row: { row: row.row, outcome: row.outcome }, rule, label, reason: row.reason });
            found++;
          }
        }
        if (found !== expected) throw new Error("明细与本批汇总数量不一致。");
        progress.remove();
      } catch (error) {
        if (ticket !== version) return;
        incomplete = true;
        progress.className = "notice notice-error";
        progress.textContent = error.message + " 已读取 " + found + " / " + expected + " 条订单问题，请刷新后重试。";
      }
      filter.disabled = false;
      draw();
    }
    collectRows();
  }

  async function renderInsights() {
    const batch = status.data.last_import;
    const breakdown = element("div");
    const versions = element("div");
    actions.append(link("管理数据集", "#datasets", "button button-outline"));
    content.append(breakdown, element("h3", "gov-subtitle", "业务数据与最新版本"), versions);
    if (batch?.trace?.counts && batch.received) {
      const counts = batch.trace.counts;
      const groups = [
        ["新增", counts.inserted, "#087098"], ["更新", counts.updated, "#128678"],
        ["批内重复", counts.batch_duplicates, "#bd7814"], ["库内相同", counts.existing_duplicates, "#7e9cab"],
        ["校验失败", batch.rejected, "#c74536"],
      ];
      const bar = element("div", "gov-distribution");
      const key = element("div", "gov-legend");
      for (const [label, value, color] of groups) {
        const part = element("span");
        part.style.width = value / batch.received * 100 + "%";
        part.style.backgroundColor = color;
        bar.append(part);
        const tag = element("span");
        const swatch = element("i");
        swatch.style.backgroundColor = color;
        tag.append(swatch, document.createTextNode(label + " " + number.format(value) + " 行"));
        key.append(tag);
      }
      breakdown.append(element("h3", "", batch.source + " · 共 " + number.format(batch.received) + " 行"),
        element("p", "gov-hint", formatDate(batch.imported_at) + " 导入，" + number.format(counts.normalized) + " 行发生字段转换。"), bar, key);
    } else showEmpty(breakdown, "导入订单后可查看处理分布。");
    const ticket = version;
    showEmpty(versions, "正在读取数据集版本…");
    try {
      const data = await request("/api/workflow");
      if (ticket !== version) return;
      const assets = [
        ["业务订单", status.data.orders + " 条", "orders", "#data"],
        ["知识文档", status.documents.length + " 份", "rag", "#knowledge"],
        ["业务图片", images.length + " 张", "image_labels", "#images"],
      ];
      table(versions, ["业务数据", "当前总量", "下游数据集", "最新版本", "版本样本数", "生成时间"],
        assets.map(([label, count, kind, href]) => {
          const latest = data.datasets.find((item) => item.kind === kind);
          return [link(label, href), count, datasetKinds[kind][0], latest ? "V" + latest.version : "未生成",
            latest ? number.format(latest.count) : "—", latest ? formatDate(latest.created_at) : "—"];
        }));
    } catch (error) {
      if (ticket === version) showEmpty(versions, error.message);
    }
  }

  get("gov-refresh").addEventListener("click", refresh);
  get("gov-run").addEventListener("click", (event) => {
    if (current === "quality") {
      event.preventDefault();
      refresh();
    }
  });
  get("gov-close").addEventListener("click", () => dialog.close());
  return { navigate };
}
