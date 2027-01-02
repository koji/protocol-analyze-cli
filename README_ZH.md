# Protocol Analyze CLI

[English](README.md) | [日本語](README_JA.md) | 简体中文 | [Español](README_ES.md)

使用固定版本的 Flex 和 OT-2 analyzer 解析 Opentrons Python 和 JSON 协议的 TypeScript CLI。

## 演示

https://github.com/user-attachments/assets/c61005bd-f604-4d5e-95df-d3a25e1039fb

## 当前 analyzer 版本

| CLI 包 | Flex analyzer | OT-2 analyzer | Python |
|---|---|---|---|
| `protocol-analyze-cli@0.0.7` | `opentrons==10.2.0` | `opentrons==9.0.0` | 3.12 |

- Python 环境在首次运行时使用 `uv` 构建，并保存在操作系统的缓存目录中
- 首次构建完成后即可离线运行

## 运行环境

- Node.js 22.12 或更高版本
- `uv`（位于 `PATH` 中，或通过 `PROTOCOL_ANALYZE_UV_PATH` 指定）

## 安装

```bash
npm install -g protocol-analyze-cli
```

安装后即可使用 `protocol-analyze` 和 `paz` 命令。

## 使用方法

`paz` 是 `protocol-analyze` 的简短别名。下文的示例对两个命令都适用。

```bash
# 解析协议并将 analysis JSON 输出到 stdout
protocol-analyze analyze protocol.py --robot-type flex --json-output -

# 在终端中省略 --robot-type 时，可以交互式选择 ot2 / flex
protocol-analyze analyze protocol.py --json-output -

# 将输出写入文件 / 使用 --check 进行验证
protocol-analyze analyze protocol.py --robot-type ot2 --json-output result.json
protocol-analyze analyze protocol.py --robot-type ot2 --check

# 省略输出值时，在输入文件旁边输出 protocol.analysis.json
protocol-analyze analyze protocol.py --robot-type flex --json-output

# zip 包等同样使用所选的 analyzer 解析
protocol-analyze analyze bundle.zip --robot-type flex --json-output -

# 使用已有的 Python 环境
protocol-analyze analyze protocol.py --robot-type flex --flex-python /path/to/python --json-output -
```

### 子命令

```bash
protocol-analyze env setup            # 预先构建 flex 和 ot2 两个环境
protocol-analyze env status           # 显示缓存和 python -c 的状态
protocol-analyze env clean --yes      # 删除整个缓存
protocol-analyze env clean --profile ot2 --yes
```

### 主要选项

| 选项 | 说明 |
|---|---|
| `--json-output [path \| -]` | 机器可读的 analysis JSON。省略值时在输入文件旁边输出 `<input>.analysis.json`（`-` 表示 stdout） |
| `--check` | 验证解析结果 |
| `--rtp-values <path>` / `--rtp-files <path>` | 原样转发给 Python CLI |
| `--log-output <path>` / `--log-level <level>` | 原样转发给 Python CLI |
| `--leaks` / `--leaks-debug` | 原样转发给 Python CLI |
| `--robot-type ot2\|flex` | analyzer 的配置。省略时在终端中交互选择，非交互环境中为必填 |
| `--flex-python <path>` / `--ot2-python <path>` | 使用指定的 Python 可执行文件 |
| `--overwrite` | 覆盖已有的输出文件且不进行确认 |
| `--verbose` | 将包装器自身的诊断日志输出到 stderr |

### Runtime Parameters

`--rtp-values <path>` 和 `--rtp-files <path>` 在 flex 和 ot2 下都可使用，值会原样转发给 `opentrons.cli analyze`。包装器本身不解析也不验证这些文件，格式和出错时的行为遵循所选的 `opentrons` 版本的规格。相对路径基于命令的当前工作目录解析。

```bash
protocol-analyze analyze protocol.py --robot-type flex --rtp-values values.json --json-output -
```

默认的输出名称仅在输入为单个文件时可用。如果输出目标已存在，会在终端中确认是否覆盖；在非交互环境中请指定 `--overwrite` 或选择其他输出目标。

包装器自身的错误（找不到 `uv`、环境构建失败、非交互环境中未指定 `--robot-type` 等）以退出码 `2` 返回。analyzer 的退出码会原样返回。

## 开发

从源码运行需要先安装依赖并构建：

```bash
pnpm install
pnpm build
```

构建会把 `src/` 编译到 `dist/cli.js`，提供 `protocol-analyze` 和 `paz` 命令。

修改前请运行以下检查：

```bash
pnpm typecheck   # 类型检查
pnpm test        # 运行测试
pnpm lint        # 使用 oxlint 进行 lint
pnpm fmt:check   # 使用 oxfmt 检查格式
```

发布流程见 [docs/publishing.md](docs/publishing.md)。
