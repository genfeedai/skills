"""Render standardized Cycles PBR Neutral studio inspection views in Blender.

Usage:
  blender --background --python scripts/studio_render.py -- \
    --input clean.glb --output-dir ./renders \
    [--views front,side,three_quarter] [--resolution 1024] [--samples 64] [--lens 70]
"""

import argparse
import json
import math
import os
import sys
import time
import bpy
from mathutils import Vector

VIEW_ANGLES = {
    "front": (0.0, 8.0),
    "back": (180.0, 8.0),
    "side": (90.0, 8.0),
    "left": (-90.0, 8.0),
    "three_quarter": (-38.0, 18.0),
    "top": (0.0, 72.0),
}


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="Render studio views of a GLB or .blend file.")
    parser.add_argument("--input", required=True, help="Path to .glb/.gltf or .blend file")
    parser.add_argument("--output-dir", required=True, help="Directory for rendered PNGs and metrics.json")
    parser.add_argument("--views", default="front,side,three_quarter", help="Comma-separated view names")
    parser.add_argument("--resolution", type=int, default=1024, help="Square output resolution in pixels")
    parser.add_argument("--samples", type=int, default=64, help="Cycles samples per view")
    parser.add_argument("--lens", type=float, default=70.0, help="Camera focal length in mm")
    parser.add_argument("--wall-rgb", default="0.82,0.81,0.79", help="Backdrop floor RGB (0..1)")
    return parser.parse_args(argv)


def configure_gpu() -> str:
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    prefs = bpy.context.preferences.addons["cycles"].preferences
    for backend in ("METAL", "OPTIX", "CUDA"):
        try:
            prefs.compute_device_type = backend
            prefs.get_devices()
            gpu_devices = [d for d in prefs.devices if d.type == backend]
            if gpu_devices:
                for d in prefs.devices:
                    d.use = d.type == backend
                scene.cycles.device = "GPU"
                return backend
        except Exception:
            continue
    scene.cycles.device = "CPU"
    return "CPU"


def subject_meshes():
    return [o for o in bpy.data.objects if o.type == "MESH" and not o.get("studio_rig")]


def world_bounds(objs):
    dg = bpy.context.evaluated_depsgraph_get()
    pts = []
    for o in objs:
        ev = o.evaluated_get(dg)
        pts.extend(ev.matrix_world @ Vector(c) for c in ev.bound_box)
    lo = [min(p[i] for p in pts) for i in range(3)]
    hi = [max(p[i] for p in pts) for i in range(3)]
    return lo, hi


def add_area_light(name: str, loc, size: float, energy: float, color, target):
    light = bpy.data.lights.new(name, "AREA")
    light.size = size
    light.energy = energy
    light.color = color
    obj = bpy.data.objects.new(name, light)
    obj["studio_rig"] = 1
    obj.location = loc
    obj.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
    bpy.context.collection.objects.link(obj)
    return obj


