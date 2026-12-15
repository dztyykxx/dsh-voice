# 配置豆包语音 API Key

准备好自己的火山引擎账号和已安装的 dsh-voice。只使用豆包的语音识别（ASR）和语音合成（TTS）。对话模型、思考强度、电脑操作权限在 DeepSeek Harness 中选择。

## 1. 创建密钥

1. 登录[豆包语音新版控制台的 API 管理](https://console.volcengine.com/speech/new/setting/apikeys?projectName=default)。链接打开默认项目，需要别的项目时先在左上角切换。
2. 进入「API 管理」，创建一个 API Key，建议命名为 `dsh-voice`，按页面提示复制并妥善保管。插件使用新版豆包语音 API Key，旧版 App ID、Access Token、火山账号 AK/SK 和 DeepSeek 模型密钥都不能直接填入。
3. 确认当前项目有流式识别和语音合成的使用权限及额度。若页面要求开通，按控制台提示选择对应服务并核对计费方式。不同项目的权限和资源相互独立。详见[官方控制台指引](https://docs.volcengine.com/docs/doubao-voice/console-guidance?lang=zh)和 [API Key 使用说明](https://docs.volcengine.com/docs/doubao-voice/api-key-usage?lang=zh)。

| 插件使用的能力 | 默认资源 ID | 对应文档 |
|---|---|---|
| 豆包流式语音识别 | `volc.seedasr.sauc.duration` | [双向流式 ASR](https://docs.volcengine.com/docs/doubao-voice/bidirectional-streaming-automatic-speech-recognition-websocket?lang=zh) |
| 豆包语音合成 2.0 | `seed-tts-2.0` | [双向流式 TTS](https://docs.volcengine.com/docs/doubao-voice/bidirectional-streaming-text-to-speech-websocket?lang=zh) |

## 2. 在 DSH 中填写

1. 点击 DSH 左侧「语音设置」。如果一把 Key 有两项服务权限，保留「语音识别与合成共用一个 API Key」，粘贴一次即可。使用不同密钥时取消勾选，分别粘贴识别和合成的 Key。
2. 选择音色和语速。首次可用「高冷御姐」和默认语速。自定义音色时，在[官方音色列表](https://docs.volcengine.com/docs/doubao-voice/tone-list-3?lang=zh)中选择可用于 2.0 双向流的 `voice_type`，例如 `zh_female_gaolengyujie_uranus_bigtts`。填写 ID，不填中文名。
3. macOS 通话时始终显示桌面通话窗，无需设置。切换对话或静音仍可能计费，用完请点红色「挂断」。
4. 点击「保存设置」，下次开麦即生效。**已配置只说明本机存在密钥**，实际权限、额度和音色要在通话时验证。

重新打开页面时密钥框为空，留空可保留已保存的密钥。切换到共用模式会保留单独保存的 TTS 密钥，除非勾选移除。更换密钥可直接粘贴新值并保存。删除时勾选对应的移除选项再保存。若曾配置环境变量，移除后会恢复环境变量的值。

## 3. 验证

先开麦说“请回答你好”，观察字幕、当前对话和声音。确认三者正常后，再试 [README 中的计算器示例](../README.md#5-开始第一次语音通话)。这样能区分语音服务与电脑操作权限问题。

## 常见问题

| 现象 | 优先检查 |
|---|---|
| 没看到「语音设置」或电话图标 | 确认启用插件，完全退出并重启 DSH。设置入口可能收在「更多」。电话图标需要主对话和工作区 |
| 无法读取或保存设置 | 使用本机 Desktop 的所有者会话。确认 DSH 版本和本地凭据库可写 |
| 无字幕、提示 ASR 错误 | 检查麦克风权限、静音状态、识别 Key、项目与服务额度。日志里的 `asr-error` 可能包含上游错误码 |
| 能看到文字但没有声音 | 检查 TTS Key、资源与音色是否匹配，换回预设音色。看日志有无 `tts-first` 和 `play-first`，再检查系统输出设备 |
| 无法启动浮窗或浮窗消失 | 确认使用本机 macOS，完全退出并重启 DSH。日志中 `panel-ready` 表示原生窗已启动，`panel-unavailable` 表示浮窗不可用，通话已停止 |
| 对话能回答却不操作电脑 | 先用文字测试 DSH 自身的 Computer Use、应用授权、模型图片输入能力。日志中 `needs-user` 表示需要在 DSH 内处理 |
| 担心密钥泄露 | 在豆包控制台禁用或删除旧 Key，创建新 Key 后重新保存。不要把密钥或凭据文件发给其他人 |

默认 DSH 本地凭据库使用用户目录下的私有文件，并非 macOS 钥匙串。同一系统账户下有文件访问权限的程序可能读取它。分享插件只发 GitHub 下载链接。每个人应在自己的电脑上设置自己的 Key。
