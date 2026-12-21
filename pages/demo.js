"use strict";

// The Pages build loads only bundled examples. Browser imports live in this tab.
function createBrowserDemo(seed) {
  const initial = seed.status.data.last_import;
  seed.cleaning = { ...initial, trace: { counts: initial.trace.counts, total_rows: seed.trace.length, examples: seed.trace } };
  const orderVersion = seed.workflow.datasets.find((dataset) => dataset.kind === "orders");
  seed.orders = seed.records[orderVersion.id];
  const workflow = createDemoWorkflow(seed);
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
