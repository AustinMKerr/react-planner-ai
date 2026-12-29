"""Realistic photo of a .glb exported by 3D New Era AI, rendered with Blender Cycles.

Positions are the plan's own: centimetres, x right, y DOWN the plan, z up from the
ground floor (not from the storey you are standing on).
"""
import argparse
import math
import os
import time

import bpy
from mathutils import Vector


def point(text):
    x, y, z = (float(v) for v in text.split(","))
    return Vector((x / 100, -y / 100, z / 100))


def finish(text):
    color, kind = text.split("=")
    if kind not in FINISHES:
        raise argparse.ArgumentTypeError(f"finish must be one of {', '.join(FINISHES)}")
    color = color.lstrip("#")
    return tuple(int(color[i:i + 2], 16) / 255 for i in (0, 2, 4)), kind


def linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


# kind: (tile width m, tile height m, joint m, colour variation, roughness, running offset)
FINISHES = {
    "wood": (1.2, 0.18, 0.002, 0.35, 0.35, 0.5),
    "tile": (0.6, 0.6, 0.003, 0.04, 0.15, 0.0),
    "concrete": (3.0, 3.0, 0.004, 0.06, 0.7, 0.0),
}


def apply_finish(mat, shader, color, kind):
    """Planks or tiles laid in world space, so no UVs are needed."""
    w, h, joint, vary, rough, offset = FINISHES[kind]
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    geo = nodes.new("ShaderNodeNewGeometry")
    brick = nodes.new("ShaderNodeTexBrick")
    brick.offset = offset
    for name, value in {"Scale": 1, "Brick Width": w, "Row Height": h, "Mortar Size": joint,
                        "Mortar Smooth": 0.1, "Bias": 0}.items():
        brick.inputs[name].default_value = value
    dark = [c * (1 - vary) for c in color]
    brick.inputs["Color1"].default_value = (*color, 1)
    brick.inputs["Color2"].default_value = (*dark, 1)
    brick.inputs["Mortar"].default_value = (*[c * 0.35 for c in color], 1)
    links.new(geo.outputs["Position"], brick.inputs["Vector"])
    out = brick.outputs["Color"]
    if kind != "tile":
        noise = nodes.new("ShaderNodeTexNoise")
        noise.inputs["Detail"].default_value = 8
        stretch = nodes.new("ShaderNodeMapping")
        stretch.inputs["Scale"].default_value = (1.5, 30, 1) if kind == "wood" else (2, 2, 2)
        links.new(geo.outputs["Position"], stretch.inputs["Vector"])
        links.new(stretch.outputs["Vector"], noise.inputs["Vector"])
        ramp = nodes.new("ShaderNodeMapRange")
        ramp.inputs["To Min"].default_value = 0.7
        ramp.inputs["To Max"].default_value = 1.25
        links.new(noise.outputs[0], ramp.inputs["Value"])
        grain = nodes.new("ShaderNodeVectorMath")
        grain.operation = "SCALE"
        links.new(out, grain.inputs[0])
        links.new(ramp.outputs[0], grain.inputs["Scale"])
        out = grain.outputs[0]
    links.new(out, shader.inputs["Base Color"])
    shader.inputs["Roughness"].default_value = rough


def fix_materials(finishes):
    """New Era writes sRGB colours where glTF wants linear ones, which washes them out."""
    used = set()
    for mat in bpy.data.materials:
        shader = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
        if shader is None or shader.inputs["Base Color"].is_linked:
            continue  # carries its own image
        raw = tuple(shader.inputs["Base Color"].default_value)[:3]
        color = tuple(linear(c) for c in raw)
        shader.inputs["Base Color"].default_value = (*color, 1)
        shader.inputs["Roughness"].default_value = 0.6
        if shader.inputs["Alpha"].default_value < 1:
            shader.inputs["Roughness"].default_value = 0.02
            continue
        for wanted, kind in finishes:
            if max(abs(a - b) for a, b in zip(raw, wanted)) < 0.006:
                apply_finish(mat, shader, color, kind)
                used.add((wanted, kind))
    for wanted, kind in finishes:
        if (wanted, kind) not in used:
            hexa = "".join(f"{round(c * 255):02x}" for c in wanted)
            print(f"warning: no surface has colour #{hexa}, so its {kind} finish was not used")


