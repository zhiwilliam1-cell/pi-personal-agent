# Pi Personal Agent

一个支持本地终端和 Slack 的个人助手。可以运行单次命令，也可以让助手常驻，持续接收消息。

应用使用 TypeScript 和 Node.js，通过 npm 引入 Pi Durable。应用负责交互和数据目录，SDK 负责会话、提交和任务调度。

## 离线试用

需要 Node.js 24 或更高版本和 npm。在项目根目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run demo -- --data-dir .data/first-run --id intro "项目代号是青山"
npm run demo -- --data-dir .data/first-run --id recall "上一条消息是什么？"
```

空目录下第二条命令会输出`离线演示 · 第 2 轮，上一条消息是「项目代号是青山」`。每条命令都启动独立进程。演示使用 SDK 的模拟模型读取对话上下文，按固定规则回显上一条消息，不联网也不做语义推理。

未指定助手时，重复使用同一个请求编号会取回原回复。命名助手要求重复请求的正文也相同。新消息可以省略 `--id`，程序会生成随机编号。

## 使用 OpenAI

先在终端环境里设置 `OPENAI_API_KEY`。可选的 `OPENAI_MODEL` 默认为 `gpt-5.4-mini`，请使用账号有权访问且 SDK 收录的模型。

```sh
npm start -- "我的项目代号是青山。"
npm start -- "我的项目代号是什么？"
```

在线模式会把消息和相关上下文发给模型服务，可能产生费用。演示记录保存在 `demo.sqlite`，在线记录保存在 `agent.sqlite`，默认目录为 `~/.personal-agent`。数据库未加密。不同用户或项目请分别指定 `--data-dir`。同一个目录一次运行一条命令。

## 选择模型与判断器

```sh
node src/main.ts --models --provider openai
node src/main.ts --models --provider typesafe
node src/main.ts --bot research --init --model openai/gpt-5.4-mini --judge off
node src/main.ts --bot research --check-bot
node src/main.ts --bot research --interactive
```

`--models` 列出本地目录中的聊天模型和分类器。列出模型、初始化与配置校验均不代表账号有调用权限。需要刷新动态目录时可运行 `node src/main.ts --models --provider llama.cpp --refresh`，该选项会联系指定提供方。llama.cpp 适配依赖当前固定版本的 Pi 内部模块。

在线模式通过 Pi ModelRuntime 使用已有的 Pi 登录、提供方环境变量和 `~/.pi/agent/models.json` 中的兼容端点。请仅使用受信任的 Pi 配置，密钥不要写进 bot.json。提供方配置变化后重启进程。未命名的助手和新配置依次使用 `PI_MODEL`、`OPENAI_MODEL` 或默认的 `gpt-5.4-mini`。模型名称只按第一个斜杠分隔，支持模型 ID 自身带有斜杠。

在命名助手的 bot.json 中设置 `judge`。省略或设为 `main` 时用主聊天模型判断，设为 `off` 时普通群消息不会唤醒助手。指定其他模型时优先使用同名分类器，布尔回答概率达到 0.5 时唤醒，否则用聊天模型判断。仅在设置了职责后判断普通群聊。配置独立服务时，判断所需的消息和职责会发送到该服务。私聊和直接点名不经过判断器。离线演示不调用判断服务。

## 常驻对话

```sh
npm run demo -- --interactive
npm start -- --interactive
```

第一条命令使用离线模型，通过真实的工具调用回显上一条输入。第二条需要已配置的模型。每行提交一次，输入 `/exit` 或按 Ctrl-D 退出。未命名时，常驻模式与单次命令分开保存会话。演示和在线模式各自隔离。

## 命名助手的主对话

同一编号的单次命令、交互终端、本地常驻客户端与 Slack 主人私信共用一个主对话。已在终端提供的信息可能影响后续给主人私信的回复。请为不同的人、工作区或需要隔离的项目使用不同编号。群聊、命令和定时巡视使用主对话之外的上下文。回复工具只能发往触发当前轮次的渠道与线程。

通过以下命令测试跨进程接续。演示事件入口只用于本机受信任的输入，渠道名 `local` 留给终端。

```sh
node src/main.ts --bot work --init
node src/main.ts --bot work --demo "青山"
echo '{"id":"1","channel":"D1","text":"白云"}' | node src/main.ts --bot work --events
node src/main.ts --bot work --demo "上一条是什么"
```

配置 Slack 后，在第一个终端运行 `node src/main.ts --bot work --slack`。第二个终端可直接运行 `node src/main.ts --bot work --chat "接着上次的任务"`。`--replies` 仅列出本机回复。常驻进程持有助手运行锁，使用期间请通过 `--chat` 提问。离线期间未完成的 Slack 私聊需要先用原身份启动 Slack 恢复，终端不会代发。

主对话沿用原交互终端的会话目录。旧单次命令和旧私信的独立上下文保留在原位置，不拼接到主对话。首次连接时绑定工作区、应用和拥有者，事务性导入该身份原有的 Slack 收发队列与撤回状态。原库保留作备份，升级后请避免同时运行旧版。历史演示事件库保持独立。群聊沿用原 Slack 线程目录。

## Slack

1. 创建 Slack 应用并开启 Socket Mode，生成具有 `connections:write` 权限的应用令牌。
2. 给 Bot 授予 `chat:write`、`reactions:write`、`im:history` 和 `app_mentions:read`，订阅 Bot 事件 `message.im`、`app_mention`。在 App Home 开放用户发消息，安装到工作区并邀请到目标频道。
3. 如需判断普通群消息，再按需订阅 `message.channels` 或 `message.groups`，分别添加 `channels:history` 或 `groups:history`，重新安装。设置 `SLACK_RESPONSIBILITIES` 描述助手职责，例如“跟进项目发布安排”。未设置时普通群消息只记录，不调用判断模型。
4. 在本地环境设置 `SLACK_APP_TOKEN`、`SLACK_BOT_TOKEN`、`SLACK_OWNER_ID`（个人 Slack 成员 ID）和所选模型的认证信息。不要把令牌写入仓库。运行 `npm start -- --slack`，私聊机器人或在频道中点名，按 Ctrl-C 退出。

只处理指定工作区内拥有者的原始消息与附件，忽略其他成员、机器人和编辑。私聊与点名直接进入队列。普通群消息按线程聚合，静默 3 秒或累计 20 秒后可由模型判断。计时器每秒检查，繁忙时顺序等待。开启判断会把相应文本、支持的附件内容和职责发送给模型。频道中的回复对该线程的读者可见。

## 消息处理与恢复

- 先写入 `gateway.sqlite`，再确认收到 Slack 事件。同一条消息的重复事件共用一个请求编号。未命名时会话按工作区、应用、拥有者、频道和线程隔离。命名助手的主人私聊会接入主对话。
- 模型通过 `send`、`react` 显式排队发送，每轮各限一次，只能发回原对话。最终模型文本留在内部。`log_query` 查看同一会话最近 20 条入站记录，`clock` 同时返回运行机器的本地日期、星期、时区、UTC 时间和 Unix 毫秒数。
- `patrol_schedule` 在 1 秒到 30 天内安排一次检查，每轮最多一次，重启后补跑到期检查。巡视不能再次安排巡视。`context_status` 统计当前消息数，`context_reset` 携带交接说明开始新上下文，保留本地事件记录。
- 重启继续未完成的收件和待发记录。发送前先标记为 `unknown`，收到成功回执后改为 `sent`。如果进程中断或回执丢失，可能漏发，需要人工核对，程序不会自动重发。模型执行失败的消息标为 `failed`，需重新提问。
- 每个数据目录只运行一个进程。数据库包含未加密的历史消息和工作记录。工作目录文件工具默认关闭，未开放 Shell。

## 撤回与重复投递

收到 Slack 的 `message_deleted` 事件并确认原作者为指定成员后，网关会取消尚未交给助手的消息。删除先于原消息到达时也会保留其编号，防止重投再次唤醒。若群消息正在判断，撤回会使该次判断失效，剩余消息重新聚合。重复投递不会延长等待时间。

要收到频道撤回通知，需要订阅相应的 `message.channels` 或 `message.groups` 事件。只有点名订阅时可能收不到删除通知。已交给模型的文本无法收回，已开始的执行和已经发出的回复不会撤销。

## 长对话压缩

可在启动前设置以下环境变量。窗口小于 131072 token 时默认预留约八分之一，近期保留量与后台提前量各不超过四分之一，均不超过 SDK 默认值。更大窗口沿用 SDK 默认值。显式设置优先，单次命令和常驻模式都生效。数值必须是非负安全整数。

| 环境变量 | 含义 |
|---|---|
| `PI_RESERVE_TOKENS` | 在上下文窗口中为回答预留的 token 数 |
| `PI_KEEP_RECENT_TOKENS` | 摘要时尽量原样保留的近期内容长度 |
| `PI_BACKGROUND_TOKENS` | 提前多少 token 在后台开始压缩，0 关闭后台压缩 |

例如 `PI_RESERVE_TOKENS=32768 PI_BACKGROUND_TOKENS=0 npm start -- --interactive`。请按模型窗口大小设置，预留过多会导致频繁压缩。

## 离线回放消息

本地事件渠道从标准输入逐行读取 JSON，使用模拟模型和真实的 SQLite、Pi Durable 工具链。输出每行一条投递记录。消息 ID 在同一数据目录内必须唯一，重复输入相同 ID 可验证去重。普通群聊消息没有配置判断器，默认保持安静。

```sh
node src/main.ts --events --data-dir .data/replay <<'JSON'
{"id":"1","channel":"room","thread":"a","text":"项目代号是青山"}
{"id":"2","channel":"room","thread":"a","reason":"mention","text":"上一条是什么？"}
{"withdraw":"3"}
{"id":"3","channel":"room","thread":"a","text":"已撤回"}
JSON
```

首次执行只会收到 1 和 2 的回复，使用同一目录再次执行不会重复发送。数据单独保存在 `events-demo` 中。

## 源码入口

- `src/main.ts` 解析命令行和请求编号。
- `src/model.ts` 选择模拟模型或 OpenAI。密钥通过环境变量读取。
- `src/agent.ts` 打开 SQLite 和 Harness，恢复根会话，提交消息，按提交记录读取回复并关闭运行时。
- `src/channel.ts` 定义渠道收发接口。`src/runtime.ts` 统一管理启动、积压消息恢复、定时检查和关闭。
- `src/gateway.ts` 管理收件、聚合、恢复和发送状态。
- `src/bot.ts` 负责群聊判断、会话切换、运行中追加点名和 Agent 生命周期。
- `src/terminal.ts`、`src/events.ts` 和 `src/slack.ts` 处理渠道交互，`src/tools.ts` 定义工具。
- `test/cli.test.ts` 通过独立的 Node 进程验证持久化、请求去重和错误处理。

运行 `npm run check` 检查类型，运行 `npm test` 执行离线测试。

## 忙碌时补充要求与退出

助手正在同一 Slack 线程工作时，再次 @ 它可补充要求，例如“把结果改成中文”。在回复尚未排队时，每轮最多一条新点名通过 Pi Durable 的 `steer` 加入当前工作，共用本轮回复。已经运行的工具不会被打断。若助手已经空闲、回复已排队或本轮已加入过补充要求，消息按普通输入排队。其他线程和定时巡视不会接收这条补充指令。

正常关闭网关时等待当前工作和投递完成，不继续取出后续消息。使用相同数据目录重新启动即可继续处理。正在运行的模型或工具响应慢时，退出也需要等待。

## 独立助手

在同一数据根目录下用不同编号初始化助手。已有目录不会被覆盖。省略 `--bot` 时继续使用原来的数据和行为。

```sh
npm start -- --bot work --init
npm start -- --bot work --check-bot
npm run demo -- --bot work --interactive
npm start -- --bot work --slack
```

默认配置位于 `~/.personal-agent/bots/work/`，可通过 `--data-dir` 指定另一根目录。每个编号有独立的数据库、工作目录 `workspace/`、身份说明 `AGENTS.md` 和职责说明 `responsibilities.md`。身份和职责随系统提示发给模型，职责还用于判断群消息。职责为空时沿用渠道配置。令牌仍由环境变量提供。不同编号不会隔离外部平台账号，请避免多个进程共用同一个 Slack 应用连接。

修改 `bot.json` 后，常驻模式在下一次检查队列时应用有效配置，正在运行的任务保持原配置。配置错误时进程保留上次有效的身份和模型设置、关闭文件权限并报告原因，修正后自动恢复。新进程启动时需要有效的配置文件。

| 字段 | 含义 |
|---|---|
| name | 模型看到的助手名称，修改名称不移动数据 |
| model | Pi 聊天模型，格式为 provider/modelId。旧的 OpenAI 短名称继续生效 |
| judge | main 跟随主模型，off 关闭普通群聊判断，也可指定独立聊天模型或分类器 |
| thinking | off、low、medium 或 high，具体支持程度取决于模型 |
| debounceMs / debounceMaxMs | 普通群消息聚合的静默时间与总等待上限，单位为毫秒 |
| fallbackWakeMinutes | 空闲巡视间隔，0 关闭，可设 1 到 43200 分钟 |

空闲巡视仅在常驻渠道有成功处理过的私聊且队列为空时触发，目标为最近的私聊。存在明确预约时优先执行预约，错过多次只补一次。在线巡视会消耗模型额度。检查范围限于当前会话和已开放的工具，未授予文件或 Shell 权限。

## 管理正在运行的助手

命名助手的常驻模式每个编号只允许一个实例。在另一个终端使用相同的 `--data-dir` 和编号查询或请求停止。

```sh
node src/main.ts --bot work --status
node src/main.ts --bot work --stop
```

状态以 JSON 输出，包含运行状态，运行时还会显示进程号、渠道和启动时间。`stopping` 表示停止请求已提交，等当前工作结束后再次查询应看到 `stopped`。本地 SQLite 锁会在进程异常退出时释放，无需手动删除文件。停止操作按本次启动编号匹配，不会向旧进程号发信号。单次提问不受这两个命令控制。

## 工作目录权限

在助手的 `bot.json` 中设置 `workspaceAccess`，旧配置省略时默认为 `off`。权限在下一轮生效，不会撤回已经交给模型的内容。

| 值 | 可用工具 |
|---|---|
| off | 关闭文件操作 |
| read | list_files 列出文件，read 读取 |
| write | 另可用 write 新建文件，edit 精确替换唯一的一段原文 |

仅允许单次提问和直接消息访问该助手的 `workspace/`，群聊点名和巡视不能调用文件操作。允许读写目录第一层的 UTF-8 文本，扩展名限 md、txt、csv、json，每个文件最多 64 KiB。还可只读访问不超过 10 MiB 的 PNG、JPEG、WebP、GIF、BMP 和 TIFF 图片。拒绝隐藏文件、子路径、软链接和硬链接。新建不能覆盖，编辑前请先读取原文。启用后在线模型可能收到文件内容，请只放适合交给模型处理的资料，不要存放凭据。工作目录应仅供本人使用，避免其他进程同时改动文件。

## Slack 离线消息补收

首次启用补收时记录本地起点，不处理此前的历史。之后启动或 Socket Mode 恢复连接时，助手分页检查可见会话、已知线程和历史中发现的有回复的主题。历史消息复用实时入口的成员校验、撤回记录和消息 ID。每个频道或线程完整写入收件表后才更新自己的位置。位置保存在同一数据目录下的 `slack-cursors.sqlite`，请与 `gateway.sqlite` 一同保留。

要发现会话，按需为应用配置 `im:read`、`channels:read` 和 `groups:read`，并授予对应的历史读取权限。无法列举时仍会尝试此前记录的会话。读取失败保留该位置，下一次重连重试。限流时按接口返回的等待时间重试当前页，最多三次，退出时取消等待。

补收依赖 Slack 返回的可读历史，无法保证覆盖未发现的旧线程、已删除消息或应用无权读取的回复。实时接收在补收期间保持开启，实时消息可能先于离线消息处理。首次部署前请校准系统时钟。

## Slack 命令和交互历史

在 Slack 应用中添加斜杠命令 `/pi`，开启 Interactivity 和 Socket Mode，按需授予 `commands`、`chat:write` 并重新安装应用。在工作区使用 `/pi ask 今天有哪些待办？`。只有配置的拥有者可以提问，回复发给拥有者的私信目标。命令使用独立会话，不开放工作目录权限。该入口不读取其他对话的内容。

`/pi ask` 后跟非空问题或主人首次点击下文的一次性选择按钮时会调用模型。其他命令、普通按钮、快捷操作和表单提交仅记录事件摘要。应用先落库再确认接收，按交互标识去重。未授权交互不入库。数据库包含实际提问正文，避免通过命令提交敏感信息。不会保存 Slack 的回调 URL、令牌、触发凭据或完整表单。

```sh
node src/main.ts --bot work --activity
```

此命令在本地显示最近 20 条交互摘要和处理状态，不输出问题正文。未命名的助手省略 `--bot work`。命令和按钮交互无法通过频道历史补收。

## 常驻助手启动恢复

使用 `--bot` 的常驻助手在渠道准备好前显示 `starting`。Slack 启动遇到临时网络错误或服务端 5xx 错误时，先关闭本轮资源，再等待一分钟重试。遇到限流时等待至少一分钟，并遵守更长的服务端等待时间。此时 `--status` 显示 `retrying`、尝试次数、原因分类及下次尝试的 UTC 时间。可以用 `--stop` 取消等待。成功后状态变为 `running` 并移除上一次失败信息。

缺失令牌、认证失败或配置无效时直接退出。成功启动后的断线由渠道管理，启动重试不会重新执行已经运行的会话。此机制依赖当前 Node 进程仍然存活。

## 一个助手，多个终端

先创建一个命名助手，在第一个终端运行常驻进程。

```sh
node src/main.ts --bot work --init
node src/main.ts --bot work --serve --demo
```

在其他终端运行下列命令。交互式聊天用 `/exit` 断开，助手继续运行。

```sh
node src/main.ts --bot work --chat --demo --id intro "项目代号是青山"
node src/main.ts --bot work --chat --demo
node src/main.ts --bot work --replies --demo
node src/main.ts --bot work --stop
```

使用真实模型时，在服务和客户端同时去掉 `--demo`。两者复用各自的交互式终端会话。客户端通过本机 SQLite 投递，服务无需开放网络端口。相同编号和内容只执行一次，同一编号更换内容会被拒绝。单次等待上限五分钟，超时不会取消任务。通过 `--replies` 查看最近 20 条本地投递，包括巡视结果。目录内的记录未加密，请限制其他用户访问。

## 用户级后台服务

使用 Node.js 24 或更高版本，在固定目录完成构建。以下示例为已经初始化的 `work` 助手安装本地终端服务。先预览配置，只有 `install` 才会注册登录启动项。

```sh
npm run build
node dist/main.js --bot work --service preview --demo
node dist/main.js --bot work --service install --demo
node dist/main.js --bot work --service status
node dist/main.js --bot work --status
node dist/main.js --bot work --chat --demo "你好"
node dist/main.js --bot work --service stop
node dist/main.js --bot work --service start
node dist/main.js --bot work --service uninstall
```

- macOS 使用当前用户的 LaunchAgent。Linux 使用 systemd 用户单元。Windows 使用任务计划程序的用户登录触发器。均无需注册系统级服务。
- `--service status` 检查注册或加载状态，`--status` 查询实际助手进程。安装后等待进程进入 running 再连接。使用 `--stop` 可以先让当前工作完成，再移除登录启动项。
- 服务使用安装时的 Node、程序和数据目录绝对路径。移动目录、更换 Node 或切换演示和在线模式前先卸载，再从新位置安装。卸载会保留助手资料和会话。
- 真实模型模式去掉安装和聊天命令中的 `--demo`。用户级服务通常不继承交互式终端环境，请使用该用户已有的 Pi 登录或受信任的 Pi 模型配置。服务定义不写入密钥。当前服务运行本地 `--serve` 渠道，与同一编号的 Slack 进程互斥。

### 私人长期记忆

完成 `--bot work --init` 后即可离线管理。下面的命令使用演示目录。移除所有命令中的 `--demo` 可管理正式数据。

```sh
npm start -- --bot work --demo --memory save --id weekly --expires 2099-12-31 "周报先列结论"
npm start -- --bot work --demo --memory list
npm start -- --bot work --demo --memory get --id weekly
npm start -- --bot work --demo --memory rebuild
npm start -- --bot work --demo --memory forget --id weekly
```

每个助手独立使用 `memory/` 和 `demo-memory/`。每条 Markdown 的首行保留请求来源、UTC 写入时间和可选到期日。可直接编辑正文。同一编号再次保存会替换内容和有效期。到期日当天仍有效，次日开始从新索引和查询中隐藏，文件保留至手动删除。`MEMORY.md` 自动生成，最多 200 行、25000 字节。列表报告过期、损坏和超出索引容量的数量。

命名助手默认在本机直接对话和已验证的 Slack 主人私聊中将索引提供给模型，可按请求调用 memory_save、memory_get、memory_forget。请勿保存密钥。bot.json 中设置 `"autoMemory": false` 可关闭模型的记忆工具和索引注入，仍可用本地命令管理。群聊与巡查使用独立于私聊的会话，升级后这些会话从新上下文开始。换页时由 Pi Durable 将交接说明保存在当前会话中。遗忘、过期和关闭记忆都不会清除已写入聊天历史的内容。

## 后台子助手

命名助手运行在交互终端、本机常驻服务或 Slack 时，可以在私人直接对话中要求主助手把工作交给后台，例如“请在后台检查工作目录中的两份草稿，列出冲突点”。主助手仍可接收其他消息。单次命令不会启动后台任务。

每个任务有独立的 Pi Durable 会话。子助手能上报进度，在助手允许访问工作目录时可读取文档。内置工具不提供写入、私人记忆、消息投递或继续委派。单独授权的 MCP 服务可能有额外权限。最多同时执行两个任务，每步最多 32 轮工具调用。正式模式中的模型请求会消耗额度。

- 主助手使用 `task` 的 `start`、`list`、`get`、`send`、`stop` 管理任务。可以指定模型和思考级别，省略时采用该步开始时的主助手配置。
- 追加要求在当前步骤结束后按顺序处理。`waiting` 表示仍在排队的步骤数，`progress` 是子助手最后一次主动上报，`elapsedMs` 从创建时间算起，包含等待时间。
- 完成或失败后，网关把结果交给主助手，目标固定为最初的私聊与线程。主助手收到最多 12000 个字符的摘要输入。完整结果保存在本机。Slack 未连接时，远端通知等待原渠道恢复。
- 关闭助手会暂停任务，下次启动常驻入口后恢复。主动取消的任务不会再投递结果。重启可能需要重新发起中断的模型请求。

使用已初始化的助手离线验证。运行 `node src/main.ts --bot work --interactive --demo`，输入 `/task 整理提纲` 并等待返回同一编号的启动和完成消息。演示模型只模拟任务流程。使用真实模型时可直接用自然语言委派。

```sh
node src/main.ts --bot work --demo --tasks
node src/main.ts --bot work --demo --tasks --id 任务编号
```

列表优先显示未完成任务，最多 20 条。指定编号可查看完整结果。正式数据省略 `--demo`。任务和结果保存在本地未加密的 SQLite 数据库中。

## 工作指令与技能

新助手的身份文件为 `AGENTS.md`。在助手目录中依次查找 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`、旧版 `persona.md`，只使用第一个存在的文件。升级保留原文件。身份与职责也用于群聊，请把私人资料放在单独的记忆中。

