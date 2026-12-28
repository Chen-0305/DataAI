"use strict";

// Quoted cells can contain commas, escaped quotes and line breaks.
function* demoCsvRows(text) {
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n][^,\r\n]*|))(,|\r\n?|\n|$)/y;
  let row = [];
  let offset = 0;
  while (offset < text.length) {
    cell.lastIndex = offset;
    const match = cell.exec(text);
    if (!match) throw new Error("CSV 格式无效，请检查引号和分隔符。");
    offset = cell.lastIndex;
    const [, quoted, plain, separator] = match;
    if (row.length === 0 && plain === "" && separator !== ",") continue;
    row.push(quoted === undefined ? plain : quoted.replaceAll('""', '"'));
    if (separator === ",") continue;
    yield row;
    row = [];
  }
  if (row.length) yield [...row, ""];
}

// The public demo keeps imports in the open tab. Field names, labels and rules
// come from the same sample export as the Python application's first batch.
function createDemoOrders(seed) {
  const schema = seed.trace[0].fields.map(({ label, target, rule }) => ({
    label, target, rule, aliases: seed.columns[target === "refund_cents" ? "refund" : target],
  }));
  let importId = seed.status.data.last_import.trace.import_id;
  let trace = seed.trace;

  function decodeCsv(payload) {
    if (!/\.csv$/i.test(payload.filename)) throw new Error("请上传 CSV 订单文件。");
    const bytes = Uint8Array.from(atob(payload.content_b64), (char) => char.charCodeAt(0));
    if (bytes.length > 5 * 1024 * 1024) throw new Error("订单文件不能超过 5 MiB。");
    for (const encoding of ["utf-8", "gb18030"]) {
      try {
        const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
        if (!text.includes("\0")) return text;
      } catch {
        // Try the next supported encoding.
      }
    }
    throw new Error("无法读取文件，请使用 UTF-8 或 GB18030 文本编码。");
  }

  function readColumns(headers) {
    const names = headers.map((name) => name.trim());
    if (new Set(names).size !== names.length) throw new Error("订单 CSV 包含重复列名。");
    const missing = [];
    const columns = schema.map(({ label, target, aliases }) => {
      const matches = names.filter((name) => aliases.includes(name));
      if (matches.length > 1) throw new Error(`订单 CSV 包含重复字段：${label}。`);
      if (!matches.length && target !== "refund_cents") missing.push(label);
      return names.indexOf(matches[0]);
    });
    if (missing.length) throw new Error(`订单 CSV 缺少必填列：${missing.join("、")}。`);
    return columns;
  }

  function cents(value, label) {
    const digits = value.replace(/^¥?￥?/, "").trim();
    if (!/^(?:\d{1,10}|\d{1,3}(?:,\d{3}){1,3})(?:\.\d{1,2})?$/.test(digits)) {
      throw new Error(`${label}必须是非负金额，最多保留两位小数`);
    }
    const [yuan, fraction = ""] = digits.replaceAll(",", "").split(".");
    const result = Number(yuan) * 100 + Number(fraction.padEnd(2, "0"));
    if (result > 100_000_000_000) throw new Error(`${label}超过单笔订单金额上限`);
    return result;
  }

  function normalize(field, raw) {
    const value = String(raw ?? "").trim();
    switch (field.target) {
      case "order_date": {
        const match = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/.exec(value);
        if (match && match[1] !== "0000") {
          const iso = `${match[1]}-${match[3].padStart(2, "0")}-${match[4].padStart(2, "0")}`;
          const day = new Date(iso);
          if (Number.isFinite(day.getTime()) && day.toISOString().startsWith(iso)) return iso;
        }
        throw new Error("订单日期无效，请使用 YYYY-MM-DD 或 YYYY/MM/DD");
      }
      case "quantity":
        if (/^\d{1,7}$/.test(value) && Number(value) >= 1 && Number(value) <= 1_000_000) return Number(value);
        throw new Error("数量必须是 1 到 100 万之间的整数");
      case "amount":
        return (cents(value, field.label) / 100).toFixed(2);
      case "refund_cents":
        return value ? cents(value, field.label) : 0;
      case "status":
        if (Object.hasOwn(seed.statuses, value.toLowerCase())) return seed.statuses[value.toLowerCase()];
        throw new Error("订单状态无效，请使用已完成、已退款、已取消或待付款");
      default:
        if (!value || [...value].length > 80 || /[\x00-\x1f]/.test(value)) throw new Error(`${field.label}缺失或格式不正确`);
        return value;
    }
  }

  function clean(raw, extraFields) {
    if (extraFields) return { error: "订单行格式不正确，请核对列数" };
    const order = {};
    for (const [index, field] of schema.entries()) {
      try {
        order[field.target] = normalize(field, raw[index]);
      } catch (error) {
        return { error: error.message, invalid: field.target };
      }
    }
    if (order.refund_cents > cents(order.amount, "订单金额") ||
        (order.refund_cents && ["已取消", "待付款"].includes(order.status))) {
      return { error: "退款金额超过订单金额，或未支付订单存在退款", invalid: "refund_cents" };
    }
    return { order };
  }

  function summarize(orders, report) {
    const monthly = new Map();
    let revenue = 0;
    let completed = 0;
    for (const order of orders) {
      const month = order.order_date.slice(0, 7);
      const paid = ["已完成", "已退款"].includes(order.status);
      const net = paid ? cents(order.amount, "订单金额") - order.refund_cents : 0;
      revenue += net;
      monthly.set(month, (monthly.get(month) || 0) + net);
      if (order.status === "已完成") completed++;
    }
    return {
      orders: orders.length, revenue: revenue / 100, completed,
      regions: new Set(orders.map((order) => order.region)).size,
      monthly: [...monthly].slice(-12).map(([month, net]) => ({ month, revenue: net / 100 })),
      recent: orders.slice(-8).reverse().map((order) => ({ ...order, amount: Number(order.amount) })),
      last_import: report,
    };
  }

  function ingest(source, headers, rows) {
    const columns = readColumns(headers);
    const orders = new Map(seed.orders.map((order) => [order.order_id, order]));
    const counts = { normalized: 0, inserted: 0, updated: 0, batch_duplicates: 0, existing_duplicates: 0 };
    const seen = new Set();
    const errors = [];
    const details = [];
    let rejected = 0;
    for (const row of rows) {
      const raw = columns.map((index) => row[index] ?? null);
      const { order, error, invalid } = clean(raw, row.length > headers.length);
      const fields = schema.map(({ label, target, rule }, index) => {
        const before = raw[index];
        const after = order ? (target === "amount" ? before : order[target]) : null;
        const field = { label, source: headers[columns[index]] ?? null, target, rule, before, after,
          changed: Boolean(order) && before !== after };
        if (target === invalid) field.invalid = true;
        return field;
      });
      const detail = { row: details.length + 1, fields };
      details.push(detail);
      if (error) {
        detail.outcome = "rejected";
        detail.reason = error;
        rejected++;
        if (errors.length < 12) errors.push(`第 ${detail.row} 条：${error}`);
        continue;
      }
      if (fields.some((field) => field.changed)) counts.normalized++;
      const id = order.order_id;
      const previous = orders.get(id);
      if (seen.has(id)) {
        counts.batch_duplicates++;
        detail.duplicate_type = "batch";
        detail.outcome = "duplicate";
        detail.reason = "订单号在本批已出现，保留首条通过校验的记录。";
      } else if (previous && schema.every(({ target }) => previous[target] === order[target])) {
        counts.existing_duplicates++;
        detail.duplicate_type = "existing";
        detail.outcome = "duplicate";
        detail.reason = "与库中同订单号记录一致，跳过写入。";
      } else {
        detail.outcome = previous ? "updated" : "inserted";
        detail.reason = previous ? "清洗通过，按订单号更新已入库记录。" : "清洗通过，新增订单。";
        counts[detail.outcome]++;
        orders.set(id, order);
      }
      seen.add(id);
    }
    if (!details.length) throw new Error("订单 CSV 没有数据行。");
    const report = {
      source, received: details.length, accepted: counts.inserted + counts.updated,
      duplicates: counts.batch_duplicates + counts.existing_duplicates, rejected, errors,
      imported_at: new Date().toISOString(),
      trace: { counts, import_id: importId + 1, total_rows: details.length },
    };
    const sorted = [...orders.values()].sort((a, b) =>
      a.order_date.localeCompare(b.order_date) || a.order_id.localeCompare(b.order_id));
    seed.status.data = summarize(sorted, report);
    seed.orders = sorted;
    trace = details;
    importId = report.trace.import_id;
    return { import: report };
  }

  function request(path, payload) {
    if (path === "/api/demo/cleaning") return { import: seed.cleaning };
    if (path === "/api/sync") {
      const headers = Object.keys(seed.rows[0]);
      return ingest("模拟业务系统", headers, seed.rows.map((row) => headers.map((key) => row[key])));
    }
    if (path === "/api/import/orders") {
      const rows = demoCsvRows(decodeCsv(payload));
      const headers = rows.next().value;
      if (!headers) throw new Error("订单 CSV 没有数据行。");
      return ingest(`CSV · ${payload.filename}`, headers, rows);
    }
    const [route, query] = path.split("?");
    if (route !== `/api/imports/${importId}/trace`) throw new Error("请刷新后查看最近一批清洗明细。");
    const params = new URLSearchParams(query);
    const offset = Number(params.get("offset") ?? 0);
    const limit = Number(params.get("limit") ?? 25);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("清洗记录分页参数无效。");
    }
    return { rows: trace.slice(offset, offset + limit), total: trace.length, offset, limit };
  }
  return { request };
}
