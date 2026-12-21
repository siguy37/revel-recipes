#!/usr/bin/env python3
"""Stitch recipe clips into one video with English/Spanish captions.

  build   --clips clips.json --recipe-en NAME --recipe-es NAME --out DIR
          clips.json: [{"path": "...", "step_no": 0-99, "step_en": "...", "step_es": "...", "received": "..."}]
          writes DIR/clean.mp4 (no burned text, for the site), DIR/draft.mp4 (EN + ES burned in, for review),
          DIR/en.vtt, DIR/es.vtt, DIR/summary.json
  encrypt --in clean.mp4 --out video.bin      prints the base64 key (AES-256-GCM, file = 12-byte IV + ciphertext)
"""
import argparse, base64, json, os, re, subprocess, sys, tempfile

FONT = "Open Sans"


def run(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode:
        sys.exit("command failed: " + " ".join(cmd[:6]) + "\n" + p.stderr[-2000:])
    return p.stdout


def probe(path):
    j = json.loads(run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path]))
    v = next((s for s in j["streams"] if s["codec_type"] == "video"), None)
    if not v:
        return None
    w, h = int(v["width"]), int(v["height"])
    rot = 0
    for sd in v.get("side_data_list", []) or []:
        if "rotation" in sd:
            rot = int(float(sd["rotation"]))
    rot = int(v.get("tags", {}).get("rotate", rot) or rot)
    if abs(rot) % 180 == 90:
        w, h = h, w
    return {"w": w, "h": h, "audio": any(s["codec_type"] == "audio" for s in j["streams"]),
            "dur": float(j["format"].get("duration") or v.get("duration") or 0)}


def chunks(text, limit=84):
    text = re.sub(r"\s+", " ", text or "").strip()
    if not text:
        return []
    parts = re.split(r"(?<=[.!?;])\s+", text)
    out = []
    for p in parts:
        while len(p) > limit:
            cut = p.rfind(" ", 0, limit)
            cut = cut if cut > limit // 2 else limit
            out.append(p[:cut].strip()); p = p[cut:].strip()
        if p:
            if out and len(out[-1]) + 1 + len(p) <= limit and not re.search(r"[.!?;]$", out[-1]):
                out[-1] += " " + p
            else:
                out.append(p)
    return out


def ts(t, sep="."):
    h, r = divmod(max(t, 0), 3600); m, s = divmod(r, 60)
    return f"{int(h):02d}:{int(m):02d}:{s:06.3f}".replace(".", sep)


def ass_ts(t):
    h, r = divmod(max(t, 0), 3600); m, s = divmod(r, 60)
    return f"{int(h)}:{int(m):02d}:{s:05.2f}"


