# 自定义 HTTP 数据源协议规范（Custom HTTP Provider Spec v1）

> **协议版本**：`v1`  
> **适用对象**：希望为 `ashare-volpulse` 接入自有行情源（如券商 SDK 桥接、量化终端本地服务、自建行情数据库或私有代理）的开发者与高级用户。  
> **设计原则**：跨语言、零侵入、强校验、可降级。任何能提供 HTTP + UTF-8 JSON 的语言（Python / Go / Node.js / Rust / C# 等）均可在百行代码内完成适配。

---

## 1. 接入总览

当用户在应用「设置 → 数据与系统 → 自定义 HTTP 数据源」中启用自定义数据源并填写 `Base URL`（例如 `http://127.0.0.1:18080`）后，主进程会通过标准 HTTP `GET` 请求对接该服务：

- **默认关闭**：开源版本默认不启用自定义数据源，内置公开源与同花顺 Fuyao 行为 100% 不变。
- **按能力按需接管**：服务端通过 `GET /v1/health` 声明自身支持的能力（`snapshots`、`intraday`、`calendar`、`search`），并在用户配置中按需勾选启用；未声明或未启用的能力会自动沿用内置数据源。
- **内置源自动兜底**：当自定义数据源出现超时、连接断开、HTTP 5xx 或契约校验失败时，客户端自动触发有界指数退避并平滑故障转移至内置数据源（如腾讯/新浪），恢复探测成功后再平滑切回，确保盘中不中断看盘。
- **安全边界**：
  - 仅允许 `http://` 与 `https://` 协议；本地桥接服务**强烈建议绑定 `127.0.0.1`**，避免暴露到公网。
  - 若需鉴权，客户端通过 HTTP Header `Authorization: Bearer <token>` 传递令牌（Token 在客户端由系统 `safeStorage` 加密保存），**严禁通过 URL Query 传递任何凭据**。

---

## 2. 通用约定

### 2.1 请求与编码
- 所有接口均为 `HTTP GET`，响应体必须为 `Content-Type: application/json; charset=utf-8`。
- 客户端请求默认携带以下请求头：
  - `Accept: application/json`
  - `X-Volpulse-Protocol: 1`
  - `Authorization: Bearer <token>`（仅当用户在设置页配置了认证 Token 时附带）
- `Base URL` 尾部斜杠由客户端自动规范化去除，例如 `http://127.0.0.1:18080/` 拼接 `/v1/health` 后为 `http://127.0.0.1:18080/v1/health`。
- 单次请求默认超时 `5000ms`（用户可在 `1000ms–30000ms` 间配置）。

### 2.2 标准代码、时间与单位硬不变量

所有返回数据必须在服务端（或桥接层）完成标准化，严格满足以下口径：

| 字段类别 | 统一规范 | 说明与示例 |
| --- | --- | --- |
| **标的代码 (`symbol`)** | 标准 `thscode`（大写） | `000001.SH`、`399106.SZ`、`399001.SZ`、`399006.SZ`、`000680.SH`、`600519.SH`、`300750.SZ`、`510300.SH` |
| **交易日 (`tradeDate` / `date`)** | `YYYY-MM-DD`（北京时间） | 如 `"2026-11-24"` |
| **时间戳 (`timestampMs`)** | Unix 毫秒整数（UTC 毫秒，对应北京时间行情时刻） | 如 `1795408200000` |
| **价格 / 点位** | 人民币元 / 指数点位（有限正数） | 停牌或集合竞价前无成交时允许 `0`，非数字/负数将被拒收 |
| **成交额 (`turnover` / `cumTurnover` / `barTurnover` / `auctionTurnover`)** | **人民币元**（`number`） | **绝非万元或亿元**；如 `771861010309` 表示 `7718.61 亿元`。缺失数据请返回 `null` 或省略该条，**严禁补 `0` 冒充真实行情** |
| **成交量 (`volumeShares` / `cumVolume`)** | **股**（`number`） | 若上游原始单位为「手」，必须 `× 100`；若沪深存在「手/张」差异，必须先在桥接层统一换算为股 |
| **涨跌幅 (`changePct`)** | 百分比数值（`number`） | `+1.46%` 传 `1.46`，`-2.35%` 传 `-2.35`（不是 `0.0146`） |

### 2.3 两市总成交额与指数口径要求

客户端严格遵循以下领域不变量（详见 [`docs/PLAN.md`](PLAN.md) 与 [`docs/DATA_SOURCES.md`](DATA_SOURCES.md)）：

