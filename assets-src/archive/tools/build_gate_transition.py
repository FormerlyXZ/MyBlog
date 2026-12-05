"""Build the arch-to-gallery soffit in the formal city coordinates."""

import math
import shutil

import bpy

from build_hinterland import Batch, ROOT, blend, clamp, export_glb, material, smooth, srgb


NAME = "ARC_GATE_TRANSITION"
FILE = "arc_gate_transition.glb"


def build():
    group = bpy.data.collections.get(NAME)
    if group is None:
        group = bpy.data.collections.new(NAME)
        bpy.context.scene.collection.children.link(group)
    for obj in list(group.objects):
        mesh = obj.data
        bpy.data.objects.remove(obj, do_unlink=True)
        if mesh.users == 0:
            bpy.data.meshes.remove(mesh)

    surface = material("Gate vault stone", "ffffff", vertex=True)
    arch = Batch("Stone vault transition", group)
    vertices, faces, colors = [], [], []
    rows, columns = 27, 45
    stone = srgb("998473")
    timber = srgb("745749")
    for row in range(rows):
        y = 2.025 + (3.955 - 2.025) * row / (rows - 1)
        flatten = smooth(2.05, 3.93, y)
        half_width = 1.865 + 0.461 * smooth(3.88, 3.955, y)
        for col in range(columns):
            t = 2 * col / (columns - 1) - 1
            profile = 5.43 + 1.867 * math.sqrt(max(0, 1 - (t * 0.997) ** 2))
            z = (profile - 0.035) * (1 - flatten) + 5.183 * flatten
            joint = (0.90 if row in (5, 11, 17, 22) else 1.0) * (0.91 if col % 5 == 0 else 1.0)
            tone = joint * (0.97 + 0.043 * math.sin(col * 3.54 + row * 0.76))
            colors.append(tuple(value * tone for value in blend(stone, timber, clamp(flatten * 0.82))))
            vertices.append((t * half_width, y, z))
            if col > 0 and row > 0:
                k = len(vertices) - 1
                faces.append((k - columns - 1, k - 1, k, k - columns))
    arch.add(vertices, faces, surface, True)
    arch.finish(colors)

    output = ROOT / "glb" / "corridor" / FILE
    export_glb(group, output)
    deployed = ROOT.parents[1] / "public" / "models" / "archive" / "corridor" / FILE
    shutil.copyfile(output, deployed)
    bpy.ops.wm.save_as_mainfile(filepath=str(ROOT / "city_gallery.blend"), copy=True, compress=True)
    return group
