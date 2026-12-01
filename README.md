# 3D混元 · local-hunyuan3d

dsh-go 手机 App 原生插件：在输入框加号面板里开一个「3D混元工坊」，用**腾讯云 混元生3D（极速版）**由文字描述直接生成 3D 模型，自动轮询、下载并解包到手机。

## 能力

- 文生 3D：支持 **GLB / OBJ**，可开 **PBR 材质**。
- 提交任务 → 面板内自动轮询状态 → 生成完成自动下载解包。
- 输出目录：`/sdcard/Download/DSH-Go/3d/`，面板里出预览图 + 文件列表。
- 「装饰游戏」：把这批模型整理成一条接入请求塞进输入框，交给 AI 做游戏内接入 / 重打包。

## 使用

1. 输入框「+」→ **3D混元**（或「全部功能」里找）。
2. 「密钥设置」填腾讯云 **SecretId / SecretKey**（访问管理 CAM → API密钥管理 → 新建），地域默认 `ap-guangzhou`，保存。
   - 需先在「腾讯云 → 混元生3D」控制台开通服务。
3. 写模型描述 → 选格式 → 点「开始生成」。
4. 生成完成后文件在 `/sdcard/Download/DSH-Go/3d/`；点「装饰游戏」交给 AI 接入。

密钥只存本地文件（`~/.dsh/dsh-go/hunyuan3d/config.json`，权限 600），不写进代码 / 清单 / 界面回显。

## 接口

调用腾讯云 API 3.0 `ai3d`（Version `2025-05-13`）：
- `SubmitHunyuanTo3DRapidJob` — 提交任务，参数 `Prompt`(≤200字) / `ResultFormat` / `EnablePBR`
- `QueryHunyuanTo3DRapidJob` — 查询，`Status` ∈ WAIT/RUN/FAIL/DONE，`ResultFile3Ds[].Url` 为结果包

签名：TC3-HMAC-SHA256（纯 Node `crypto` 实现，无 SDK 依赖）。

## 安装

```sh
# 开发机本机直接装目录
dsh plugin --profile web add /path/to/local-hunyuan3d
# 或从打包的 tgz 本地导入（App：设置 › 插件 › 已安装 › 从本地导入）
npm pack        # 得到 local-hunyuan3d-0.1.0.tgz
```

## License

MIT