主助手的私人直接对话和后台子助手可以加载额外工作指令。依次读取 Pi 用户配置目录、数据根目录、`bots/` 和获准读取的 `workspace/`。每层按上述优先级选择一个文件，旧版文件仅在助手自身目录内生效。每层最多注入前 8000 个字符。请在本机维护指令文件，工作目录的写入工具会拒绝修改这些指令。

### 创建和检查技能

以 `work` 为例，在 `~/.personal-agent/bots/work/skills/brief/SKILL.md` 保存以下内容。

```markdown
---
name: brief
description: 从会议笔记提取已确定的决定和行动项
---

先列决定，再列每个行动项的负责人和期限。缺失的字段标为待确认。
```

```sh
node src/main.ts --bot work --skills
node src/main.ts --bot work --skills --id brief
node src/main.ts --bot work --demo "/skill:brief 测试"
```

第一条命令列出技能、来源文件、手动调用标记和冲突提示。第二条读取正文。第三条用离线模型验证技能能否载入。真实模型会收到技能摘要，按需调用 `load_skill` 读取正文和技能目录中 `references/` 或 `assets/` 下的 UTF-8 文本资料。每个文件最大 64 KiB，支持 Markdown、TXT、JSON 和 CSV。不会运行技能中的脚本。

- 同名技能优先采用最先发现的版本。依次扫描获准读取的工作目录、助手目录、`bots/`、数据根目录下的 `.agents/skills` 和 `.pi/skills`。助手目录也支持直接放在 `skills/`。然后扫描 Pi 用户目录中的 `skills/`、`~/.agents/skills/` 和 Pi 用户配置中的技能路径与已安装包。缺失包不会自动安装。请使用普通文件与目录，避免符号链接和硬链接。
- 在文件头添加 `disable-model-invocation: true` 可从自动技能列表隐藏。主人仍可用 `/skill:brief` 显式调用。群聊、定时巡视和后台结果通知无法调用私人技能。在线模型会收到已加载的内容，请只使用可信来源。
- 编辑后下一次请求重新扫描。扫描最多收集 512 个本地技能文件，自动摘要按约 16000 字符预算筛选。设置 `bot.json` 中的 `"skills": false` 可关闭技能和额外工作指令。已写入对话历史的内容仍会保留。

