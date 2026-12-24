# Pi Personal Agent

一个从本地终端开始的个人助手。第一阶段先解决一个问题：关掉终端，再次启动后，能否在原来的对话里接着聊？

应用使用 TypeScript 和 Node.js，通过 npm 引入 Pi Durable。应用负责交互和数据目录，SDK 负责会话、提交和任务调度。

## 离线试用

需要 Node.js 24 或更高版本和 npm。在项目根目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run demo -- --data-dir .data/first-run --id intro "项目代号是青山"
npm run demo -- --data-dir .data/first-run --id recall "上一条消息是什么？"
```

空目录下第二条命令会输出`离线演示 · 第 2 轮，上一条消息是「项目代号是青山」`。每条命令都启动独立进程。演示使用 SDK 的模拟模型读取对话上下文，按固定规则回显上一条消息，不联网也不做语义推理。

重复使用同一个请求编号会取回原回复，即使消息内容变了也不会新建一轮。新消息可以省略 `--id`，程序会生成随机编号。

## 使用 OpenAI

先在终端环境里设置 `OPENAI_API_KEY`。可选的 `OPENAI_MODEL` 默认为 `gpt-5.4-mini`，请使用账号有权访问且 SDK 收录的模型。

```sh
npm start -- "我的项目代号是青山。"
npm start -- "我的项目代号是什么？"
```

在线模式会把消息和相关上下文发给模型服务，可能产生费用。演示记录保存在 `demo.sqlite`，在线记录保存在 `agent.sqlite`，默认目录为 `~/.personal-agent`。数据库未加密。不同用户或项目请分别指定 `--data-dir`。同一个目录一次运行一条命令。

## 源码入口

- `src/main.ts` 解析命令行和请求编号。
- `src/model.ts` 选择模拟模型或 OpenAI。密钥通过环境变量读取。
- `src/agent.ts` 打开 SQLite 和 Harness，恢复根会话，提交消息，按提交记录读取回复并关闭运行时。
- `test/cli.test.ts` 通过独立的 Node 进程验证持久化、请求去重和错误处理。

运行 `npm run check` 检查类型，运行 `npm test` 执行离线测试。当前版本只支持终端文本对话，未启用文件、Shell 或聊天平台工具。
