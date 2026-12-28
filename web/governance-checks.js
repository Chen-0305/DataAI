"use strict";

// Shared by the local API and the in-memory Pages demo. Read the latest import,
// not the cumulative orders table or the limited list of error examples.
function governanceChecks(status, images = [], disabledRules = []) {
  const batch = status?.data?.last_import;
  const received = batch?.received ?? 0;
  const rejected = batch?.rejected ?? 0;
  const repeats = batch?.trace?.counts?.batch_duplicates;
  const documents = status?.documents ?? [];
  const documentIssues = [];
  const imageIssues = [];
  const labels = new Map();
  const text = (value) => typeof value === "string" ? value.trim() : "";

  for (const doc of documents) {
    const title = text(doc.title);
    const source = text(doc.source);
    if (!title || !source) {
      const missing = !title && !source ? "标题和来源" : !title ? "标题" : "来源";
      documentIssues.push({ label: title || source || doc.id, reason: `缺少文档${missing}` });
    }
  }

  for (const image of images) {
    const reviewed = image.review_status === "reviewed";
    const seen = new Set();
    function count(values, field) {
      const keys = new Set();
      for (const value of values ?? []) {
        const name = text(value).normalize("NFC");
        const key = name.toLowerCase();
        if (!key || keys.has(key)) continue;
        keys.add(key);
        if (!labels.has(key)) {
          labels.set(key, { name, business: 0, suggested: 0, official: 0, reviewed: 0, frequency: 0 });
        }
        const item = labels.get(key);
        item[field]++;
        if (field === "official" && reviewed) item.reviewed++;
        if (!seen.has(key)) item.frequency++;
        seen.add(key);
      }
      return keys.size;
    }
    count(image.business_tags, "business");
    count(image.suggested_tags, "suggested");
    const official = count(image.tags, "official");
    if (!reviewed || !official) {
      const reason = [!reviewed && "未完成人工复核", !official && "缺少正式标签"].filter(Boolean).join("，");
      imageIssues.push({ label: image.filename || image.id, reason });
    }
  }
  const tags = [...labels.values()]
    .sort((a, b) => b.frequency - a.frequency || b.reviewed - a.reviewed || a.name.localeCompare(b.name, "zh-CN"))
    .map(({ frequency, ...tag }) => tag);

  function rule(id, name, scope, description, total, issues, failed = issues.length) {
    return { id, name, scope, description, total, failed, enabled: !disabledRules.includes(id), issues };
  }
  const rules = [
    rule("acceptance", "订单字段校验", "业务订单", "检查最近一批订单的必填项、日期、数量、金额和状态。重复跳过的订单仍计为校验通过。",
      received, [], rejected),
    rule("duplicate", "批内订单号唯一性", "业务订单", "仅检查本批通过校验的订单。与库中记录一致而跳过的订单不计为批内重复。",
      repeats == null ? 0 : received - rejected, [], repeats ?? 0),
    rule("documents", "文档信息完整性", "知识文档", "每份知识文档都应有标题和来源，便于核对引用依据。",
      documents.length, documentIssues),
    rule("images", "图片标签复核", "业务图片", "图片须经人工复核，且至少有一个正式标签。业务标签和千问建议需经确认后才能计入。",
      images.length, imageIssues),
  ];
  return { rules, tags };
}

if (typeof module !== "undefined") module.exports = governanceChecks;
