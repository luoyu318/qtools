# 只读存储增强与系统信息

新增方法适用于 Qtools 0.8.0 的 manifest v2/v3。UI 与 Node 共用这些 SDK 方法；v1 的原有 API 合同不变。插件先通过 `qtools.capabilities().methods` 检测宿主是否实现目标方法，不按 SDK 版本猜测。

## 插件存储

存储仍按宿主认证的运行插件 ID 隔离，UI 与同一插件 Node 后台共享数据；正式安装与源码开发实例使用各自命名空间。调用参数不能指定其他插件 ID。新增方法均只读，不增加隐式写入、批量覆盖或清空行为。

| SDK 方法 | 返回结果与限制 |
| --- | --- |
| `storage.keys({ offset?, limit? }?, requestOptions?)` | `{ keys, total, nextOffset }`；键按 SQLite 二进制文本顺序排列；默认每页 100 项，`limit` 为 1–100，`offset` 为 0–4294967295 的整数。末页 `nextOffset` 为 `null`。 |
| `storage.has(key, requestOptions?)` | 返回布尔值；已存 JSON `null` 仍返回 `true`。 |
| `storage.getMany(keys, requestOptions?)` | 返回仅含已存在键的对象，缺失键省略，已存 `null` 保留。最多 100 个互不重复的键，可传空数组。 |
| `storage.getUsage(requestOptions?)` | `{ usedBytes, quotaBytes, keyCount }`；字节数为所有键与存储 JSON 字符串的 UTF-8 字节之和，包含 JSON 引号/转义，不含数据库索引或页开销。 |

所有存储键为 1–256 个 UTF-8 字节。原有单值 64 KiB、每插件 1 MiB 配额不变；读取使用量不会改变配额。`getMany()` 的 JSON 响应超过 256 KiB 时返回 `E_TOO_LARGE`，调用方应减少键数量，而不是重试相同大请求。未知参数、重复键及无效分页返回 `E_INVALID_PARAMS`。

```js
const available = await qtools.capabilities();
if (!available.methods.includes('storage.getMany')) throw new Error('请更新 Qtools');

const page = await qtools.storage.keys({ limit: 20 });
const saved = await qtools.storage.getMany(page.keys);
for (const key of page.keys) {
    if (Object.hasOwn(saved, key)) renderSavedValue(key, saved[key]);
}
const usage = await qtools.storage.getUsage();
console.log(`${usage.keyCount} 项，${usage.usedBytes}/${usage.quotaBytes} 字节`);
```

一次调用读取的是当次宿主串行访问数据库时的数据；多次分页调用不构成长事务快照。UI 与后台并发新增或删除键时，分页边界可能变化。需要一致导出时，应先由插件业务协调暂停写入；这些接口不提供持久事务、数据导入导出或变更订阅。

## 系统信息

### 当前宿主主题

`system.getTheme(requestOptions?)` 返回 `"light"` 或 `"dark"`，来自 Qtools 主窗口当前实际原生主题，与宿主选择的浅色/深色/跟随系统策略相关。它不是精确读取独立的操作系统主题设置，也不返回强调色。主窗口不存在时返回 `E_NO_VIEW`，查询失败时返回明确错误，不用固定主题伪造成功。UI 可继续从激活数据读取主题和强调色，通过 `host.themeChanged` 监听界面主题变化。

### 标准用户目录

`system.getPaths(requestOptions?)` 返回以下固定字段，每项为已存在的标准目录绝对路径，或 `null`：

```ts
{ home, desktop, documents, downloads, pictures, music, videos }
```

目录来自系统标准位置解析，不遍历目录、不创建缺失目录，也不提供宿主安装、缓存、数据库、凭据或 WebView 数据路径。重定向的用户目录可能位于网络共享；返回路径不代表已获得额外系统权限、可写性保证或递归读取许可。Node 自有持久数据优先使用 `qtools.runtime.dataPath`。

### 已索引的应用

`system.getInstalledApps({ offset?, limit? }?, requestOptions?)` 返回 `{ items, total, nextOffset }`，分页参数范围与 `storage.keys()` 相同。每个条目仅含 `{ id, name, path }`，名称不区分大小写排序，同名按 ID 排序；最后一页 `nextOffset` 为 `null`。

它只复用 Qtools 当前应用索引中来源为 `start-menu` 或 `apps-folder`、类型为 `app`、未隐藏且具有非空 Shell 启动目标的条目。排除用户自建快捷入口、普通文件、网址、插件命令及隐藏应用，不返回图标缓存、别名或宿主内部元数据。`path` 可以是 `.lnk`/`.appref-ms` 真实路径，也可以是 `shell:AppsFolder\...` 应用标识，不保证是可用 `fs` 读取的文件。

该接口不会重新扫描注册表或磁盘，也不是操作系统完整安装清单；索引尚未刷新时可能为空或包含旧目标。调用间索引刷新会改变分页结果，需要时重新从首项读取。应用路径较长而导致整页响应超过 256 KiB 时返回 `E_TOO_LARGE`，可减小 `limit` 后重试。

```js
const page = await qtools.system.getInstalledApps({ limit: 20 });
const paths = await qtools.system.getPaths();
const theme = await qtools.system.getTheme();
```

## 能力披露与未实现范围

建议在清单中分别声明 `storage`、`system.theme`、`system.paths`、`system.apps` 的真实用途，尤其说明为何需要读取应用名称及启动目标。这些是用途与调用记录的分类，不恢复 once/session/persistent 授权弹窗，也不限制 Node 原生系统访问。

本轮不包含 `storage.clear/setMany/onChanged/export/import`、带过期缓存、CPU/内存/进程清单、Everything 查询或系统休眠/恢复监听。批量写入和清空需要事务及冲突/删除确认合同；事件需要 UI/Node 双端顺序与订阅清理；进程和文件搜索需要独立取消、隐私披露和宿主查询隔离。仅因名称相似，不能把 UI 暂停恢复或开发 WebView 截图当作系统事件、桌面截图能力。
