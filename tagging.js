"use strict";

function createTaggingTrial(input, config) {
  const hint = document.getElementById("image-suggest-hint");
  const label = input.closest("label");
  const originalHint = hint.textContent;
  const storageKey = "DataAI:tagging-trial";
  const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "button button-outline";
  toggle.hidden = true;
  hint.after(toggle);
  let token = "";
  let active = false;
  let timer;

  function switchMode(useTrial, notice = "") {
    active = useTrial;
    input.value = "";
    label.hidden = active;
    toggle.hidden = !token;
    toggle.textContent = active ? "使用自己的密钥" : "切回临时标注";
    if (!active) {
      hint.textContent = notice + originalHint;
      return;
    }
    const end = new Date(config.expires).toLocaleString("zh-CN", {
      timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "medium", hour12: false,
    });
    hint.textContent = `48 小时临时标注，至北京时间 ${end}。点击生成建议会通过临时服务将缩略图发送给千问。`;
  }

  function endTrial(notice) {
    clearTimeout(timer);
    token = "";
    try {
      sessionStorage.removeItem(storageKey);
    } catch { /* Storage may be disabled. */ }
    switchMode(false, notice);
  }

  function readLink() {
    const incoming = location.hash.startsWith("#images?trial=");
    let value = incoming ? location.hash.slice("#images?trial=".length) : "";
    if (incoming) history.replaceState(history.state, "", "#images");
    if (!config || !/^https:\/\/[a-z0-9.-]+\/api\/label$/.test(config.url) || !Number.isSafeInteger(config.expires)) {
      if (incoming) endTrial("临时标注链接已失效。");
      return;
    }
    if (!incoming) {
      try {
        const stored = JSON.parse(sessionStorage.getItem(storageKey));
        if (stored?.url === config.url && stored.expires === config.expires) value = stored.token;
      } catch { /* Only this tab's memory is available. */ }
    }
    if (!tokenPattern.test(value)) {
      if (incoming) endTrial("临时标注链接无效。");
      return;
    }
    const remaining = config.expires - Date.now();
    if (remaining <= 0) {
      endTrial("临时标注已到期。");
      return;
    }
    token = value;
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ url: config.url, expires: config.expires, token }));
    } catch { /* The link still works until this tab reloads. */ }
    clearTimeout(timer);
    timer = setTimeout(() => endTrial("临时标注已到期。"), remaining);
    switchMode(true);
  }

  toggle.addEventListener("click", () => switchMode(!active));
  window.addEventListener("hashchange", () => {
    if (location.hash.startsWith("#images?trial=")) readLink();
  });
  readLink();

  async function send(blob) {
    if (!active || Date.now() >= config.expires) {
      if (active) endTrial("临时标注已到期。");
      throw new Error("请确认当前标注方式后重试。");
    }
    const current = token;
    let response;
    try {
      response = await fetch(config.url, {
        method: "POST", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(40000), body: blob,
        headers: { Authorization: "Bearer " + current, "Content-Type": "image/webp" },
      });
    } catch {
      throw new Error("临时标注服务连接失败，请重试或切换到自己的密钥。");
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const errors = { 401: "临时标注链接无效。", 403: "临时标注不可用。", 410: "临时标注已到期。", 429: "临时标注已达到调用上限。" };
      const message = result?.error || errors[response.status] || "临时标注服务暂时不可用，请稍后重试。";
      if (current === token && errors[response.status]) endTrial(message);
      throw new Error(message);
    }
    return result?.tags;
  }

  return { isActive: () => active, send };
}