1. **沪深两市总成交额防重复累加**：
   - 客户端固定按 **`000001.SH`（上证指数）+ `399106.SZ`（深证综指）** 计算两市总成交额，不含北证。
   - 若开启 `snapshots` 或 `intraday` 能力，自定义上游必须能正确返回 `000001.SH` 与 `399106.SZ`；任一侧缺失时客户端会显式标记两市总成交额为降级状态，绝不以单边数据冒充全市场。
2. **创业板指（`399006.SZ`）口径分组 (`cybScopeGroup`)**：
   - 公开行情源在 `399006.SZ` 上存在约 `1.13%` 的口径差异（腾讯/新浪为 `tx_sina` 组，东财/同花顺为 `em_hithink` 组）。
   - 为避免跨源混除制造假放缩量，自定义数据源默认归入独立口径组 **`custom`**（仅与同为 `custom` 的历史基线对比，不与腾讯或东财的历史基线直接混算）。
   - 如果开发者经实测确认其上游的 `399006.SZ` 成交额与某内置组 100% 一致，可在 `/v1/health` 中显式返回 `"cybScopeGroup": "tx_sina"` 或 `"em_hithink"`（用户亦可在设置页覆写）。

---

## 3. 端点详细契约

| # | 端点 | 必需性 | 对应能力标识 | 说明 |
| :---: | --- | :---: | --- | --- |
| 1 | `GET /v1/health` | **必填** | — | 健康检查、协议版本校验与能力发现 |
| 2 | `GET /v1/snapshots` | 按能力 | `snapshots` | 批量实时行情快照（指数、A 股、场内基金） |
| 3 | `GET /v1/intraday` | 按能力 | `intraday` | 单标的近 `N` 日 1 分钟分时基线与 `09:25` 集合竞价锚点 |
| 4 | `GET /v1/calendar` | 按能力 | `calendar` | A 股交易所交易日历（精确跨节假日） |
| 5 | `GET /v1/search` | 按能力 | `search` | 沪深 A 股、指数与场内基金关键词搜索 |

---

### 3.1 健康检查与能力发现：`GET /v1/health`（必填）

用于设置页「连接测试」、主进程故障恢复探测以及能力发现。

#### 响应示例（HTTP 200）

```json
{
  "ok": true,
  "protocolVersion": "1",
  "name": "My Local Market Bridge",
  "capabilities": {
    "snapshots": true,
    "intraday": true,
    "calendar": true,
    "search": false
  },
  "cybScopeGroup": "custom",
  "serverTimeMs": 1795408200123
}
```

#### 字段约束

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `ok` | `boolean` | 是 | 必须为 `true` 才视为健康；为 `false` 时可附带 `message` 说明原因 |
| `protocolVersion` | `string` | 是 | 当前固定为 `"1"`；不匹配时客户端拒绝启用并提示协议版本不兼容 |
| `name` | `string` | 否 | 服务端自报展示名（最多 24 字符）；仅在用户未自定义显示名时作为建议名称 |
| `capabilities` | `object` | 是 | 至少有一项能力为 `true`：`snapshots`、`intraday`、`calendar`、`search`（缺省字段视为 `false`） |
| `cybScopeGroup` | `"custom" \| "tx_sina" \| "em_hithink"` | 否 | 创业板指 `399006.SZ` 口径组声明，缺省 `"custom"` |
| `serverTimeMs` | `number` | 否 | 服务端当前 Unix 毫秒时间戳（可用于调试时钟偏移） |
| `message` | `string` | 否 | 可选状态或错误说明（如登录态未就绪时的简短提示） |

---

### 3.2 批量实时快照：`GET /v1/snapshots`

盘中交易时段按用户配置的刷新周期（默认 3 秒，范围 3–15 秒）发起批量拉取。

#### 请求参数

| Query 参数 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `symbols` | `string` | 是 | 逗号分隔的标准 `thscode` 列表，如 `000001.SH,399106.SZ,399001.SZ,399006.SZ,000680.SH,600519.SH`。单次默认最多 50 个标的，超出时客户端自动分批请求。 |

#### 响应示例（HTTP 200）

```json
{
  "items": [
    {
      "symbol": "000001.SH",
      "name": "上证指数",
      "price": 3548.37,
      "prevClose": 3538.95,
      "open": 3567.84,
      "high": 3585.22,
      "low": 3539.01,
      "changeAmt": 9.42,
      "changePct": 0.27,
      "volumeShares": 49352629600,
      "turnover": 771861010309,
      "tradeDate": "2026-11-24",
      "timestampMs": 1795417203000
    }
  ]
}
```

