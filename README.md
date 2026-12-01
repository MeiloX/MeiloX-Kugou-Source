# MeiloX 酷狗概念版音源

在 MeiloX 里搜索酷狗歌曲、查看同步歌词，按本人酷狗概念版账号的权益播放。登录后可以浏览喜欢的歌曲、自建歌单和收藏歌单。

## 安装与登录

1. 在 MeiloX 打开「设置 → 通用 → 音源管理 → 插件市场」，选择「酷狗概念版」并确认安装。
2. 打开「酷狗概念版」的「网页登录」，在酷狗官方页面登录本人账号。页面显示登录成功后点「完成」，MeiloX 会向酷狗核对账号并保存会话。
3. 在音源菜单选择「酷狗概念版」，即可搜索歌曲或打开自己的歌单。

也可以下载 [kugou.meisource](kugou.meisource)，在「音源管理」中从文件导入。

游客也可以搜索和播放酷狗向游客开放的歌曲。支持标准、高品质和无损三档，具体可播放的曲目和音质由酷狗返回。概念版会员的领取和续期在酷狗概念版内完成。播放使用在线流，歌词为酷狗提供的 LRC。

已有概念版会话也可填入音源设置的「本人酷狗概念版登录 Cookie」。支持官方网页的 `KuGoo` Cookie 或同一会话的 `userid` 和 `token`。账号配置保存在 MeiloX 的加密存储中。

## 构建

需要 Node.js 20.19 或更高版本及 Python 3。打包后的音源可直接导入，无需运行 API 服务器。

```sh
npm ci
npm run package
```

`npm test` 验证音源协议、账号与播放授权。运行 `npm run test:public` 可以用游客身份检查线上搜索、音频、歌词和歌单。

## 协议来源

- 酷狗概念版的请求、授权与歌词接口参考 [KuGouMusicApi](https://github.com/MakcRe/KuGouMusicApi/tree/034bf82c66e1e1414ea49fad51f5ebc7a48fd297)。
- 云歌单的字段参考 [kugou_sdk 0.1.0](https://docs.rs/crate/kugou_sdk/0.1.0/source/src/user/)。
- 音源按 GPL-3.0-only 发布，第三方许可见 [NOTICE](NOTICE)。
