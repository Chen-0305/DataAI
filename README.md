# DataAI 业务问数 Demo

[打开在线演示](https://chen-0305.github.io/DataAI/) · [数据治理](https://chen-0305.github.io/DataAI/#governance) · [图片标注](https://chen-0305.github.io/DataAI/#images) · [数据集管理](https://chen-0305.github.io/DataAI/#datasets)

在线演示在浏览器中运行，支持样例订单同步、CSV 清洗、TXT 和 Markdown 导入、图片标注与复核、数据集交付、基础问数和千问评测回放。页面刷新后恢复样例。需要实时标注图片时，在标签编辑窗口选择自己的百炼密钥 CSV，再点击「千问生成建议」。浏览器会把缩略图和鉴权请求直接发给 CSV 中指定的阿里云百炼官方接口，调用计入该账号。

本机版使用 SQLite 保存订单、文档和标注结果，支持 PDF、DOCX、DOC 解析，以及使用阿里云百炼 `qwen3.8-max` 实时问数、图片标注和模型评测。

## 启动

双击 [start-demo.cmd](start-demo.cmd)。浏览器会打开 [本机演示](http://127.0.0.1:8765/)。首次启动会装入模拟订单和 3 份示例业务知识。已用 Python 3.12 验证。

项目迁移到新电脑时，在项目目录执行以下两条命令准备文档和图片处理环境。启动器会自动使用目录里的 `.venv`。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

启动器日志在 `.local/server.log`，模拟订单和演示知识的数据库为 `.local/dataai.sqlite3`。如 `8765` 已被占用，可以运行 `python launch.py --port 8766`。

## 局域网启动

将以下示例地址替换为当前网卡的 IPv4 地址和前缀长度。工作台会同时监听指定网卡和本机环回地址。

```powershell
python launch.py --lan 192.168.1.20/24
```

先停止已占用同一端口的旧进程。局域网演示可在专用网络中为指定网段放行 TCP 8765。服务允许同网段访客查看资料、导入数据和使用已配置的模型，适合可信的演示网络。

## 数据治理

从左侧进入[数据治理](http://127.0.0.1:8765/#governance)。本机版把规范和规则开关保存在当前工作区的 SQLite 中。在线演示的操作只在本页有效，刷新会恢复内置规范。

- **规范管理**支持新增、编辑、启停和筛选。问答查询按关键词检索已启用的规范并引用原文，不调用模型，也不会把规范自动写入业务知识库。
- **治理规则**可开关订单字段校验、批内订单号唯一性、文档信息完整性和图片标签复核四项检查。开关只影响质控报告，导入时的必填、金额等校验保持原有逻辑。
- **标签适用范围**按图片统计业务标签、千问建议、正式标签和已复核的正式标签，可返回图片列表查看。
- **测试库**用独立样例检查七种情况。在线版使用构建时保存的订单清洗明细，本机版会在独立临时库中执行。文档和图片用例使用内置样例实时检查。
- **数据质控**检查最近一次订单导入和当前全部文档、图片。打开[在线质控示例](https://chen-0305.github.io/DataAI/#governance/quality)，112 行样例中有 3 行校验失败、1 行批内重复。点击“定位原行”可跳转到对应清洗页，查看原始字段和规则。与库内记录相同而跳过的订单不计为批内重复。
- **数据洞察**显示订单处理分布、当前数据量及关联数据集的版本和样本数。

## 数据生产到业务应用

[工作台首页](http://127.0.0.1:8765/#overview)提供智能问数、常用入口和经营概览。可从左侧菜单直接进入各环节。

1. 业务系统通过接口推送图片或同步订单，也可手动导入订单 CSV 和业务文档。
2. 数据生产环节包含订单逐行清洗和校验、文档解析，以及图片标签建议和人工复核。各入口可查看结果和失败原因。
3. 在[数据集管理](http://127.0.0.1:8765/#datasets)生成带版本的快照，可选清洗后订单、预训练语料、SFT 问答、评测样例、RAG 语料和已复核图片标签。每个版本可预览、下载 JSONL 和登记一次交付。
4. 在同一页可以用 SFT 数据集准备训练材料，导出训练清单和 JSONL。业务应用演示使用当前千问服务和本机知识库。
5. 在[能力评测](http://127.0.0.1:8765/#evaluation)选择评测数据集，用千问跑已标注的演示题，查看逐题判断、准确率、召回率和 F1。每个报告绑定数据集版本和实际调用的模型。
6. 局域网工作台可直接演示业务问数和知识引用。业务系统可通过 `/api/status` 检查可用状态，通过 `/api/ask` 提交问题。

## 演示

1. 在数据源页面同步模拟业务系统，查看接收、入库、重复和拒绝的行数。也可以导入最大 5 MiB、UTF-8 或 GB18030 编码的 CSV。用同一来源的相同订单重复同步可以看到去重结果。
2. 在「数据处理」或「业务知识库」选择文件。支持带文本层的 PDF、DOCX、Word 97–2003 的 DOC、TXT 和 Markdown，每个文件最多 10 MiB，可以一次选择多份。导入后可以在知识库预览提取到的文字。
3. 在问数页面提问，在回答下方查看数据表、执行的查询和知识库引用。

## 查看订单如何清洗

打开[数据处理](http://127.0.0.1:8765/#data)，可以在同一页看到原始接入、清洗校验、去重入库的数量。选一条处理样例可对比原始值和标准值，例如日期统一成 `YYYY-MM-DD`，`completed` 映射为「已完成」。订单金额以元校验格式和范围，清洗对照保留原值。界面同时显示重复或校验失败的原因。

模拟预览在独立的内存数据库中运行同一套清洗规则。业务接口同步和 CSV 导入会保存每条输入的清洗明细，包括新增、更新、重复和拒绝原因，打开数据处理页可分页查看最近一批。旧批次保留当时保存的样例，重新导入原文件即可生成完整明细。

## 图片标签

打开[图片标签](http://127.0.0.1:8765/#images)。图片可以手动上传，也可以由业务系统传入，支持 JPG、PNG 和静态 WebP，每张最多 10 MiB。

点击「编辑标签」后可以手动填写、选用业务系统提供的标签，或点击「千问生成建议」。请求会把去除元数据的图片缩略图发给阿里云百炼 `qwen3.8-max`。建议出现后，勾选需要的标签，也可自行填写，再点击「确认复核并保存」。正式标签用于筛选，列表也可以按待复核或已复核状态查找。

### 业务系统传入图片

向 `POST /api/import/images` 提交 JSON。`external_id` 是业务系统中的图片 ID，`source_system` 可区分多个系统。`tags` 是可选的已有标签，`auto_label` 默认为 `false`。每次使用相同系统和图片 ID 提交相同内容可安全重试。

```powershell
$imagePath = 'C:\Data\设备现场.jpg'
$body = @{
    filename = [IO.Path]::GetFileName($imagePath)
    content_b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($imagePath))
    source_system = '巡检系统'
    external_id = 'inspection-photo-001'
    tags = @('现场')
    auto_label = $true
} | ConvertTo-Json -Compress
Invoke-RestMethod -Uri 'http://127.0.0.1:8765/api/import/images' -Method Post `
  -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($body))
```

只有图片字节时，也可发送 `Content-Type: application/octet-stream`，通过查询参数传入 `filename`、`source_system`、`external_id` 和可选的 `auto_label=true`。文件名和业务参数应做 URL 编码。千问请求失败时，已接收的图片仍可复核，响应同时返回 `tagging_error`。业务系统可用响应中的 `image.id` 调用 `GET /api/images/{id}`，读取 `review_status` 和人工确认后的 `tags`。

## 问数示例

可以直接试这三个问题。

- 2026 年 11 月各区域净销售额排名？
- 净销售额和退款是怎么统计的？
- 2026 年 10 月和 11 月净销售额对比，按业务口径解释。

订单类问题由千问识别查询条件，程序在本机 SQLite 上计算。净销售额按已完成、已退款订单的订单金额减退款金额，已取消和待付款订单不计入。资料类问题从正文中查找依据，PDF 引用带原页码。发给阿里云百炼的是问题和按需使用的字段信息、资料名称、知识片段或查询结果。文件在本机解析，凭据只在本机服务端读取。

## 业务系统传入文件

业务系统可以向本机的 `POST /api/import/documents?filename=文件名` 提交文件字节，使用 `Content-Type: application/octet-stream`。文件名需包含扩展名，并进行 URL 编码。接口返回文档 ID，成功导入后即可在知识库查看和提问。

```powershell
$documentPath = 'C:\Data\业务规则.pdf'
$fileName = [Uri]::EscapeDataString([IO.Path]::GetFileName($documentPath))
Invoke-RestMethod -Uri "http://127.0.0.1:8765/api/import/documents?filename=$fileName" `
  -Method Post -ContentType 'application/octet-stream' -InFile $documentPath
```

资料问答可以检索正文和 DOCX 表格。要对订单逐行汇总或对账，可通过订单 CSV 或 JSON 接口提供结构化记录。文字型 PDF 最多 300 页，每份资料最多提取 20 万字符。扫描 PDF 和图片后续通过 OCR 接入，音频通过转写接入。格式解析器在 `document_extract.py` 统一注册，解析结果可带页码或时间位置，再进入同一知识库。

## 更换业务数据源

配置实际订单 API 时，在新进程启动前传入 `--orders-url` 或设置 `DATAAI_ORDERS_URL`。如果业务 API 要求 Bearer Token，可在服务进程的环境中设置 `DATAAI_ORDERS_TOKEN`。应用使用 `GET` 拉取，接受 JSON 数组或包含 `orders` 数组的 JSON 对象。页面中的同步按钮会触发拉取和清洗。

```powershell
python launch.py --port 8765 --orders-url "https://orders.example.com/api/orders"
```

每个实际订单 API 的数据独立保存在 `.local/dataai-live-<id>.sqlite3`。在页面同步后可查看实际订单。真实数据源的知识库初始有 3 份示例文档，也可以上传自己的业务口径。

本机可以通过 [模拟业务订单 API](http://127.0.0.1:8765/api/demo/orders) 查看示例响应，也可以下载 [订单 CSV 样例](samples/orders.csv)。CSV 示例字段如下，金额单位为元，退款金额可留空。

```csv
订单号,订单日期,区域,渠道,商品,数量,订单金额,退款金额,订单状态
```

接入字段结构不同的业务系统时，可以先把字段映射成示例响应的格式再同步。

## 阿里云百炼配置

可通过 `DASHSCOPE_API_KEY` 和 `DASHSCOPE_BASE_URL` 设置密钥和兼容接口地址。也可使用百炼导出的 CSV，文件需包含 `apiKey` 和 `openAiCompatible` 两项。将 CSV 保存在 `.local/credentials.csv`，或在 `.local/credentials-path.txt` 中填写文件路径，也可以通过启动参数指定。

```powershell
python launch.py --credentials-file ".local\credentials.csv"
```

启动参数在开启新进程时生效。修改配置时，如果默认端口已运行一个 Demo，可用空闲端口启动新的进程。

## 构建在线演示

安装依赖后运行 `python build_pages.py`。构建脚本在临时数据库中导入内置样例，读取 `pages/sample-results.json` 中保存的示例作答和图片标签，将站点生成到 `dist/`。GitHub Pages 从 `gh-pages` 分支的根目录发布。