#### 字段约束与容错补算规则

| 字段 | 类型 | 必填 | 校验与补算规则 |
| --- | --- | :---: | --- |
| `symbol` | `string` | 是 | 必须匹配 `^\d{6}\.(SH\|SZ)$`（不区分大小写，客户端自动转大写） |
| `name` | `string` | 否 | 缺省或空串时，客户端自动从本地指数/自选股 `nameLookup` 补全 |
| `price` | `number` | 是 | 有限非负数（`>= 0`） |
| `prevClose` | `number` | 是 | 有限非负数（`>= 0`） |
| `open` / `high` / `low` | `number` | 否 | 缺省时回退为 `price` |
| `changeAmt` | `number` | 否 | 缺省时若 `price > 0 && prevClose > 0`，自动按 `price - prevClose` 补算 |
| `changePct` | `number` | 否 | 缺省时若 `price > 0 && prevClose > 0`，自动按 `((price - prevClose) / prevClose) * 100` 补算 |
| `volumeShares` | `number` | 否 | 累计成交量（**股**），缺省为 `0`；必须为有限非负数 |
| `turnover` | `number` | 是 | **当日累计成交额（人民币元）**，必须为有限非负数 |
| `tradeDate` | `string` | 是 | `YYYY-MM-DD`，必须为合法日期格式 |
| `timestampMs` | `number` | 是 | 有限正整数（Unix 毫秒时间戳） |

> **部分标的缺失处理**：若请求 10 个标的，服务端某 1 个标的暂无数据，直接不返回该条即可（**严禁伪造 `turnover: 0` 的假条目**）。客户端若对单条字段校验失败会跳过该条；若整批有效条目数为 0（且请求列表非空），客户端判定本次拉取失败并计入退避与故障转移。

---

### 3.3 多日 1 分钟分时基线：`GET /v1/intraday`

在启动初始化、跨日切换、新增自选股以及盘后校准时按需调用，用于补齐「今日已过分钟 + 上一交易日 + 近 5 日均值基线 + 历史全天预测模板」。

#### 请求参数

| Query 参数 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `symbol` | `string` | 是 | 单个标准 `thscode`，如 `000001.SH` |
| `days` | `number` | 否 | 期望返回的最近交易日数量（默认 `5`，建议服务端尽可能返回 `2..10` 个交易日；客户端会根据本地 SQLite 需求请求 `days=5` 或 `days=10`） |

#### 响应示例（HTTP 200）

```json
{
  "symbol": "000001.SH",
  "days": [
    {
      "tradeDate": "2026-11-24",
      "prevClose": 3538.95,
      "auction": {
        "openPrice": 3567.84,
        "auctionTurnover": 12728771688.5
      },
      "bars": [
        {
          "minuteIndex": 0,
          "minuteStr": "09:30",
          "price": 3565.12,
          "cumVolume": 1823400000,
          "cumTurnover": 29541200000,
          "barTurnover": 16812428311.5
        },
        {
          "minuteIndex": 1,
          "minuteStr": "09:31",
          "price": 3562.45,
          "cumVolume": 2911000000,
          "cumTurnover": 46210900000,
          "barTurnover": 16669700000
        }
      ]
    }
  ]
}
```

#### 分钟轴与集合竞价强约束（核心必读）

1. **连续交易 240 根折叠索引 (`minuteIndex: 0..239`)**：
   - 上午连续竞价（120 根）：`0` 对应 `09:30:00–09:30:59`（标签 `09:30`）… `119` 对应 `11:29:00–11:30:00`（标签 `11:29`）。
   - **午休严格折叠**：`11:30–13:00` 不产生任何柱子，不得返回午休重复节点。
   - 下午连续竞价（120 根）：`120` 对应 `13:00:00–13:00:59`（标签 `13:00`）… `239` 对应 `14:59:00–15:00:00`（标签 `14:59`，包含 `14:57–15:00` 收盘集合竞价终态）。
   - **盘后固定价格交易必须过滤**：`15:01–15:30` 的盘后定价成交不得混入 `bars` 或 `cumTurnover(239)`。
   - > **时间戳对齐提醒**：不同上游对 1 分钟 K 线的命名存在**前推**（`09:30` 表示 `09:30–09:31`）与**后推**（`09:31` 表示 `09:30–09:31`，`09:30` 表示开盘集合竞价）两种惯例。桥接服务必须将连续竞价第一分钟映射为 `minuteIndex = 0`、最后一分钟映射为 `minuteIndex = 239`。
