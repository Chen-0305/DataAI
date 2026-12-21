"use strict";

// The public demo only reads the current tab's sample data.
function getDemoAnswer(seed, question) {
  const query = question.replace(/\s/g, "");
  const result = { model: "浏览器本地计算", kind: "unsupported", sql: null, columns: [], rows: [], sources: [] };
  const hint = "在线演示在浏览器内计算。可以试试“2026 年 11 月各区域净销售额排名”或“净销售额和退款是怎么统计的”。";
  const explain = /口径|规则|怎么|如何|定义|解释|什么意思|有哪些|包括|去重/.test(query);
  const months = [...query.matchAll(/(\d{1,2})月/g)].map((part) => Number(part[1]));
  const years = [...query.matchAll(/(\d{4})年/g)].map((part) => part[1]);
  const year = years[0] || (months.length ? "2026" : "");

  const salesRule = "净销售额按已完成和已退款订单的金额减去退款汇总。已取消、待付款订单不计入，退款归入原订单月份。";
  function cite(title, index) {
    const doc = seed.documents.find((entry) => entry.title === title);
    if (!doc) return;
    const paragraphs = doc.content.split(/\r?\n\s*\r?\n/).filter((part) => !part.startsWith("#"));
    const excerpt = paragraphs[index] || paragraphs[0];
    if (excerpt) result.sources.push({ title, source: doc.source, excerpt });
  }

  if (explain && !/排名|排行|对比|同比|环比|多少|总计/.test(query) && !year) {
    if (/去重|导入/.test(query)) cite("订单状态与退款规则", 2);
    else if (/状态|取消|待付款/.test(query)) cite("订单状态与退款规则", 0);
    else if (/渠道|区域|商品/.test(query)) cite("渠道与区域分类", query.includes("区域") ? 1 : 0);
    else if (/销售|营收|退款|订单/.test(query)) {
      cite("销售指标口径", query.includes("订单数") ? 2 : 0);
      if (query.includes("退款")) cite("订单状态与退款规则", 1);
    }
    if (!result.sources.length) return { ...result, answer: hint };
    const answer = result.sources.length === 2 ? `${salesRule} [1] [2]` : `${result.sources[0].excerpt} [1]`;
    return { ...result, kind: "knowledge", answer: `浏览器内置知识库\n\n${answer}` };
  }

  if (!/销售额|营收|订单数|多少[笔条个]?订单|退款额|退款金额/.test(query)
      || /昨天|今天|上月|本月|今年|去年|季度|同比|退款率|退款金额率|日|号|到|至/.test(query)
      || new Set(years).size > 1 || months.some((month) => month < 1 || month > 12)) {
    return { ...result, answer: hint };
  }

  const dimensions = [["region", "区域"], ["channel", "渠道"], ["product", "商品"]];
  const dimension = dimensions.find(([, title]) => query.includes(title));
  const byMonth = !dimension && (months.length > 1 || /按月|各月|每月|月度/.test(query));
  const period = [year && year + "年", months.map((month) => month + "月").join("、")].join("");
  const filters = [];
  for (const field of ["region", "channel", "product", "status"]) {
    const values = new Set(seed.orders.map((order) => order[field]));
    const chosen = [...values].filter((value) => query.includes(value));
    if (chosen.length) filters.push({ field, chosen });
  }
  const groups = new Map();
  for (const order of seed.orders) {
    if (year && !order.order_date.startsWith(year + "-")) continue;
    if (months.length && !months.includes(Number(order.order_date.slice(5, 7)))) continue;
    if (filters.some(({ field, chosen }) => !chosen.includes(order[field]))) continue;
    const key = dimension ? order[dimension[0]] : byMonth ? order.order_date.slice(0, 7) : "合计";
    const group = groups.get(key) || { name: key, sales: 0, refunds: 0, count: 0 };
    group.count += 1;
    if (order.status === "已完成" || order.status === "已退款") {
      group.sales += Math.round(Number(order.amount) * 100) - order.refund_cents;
      group.refunds += order.refund_cents;
    }
    groups.set(key, group);
  }
  const scope = [period, ...filters.map(({ chosen }) => chosen.join("、"))].filter(Boolean).join(" · ") || "全部日期";
  if (!groups.size) return { ...result, kind: "data", answer: `浏览器中的订单没有匹配“${scope}”的记录。` };
  const metric = /销售额|营收/.test(query) ? "sales" : query.includes("退款") ? "refunds" : "count";
  const label = { sales: "净销售额", refunds: "退款额", count: "订单数" }[metric];
  const sorted = [...groups.values()].sort((a, b) => byMonth ? a.name.localeCompare(b.name) : b[metric] - a[metric]);
  const money = (cents) => (cents / 100).toLocaleString("zh-CN", { minimumFractionDigits: 2 });
  const display = (value) => metric === "count" ? `${value} 笔` : `${money(value)} 元`;
  const first = sorted[0];
  let summary = `${label}为 **${display(first[metric])}**。`;
  if (byMonth && sorted.length === 2) {
    const second = sorted[1];
    const difference = second[metric] - first[metric];
    const change = difference ? `${difference > 0 ? "增加" : "减少"} ${display(Math.abs(difference))}` : "两个月持平";
    summary = `${label}从 ${first.name} 的 ${display(first[metric])} 到 ${second.name} 的 **${display(second[metric])}**，${change}。`;
  } else if (byMonth) {
    summary = `按自然月汇总，共 ${sorted.length} 个月。`;
  } else if (dimension) {
    summary = `按${dimension[1]}汇总，${first.name}的${label}最高，为 **${display(first[metric])}**。`;
  }
  if (explain && metric === "sales") cite("销售指标口径", 0);
  result.kind = result.sources.length ? "mixed" : "data";
  result.answer = `浏览器本地计算 · ${scope}\n\n${summary}`;
  if (result.sources.length) result.answer += `\n\n${salesRule} [1]`;
  result.columns = [dimension?.[1] || (byMonth ? "月份" : "范围"), "净销售额（元）", "退款额（元）", "订单数"];
  result.rows = sorted.map((group) => [group.name, money(group.sales), money(group.refunds), group.count]);
  return result;
}