## Slack 附件和图片

需要接收附件时，为 Slack 应用增加 `files:read` 并重新安装。实时事件和离线补收都支持仅含文件的消息。接收时先保存文件编号、名称、类型与大小，再按编号向 Slack 查询下载地址。只允许使用 Slack 域名的 HTTPS 地址，拒绝重定向。访问令牌和下载地址不会写入收件记录或作为附件元数据发送给模型。

每条消息最多记录 20 个附件，优先下载前 4 个，单个文件最多 10 MiB。每批最多向模型提供 4 个文件的内容。下载等待预算为 10 秒，超限或失败时保留文件信息和消息正文。群消息判断可能将图片和文本摘录发给判断模型。开启在线处理前，请确认这些资料适合发送给模型提供方。

- 支持视觉的模型会收到经过解码检查、方向校正和尺寸调整的图片。主助手最长边上限 2000 像素，判断模型上限 1568 像素，模型本身限制更小时取更小值。纯文本模型只接收图片说明。
- UTF-8 文本按批提供摘录，主助手最多 24000 个字符，判断模型最多 4000 个字符。其他二进制文件仅提供元数据。
- 原始文件缓存在本机 `gateway.sqlite`，未加密。主人可在原私聊线程中让助手通过 `read_attachment` 按文件编号重新查看。缓存有效期 30 天，启动处理及此后每日清理。收到撤回时移除对应缓存。已经提交给模型的内容和 SDK 对话历史不会随缓存自动删除。