2. **`09:25` 开盘集合竞价 (`auction`) 与首分钟关系**：
   - `auction` 为独立锚点，若某日无法取得开盘集合竞价数据，请传 `null`（绝不填 `0` 冒充）。
   - `bars[0].cumTurnover`（即 `minuteIndex = 0` 的当日累计成交额）**必须包含开盘集合竞价成交额**，以确保与全天快照的当日累计口径无缝衔接。
   - `bars[0].barTurnover` 若提供，应代表纯连续竞价第一分钟增量（`cumTurnover(0) - auctionTurnover`）；若不提供（传 `null` 或省略），客户端将按 `auction` 与前一根 `cumTurnover` 自动推导。
3. **单日数组与单根字段约束**：
   - `days` 可按日期升序或倒序返回，客户端会自动按 `tradeDate` 去重并规范化排序。
   - 单根 `bar` 必填字段：`minuteIndex`（整数 `0..239`）、`price`（有限非负数）、`cumTurnover`（人民币元，有限非负数且原则上单调非降）。
   - 选填字段：`minuteStr`（缺省由客户端按 `minuteIndex` 自动生成）、`cumVolume`（股，缺省 `0`）、`barTurnover`（元，缺省由客户端差分计算）。

---

### 3.4 交易日历：`GET /v1/calendar`

用于精确判定 A 股开休市、法定节假日以及跨长假后的上一交易日 `prevTradingDate`。客户端每日最多主动拉取 1 次并缓存至本地 SQLite。

#### 请求参数

| Query 参数 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `start` | `string` | 否 | 起始日期 `YYYY-MM-DD`（客户端默认传当前日期前 400 天） |
| `end` | `string` | 否 | 结束日期 `YYYY-MM-DD`（客户端默认传当前日期后 30 天） |

#### 响应示例（HTTP 200）

支持两种等价 JSON 形态（推荐使用对象数组，也兼容纯开市日期字符串数组）：

```json
{
  "items": [
    { "date": "2026-11-23", "isOpen": true },
    { "date": "2026-11-24", "isOpen": true },
    { "date": "2026-11-28", "isOpen": false }
  ]
}
```

或仅返回开市日简写：

```json
{
  "openDates": ["2026-11-23", "2026-11-24"]
}
```

#### 字段约束

- 日期必须为 `YYYY-MM-DD` 格式；客户端会自动过滤非法日期、去重并按升序排序。
- 若返回有效开市日数量为 `0`（例如服务端尚未准备好日历），客户端视为日历拉取失败并自动回退至下一优先级日历源（同花顺 Fuyao → SQLite 旧缓存 → 公开分时推断）。

---

### 3.5 标的搜索：`GET /v1/search`

用于自选股配置面板按代码、简称或拼音联想搜索沪深标的。

#### 请求参数

| Query 参数 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `q` | `string` | 是 | 用户输入关键词（UTF-8 URL 编码），如 `600519`、`茅台`、`510300` |
| `limit` | `number` | 否 | 最大返回条数，默认 `10`（上限 `50`） |

#### 响应示例（HTTP 200）

```json
{
  "items": [
    {
      "symbol": "600519.SH",
      "ticker": "600519",
      "name": "贵州茅台",
      "exchange": "SH",
      "assetType": "STOCK"
    },
    {
      "symbol": "510300.SH",
      "ticker": "510300",
      "name": "沪深300ETF",
      "exchange": "SH",
      "assetType": "FUND"
    }
  ]
}
```

#### 字段约束

- `symbol`：标准 `thscode`，仅接受沪深标的（`SH` / `SZ`）；北交所及场外基金条目将被客户端过滤。
- `ticker`：6 位代码（缺省时自动取 `symbol` 前 6 位）。
- `name`：非空标的名称。
- `exchange`：`"SH" | "SZ"`（缺省时按 `symbol` 后缀自动推导）。
- `assetType`：`"STOCK" | "INDEX" | "FUND"`（缺省时按代码规则推断）。

---

## 4. 错误响应与限流语义

非 200 响应建议返回如下 JSON 负载（即使返回纯文本，客户端也会按 HTTP 状态码处理并做安全截断）：

```json
{
  "error": {
    "code": "RATE_LIMITED",
    "message": "Upstream quota exceeded, retry after 5s"
  }
}
```

