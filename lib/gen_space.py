#!/usr/bin/env python3
# local-hunyuan3d / gen_space.py
# 免费、无需账号的 3D 生成后端：文字 -> Pollinations 参考图 -> HuggingFace Space
# tencent/Hunyuan3D-2 的 /shape_generation（图生形状，输出 GLB 白模）。
# 打印一行 JSON 到 stdout：{"ok":true,"file":...,"preview":...,"faces":...} 或 {"ok":false,"error":...}
import argparse, json, os, sys, shutil, urllib.request, urllib.parse

def fetch_image(prompt, dest):
    """免费文生图：Pollinations。带重试 + 可用参数（turbo + seed + referrer）。"""
    q = urllib.parse.quote(prompt)
    last = None
    for attempt in range(4):
        seed = 7 + attempt * 13 + (os.getpid() % 100)
        url = (f"https://image.pollinations.ai/prompt/{q}"
               f"?width=512&height=512&nologo=true&model=turbo&seed={seed}&referrer=dsh-go")
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (dsh-go hunyuan3d)"})
            with urllib.request.urlopen(req, timeout=90) as r, open(dest, "wb") as f:
                shutil.copyfileobj(r, f)
            if os.path.getsize(dest) >= 1000:
                return
            last = f"图太小({os.path.getsize(dest)}B)"
        except Exception as e:
            last = f"{type(e).__name__}:{e}"
    raise RuntimeError("参考图获取失败：" + str(last))

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--outdir", required=True)
    ap.add_argument("--name", default="space")
    ap.add_argument("--steps", type=float, default=20)
    ap.add_argument("--octree", type=float, default=128)
    ap.add_argument("--image", default="")  # 可选：直接给本地参考图，跳过 Pollinations
    a = ap.parse_args()

    os.makedirs(a.outdir, exist_ok=True)
    ref = a.image or os.path.join(a.outdir, a.name + "_ref.jpg")
    if not a.image:
        fetch_image(a.prompt, ref)

    from gradio_client import Client, handle_file
    c = Client("tencent/Hunyuan3D-2", verbose=False)
    res = c.predict(
        caption=None, image=handle_file(ref),
        mv_image_front=None, mv_image_back=None, mv_image_left=None, mv_image_right=None,
        steps=a.steps, guidance_scale=5.0, seed=1234, octree_resolution=a.octree,
        check_box_rembg=True, num_chunks=8000, randomize_seed=True,
        api_name="/shape_generation",
    )
    p = res[0]
    p = p.get("value") if isinstance(p, dict) else p
    if not (isinstance(p, str) and os.path.exists(p)):
        raise RuntimeError("Space 没有返回模型文件")
    dst = os.path.join(a.outdir, a.name + ".glb")
    shutil.copy(p, dst)
    faces = None
    try:
        faces = (res[2] or {}).get("number_of_faces")
    except Exception:
        pass
    print(json.dumps({"ok": True, "file": dst, "preview": ref, "faces": faces,
                      "size": os.path.getsize(dst)}, ensure_ascii=False))

if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)[:400]}, ensure_ascii=False))
        sys.exit(0)