## MCP 服务与脚本调用

命名助手使用 Pi 的 MCP 配置、认证和连接实现。先在本机检查服务来源、参数与权限。本地 stdio 服务会以当前用户身份运行进程，HTTP 服务会收到工具参数。服务可以拥有超出助手内置工作目录权限的能力，尤其要留意写入、发送和付费操作。

在助手的 `bot.json` 中选择 `mcp` 权限，默认值为 `"off"`。

| 值 | 可调用 MCP 的入口 |
|---|---|
| `off` | 关闭服务连接 |
| `private` | 主人的直接对话和本机单次提问 |
| `workers` | 上述入口及后台子助手 |

群聊、巡视、命令、后台结果通知和演示模式不开放 MCP。命名助手的 `codemode` 工具在 QuickJS 工作线程中运行脚本，能调用当前会话获准使用的工具。MCP 工具只对脚本开放。模型按需发现服务的工具和资源，增删服务不会增删直接提供给模型的函数声明。配置为 `hidden` 的工具不会提供给脚本。

### 管理服务

```sh
node src/main.ts --mcp --help
node src/main.ts --mcp add notes -- node /absolute/path/to/server.mjs
node src/main.ts --mcp add docs --url https://example.com/mcp
node src/main.ts --mcp list --json
node src/main.ts --mcp login docs
node src/main.ts --mcp logout docs
node src/main.ts --mcp remove docs
```