def part_coplanar_faces():
    """Slab edges and walls are exported in the same plane, which a ray tracer turns black.

    Each connected patch of an upright surface moves out along its normal by under 1.5 mm,
    by a different amount from its neighbours, so no two share a plane.
    """
    for obj in bpy.data.objects:
        if obj.type != "MESH":
            continue
        mesh = obj.data
        parent = list(range(len(mesh.vertices)))

        def root(i):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        normal = {}
        for face in mesh.polygons:
            first = root(face.vertices[0])
            for v in face.vertices:
                parent[root(v)] = first
                normal[v] = face.normal.copy()
        order = {}
        for v, n in normal.items():
            if abs(n.y if abs(obj.matrix_world[2][1]) > 0.5 else n.z) > 0.5:
                continue  # floors and ceilings
            step = order.setdefault(root(v), len(order)) % 7
            mesh.vertices[v].co += n * step * 0.0002
        mesh.update()


def light(args):
    scene = bpy.context.scene
    world = bpy.data.worlds.new("sky")
    scene.world = world
    nt = world.node_tree
    back = next((n for n in nt.nodes if n.type == "BACKGROUND"), None)
    if back is None:
        back = nt.nodes.new("ShaderNodeBackground")
        nt.links.new(back.outputs[0], nt.nodes.new("ShaderNodeOutputWorld").inputs[0])
    sky = nt.nodes.new("ShaderNodeTexSky")
    sky.sun_elevation = math.radians(args.sun_height)
    sky.sun_rotation = math.radians(args.sun_from)
    sky.sun_size = math.radians(1.5)
    nt.links.new(sky.outputs[0], back.inputs[0])
    back.inputs[1].default_value = 0.2


def ground():
    bpy.ops.mesh.primitive_plane_add(size=4000, location=(0, 0, -0.15))
    mat = bpy.data.materials.new("ground")
    shader = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    shader.inputs["Base Color"].default_value = (0.16, 0.17, 0.15, 1)
    shader.inputs["Roughness"].default_value = 0.95
    bpy.context.object.data.materials.append(mat)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("model", help=".glb exported from New Era")
    p.add_argument("out", help=".png to write")
    p.add_argument("--eye", type=point, required=True, help="camera x,y,z in cm; write --eye=-5,0,0 when x is negative")
    p.add_argument("--look", type=point, required=True, help="point the camera looks at, x,y,z in cm")
    p.add_argument("--fov", type=float, default=65, help="horizontal field of view, degrees")
    p.add_argument("--size", default="1280x800", help="pixels, WxH")
    p.add_argument("--samples", type=int, default=64, help="64 preview, 256+ final")
    p.add_argument("--sun-height", type=float, default=35, help="degrees above the horizon")
    p.add_argument("--sun-from", type=float, default=160, help="compass-like turn of the sun, degrees")
    p.add_argument("--exposure", type=float, default=0, help="stops brighter (+) or darker (-)")
    p.add_argument("--finish", type=finish, action="append", default=[], metavar="HEX=KIND",
                   help=f"give surfaces of this colour a pattern: {', '.join(FINISHES)}")
    args = p.parse_args()
    start = time.time()

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=args.model)
    fix_materials(args.finish)
    part_coplanar_faces()
    light(args)
    ground()

    scene = bpy.context.scene
    cam = bpy.data.objects.new("camera", bpy.data.cameras.new("camera"))
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam.location = args.eye
    cam.rotation_euler = (args.look - args.eye).to_track_quat("-Z", "Y").to_euler()
    cam.data.sensor_fit = "HORIZONTAL"
    cam.data.angle = math.radians(args.fov)
    cam.data.clip_end = 5000

    scene.render.engine = "CYCLES"
    scene.cycles.samples = args.samples
    scene.cycles.use_denoising = True
    scene.render.resolution_x, scene.render.resolution_y = (int(v) for v in args.size.split("x"))
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.exposure = args.exposure
    scene.render.filepath = os.path.abspath(args.out)
    bpy.ops.render.render(write_still=True)
    print(f"wrote {args.out} in {time.time() - start:.0f}s")


if __name__ == "__main__":
    main()
