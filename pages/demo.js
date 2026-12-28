"use strict";

// Mirror the local catalog's validation and revision checks without writing to disk.
function createDemoGovernance(initial) {
  const state = structuredClone(initial);
  const rules = ["acceptance", "duplicate", "documents", "images"];
  const categories = ["命名规范", "指标口径", "质量要求", "数据安全"];
  const scopes = ["业务订单", "知识文档", "业务图片", "全部数据"];

  function text(value, label, limit, multiline = false) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed || [...trimmed].length > limit) throw new Error(label + "须为 1 至 " + limit + " 个字。");
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]/u.test(trimmed)
      || (!multiline && /[\r\n\t]/.test(trimmed))) throw new Error(label + "含有无效字符。");
    if (/\bsk-[\w-]{16,}/.test(trimmed)) throw new Error("请移除疑似密钥后再保存。");
    return trimmed;
  }

  function saveStandard(item) {
    const fields = ["name", "category", "scope", "description", "enabled"];
    if (!item || typeof item !== "object" || fields.some((key) => !Object.hasOwn(item, key))
      || Object.keys(item).some((key) => key !== "id" && !fields.includes(key))) throw new Error("请填写完整的规范。");
    if (!categories.includes(item.category) || !scopes.includes(item.scope) || typeof item.enabled !== "boolean") {
      throw new Error("请检查规范的分类、适用范围和状态。");
    }
    const standard = {
      ...item, name: text(item.name, "规范名称", 50), description: text(item.description, "规范说明", 500, true),
    };
    if (state.standards.some((row) => row.id !== item.id && row.scope === standard.scope && row.name === standard.name)) {
      throw new Error("同一适用范围内已有同名规范。");
    }
    if (!Object.hasOwn(item, "id")) {
      state.standards.unshift({ ...standard, id: "custom-" + state.revision });
      return;
    }
    const index = state.standards.findIndex((row) => row.id === item.id);
    if (index < 0) throw new Error("未找到该规范，请刷新后重试。");
    state.standards[index] = standard;
  }

  return function governance(payload) {
    if (payload === undefined) return structuredClone(state);
    if (!Number.isSafeInteger(payload?.revision) || payload.revision < 1) {
      throw new Error("治理配置版本无效，请刷新后重试。");
    }
    if (payload.revision !== state.revision) {
      throw Object.assign(new Error("治理配置已更新，请刷新后重试。"), { status: 409 });
    }
    const fields = Object.keys(payload).sort().join(",");
    if (fields === "revision,standard") {
      saveStandard(payload.standard);
    } else if (fields === "enabled,revision,rule") {
      if (!rules.includes(payload.rule) || typeof payload.enabled !== "boolean") throw new Error("请检查治理规则和状态。");
      state.disabled_rules = state.disabled_rules.filter((rule) => rule !== payload.rule);
      if (!payload.enabled) state.disabled_rules.push(payload.rule);
    } else {
      throw new Error("请提交一项规范或规则变更。");
    }
    state.revision++;
    return structuredClone(state);
  };
}