把示例路径和地址换成可信的实际服务。管理命令直接调用 Pi 的管理接口，独立于助手的 `mcp` 开关。`list` 会尝试连接服务，可能启动本地进程。默认配置为 `~/.pi/agent/mcp.json`，OAuth 登录状态由 Pi 保存在用户配置目录。

使用 `node src/main.ts --bot work --mcp add notes --local -- node /absolute/path/to/server.mjs` 将配置写入该助手的 `workspace/.pi/mcp.json`。项目级配置仅在 Pi 已信任该工作目录时生效。通过 `node src/main.ts --bot work --mcp list` 检查。程序不会自动修改 Pi 的信任记录。

主助手与获授权的后台任务复用连接。服务配置在下次授权唤醒时刷新。可以在服务条目中用 `timeout` 指定请求超时秒数。调用超时或断线后可能已产生外部效果，请先核对结果再决定是否重试。

## 一次性提醒和周期任务

先初始化命名助手。可以在服务离线时编辑日程，启动同一助手的常驻网关后执行。下面的示例只操作演示数据，真实模式去掉每条命令中的 `--demo`。

```sh
node src/main.ts --bot work --demo --wake --in 90s --note "检查待办" --id todo
node src/main.ts --bot work --demo --wake --list
node src/main.ts --bot work --demo --wake --cancel todo
node src/main.ts --bot work --demo --routine add morning --cron "0 9 * * 1-5" --note "回顾今日计划"
node src/main.ts --bot work --demo --routine add check --every 2h --child "检查工作目录中有时限的事项"
node src/main.ts --bot work --demo --routine add stamp --every 30m --run 'echo "$PI_DUE $PI_DUE_TIMES"' --timeout 20s
node src/main.ts --bot work --demo --routine list
node src/main.ts --bot work --demo --routine remove stamp
node src/main.ts --bot work --demo --serve
```

