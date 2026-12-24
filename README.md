# OpenCard 素材包集市

[OpenCard](https://github.com/OpenC4rd/OpenCard) 的官方素材包集市。素材包（`.ocpack`）可以提供字体和图标集，在应用的集市里就能浏览和安装。

投稿是 Issue，素材包存放在 Release，索引由机器人写在 `catalog` 分支。检查通过就直接发布，没有人工审核。

[English](#english)

## 发布

在 OpenCard 里发布：在集市中选择“投稿”，应用会备好文件并打开投稿页面，登录 GitHub 后把文件拖进去提交即可。

手动发布：

1. 从 OpenCard 导出 `.ocpack`，不要自行解开再压缩。
2. 把扩展名改成 `.zip`，在[新建 Issue](../../issues/new/choose) 里选择“发布素材包”，拖入文件。
3. 超过 25 MB 的素材包先上传到你自己的 GitHub Release，再填下载地址。上限是 64 MiB。

几分钟后机器人会回复结果。没有通过时，按说明修改 Issue 正文，会自动重新检查。

需要知道的规则：

- 坐标是 `作者/包名@版本`。作者名归第一个用它发布的 GitHub 账号。
- 你必须有权分发素材包里的全部内容。
- 许可证可以不填，但建议填写，别人才知道能怎样使用。

## 更新

提高版本号，重新导出，再投一份新的 Issue。已发布的版本不能替换。

## 撤下

用“撤下一个版本”表单提交坐标，发布者本人或仓库维护者都可以。撤下后下载文件会删除，版本号不能再用；已经安装的人不受影响。

## 已验证

维护者给投稿 Issue 加上 `verified` 标签后，这个版本会显示为已验证，表示维护者看过它。它只对这一个版本有效，不代表对内容作担保。没有验证的素材包一样能用。

维护者请在版本发布之后再加标签。投稿被退回后，发布前加的 `verified` 会被去掉，因为内容可能已经换过。

## 建立自己的集市

1. 点击 Use this template 新建一个公开仓库，不要勾选 Include all branches，否则会带上这里的发布记录。
2. 在 Settings → Actions → General → Workflow permissions 选择 Read and write permissions。
3. 在 Actions 页面手动运行一次 Catalog，它会建好标签和空索引。
4. 在 OpenCard 的设置里添加 `owner/repo`。

不要开启不可变 Release（immutable releases），否则无法补传和撤下文件。运行中断或下载暂时失败时，下一次运行会自动补完，也可以手动运行 Catalog。

## 仓库结构

- `validator/`：校验程序。`src/package_archive.rs` 是 OpenCard 应用里同名文件的原样副本，不要在这里修改。
- `.github/scripts/`：检查与发布脚本，规则都在 `market.mjs`。
- `catalog` 分支：`records/` 是发布记录，`index.json` 由它们生成，`covers/` 是封面。

本地测试：在 `validator` 下运行 `cargo test`，在根目录运行 `node --test .github/scripts/*.test.mjs`。

## 许可证

本仓库的工具代码使用 [Apache-2.0](LICENSE)。素材包不在此列，各自沿用作者声明的许可证。

## English

The official package market of OpenCard, a card design app. Submissions are issues, packages are release assets, and the index lives on the `catalog` branch. Valid packages are published automatically, without human review.

- **Publish**: from OpenCard, or export an `.ocpack`, rename it to `.zip` and attach it to a [new issue](../../issues/new/choose). For files over 25 MB, give a GitHub Release download address (64 MiB at most). You must have the right to distribute the content. A license is optional but recommended.
- **Update**: submit a higher version. Published versions cannot be replaced.
- **Withdraw**: use the withdrawal form. The version number cannot be used again.
- **Verified**: a maintainer has looked at that one version. It is not a guarantee.
- **Your own market**: choose Use this template (without Include all branches), allow read and write workflow permissions under Settings → Actions, run the Catalog workflow once, then add `owner/repo` in OpenCard's settings. Keep immutable releases off.

The tooling is licensed under Apache-2.0. Each package keeps its own license.
