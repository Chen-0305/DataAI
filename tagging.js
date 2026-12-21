"use strict";

function createDemoTagger(prompt, model) {
  const input = document.getElementById("demo-credentials");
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
    return canvas.toDataURL("image/webp", 0.86);
  }

  function parseTags(response) {
    const values = JSON.parse(response.choices[0].message.content).tags;
    if (!Array.isArray(values)) throw new Error();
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
    const { key, url } = await readCredentials();
    const preview = await thumbnail(imageURL);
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
      return parseTags(await response.json());
    } catch {
      throw new Error("千问返回的标签格式无效，请重试。");
    }
  };
}