| HTTP 状态码 | 客户端处理语义 |
| --- | --- |
| `200` | 校验 JSON 契约；若 JSON 损坏或关键字段非法，记为可重试故障 |
| `400` / `404` | 请求不合法或未实现该端点；不可重试，记录错误并回退备源 |
| `401` / `403` | 认证 Token 无效或无权限；**不可重试**，设置页测试时提示检查认证令牌，盘中自动回退内置源 |
| `429` | 触发限流（`rateLimited = true`）；触发有界指数退避并按策略故障转移 |
| `500–504` / 网络超时 | 上游暂不可用（`retryable = true`）；计入连续失败计数，达到阈值后无缝切至内置备源，并在冷却期后自动探测恢复 |

---

## 5. 最小参考实现骨架（Python 标准库，零外部依赖）

以下骨架演示如何在本地 `127.0.0.1:18080` 起一个符合本规范 v1 的桥接服务；开发者只需把其中 4 个 `fetch_*` 占位函数替换成自己的行情 SDK 或数据库查询即可：

```python
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOST = "127.0.0.1"
PORT = 18080
AUTH_TOKEN = ""  # 可选：若非空，则校验 Authorization: Bearer <AUTH_TOKEN>


class BridgeHandler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _check_auth(self) -> bool:
        if not AUTH_TOKEN:
            return True
        return self.headers.get("Authorization") == f"Bearer {AUTH_TOKEN}"

    def do_GET(self) -> None:
        if not self._check_auth():
            self._send_json(401, {"error": {"code": "UNAUTHORIZED", "message": "Invalid token"}})
            return

        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)

        if parsed.path == "/v1/health":
            self._send_json(200, {
                "ok": True,
                "protocolVersion": "1",
                "name": "Local Bridge",
                "capabilities": {
                    "snapshots": True,
                    "intraday": True,
                    "calendar": True,
                    "search": False,
                },
                "cybScopeGroup": "custom",
            })
            return

        if parsed.path == "/v1/snapshots":
            symbols = [s.strip().upper() for s in query.get("symbols", [""])[0].split(",") if s.strip()]
            # TODO: 替换为你的实时快照查询或内存推送缓存读取（成交额单位：人民币元，成交量：股）
            self._send_json(200, {"items": []})
            return

        if parsed.path == "/v1/intraday":
            symbol = query.get("symbol", [""])[0].strip().upper()
            days = int(query.get("days", ["5"])[0])
            # TODO: 替换为你的 1 分钟分时基线查询（minuteIndex 0..239，折叠午休，过滤 >15:00）
            self._send_json(200, {"symbol": symbol, "days": []})
            return

        if parsed.path == "/v1/calendar":
            start = query.get("start", [""])[0]
            end = query.get("end", [""])[0]
            # TODO: 替换为你的交易日历查询
            self._send_json(200, {"openDates": []})
            return

        self._send_json(404, {"error": {"code": "NOT_FOUND", "message": f"Unknown path: {parsed.path}"}})


if __name__ == "__main__":
    print(f"Custom provider bridge listening on http://{HOST}:{PORT}")
    ThreadingHTTPServer((HOST, PORT), BridgeHandler).serve_forever()
```

---

## 6. 上线前自检清单

在将你的自定义 HTTP 数据源接入面板前，建议依次核对：

- [ ] `GET /v1/health` 返回 `ok: true`、`protocolVersion: "1"` 及正确的 `capabilities`。
- [ ] `GET /v1/snapshots?symbols=000001.SH,399106.SZ,399006.SZ,600519.SH` 返回的 `turnover` 单位确认为**人民币元**（与公开行情收盘额误差在合理范围内），`volumeShares` 单位确认为**股**。
- [ ] `000001.SH` 与 `399106.SZ` 均能稳定返回，相加等于沪深两市总成交额。
- [ ] `GET /v1/intraday?symbol=000001.SH&days=2` 单日完整交易日恰好包含 `0..239` 共 240 根分钟线，无午休节点、无 `15:01–15:30` 盘后节点，且 `bars[239].cumTurnover` 与当日收盘快照 `turnover` 基本一致。
- [ ] 若包含 `09:25` 集合竞价数据，确认 `auction.auctionTurnover` 为独立锚点且 `bars[0].cumTurnover >= auction.auctionTurnover`。
- [ ] `GET /v1/calendar` 返回覆盖近一年及当月的开市日列表，能正确排除周末与法定节假日。