def build(a):
    clips = json.load(open(a.clips))
    clips = [c for c in clips if os.path.exists(c["path"])]
    if not clips:
        sys.exit("no clips")
    for c in clips:
        c["info"] = probe(c["path"])
    bad = [c["path"] for c in clips if not c["info"]]
    clips = [c for c in clips if c["info"]]
    if not clips:
        sys.exit("no readable clips")
    clips.sort(key=lambda c: (int(c.get("step_no", 0)), str(c.get("received", ""))))
    land = sum(1 for c in clips if c["info"]["w"] > c["info"]["h"])
    W, H = (1280, 720) if land > len(clips) / 2 else (720, 1280)
    os.makedirs(a.out, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="rv_")
    parts, t, segs = [], 0.0, []
    for i, c in enumerate(clips):
        o = os.path.join(tmp, f"n{i:03d}.mp4")
        vf = (f"scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black,"
              f"fps=30,setsar=1,format=yuv420p")
        cmd = ["ffmpeg", "-y", "-v", "error", "-i", c["path"]]
        if not c["info"]["audio"]:
            cmd += ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-shortest"]
        cmd += ["-map", "0:v:0", "-map", "0:a:0" if c["info"]["audio"] else "1:a:0", "-vf", vf,
                "-af", "aresample=48000,aformat=channel_layouts=stereo",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "27", "-maxrate", "2M", "-bufsize", "4M",
                "-c:a", "aac", "-b:a", "96k", "-ar", "48000", o]
        run(cmd)
        d = probe(o)["dur"]
        step = int(c.get("step_no", 0))
        if segs and segs[-1]["step"] == step:
            segs[-1]["end"] = t + d
        else:
            if step == 0:
                en, es = a.recipe_en, a.recipe_es
            elif step == 99:
                en, es = c.get("step_en") or "Finished dish", c.get("step_es") or "Plato terminado"
            else:
                en, es = f"Step {step}: " + (c.get("step_en") or ""), f"Paso {step}: " + (c.get("step_es") or c.get("step_en") or "")
            segs.append({"step": step, "start": t, "end": t + d, "en": en, "es": es})
        parts.append(o); t += d
    lst = os.path.join(tmp, "list.txt")
    open(lst, "w").write("".join(f"file '{p}'\n" for p in parts))
    clean = os.path.join(a.out, "clean.mp4")
    run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", "-movflags", "+faststart", clean])

    cues = {"en": [], "es": []}
    for s in segs:
        for L in ("en", "es"):
            cs = chunks(s[L]); span = s["end"] - s["start"]
            weights = [max(len(x), 20) for x in cs]; tot = sum(weights) or 1; st = s["start"]
            for x, w in zip(cs, weights):
                en_ = st + span * w / tot
                cues[L].append((st, en_ - 0.05, x)); st = en_
    for L in ("en", "es"):
        with open(os.path.join(a.out, f"{L}.vtt"), "w") as f:
            f.write("WEBVTT\n\n")
            for i, (s, e, x) in enumerate(cues[L], 1):
                f.write(f"{i}\n{ts(s)} --> {ts(e)}\n{x}\n\n")

    fs = 34 if W < H else 30
    ass = os.path.join(tmp, "draft.ass")
    with open(ass, "w") as f:
        f.write(f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: EN,{FONT},{fs},&H00FFFFFF,&H00FFFFFF,&H00000000,&H90000000,1,0,0,0,100,100,0,0,3,10,0,2,40,40,{int(H*0.05)},1
Style: ES,{FONT},{fs},&H0066E0FF,&H0066E0FF,&H00000000,&H90000000,1,0,0,0,100,100,0,0,3,10,0,8,40,40,{int(H*0.06)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
""")
        for L, st in (("en", "EN"), ("es", "ES")):
            for s, e, x in cues[L]:
                f.write(f"Dialogue: 0,{ass_ts(s)},{ass_ts(e)},{st},,0,0,0,,{x.replace('{', '(').replace('}', ')')}\n")
    draft = os.path.join(a.out, "draft.mp4")
    run(["ffmpeg", "-y", "-v", "error", "-i", clean, "-vf", f"ass={ass}", "-c:v", "libx264", "-preset", "veryfast",
         "-crf", "27", "-c:a", "copy", "-movflags", "+faststart", draft])
    summ = {"duration": round(t, 1), "size_mb": round(os.path.getsize(clean) / 1048576, 1), "orientation": f"{W}x{H}",
            "clips_used": len(clips), "unreadable": bad, "steps": [s["step"] for s in segs]}
    json.dump(summ, open(os.path.join(a.out, "summary.json"), "w"), indent=1)
    print(json.dumps(summ))


def encrypt(a):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    key, iv = os.urandom(32), os.urandom(12)
    data = open(a.inp, "rb").read()
    open(a.out, "wb").write(iv + AESGCM(key).encrypt(iv, data, None))
    print(base64.b64encode(key).decode())


if __name__ == "__main__":
    ap = argparse.ArgumentParser(); sp = ap.add_subparsers(dest="cmd", required=True)
    b = sp.add_parser("build"); b.add_argument("--clips", required=True); b.add_argument("--out", required=True)
    b.add_argument("--recipe-en", required=True); b.add_argument("--recipe-es", required=True)
    e = sp.add_parser("encrypt"); e.add_argument("--in", dest="inp", required=True); e.add_argument("--out", required=True)
    a = ap.parse_args()
    build(a) if a.cmd == "build" else encrypt(a)
