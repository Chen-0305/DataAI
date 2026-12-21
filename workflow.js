"use strict";

// The public demo keeps all writes in this tab. Dataset versions are snapshots.
function createDemoWorkflow(seed) {
  const state = structuredClone(seed.workflow);
  const records = structuredClone(seed.records);
  const templates = new Map(state.datasets.map((item) => [item.kind, item]));
  const downloads = new Map();
  const report = state.evaluations[0];

  function nextId(items) {
    return items.reduce((highest, row) => Math.max(highest, row.id), 0) + 1;
  }

  function reviewedImages() {
    return seed.images.filter((image) => image.review_status === "reviewed");
  }

  function overview() {
    state.sources = {
      orders: seed.orders.length,
      documents: seed.documents.length,
      images: seed.images.length,
      reviewed_images: reviewedImages().length,
    };
    return structuredClone(state);
  }

  function textRows(template) {
    const rows = [...records[template.id]];
    for (const doc of seed.documents) {
      if (!doc.id.startsWith("browser-")) continue;
      let chunk = 0;
      for (const paragraph of doc.content.split(/\n\s*\n/)) {
        const chars = Array.from(paragraph.trim());
        // Match the local parser's 600-character windows and 60-character overlap.
        for (let start = 0; start < chars.length; start += 540) {
          chunk += 1;
          const metadata = {
            document_id: doc.id, title: doc.title, source: doc.source, updated_at: doc.updated_at,
            locator: null, chunk,
          };
          const record = { text: chars.slice(start, start + 600).join(""), metadata };
          if (template.kind === "rag") record.id = `${doc.id}:${chunk}`;
          rows.push(record);
        }
      }
    }
    return rows;
  }

  function sourceRows(template) {
    if (template.kind === "orders") return seed.orders;
    if (template.kind === "pretrain" || template.kind === "rag") return textRows(template);
    if (template.kind !== "image_labels") return records[template.id];
    return reviewedImages().map((image) => ({
      image_id: image.id,
      filename: image.filename,
      image_ref: image.image_ref || image.filename,
      tags: image.tags,
      reviewed_at: image.reviewed_at,
      business_sources: (image.business_sources || []).map(({ source_system, external_id }) => ({
        source_system, external_id,
      })),
    }));
  }

  function createDataset(kind) {
    const template = templates.get(kind);
    if (!template) throw new Error("请选择受支持的数据集类型。");
    const rows = structuredClone(sourceRows(template));
    if (!rows.length) {
      if (kind === "image_labels") throw new Error("请先在图片标签页确认标签。");
      throw new Error("当前没有可生成的数据，请先导入业务资料。");
    }
    const id = nextId(state.datasets);
    const latest = state.datasets.find((item) => item.kind === kind);
    const dataset = {
      id, kind, name: template.name, version: latest.version + 1,
      count: rows.length, created_at: new Date().toISOString(),
      preview: rows.slice(0, 3), download_url: `/api/workflow/datasets/${id}/download`,
    };
    records[id] = rows;
    state.datasets.unshift(dataset);
    return { dataset: structuredClone(dataset) };
  }

  function getDataset(id) {
    const dataset = state.datasets.find((item) => item.id === id);
    if (!dataset) throw new Error("找不到该数据集。");
    return dataset;
  }

  function receipt(dataset, id) {
    return {
      id, dataset_id: dataset.id, dataset_name: dataset.name,
      version: dataset.version, count: dataset.count, created_at: new Date().toISOString(),
    };
  }

  function handoff(dataset, action) {
    const id = nextId([...state.deliveries, ...state.training]);
    const item = { ...receipt(dataset, id), download_url: dataset.download_url };
    if (action === "deliver") {
      state.deliveries.unshift(item);
      return { delivery: structuredClone(item) };
    }
    if (dataset.kind !== "sft") throw new Error("请选择监督微调问答集，才能准备 SFT 训练清单。");
    item.status = "prepared";
    item.manifest_url = `/api/workflow/training/${id}/manifest`;
    item.manifest = {
      schema: "dataai-sft-manifest-v1", task: "sft", status: item.status, created_at: item.created_at,
      dataset: {
        id: dataset.id, name: dataset.name, version: dataset.version, count: dataset.count,
        format: "jsonl-messages", download_url: dataset.download_url,
      },
    };
    state.training.unshift(item);
    return { training: structuredClone(item) };
  }

  function replay(dataset) {
    if (dataset.kind !== "evaluation") throw new Error("请选择评测数据集。");
    if (!report) throw new Error("暂无可回放的评测记录。");
    const evaluation = {
      ...report,
      ...receipt(dataset, nextId(state.evaluations)),
      model: report.model.includes("回放") ? report.model : `${report.model} · 样例回放`,
    };
    state.evaluations.unshift(evaluation);
    return { evaluation: structuredClone(evaluation) };
  }

  function jsonLines(dataset) {
    return records[dataset.id].map((row) => JSON.stringify(row)).join("\n") + "\n";
  }

  function request(path, payload = {}) {
    if (path === "/api/workflow") return overview();
    if (path === "/api/workflow/datasets") return createDataset(payload.kind);
    if (path === "/api/workflow/evaluations") return replay(getDataset(payload.dataset_id));
    const match = /^\/api\/workflow\/datasets\/(\d+)(?:\/(download|deliver|training))?$/.exec(path);
    if (match) {
      const dataset = getDataset(Number(match[1]));
      if (!match[2]) return { dataset: structuredClone(dataset) };
      if (match[2] === "download") return jsonLines(dataset);
      return handoff(dataset, match[2]);
    }
    const training = state.training.find((item) => item.manifest_url === path);
    if (training) return structuredClone(training.manifest);
    throw new Error("找不到该数据集或训练清单。");
  }

  function attachDownload(link, path) {
    // Reuse object URLs when the page redraws its list of immutable versions.
    if (!downloads.has(path)) {
      const dataset = state.datasets.find((item) => item.download_url === path);
      const training = state.training.find((item) => item.manifest_url === path);
      if (!dataset && !training) return false;
      const body = dataset ? jsonLines(dataset) : JSON.stringify(training.manifest, null, 2);
      const type = dataset ? "application/x-ndjson" : "application/json";
      const name = dataset ? `dataai-${dataset.kind}-v${dataset.version}.jsonl` : `dataai-training-${training.id}.json`;
      const blob = new Blob([body], { type: `${type};charset=utf-8` });
      downloads.set(path, { href: URL.createObjectURL(blob), name });
    }
    const file = downloads.get(path);
    link.href = file.href;
    link.download = file.name;
    return true;
  }

  return { request, attachDownload };
}