// The Pages build loads only bundled examples. Browser imports live in this tab.
function createBrowserDemo(seed) {
  const initial = seed.status.data.last_import;
  seed.cleaning = { ...initial, trace: { counts: initial.trace.counts, total_rows: seed.trace.length, examples: seed.trace } };
  const orderVersion = seed.workflow.datasets.find((dataset) => dataset.kind === "orders");
  seed.orders = seed.records[orderVersion.id];
  const workflow = createDemoWorkflow(seed);
  const governance = createDemoGovernance(seed.governance);
  const orders = createDemoOrders(seed);
  const suggest = createDemoTagger(seed.tagPrompt, seed.status.model);
  const imageUrls = new Map(seed.images.map((image) => [image.id, image.image_ref]));

  function bytesOf(payload) {
    return Uint8Array.from(atob(payload.content_b64), (char) => char.charCodeAt(0));
  }

  function addDocument(payload) {
    if (!/\.(txt|md|markdown)$/i.test(payload.filename)) throw new Error("在线版支持 TXT 和 Markdown。");
    const bytes = bytesOf(payload);
    let content;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      content = new TextDecoder("gb18030").decode(bytes);
    }
    content = content.trim();
    if (!content || content.includes("\0") || content.length > 200000) throw new Error("请选择 1 至 20 万字的文本文档。");
    if (/\bsk-[\w-]{16,}/.test(content)) throw new Error("文档疑似包含密钥，请移除后再导入。");
    const title = content.match(/^#{1,3}[ \t]+([^\n]+)/)?.[1] || payload.filename.replace(/\.[^.]+$/, "");
    const metadata = {
      id: "browser-" + payload.filename, title: title.slice(0, 100),
      source: payload.filename, updated_at: new Date().toISOString(),
    };
    seed.documents = [{ ...metadata, content }, ...seed.documents.filter((doc) => doc.id !== metadata.id)];
    seed.status.documents = [metadata, ...seed.status.documents.filter((doc) => doc.id !== metadata.id)];
    return { document: metadata };
  }

  async function addImage(payload) {
    const extension = payload.filename.split(".").pop().toLowerCase();
    if (!["png", "jpg", "jpeg", "webp"].includes(extension)) throw new Error("支持 JPG、PNG 和 WebP 图片。");
    const bytes = bytesOf(payload);
    const type = extension === "jpg" ? "jpeg" : extension;
    const blob = new Blob([bytes], { type: "image/" + type });
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const id = Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("");
    const existing = seed.images.find((image) => image.id === id);
    if (existing) return { image: existing };
    const decoded = await createImageBitmap(blob).catch(() => null);
    if (!decoded) throw new Error("无法读取图片，请检查文件格式。");
    const image = {
      id, filename: payload.filename, width: decoded.width, height: decoded.height,
      preview_url: `/api/images/${id}/preview`, revision: 1, tags: [], suggested_tags: [],
      business_sources: [], business_tags: [], review_status: "pending", reviewed_at: null,
    };
    decoded.close();
    imageUrls.set(id, URL.createObjectURL(blob));
    seed.images.unshift(image);
    return { image };
  }

  async function editImage(id, action, payload) {
    const image = seed.images.find((item) => item.id === id);
    if (!image) throw new Error("无法找到该图片。");
    const changes = {};
    if (action === "suggest") {
      changes.suggested_tags = await suggest(imageUrls.get(id));
      changes.suggested_model = seed.status.model;
      changes.suggested_at = new Date().toISOString();
      changes.review_status = "pending";
      changes.reviewed_at = null;
    } else {
      if (payload.tags.length > 20 || payload.tags.some((tag) => [...tag].length > 24)) {
        throw new Error("每张图片最多 20 个标签，每个标签最多 24 个字。");
      }
      changes.tags = [...payload.tags];
      changes.review_status = "reviewed";
      changes.reviewed_at = new Date().toISOString();
    }
    if (image.revision !== payload.revision) {
      throw Object.assign(new Error("请重新读取图片。"), { status: 409 });
    }
    Object.assign(image, changes, { revision: image.revision + 1 });
    return { image: { ...image } };
  }

  async function request(path, payload) {
    if (path === "/api/status") return seed.status;
    if (path === "/api/governance") return governance(payload);
    if (path.startsWith("/api/workflow")) return workflow.request(path, payload);
    if (path === "/api/ask") return getDemoAnswer(seed, payload.question);
    if (path === "/api/import/documents") return addDocument(payload);
    if (path.startsWith("/api/documents/")) {
      const id = decodeURIComponent(path.slice("/api/documents/".length));
      return seed.documents.find((doc) => doc.id === id);
    }
    if (path === "/api/images") return payload ? addImage(payload) : { images: structuredClone(seed.images) };
    const edit = /^\/api\/images\/([a-f0-9]+)\/(suggest|tags)$/.exec(path);
    if (edit) return editImage(edit[1], edit[2], payload);
    return orders.request(path, payload);
  }

  return {
    request, imageUrl: (id) => imageUrls.get(id), attachDownload: workflow.attachDownload,
    repository: "https://github.com/Chen-0305/DataAI",
  };
}

window.dataAIPreview = createBrowserDemo(demoSeed);
