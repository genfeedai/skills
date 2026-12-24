"""Clean up a raw TRELLIS or Rodin GLB headlessly in Blender.

Usage:
  blender --background --python scripts/cleanup_glb.py -- \
    --input raw.glb --output clean.glb \
    [--target-size 1.0] [--merge-distance 0.0005] \
    [--decimate-ratio 1.0] [--min-roughness 0.18] [--max-roughness 0.92]
"""

import argparse
import json
import sys
import bpy
import bmesh
from mathutils import Vector


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="Clean up a generated GLB in Blender.")
    parser.add_argument("--input", required=True, help="Path to source .glb/.gltf file")
    parser.add_argument("--output", required=True, help="Path to write cleaned .glb file")
    parser.add_argument("--target-size", type=float, default=1.0, help="Target longest axis in metres")
    parser.add_argument("--merge-distance", type=float, default=0.0005, help="Vertex weld distance in metres")
    parser.add_argument("--decimate-ratio", type=float, default=1.0, help="Decimate ratio (0 < r <= 1.0)")
    parser.add_argument("--min-roughness", type=float, default=0.18, help="Minimum Principled BSDF roughness")
    parser.add_argument("--max-roughness", type=float, default=0.92, help="Maximum Principled BSDF roughness")
    return parser.parse_args(argv)


def mesh_objects():
    return [obj for obj in bpy.data.objects if obj.type == "MESH"]


def world_bounds(objs):
    dg = bpy.context.evaluated_depsgraph_get()
    pts = []
    for obj in objs:
        ev = obj.evaluated_get(dg)
        pts.extend(ev.matrix_world @ Vector(corner) for corner in ev.bound_box)
    lo = [min(p[i] for p in pts) for i in range(3)]
    hi = [max(p[i] for p in pts) for i in range(3)]
    return lo, hi


def clean_mesh(obj, merge_distance: float, decimate_ratio: float) -> None:
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    if merge_distance > 0:
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=merge_distance)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()

    if 0 < decimate_ratio < 1.0:
        mod = obj.modifiers.new(name="CleanupDecimate", type="DECIMATE")
        mod.ratio = decimate_ratio
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.modifier_apply(modifier=mod.name)


def clamp_materials(min_roughness: float, max_roughness: float) -> list[dict]:
    report = []
    for mat in bpy.data.materials:
        if not mat.use_nodes or not mat.node_tree:
            continue
        for node in mat.node_tree.nodes:
            if node.type != "BSDF_PRINCIPLED":
                continue
            rough = node.inputs.get("Roughness")
            metal = node.inputs.get("Metallic")
            if rough and not rough.is_linked:
                rough.default_value = max(min_roughness, min(max_roughness, float(rough.default_value)))
            report.append(
                {
                    "material": mat.name,
                    "roughness": round(float(rough.default_value), 3) if rough else None,
                    "roughness_linked": bool(rough.is_linked) if rough else False,
                    "metallic": round(float(metal.default_value), 3) if metal else None,
                }
            )
    return report


def main() -> None:
    args = parse_args()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=args.input)

    for obj in list(bpy.data.objects):
        if obj.type in {"CAMERA", "LIGHT"}:
            bpy.data.objects.remove(obj, do_unlink=True)

    objs = mesh_objects()
    if not objs:
        raise RuntimeError(f"No mesh objects found in {args.input}")

    for obj in objs:
        clean_mesh(obj, args.merge_distance, args.decimate_ratio)

    bpy.context.view_layer.update()
    lo, hi = world_bounds(objs)
    extents = [hi[i] - lo[i] for i in range(3)]
    max_extent = max(extents)
    if max_extent <= 0:
        raise RuntimeError("Degenerate mesh with zero bounding extent")

    scale = args.target_size / max_extent
    root = bpy.data.objects.new("cleanup_root", None)
    bpy.context.collection.objects.link(root)
    for obj in list(bpy.data.objects):
        if obj is not root and obj.parent is None:
            obj.parent = root

    root.scale = (scale, scale, scale)
    root.location = (
        -((lo[0] + hi[0]) / 2.0) * scale,
        -((lo[1] + hi[1]) / 2.0) * scale,
        -lo[2] * scale,
    )
    bpy.context.view_layer.update()

    materials = clamp_materials(args.min_roughness, args.max_roughness)
    new_lo, new_hi = world_bounds(objs)
    total_tris = sum(len(o.data.loop_triangles) or len(o.data.polygons) for o in objs)

    bpy.ops.export_scene.gltf(
        filepath=args.output,
        export_format="GLB",
        export_apply=True,
        export_materials="EXPORT",
    )

    summary = {
        "input": args.input,
        "output": args.output,
        "mesh_count": len(objs),
        "triangles": total_tris,
        "bounds_min": [round(v, 4) for v in new_lo],
        "bounds_max": [round(v, 4) for v in new_hi],
        "dimensions_m": [round(new_hi[i] - new_lo[i], 4) for i in range(3)],
        "materials": materials,
    }
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