- 一次性提醒可用 `--at` 指定带时区的 ISO 日期时间，或用 `--in` 指定整数时长。可选 `--from` 标注来源。重复 ID 保留首次请求，取消后也不会复活。取消已排队的单次提醒不影响之后的周期。
- 周期名称允许字母、数字、短横线和下划线。同名覆盖，移除仅停止未来触发。固定间隔支持 s、m、h、d，最长 365 天。五段 Cron 使用系统本地时区。重启或休眠后合并漏掉的触发，计数到 1000 表示至少 1000 次。固定间隔从本轮实际触发时间重新计算。
- 私聊可以请求管理提醒型和子任务型日程，结果发回创建时的对话。终端日程的本机回复通过 `--replies` 查看。提醒交给助手判断是否需要回复。子任务可选 `--model` 和 `--thinking`，默认沿用主模型并请求 xhigh。返回 `NO_UPDATE` 时保持安静。使用 `--routine look` 可主动开启本地时间每天 8、11、14、17、20 点的检查，实际可读范围取决于助手工作目录权限。真实模型可能产生费用。
- 仅终端可以配置 Shell 命令。命令在助手工作目录中以当前用户权限执行，继承服务环境，额外获得 PI_FROM、PI_DUE（UTC）和 PI_DUE_TIMES。只使用可信命令，避免输出密钥。默认超时 10 分钟，上限 1 天。成功时不调用模型。服务正常退出时停止运行中的命令，异常重启后将未确认的执行标为中断，不重放。
- 同名命令或子任务未结束时跳过新一轮。连续失败仅首次唤醒，成功后重新计数。数据库保留最近七天的已结束运行记录，列表显示最近一次状态和跳过次数，命令输出最多保留末尾 2000 个字符。提醒的 queued 状态表示已进入投递队列。

## Telegram

使用独立的 Telegram 机器人和命名助手。通过 Telegram 的 @BotFather 创建机器人，保存令牌。把以下两个环境变量通过受信任的启动环境传给进程，避免把令牌写进代码、聊天记录或命令历史。

| 变量 | 值 |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | 机器人令牌 |
| `TELEGRAM_OWNER_ID` | 主人的 Telegram 数字用户 ID，不能填用户名或群号 |

```sh
node src/main.ts --bot work --telegram
# 另开终端
node src/main.ts --bot work --status
node src/main.ts --bot work --chat "接着上次的讨论"
node src/main.ts --bot work --stop
```