function createDemoTagger(prompt, model) {
  const input = document.getElementById("demo-credentials");
  const trial = createTaggingTrial(input, typeof demoSeed === "undefined" ? null : demoSeed.trial);
  document.getElementById("image-editor").addEventListener("close", () => { input.value = ""; });

  async function readCredentials() {
    const file = input.files[0];
    if (!file) throw new Error("请先选择你从阿里云百炼导出的密钥 CSV。");
    if (!/\.csv$/i.test(file.name) || file.size > 32768) throw new Error("请选择 32 KiB 以内的百炼密钥 CSV。");
    const fields = new Map();
    try {
      const bytes = await file.arrayBuffer();
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        text = new TextDecoder("gb18030", { fatal: true }).decode(bytes);
      }
      for (const [name, value] of demoCsvRows(text)) {
        if (value) fields.set(name.trim(), value.trim());
      }
    } catch {
      throw new Error("无法读取密钥 CSV，请检查文件格式和编码。");
    }
    const key = fields.get("apiKey") || "";
    const base = (fields.get("openAiCompatible") || "").replace(/\/+$/, "");
    if (!/^sk-[!-~]{8,253}$/.test(key)) throw new Error("请检查 CSV 中的 apiKey 字段。");
    // Match the entire URL before attaching the credential, including the fixed API path.
    const official = /^https:\/\/(?:dashscope(?:-intl|-us|-hk|-jp)?|[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1|us-east-1|ap-northeast-1|cn-hongkong)\.maas)\.aliyuncs\.com\/compatible-mode\/v1$/;
    if (!official.test(base)) throw new Error("请检查 CSV 中的 openAiCompatible 字段，需使用阿里云百炼官方 HTTPS 兼容接口。");
    return { key, url: base + "/chat/completions" };
  }

  async function thumbnail(imageURL) {
    const url = new URL(imageURL, document.baseURI);
    if (url.origin !== location.origin) throw new Error("请选择本页的图片。");
    const image = new Image();
    image.src = url.href;
    try {
      await image.decode();
    } catch {
      throw new Error("图片读取失败，请重新选择图片。");
    }
    const scale = Math.min(1, 800 / image.naturalWidth, 600 / image.naturalHeight);
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(width, 32);
    canvas.height = Math.max(height, 32);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, Math.floor((canvas.width - width) / 2), Math.floor((canvas.height - height) / 2), width, height);
    return canvas;
  }

  function parseTags(values) {
    if (!Array.isArray(values)) throw new Error("千问返回的标签格式无效，请重试。");
    const tags = new Map();
    for (const value of values) {
      if (typeof value !== "string") continue;
      const tag = value.trim().normalize("NFC");
      if (!tag || [...tag].length > 24 || /\p{C}/u.test(tag)) continue;
      const key = tag.toLowerCase();
      if (!tags.has(key)) tags.set(key, tag);
      if (tags.size === 8) break;
    }
    return [...tags.values()];
  }

  return async function suggest(imageURL) {
    if (trial.isActive()) {
      const canvas = await thumbnail(imageURL);
      const preview = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.86));
      if (preview?.type !== "image/webp") throw new Error("当前浏览器无法生成 WebP 缩略图。");
      return parseTags(await trial.send(preview));
    }
    const { key, url } = await readCredentials();
    const preview = (await thumbnail(imageURL)).toDataURL("image/webp", 0.86);
    const messages = [
      { role: "system", content: prompt },
      { role: "user", content: [
        { type: "image_url", image_url: { url: preview } },
        { type: "text", text: "请按 JSON 格式给出这张图片的建议标签。" },
      ] },
    ];
    let response;
    try {
      response = await fetch(url, {
        method: "POST", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(30000),
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages, temperature: 0.1, enable_thinking: false, max_tokens: 300,
          response_format: { type: "json_object" } }),
      });
    } catch {
      throw new Error("连接百炼失败或超时，请检查网络和所在地域的接口是否允许浏览器调用。");
    }
    if (!response.ok) {
      const errors = {
        400: "百炼无法处理这张图片，请换一张图片重试。",
        401: "百炼鉴权失败，请检查密钥及其地域。",
        403: "当前百炼业务空间缺少模型调用权限。",
        404: "请检查当前地域和业务空间是否支持此模型。",
        429: "百炼请求达到限额，请稍后重试。",
      };
      throw new Error(errors[response.status] || "百炼暂时无法响应，请稍后重试。");
    }
    try {
      const result = await response.json();
      return parseTags(JSON.parse(result.choices[0].message.content).tags);
    } catch {
      throw new Error("千问返回的标签格式无效，请重试。");
    }
  };
}
