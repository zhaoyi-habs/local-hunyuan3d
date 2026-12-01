# 3D混元 · local-hunyuan3d (v0.2.0)

dsh-go 手机 App 原生插件：在输入框加号面板开「3D混元工坊」，用文字生成 3D 模型，自动下载到手机。**两种后端，可切换：**

| 后端 | 账号/密钥 | 输入 | 输出 | 需要 |
|---|---|---|---|---|
| **免费 Space**（默认） | **不需要** | 文字 | GLB 白模 | python3 + `gradio_client`，能连 HuggingFace |
| **腾讯云 混元生3D** | 需 SecretId/SecretKey | 文字 | GLB/OBJ（可 PBR） | 腾讯云账号（需实名）|

免费 Space 流程：文字 → Pollinations 生成参考图 → HuggingFace `tencent/Hunyuan3D-2` 的 `/shape_generation`（图生形状）→ 保存 GLB 到 `/sdcard/Download/DSH-Go/3d/`。**全程无需注册任何账号。**

## 安装

```sh
# 从本目录
dsh plugin --profile web add /path/to/local-hunyuan3d
# 或从 git
dsh plugin --profile web add "git+https://github.com/zhaoyi-habs/local-hunyuan3d.git"
# 或 App：设置›插件›已安装›从本地导入（选 npm pack 的 .tgz）
```

免费 Space 后端依赖（装一次）：
```sh
pip install -U gradio_client
```

## 使用

1. 输入框「+」→ **3D混元**（或「全部功能」里找）。
2. 「生成后端」选 **免费Space**（默认）或 **腾讯云**。
3. 写模型描述 → 点「开始生成」。
4. 完成后文件在 `/sdcard/Download/DSH-Go/3d/`；点「装饰游戏」交给 AI 接入游戏。

- 免费Space：无需任何账号；白模（可后续在引擎里上色）。受公共 Space 的 GPU 配额影响，偶尔排队或失败，重试即可。
- 腾讯云：需先填 SecretId/SecretKey（访问管理 CAM → API密钥管理），可出 PBR 材质；密钥只存本地 `~/.dsh/dsh-go/hunyuan3d/config.json`(600)，不回显。

## 接口

- 免费Space：`lib/gen_space.py` 用 `gradio_client` 调 `tencent/Hunyuan3D-2` `/shape_generation`；参考图走 Pollinations。
- 腾讯云：API 3.0 `ai3d`（Version `2025-05-13`）`SubmitHunyuanTo3DRapidJob` / `QueryHunyuanTo3DRapidJob`，TC3-HMAC-SHA256 纯 Node 签名。

## License

MIT