- 需要已初始化的助手和可用的模型凭据。先私聊机器人并发一条消息。首次启动绑定机器人和主人 ID，切换账户需要新助手。与同一助手的 Slack、终端共用主人主对话，请确保不同平台的主人是同一个人。同一时间只运行一种远程渠道，另一个渠道的待投递记录会保留到切回。
- 使用 [Bot API 长轮询](https://core.telegram.org/bots/api#getupdates)，无需公网入口。请先停掉使用此令牌的其他轮询器并解除已有 webhook。只接收平台仍保留的更新，不主动查找历史。消息写入 SQLite 后才能确认该批更新。网络异常和限流自动退避。
- 只处理主人发来的对话。群内点名或回复机器人直接唤醒，其余消息进入职责判断。希望机器人收到普通群消息时，可在 BotFather 中配置群隐私模式，修改前请先征得群成员同意。群组反应需要机器人有相应管理权限。话题回复沿用原话题，群迁移记录新旧地址，不自动改投。
- 照片和文档按现有附件策略下载，单文件最多 10 MiB。富文本回复限制 32768 个 UTF-16 代码单元，明确拒绝后用转义的 MarkdownV2 分段保留原文。网络超时或结果不明确时停止重发。支持下文的一次性选择按钮，不提供任意 API 调用。

## Discord

在 [Discord Developer Portal](https://discord.com/developers/applications) 建立机器人，启用 Message Content Intent。把机器人邀请到目标服务器，只授予所需频道的查看、读取消息历史、发送消息、在线程中发送消息和添加反应权限。无需服务器成员列表权限。

通过启动环境传入 `DISCORD_BOT_TOKEN` 和 `DISCORD_OWNER_ID`，后者是主人的数字用户 ID。不要把令牌放进项目、命令参数或对话。沿用同一助手时，各渠道主人必须是同一人。

```sh
node src/main.ts --bot work --discord
# 在另一个终端管理运行中的助手
node src/main.ts --bot work --status
node src/main.ts --bot work --chat "总结刚才的对话"
node src/main.ts --bot work --stop
```

- 首次启动绑定机器人和主人。主人私聊与终端共享主对话。服务器内点名、回复机器人会唤醒助手，其他主人消息和反应进入职责判断。普通频道回复引用原消息，线程内回复留在当前线程。自动回复禁止触发额外点名。每次发送上限 2000 个 UTF-16 代码单元。
- 启动和重新连接时扫描可见文字频道、活跃线程、近期归档的公开线程及已记录的私聊。首次接入只从启用时刻开始。按位置独立保存进度，整段补收完成后推进并保留一分钟重叠。缺权限的频道会保留旧进度。未接触过的私聊、离线反应和删除事件无法通过消息历史完整恢复。
- 事件按接收顺序写入，暂时写入失败会阻塞后续实时事件并退避重试。重复的消息 ID 由网关去重。每条回复使用稳定的 [Discord nonce](https://docs.discord.com/developers/resources/message#create-message)，发送结果不明时网关仍停止自动重发。附件按需从 Discord CDN 下载，最多 10 MiB，不将临时地址写入消息。
- 当前支持主人交互记录与私密确认，不注册斜杠命令。未提供任意 REST 操作。同一编号同时只运行一种远程渠道，切换渠道时其他队列保持原目标。

## 在私聊中取回工作目录文件

在命名助手的 `bot.json` 中将 `workspaceAccess` 设置为 `read` 或 `write`，然后在 Slack、Telegram 或 Discord 的主人私聊里发送“请把工作目录里的 报价 2026.pdf 发给我”。Slack 还需授予 `files:write` 并重新安装应用。仅向当前私聊投递，不接受其他收件人。群聊、终端、巡视和后台任务不能触发文件外发。

- `send_file` 每轮最多排队四个不同文件，同名重试沿用第一份快照。工作目录权限默认关闭。开启后请只存放允许发送到对应平台的资料。
- 支持第一层的 Markdown、TXT、CSV、JSON 文本（64 KiB 以内）和上述图片格式、PDF、DOCX、XLSX、PPTX、ZIP（10 MiB 以内）。Office 文件、PDF 和 ZIP 仅支持列名和发送，不解析内容。拒绝空文件、助手指令文件、绝对路径、子路径及软硬链接。
- 排队后即使原文件变化，仍发送当时的文件快照。投递前再次读取权限，关闭权限会取消待发文件。开始网络请求前清空发件记录中的文件内容并标记结果未知，成功后改为已发送。超时或进程中断后不会自动重复发送，未收到时请先查看原私聊再发起新的请求。排队成功不代表平台已确认收到。

## 让助手用按钮提问

在已绑定的 Slack、Telegram 或 Discord 主人私聊中，可以说“用按钮问我周报要精简版还是完整版，等我选好再继续”。Slack 需要为应用开启 Interactivity，Telegram 和 Discord 使用现有的机器人连接。

助手的 `ask_choice` 工具每轮可发送一个问题，包含 2 到 5 个不同的选项。问题最长 1000 个 UTF-16 代码单元，每个选项最多 40 个。按钮只携带随机编号和选项序号，原问题与选项保存在本机。

第一次有效点击会把问题和所选答案写入原私聊的消息队列。助手重启后仍能接着处理。重复点击只会显示已选答案，无法修改选择或再次触发工作。网络故障可能导致按钮外观没有及时刷新。需要改选时，请让助手发起新问题。此工具不授予额外的工作目录权限。

## 本机网页和表单

页面服务默认关闭。设置 `PI_PAGE_PORT` 后，命名助手的常驻进程会在 `127.0.0.1` 上监听指定端口。选择 1024 至 65535 之间的空闲端口，不同助手请使用不同端口。页面链接只适合在运行助手的机器上打开，手机或其他电脑上的回环地址无法访问这台机器。

已初始化 `work` 后，可在项目根目录启动演示服务。

```sh
PI_PAGE_PORT=8741 node src/main.ts --bot work --demo --serve
```

另开终端发布示例，打开返回的 URL，提交一次，再查看助手的回复。

```sh
export PI_PAGE_PORT=8741
node src/main.ts --bot work --demo --page publish weekly examples/weekly-review.html
node src/main.ts --bot work --demo --page list
node src/main.ts --bot work --demo --replies
node src/main.ts --bot work --demo --page revoke weekly
```

- 在真实模型模式下，也可以在私聊中要求助手用 `page` 工具创建报告或表单并返回链接。每个对话独立管理页面。终端命令只管理本地会话，远程私聊创建的页面应在原对话中撤销。
- 提交 HTML 文件或片段，最大 512 KiB。可以用内联 CSS、表格、SVG 和普通 HTML 表单。页面内容在隔离框架中显示，禁止自定义脚本和外部资源。表单字段和提交按钮需有 `name`，只支持文本值，最多 64 项，整个提交请求最多 16 KiB。
- 同名发布保留链接并更新版本。每个版本只接受一次提交，旧页面需要刷新。撤销或连续 30 天未访问后链接失效。重启后沿用原端口即可恢复访问。
- 持有链接且能访问该端口的人可以读取页面并提交。页面内容保存在本机，提交数据会进入原对话并可能交给模型。请勿收集口令、密钥或其他敏感信息。表单输入不能直接调用私聊专用工具或重置对话。

## 跨设备分享指定版本

默认只生成本机页面。需要分享时，在服务和运行页面命令的终端设置相同的端口和地址。下面使用示例域名，实际使用时换成自己的 HTTPS 地址。

```sh
export PI_PAGE_PORT=8741
export PI_PAGE_PROXY_PORT=8742
export PI_PAGE_PUBLIC_URL=https://forms.example.org
node src/main.ts --bot work --demo --serve
```

将反向代理的上游指向 `http://127.0.0.1:8742`，保留原始 Host 和 Origin。只转发 `/shared/` 下的路径，避免记录完整的访问链接。不要代理本机页面端口 8741。分享端口默认是本机端口加一，两个端口都只监听回环地址。

在另一个终端设置同样的环境变量后运行以下命令。

```sh
node src/main.ts --bot work --demo --page publish weekly examples/weekly-review.html
node src/main.ts --bot work --demo --page share weekly
node src/main.ts --bot work --demo --page unshare weekly
```

- `publish` 仍返回本机地址。只有 `share` 才生成单独的访问链接。持有分享链接的人可查看页面并提交表单，无需另行登录。不要使用它处理敏感内容。本机和分享页面共用同一次提交机会。
- `unshare` 撤销外部链接，保留本机页面。发布新版本会使旧版本的分享失效。固定域名模式下保留分享记录，沿用相同配置和数据目录重启即可继续使用。
- 临时演示可以把 `PI_PAGE_PUBLIC_URL` 设为 `quick`，在运行服务的机器上预先安装 [cloudflared](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)，或通过 `PI_CLOUDFLARED` 指定可信可执行文件的绝对路径。首个分享请求启动临时隧道，最后一个分享撤销后结束隧道。重启或隧道中断后需要重新分享。流量经过第三方服务，请只在接受此条件时启用。
- 在原私聊中也可以让助手分享某个页面或关闭分享。页面工具仅允许主人直接对话使用，表单提交无法自行开启分享。

## 一次性本机密钥录入

只在自己控制的电脑上使用此功能。先按上文启动设置了 `PI_PAGE_PORT` 的常驻助手。在另一个终端设置相同端口，只传入密钥名称。演示模式请使用虚构值。

```sh
export PI_PAGE_PORT=8741
node src/main.ts --bot work --demo --page secret DEMO_SERVICE_KEY
```

在运行服务的电脑上确认地址是 `http://127.0.0.1:8741/s/…`，核对名称后输入值。不要把值发给助手、写在命令行或填入普通表单。也可以在主人私聊中要求助手通过 `secret_link` 生成本机链接。链接不经过分享端口，无法通过隧道访问。链接持有者如果能访问该本机端口就可以写入，请勿转发。

- 名称以大写字母开头，只允许大写字母、数字和下划线，最多 64 个字符。值最长 8192 字节。链接一小时内有效，只允许成功保存一次。重新签发同名链接会使原链接失效。
- 保存前可运行 `node src/main.ts --bot work --demo --page cancel-secret DEMO_SERVICE_KEY` 取消本地发起的链接。私聊中签发的链接请在原对话中取消。取消不会删除已经保存的文件。
- 值以**明文**写入助手目录下的 `terminal/secrets/名称.json`，演示模式写在 `terminal-demo/secrets/`。文件包含恢复标识和 `value`。在 POSIX 系统上，目录和文件创建权限分别为 0700 和 0600。Windows 访问权限取决于本机 ACL。具备同一用户权限的程序和备份工具可能读取这些文件。
- 同名文件不会被覆盖。助手只收到名称和保存状态，页面不会回显保存的内容。保存操作不会自动设置环境变量、替换模型登录或向第三方服务发送凭据。若需更换，请在本机先处理已有文件。

## 在浏览器里接着聊

启动已经初始化的命名助手，并为本机页面选择一个空闲端口。

```sh
PI_PAGE_PORT=8741 node src/main.ts --bot work --demo --serve
```

在另一个终端运行下列命令。第一条生成链接并打开默认浏览器。若只想打印一个新链接，可改用第二条。

```sh
node src/main.ts --bot work --demo --chat --browser
node src/main.ts --bot work --demo --chat --link
```

点击“开始聊天”后才会绑定当前浏览器。**链接相当于对助手的本机操作权限**，可查看本机聊天并使用已经开启的工具。请勿转发链接。它仅在本机端口有效，不通过网页分享隧道提供服务。首次使用前有效期为一小时，开始后或发送消息后有效期为 24 小时。保持网页打开不会自动续期。重启时沿用相同助手、模式和端口，原浏览器可在有效期内继续访问。

- 网页和终端共用本机收件队列及主对话。页面展示最近 80 条本机对话记录、处理状态和后台任务数量。其他平台的收件记录不在此列表中，助手回复仍可能引用主对话中的信息。
- 按 Enter 发送，Shift+Enter 换行。每条消息可以附加一个不超过 10 MiB 的文件，按原有附件策略缓存和交给模型。普通聊天不适合传递密钥，请使用独立的本机录入页。
- “结束会话”会撤销当前链接，保留对话记录和已排队的任务。也可以用以下命令列出链接编号和到期时间，再按编号撤销指定链接。列表不显示访问令牌。

```sh
node src/main.ts --bot work --demo --chat --links
node src/main.ts --bot work --demo --chat --unlink <链接编号>
```
