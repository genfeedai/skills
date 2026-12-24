"""Compute numeric critic metrics on studio renders and optional parts.json.

Usage:
  python3 scripts/critic_metrics.py --render-dir ./renders [--parts parts.json]
"""

import argparse
import json
import os
import struct
import zlib


def read_png_rgb(path: str):
    """Minimal stdlib PNG reader (8-bit RGB/RGBA, non-interlaced)."""
    with open(path, "rb") as fh:
        sig = fh.read(8)
        if sig != b"\x89PNG\r\n\x1a\n":
            raise ValueError(f"{path} is not a PNG")
        width = height = bit_depth = color_type = 0
        idat = bytearray()
        while True:
            header = fh.read(8)
            if len(header) < 8:
                break
            length, ctype = struct.unpack(">I4s", header)
            data = fh.read(length)
            fh.read(4)  # crc
            if ctype == b"IHDR":
                width, height, bit_depth, color_type, _, _, interlace = struct.unpack(">IIBBBBB", data)
                if bit_depth != 8 or color_type not in (2, 6) or interlace != 0:
                    raise ValueError(f"Unsupported PNG format in {path}")
            elif ctype == b"IDAT":
                idat.extend(data)
            elif ctype == b"IEND":
                break
    bpp = 3 if color_type == 2 else 4
    raw = zlib.decompress(bytes(idat))
    stride = width * bpp
    recon = bytearray(height * stride)
    for y in range(height):
        f = raw[y * (stride + 1)]
        row_start = y * (stride + 1) + 1
        out_start = y * stride
        for x in range(stride):
            v = raw[row_start + x]
            a = recon[out_start + x - bpp] if x >= bpp else 0
            b = recon[out_start - stride + x] if y > 0 else 0
            c = recon[out_start - stride + x - bpp] if (x >= bpp and y > 0) else 0
            if f == 0:
                val = v
            elif f == 1:
                val = (v + a) & 0xFF
            elif f == 2:
                val = (v + b) & 0xFF
            elif f == 3:
                val = (v + ((a + b) >> 1)) & 0xFF
            elif f == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                val = (v + pr) & 0xFF
            else:
                raise ValueError(f"Unknown PNG filter {f}")
            recon[out_start + x] = val
    return width, height, bpp, recon


def analyze_view(path: str, bg_threshold: int = 30) -> dict:
    w, h, bpp, buf = read_png_rgb(path)
    min_x, min_y, max_x, max_y = w, h, -1, -1
    fg_pixels = 0
    clipped_pixels = 0

    for y in range(h):
        row = y * w * bpp
        # Sample left/right edge of this row to cancel vertical floor/backdrop lighting gradients
        bg_l = (buf[row], buf[row + 1], buf[row + 2])
        re = row + (w - 1) * bpp
        bg_r = (buf[re], buf[re + 1], buf[re + 2])
        bg = ((bg_l[0] + bg_r[0]) >> 1, (bg_l[1] + bg_r[1]) >> 1, (bg_l[2] + bg_r[2]) >> 1)
        for x in range(w):
            i = row + x * bpp
            r, g, b = buf[i], buf[i + 1], buf[i + 2]
            diff = abs(r - bg[0]) + abs(g - bg[1]) + abs(b - bg[2])
            if diff > bg_threshold:
                fg_pixels += 1
                if x < min_x:
                    min_x = x
                if x > max_x:
                    max_x = x
                if y < min_y:
                    min_y = y
                if y > max_y:
                    max_y = y
                if r >= 250 and g >= 250 and b >= 250:
                    clipped_pixels += 1

    if fg_pixels == 0:
        return {"path": path, "foreground_pixels": 0, "bbox_density": 0.0, "clipped_ratio": 0.0, "flags": ["empty_render"]}

    bbox_area = (max_x - min_x + 1) * (max_y - min_y + 1)
    density = round(fg_pixels / bbox_area, 3)
    clipped_ratio = round(clipped_pixels / fg_pixels, 3)
    frame_fill = round(fg_pixels / (w * h), 3)
    flags = []
    if frame_fill < 0.05:
        flags.append(f"subject_too_small ({frame_fill} of frame)")
    if clipped_ratio > 0.05:
        flags.append(f"highlight_clipping ({clipped_ratio} of subject)")
    return {
        "path": path,
        "resolution": [w, h],
        "foreground_pixels": fg_pixels,
        "frame_fill": frame_fill,
        "bbox_density": density,
        "clipped_ratio": clipped_ratio,
        "flags": flags,
    }


def check_proportions(metrics: dict, parts_path: str) -> list[str]:
    flags = []
    if not parts_path or not os.path.exists(parts_path):
        return flags
    with open(parts_path, "r", encoding="utf-8") as fh:
        parts = json.load(fh)
    target = parts.get("dimensions_m")
    actual = metrics.get("dimensions_m")
    if target and actual and len(target) == 3 and len(actual) == 3:
        for axis, t_val, a_val in zip(("X", "Y", "Z"), target, actual):
            if t_val > 0:
                drift = abs(a_val - t_val) / t_val
                if drift > 0.05:
                    flags.append(f"{axis}_dimension_drift ({a_val}m vs target {t_val}m, {round(drift * 100, 1)}%)")
    return flags


def main() -> None:
    parser = argparse.ArgumentParser(description="Compute numeric critic checks on studio renders.")
    parser.add_argument("--render-dir", required=True, help="Directory containing metrics.json and PNG views")
    parser.add_argument("--parts", default="", help="Optional path to parts.json with target dimensions_m")
    args = parser.parse_args()

    metrics_path = os.path.join(args.render_dir, "metrics.json")
    with open(metrics_path, "r", encoding="utf-8") as fh:
        metrics = json.load(fh)

    views_report = {}
    all_flags = []
    lo = metrics.get("bounds_min", [0, 0, 0])
    if abs(lo[2]) > 0.002:
        all_flags.append(f"not_grounded_at_z0 (min_z={lo[2]}m)")

    all_flags.extend(check_proportions(metrics, args.parts))

    for name, path in metrics.get("views", {}).items():
        res = analyze_view(path)
        views_report[name] = res
        all_flags.extend(f"{name}: {f}" for f in res["flags"])

    report = {
        "passed": len(all_flags) == 0,
        "flags": all_flags,
        "dimensions_m": metrics.get("dimensions_m"),
        "triangles": metrics.get("triangles"),
        "views": views_report,
    }
    print(json.dumps(report, indent=2))
    if all_flags:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
