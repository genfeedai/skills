---
name: blender-3d
description: Build, clean up, light, and verify 3D assets and product renders headlessly in Blender. Routes measurable hard-surface objects to bpy Python scripts and organic shapes to Genfeed 3D (TRELLIS or Rodin Gen-2) GLB cleanup, enforces orthographic references and numeric dimensions before geometry, renders with Cycles Metal and Khronos PBR Neutral lighting, and grades outputs with a numeric critic loop. Triggers on "blender", "blender render", "3d model", "clean up glb", "trellis cleanup", "bpy script", "3d product ad", "blender studio", "blender mcp".
license: MIT
metadata:
  author: genfeedai
  version: 1.0.0
  short-description: "Build hard-surface bpy models, clean up TRELLIS/Rodin GLBs, light with Cycles PBR Neutral, and verify renders with numeric critic checks in headless Blender."
  cover: "https://cdn.genfeed.ai/assets/cards/skills/video-tools.webp"
  tags: blender, 3d, bpy, trellis, rodin, glb, cycles, rendering, product-ads, local
  outputs: files, json, text
  triggers: "blender; blender render; 3d model; clean up glb; trellis cleanup; bpy script; 3d product ad; blender studio; blender mcp"
---

# Blender 3D

Drive Blender headlessly from Python (`bpy`) to produce studio-grade 3D props, product renders, motion graphics, and cleaned-up AI meshes without the "toy robot" look.

Use this skill whenever an asset needs real 3D geometry, repeatable camera moves, or post-processing on a generated GLB. For a quick stick-figure layout video passed to a video model, use `threejs-previs` instead.

## 1. Pick the route by object type

| Object type | Route | Why |
| --- | --- | --- |
| Measurable hard-surface (products, packaging, furniture, vehicles, buildings, logos, sets) | **Pure `bpy` Python** | Exact real-world dimensions, clean bevels, low triangle counts, editable by number |
| Organic / sculpted (characters, animals, soft toys, complex foliage) | **Genfeed 3D (`TRELLIS` or `Rodin Gen-2`) → Blender cleanup** | Generators capture organic form; Blender fixes scale, grounding, normals, PBR roughness, rigging, and lighting |

Never write pure `bpy` code for organic characters or creatures—they come out as toy robots.

## 2. Mode: headless by default, MCP for live look-dev

- **Headless (default):** Run `/Applications/Blender.app/Contents/MacOS/Blender --background --python <script.py> -- [args]` (or `blender` on Linux/PATH). Repeatable, versionable, and far lower token burn than live MCP.
- **Live MCP (optional):** Use Blender Lab's official MCP add-on (`blender.org/lab/mcp-server`, Blender 5.1+, port `9876`) only when interactively tweaking camera framing, lights, or shaders in an open viewport. Run only one MCP add-on on port `9876` (official or community, never both). Always work on a copy of any `.blend` file—MCP executes model-generated Python without guards.

## 3. Orthographic references and `parts.json` first

Perspective references force the model to guess proportions, which produces floating parts and skewed silhouettes.

1. **Generate or collect orthographic references:** front, side, and back views, **one view per file**, flat neutral background, no perspective distortion. For characters, require a neutral A-pose with empty hands so props do not fuse into the mesh.
2. **Write `parts.json` before any vertex:** list every part with its parent, dimensions in metres (`[width, depth, height]`), contact anchor (`gap_mm: 0`), and material class (matte, satin, brushed metal, glass, painted wood).
3. **Build one part at a time:** keep each part in its own modular function or script so fixes do not re-generate the whole scene.

## 4. Clean up TRELLIS / Rodin GLBs

Raw image-to-3D GLBs arrive off-scale, floating or sunk below `Z=0`, with duplicate vertices, flipped normals, or plastic-looking roughness values. Run the bundled cleanup script before lighting or rigging:

```bash
blender --background --python scripts/cleanup_glb.py -- \
  --input raw.glb \
  --output clean.glb \
  --target-size 1.0 \
  --merge-distance 0.0005 \
  --min-roughness 0.18 \
  --max-roughness 0.92
```

What `cleanup_glb.py` does:

- Strips stray cameras/lights, merges vertices by distance, and recalculates outward normals.
- Applies transforms, scales the longest axis to `--target-size`, centers X/Y at `0`, and grounds the lowest vertex at `Z=0`.
- Optionally decimates high-poly meshes (`--decimate-ratio 0.5`) and clamps extreme Principled BSDF roughness so materials read realistically under studio lighting.
- Prints a JSON geometry and material report to stdout.

For characters that will be rigged: split fused shells (head, torso, limbs, outer garments), place joints from an orthographic grid render into `joints.json`, use Mixamo bone names, and rule-weight garments so coats do not stretch when arms lift.

## 5. Studio lighting and procedural materials

Plastic CG renders fail because of flat lighting, sharp 90-degree edges, and uniform roughness.

- **Renderer:** Cycles on GPU (`METAL` on Apple Silicon, `OPTIX`/`CUDA` on NVIDIA, CPU fallback) with denoising enabled.
- **Color management:** `Khronos PBR Neutral` view transform (preserves brand colors without filmic desaturation).
- **Lighting:** 3-point area rig—warm key light, softer cool fill, crisp rim light to separate silhouette from the seamless matte backdrop.
- **Surface realism on `bpy` builds:** bevel every hard edge (`0.5–3 mm`), add subtle procedural micro-roughness variation (`Noise Texture → Map Range → Roughness`), and avoid pure `#000000` or `#ffffff` albedos.

Render standardized inspection views with the bundled studio script:

```bash
blender --background --python scripts/studio_render.py -- \
  --input clean.glb \
  --output-dir ./renders \
  --views front,side,three_quarter \
  --resolution 1024 \
  --samples 64
```

This writes `front.png`, `side.png`, `three_quarter.png`, and `metrics.json` (exact world bounds, aspect ratios, triangle count, and render time).

## 6. Numeric critic loop (measure, do not eyeball)

Never self-grade by vibes. After rendering, run a fresh critic pass using `scripts/critic_metrics.py`:

```bash
python3 scripts/critic_metrics.py --render-dir ./renders --parts parts.json
```

Check these numbers and pass only concrete numeric fixes back to the builder:

- **Proportions:** compare rendered width/depth/height ratios in `metrics.json` against `parts.json` (flag >5% drift).
- **Gaps:** assembly gap between every part and its parent must be `0 mm` (no floating parts).
- **Silhouette density:** non-background pixel coverage inside the subject bounding box (flag sparse wireframe-like or empty frames).
- **Exposure:** highlight clipping ratio (flag blown-out whites >5% of subject pixels).

Every revision instruction must contain a number (e.g., `"raise seat height from 0.42 m to 0.46 m and close the 8 mm gap under the front legs"`).

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Parts float or miss joints | Perspective reference or unmeasured assembly | Switch to orthographic views and lock `parts.json` contact coordinates |
| Character looks like a toy robot | Organic form built in pure `bpy` code | Generate base mesh via Genfeed `TRELLIS` or `Rodin Gen-2`, then run `cleanup_glb.py` |
| Back of head has a second face | Side/back views placed in the wrong multi-angle slot | Verify view order before running image-to-3D |
| Wet/plastic look on cleaned GLB | Raw material roughness near `0.0` or `1.0` | Clamp roughness via `--min-roughness 0.18 --max-roughness 0.92` and use `Khronos PBR Neutral` |
| `Connection refused` on port `9876` | MCP bridge server stopped or two MCP add-ons fighting for `9876` | Start the bridge in Blender Preferences and disable the second add-on |
