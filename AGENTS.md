# kohaku-swanlab Project Guidelines

## 项目入口与职责边界
- 项目名称：`kohaku-swanlab`（面向 KohakuTerrarium 的零污染 SwanLab 深度学习实验可视化、Sample 步进演化预览与训练异常诊断扩展包）。
- 核心入口：`kohaku.yaml`（KT 扩展清单：`ui:` + `plugins:` 双槽位）、`kohaku_swanlab/`（后端配置与 API Key 安全存储、本地 `./swanlog` 与云端 OpenAPI 双源只读引擎、LTTB 降采样与数学异常诊断、2 个静态只读工具）、`ui/`（状态栏胶囊、快捷火花线浮窗、多实验曲线对比台、超参 Diff 表、Sample 步进演化画廊、设置面板）。
- 团队协作分工：
  - 主控代理（`kt-skin-2`）：需求架构、跨端契约协调、只读审查与真机集成验收。
  - 后端代理（`kt-cu-Back-end`）：唯一负责 `kohaku_swanlab/`、`pyproject.toml`、`kohaku.yaml`、`README.md` 及后端实测验证。
  - 前端代理（`kt-front-end`）：唯一负责 `ui/`（`index.js`、`style.css`、`src/**`、`i18n/{en,zh-CN,zh-TW}.json`）及前端验证。

## 执行与交付约定
- 代码注释仅使用 English；优先纯函数与清晰结构化不可变类型（KT 框架 `BasePlugin`/`BaseTool`/`UIOwnerMixin`/FastAPI 协议要求的接口签名除外）；禁止静默吞错与明文回显 API Key。
- 严格遵循零上下文膨胀与 KV Cache 保护原则：`ui` 槽位零 Prompt 开销；`swanlab` 插件槽位默认不全局强开，仅暴露 `swanlab_query` 与 `swanlab_metrics` 两个恒定 Schema 只读工具，详细用法放入 `info("swanlab:...")` 二级懒加载；严禁实现删除项目/删除实验或自动杀进程等危险写接口。
- 未经用户明确指令，不创建 Git 提交、不重写历史。

## 文档维护职责
- `AGENTS.md` 记录项目执行约定、写入边界与交付约束；`MEMORY.md`（已加入 `.gitignore`）记录已核实的项目架构事实、文件地图与避坑结论，两份文档不重复记载同一内容。
- 每轮涉及项目的任务收尾前核查是否产生影响后续理解的新事实或旧误区，仅在有实际变化时就地更新 `MEMORY.md`。

## 仓库内容边界

Git 仅保留最终项目本体所需的代码、资源、配置及正式文件；build 产物、开发需求、任务说明、设计草稿、验证测试、日志、报告、上下文记录、中间产物以及 Agent 或用户在开发过程中产生的其他工作痕迹，均应删除或加入 `.gitignore`，不要纳入版本控制。严禁过度保护、冗余测试、过度哈希校验等严重拖慢开发速度的行为。严禁在代码中使用硬编码路径；如果必须，也只允许使用项目目录下的相对目录。
