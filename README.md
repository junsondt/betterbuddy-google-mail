# Gmail 邮件插件

通过 Gmail API 收发当前用户的 Gmail 邮件，支持 Google Workspace 和个人 Gmail。

| 工具 | 作用 | 默认状态 |
|---|---|---|
| `google_mail_search` | 按关键词、时间、文件夹、是否未读查找邮件 | 开启 |
| `google_mail_read` | 看一封邮件的正文和附件列表 | 开启 |
| `google_mail_save_attachment` | 把附件存进对话的工作区 | 开启 |
| `google_mail_send` | 发送新邮件，可带附件 | 关闭，要单独开启 |
| `google_mail_reply` | 回复或全部回复 | 关闭，要单独开启 |

发送和回复每次都会弹窗，列出发件人、全部收件人、主题、附件和正文，用户点“允许”才发出。正文和附件名来自 AI，请核对后再点。

## 安装

1. 按开发指南 4.3 把 `google-mail.tar.gz`（生成方法见“打包”）传到服务器并解压到 `custom-plugins`。
2. 按 4.4 安装，来源路径填 `/data/claw-company/custom-plugins/google-mail`。
3. 按下面的“配置”填写连接，再按 4.5 绑定到员工。
4. 要发邮件时，在员工配置的“功能”里打开“发送”和“回复”两个工具（指南 6.5）。

插件没有第三方依赖，服务器不需要访问 npm。服务器要能访问 `oauth2.googleapis.com` 和 `gmail.googleapis.com`，在中国大陆的服务器通常访问不到。

## 配置

| | 企业统一授权 | 个人授权 |
|---|---|---|
| 谁来填 | Google Workspace 管理员填一次 | 每人填自己的 |
| 适合 | 公司使用 Google Workspace | 个人 Gmail，或没有 Workspace 管理员权限 |

两种方式都要先在 [Google Cloud 控制台](https://console.cloud.google.com) 新建项目，并启用 Gmail API。

### 企业统一授权

1. 在项目里新建服务账号，创建 JSON 密钥并下载。记下服务账号的“唯一 ID”（一串数字）。
2. 用超级管理员打开 [Google 管理控制台](https://admin.google.com)，“安全性 → 访问权限和数据控件 → API 控件 → 全网域授权”，新增一项。客户端 ID 填那串数字，不是邮箱；范围填：

   ```
   https://www.googleapis.com/auth/gmail.readonly,https://www.googleapis.com/auth/gmail.send
   ```

3. 在 BetterBuddy 里按指南 8.4 的“做法一”新建连接，“使用方式”选“企业统一授权”，把 JSON 文件的全部内容粘贴到“服务账号密钥”，并关掉“允许个人配置”。

这个密钥能读取全公司的 Gmail，粘贴后请删除下载的文件。

### 用户和邮箱怎么对应

插件用 BetterBuddy 识别出的当前用户决定打开哪个邮箱，AI 不能指定。登录名是邮箱时直接使用；不是邮箱时（例如 `admin`），在“账号对照表”里写 `admin=zhang.san@example.com`，多个用逗号分开。从 Teams、钉钉等渠道来的用户，等号左边写平台账号 ID，工具提示“没有对应的邮箱”时会显示这个 ID。

**启用前请确认：用户不能自己把登录名改成别人的邮箱。** 如果可以改，就能看到别人的邮件。

### 个人授权

1. 配置 OAuth 权限请求页面，添加上面两个范围。只给公司 Workspace 用户用时，用户类型选“内部”。
2. 新建 OAuth 客户端，类型选“桌面应用”，得到客户端 ID 和客户端密钥。
3. 每个人在自己的电脑上运行 `node scripts/get-refresh-token.mjs`，用浏览器登录后得到刷新令牌。
4. 按指南 8.4 的“做法二”新建自己的连接，“使用方式”选“个人授权”，“允许使用的登录名”填自己的登录名。不在名单里的人即使用到这份连接，也会被拒绝。

刷新令牌在这些情况下会失效，要重新取得：用户类型是“外部”且发布状态是“测试”时，满 7 天；六个月没有使用；用户改了 Google 密码。`gmail.readonly` 属于受限范围，“外部”应用正式发布要经过 Google 审核。

## 限制

- 只发纯文本正文。回复时附上的原文也是纯文本，不保留格式和图片。
- 附件合计不超过 10 MB；发送时文件会占用后端的内存，所以没有放得更大。
- 不能删除、移动邮件，也不能标为已读，因为没有申请这些权限。
- 定时任务、不能弹窗的渠道里只能查邮件，不能发送。渠道群聊里全部拒绝。
- 插件识别不出网页群聊，绑定了它的员工不要拉进群聊，否则群里的人能看到邮件内容。
- 保存下来的附件没有查过病毒。

## 修改和测试

```
npm install
npm run check
npm test
```

`npm test` 用模拟的接口运行，不会真的收发邮件。`lib/shared.ts`、`lib/mime.ts`、`lib/workspace.ts` 和 [Outlook 邮件插件](https://github.com/junsondt/betterbuddy-outlook-mail)里的相同，修改时两边一起改。

目前只用模拟接口测试过，正式使用前请先在测试环境用真实邮箱验证。

## 打包

先提交修改，再执行：

```
git archive --prefix=google-mail/ -o google-mail.tar.gz HEAD
```

不要把令牌、客户端密码或服务账号密钥提交到这个仓库。

## 登录失败时

在后端日志里找 `[plugin:google-mail]`，`failed auth` 后面是错误码：

- `UNAUTHORIZED_CLIENT`：没有做全网域授权，或者客户端 ID、范围填错。
- `INVALID_GRANT`：个人授权时是刷新令牌失效；企业统一授权时多数是邮箱不存在，或者服务器时间不准。
- `INVALID_CLIENT`：客户端 ID 或客户端密钥不对。