def setup_studio(resolution: int, samples: int, lens: float, wall_rgb, target, radius: float):
    scene = bpy.context.scene
    backend = configure_gpu()
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.render.resolution_x = resolution
    scene.render.resolution_y = resolution
    scene.render.image_settings.file_format = "PNG"
    scene.render.use_persistent_data = True
    try:
        scene.view_settings.view_transform = "Khronos PBR Neutral"
    except Exception:
        scene.view_settings.view_transform = "AgX"

    world = bpy.data.worlds.new("studio_world")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes["Background"]
    bg.inputs[0].default_value = (wall_rgb[0], wall_rgb[1], wall_rgb[2], 1.0)
    bg.inputs[1].default_value = 0.4

    floor_mesh = bpy.data.meshes.new("studio_floor")
    s = max(20.0, radius * 40.0)
    floor_mesh.from_pydata([(-s, -s, 0), (s, -s, 0), (s, s, 0), (-s, s, 0)], [], [(0, 1, 2, 3)])
    floor = bpy.data.objects.new("studio_floor", floor_mesh)
    floor["studio_rig"] = 1
    bpy.context.collection.objects.link(floor)

    mat = bpy.data.materials.new("studio_floor_mat")
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (*wall_rgb, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.65
    floor_mesh.materials.append(mat)

    scale = max(1.0, radius * 2.0)
    add_area_light("key", (-1.8 * scale, -2.0 * scale, 2.6 * scale), 1.6 * scale, 75.0 * scale * scale, (1.0, 0.96, 0.90), target)
    add_area_light("fill", (2.4 * scale, -1.4 * scale, 1.4 * scale), 2.2 * scale, 22.0 * scale * scale, (0.90, 0.95, 1.0), target)
    add_area_light("rim", (1.2 * scale, 2.2 * scale, 2.2 * scale), 1.2 * scale, 55.0 * scale * scale, (1.0, 1.0, 1.0), target)

    cam_data = bpy.data.cameras.new("studio_cam")
    cam_data.lens = lens
    cam = bpy.data.objects.new("studio_cam", cam_data)
    cam["studio_rig"] = 1
    bpy.context.collection.objects.link(cam)
    scene.camera = cam
    return cam, backend


def aim_camera(cam, target: Vector, distance: float, azimuth_deg: float, elevation_deg: float) -> None:
    az = math.radians(azimuth_deg)
    el = math.radians(elevation_deg)
    x = target.x + distance * math.cos(el) * math.sin(az)
    y = target.y - distance * math.cos(el) * math.cos(az)
    z = target.z + distance * math.sin(el)
    cam.location = Vector((x, y, z))
    cam.rotation_euler = (target - cam.location).to_track_quat("-Z", "Y").to_euler()


def main() -> None:
    args = parse_args()
    os.makedirs(args.output_dir, exist_ok=True)
    wall_rgb = tuple(float(c) for c in args.wall_rgb.split(","))

    if args.input.lower().endswith(".blend"):
        bpy.ops.wm.open_mainfile(filepath=args.input)
    else:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=args.input)

    objs = subject_meshes()
    if not objs:
        raise RuntimeError(f"No subject meshes found in {args.input}")

    bpy.context.view_layer.update()
    lo, hi = world_bounds(objs)
    dims = [hi[i] - lo[i] for i in range(3)]
    target = Vector(((lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0))
    radius = max(dims) / 2.0
    distance = max(radius * 4.8, 0.5)

    cam, backend = setup_studio(args.resolution, args.samples, args.lens, wall_rgb, target, radius)
    views = [v.strip() for v in args.views.split(",") if v.strip()]
    rendered = {}
    t0 = time.time()

    for name in views:
        if name not in VIEW_ANGLES:
            raise ValueError(f"Unknown view '{name}'. Choose from: {', '.join(VIEW_ANGLES)}")
        az, el = VIEW_ANGLES[name]
        aim_camera(cam, target, distance, az, el)
        out_path = os.path.join(args.output_dir, f"{name}.png")
        bpy.context.scene.render.filepath = out_path
        bpy.ops.render.render(write_still=True)
        rendered[name] = out_path

    elapsed = round(time.time() - t0, 2)
    total_tris = sum(len(o.data.loop_triangles) or len(o.data.polygons) for o in objs)
    metrics = {
        "input": args.input,
        "backend": backend,
        "resolution": args.resolution,
        "samples": args.samples,
        "render_seconds": elapsed,
        "mesh_count": len(objs),
        "triangles": total_tris,
        "bounds_min": [round(v, 4) for v in lo],
        "bounds_max": [round(v, 4) for v in hi],
        "dimensions_m": [round(v, 4) for v in dims],
        "aspect_ratios": {
            "width_to_height": round(dims[0] / dims[2], 3) if dims[2] > 0 else None,
            "depth_to_height": round(dims[1] / dims[2], 3) if dims[2] > 0 else None,
        },
        "views": rendered,
    }
    metrics_path = os.path.join(args.output_dir, "metrics.json")
    with open(metrics_path, "w", encoding="utf-8") as fh:
        json.dump(metrics, fh, indent=2)
    print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
