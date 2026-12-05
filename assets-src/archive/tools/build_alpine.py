"""Author the nearer alpine ranges and their forest transition in Blender."""

import math
import random
import struct
import tempfile
import zlib
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

from build_hinterland import Batch, ROOT, clamp, crown, export_glb, field, material, publish, srgb


FOREST = "ARC_ALPINE_FOREST"
KEY = "arc_alpine_forest"
TREES = ROOT / "glb" / "scene" / f"{KEY}_lod0.glb"
FAR = TREES.with_name("arc_far_lod0.glb")
EDITABLE = ROOT / "city_alpine.blend"
RANGES = (
    ("main", (-1000, 1250, 445, 1400), (510, 210), (1280, 640), 168, 84, 7, (
        (-776, 873, 217, 260, 280), (-605, 884, 296, 243, 296), (-409, 924, 331, 226, 316),
        (-236, 867, 276, 209, 296), (-78, 925, 356, 243, 345), (94, 953, 317, 255, 355),
        (242, 873, 281, 196, 310), (391, 943, 353, 240, 349), (559, 965, 314, 249, 343),
        (728, 929, 244, 225, 299), (905, 957, 277, 262, 324), (1057, 899, 196, 224, 284))),
    ("mid", (-1570, 1770, 1040, 2220), (298, 123), (880, 448), 250, 119, 22, (
        (-1288, 1560, 309, 390, 398), (-993, 1550, 362, 327, 428), (-723, 1630, 462, 330, 464),
        (-474, 1471, 350, 354, 412), (-218, 1617, 421, 325, 461), (14, 1574, 394, 362, 443),
        (253, 1572, 352, 353, 413), (502, 1630, 448, 366, 454), (814, 1553, 418, 375, 442),
        (1085, 1495, 317, 364, 400), (1386, 1562, 358, 398, 466))),
    ("far", (-2190, 2470, 1845, 3500), (243, 101), (752, 384), 317, 142, 37, (
        (-1720, 2770, 454, 557, 560), (-1265, 2640, 470, 508, 610), (-928, 2710, 527, 404, 550),
        (-631, 2740, 490, 430, 580), (-278, 2830, 610, 424, 627), (52, 2720, 555, 484, 622),
        (426, 2740, 462, 434, 574), (739, 2860, 596, 531, 632), (1086, 2730, 495, 479, 597),
        (1468, 2750, 453, 526, 550), (1873, 2660, 418, 510, 563))),
)


def smooth(a, b, t):
    k = np.clip((t - a) / (b - a), 0, 1)
    return k * k * (3 - 2 * k)


def noise(x, y, seed):
    x, y = np.broadcast_arrays(x, y)
    ix, iy = np.floor(x).astype(np.int32), np.floor(y).astype(np.int32)
    ux, uy = x - ix, y - iy
    ux, uy = ux * ux * (3 - 2 * ux), uy * uy * (3 - 2 * uy)

    def hash_grid(a, b):
        h = (a.astype(np.uint32) * np.uint32(374761393)) ^ (b.astype(np.uint32) * np.uint32(668265263))
        h ^= np.uint32(seed * 1026671)
        h = (h ^ (h >> 13)) * np.uint32(1274126177)
        return ((h ^ (h >> 16)) & 65535).astype(np.float32) / 32767.5 - 1.0

    a, b = hash_grid(ix, iy), hash_grid(ix + 1, iy)
    c, d = hash_grid(ix, iy + 1), hash_grid(ix + 1, iy + 1)
    return ((a + (b - a) * ux) * (1 - uy) + (c + (d - c) * ux) * uy).astype(np.float32)


def strata(x, y, h, seed):
    deformation = 15 * noise(x * 0.009, y * 0.012, seed + 17)
    layer = h + 0.32 * x - 0.25 * y + deformation
    across = x * 0.0057 + y * 0.0048
    return 0.63 * noise(layer * 0.10, across, seed + 18) + 0.37 * noise(layer * 0.27, across * 2.2, seed + 16)


def height(x, y, bounds, seed, peaks):
    wx = x + 34 * noise(x * 0.0050, y * 0.0046, seed) + 11 * noise(x * 0.015, y * 0.017, seed + 1)
    wy = y + 35 * noise(x * 0.0044, y * 0.0048, seed + 2)
    z = np.zeros_like(wx)
    for i, (cx, cy, summit, rx, ry) in enumerate(peaks):
        dx, dy = (wx - cx) / rx, (wy - cy) / ry
        dx = dx + (0.28 if i % 2 == 0 else -0.20) * dy
        distance = 0.62 * np.hypot(dx, dy) + 0.38 * np.maximum(np.abs(dx), np.abs(dy))
        shape = np.maximum(0, 1 - distance)
        tip = summit * shape ** (0.94 + i % 4 * 0.24)
        # Rock ribs descend from the summits on oblique, differently spaced spurs.
        for side in (-1, 1):
            fall = np.clip((cy - wy) / (ry * 1.13), 0, 1)
            tangent = wx - cx - side * (40 + (i % 5) * 13) * fall
            rib = summit * (1 - fall) ** 1.59 * np.maximum(0, 1 - np.abs(tangent) / (53 + 67 * fall))
            start = smooth(0.04, 0.23, fall)
            tip = np.maximum(tip, rib * start * 0.75)
        z = np.maximum(z, tip)
    # Connect unequal summits with offset saddles. Cross-sections vary from broad
    # ridges to sharp arêtes, so the peaks share mass instead of standing in a row.
    for i, (a, b) in enumerate(zip(peaks, peaks[1:])):
        dx, dy = b[0] - a[0], b[1] - a[1]
        offset = (wx - a[0]) * dx + (wy - a[1]) * dy
        pos = np.clip(offset / (dx * dx + dy * dy), 0, 1)
        d = np.hypot(wx - a[0] - pos * dx, wy - a[1] - pos * dy)
        saddle = 0.52 + 0.23 * np.abs(2 * pos - 1) + 0.08 * noise(wx * 0.008, wy * 0.008, seed + 4)
        ridgeline = (a[2] + pos * (b[2] - a[2])) * saddle
        cross = np.maximum(0, 1 - d / ((a[4] + b[4]) * (0.39 + 0.075 * (i % 3))))
        z = np.maximum(z, ridgeline * cross ** (0.94 + (i % 3) * 0.20))
    ribs = 1 - np.abs(noise(x * 0.011 + y * 0.0021, y * 0.0093, seed + 7))
    detail = noise(x * 0.029, y * 0.025, seed + 8)
    coarse = noise(x * 0.0067, y * 0.0063, seed + 11)
    z *= 0.97 + 0.12 * coarse
    gullies = 1 - np.abs(noise(x * 0.021 - y * 0.0044, y * 0.0088, seed + 13))
    z += smooth(12, 127, z) * ((ribs ** 1.9 - 0.42) * 31 + detail * 13 - 12 * gullies ** 3)
    cliff_bands = smooth(0.06, 0.58, noise(x * 0.006, y * 0.008, seed + 19))
    z += smooth(48, 153, z) * cliff_bands * (2.9 * strata(x, y, z, seed))
    x0, x1, y0, y1 = bounds
    return (np.maximum(0, z) * smooth(0, 135, x - x0) * smooth(0, 135, x1 - x)
            * smooth(0, 103, y - y0) * smooth(0, 134, y1 - y))


def grid(bounds, count):
    x0, x1, y0, y1 = bounds
    return np.meshgrid(np.linspace(x0, x1, count[0], dtype=np.float32),
                       np.linspace(y0, y1, count[1], dtype=np.float32))


def png_image(name, pixels, color_space):
    """Store portable packed images with the intended color space."""
    old = bpy.data.images.get(name)
    if old is not None:
        bpy.data.images.remove(old)
    h, w, channels = pixels.shape
    color_type = 2 if channels == 3 else 6

    def chunk(kind, data):
        return struct.pack("!I", len(data)) + kind + data + struct.pack("!I", zlib.crc32(kind + data))

    raw = b"".join(b"\0" + row.tobytes() for row in pixels[::-1])
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack("!2I5B", w, h, 8, color_type, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 5)) + chunk(b"IEND", b"")
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / (name + ".png")
        path.write_bytes(png)
        image = bpy.data.images.load(str(path))
        image.colorspace_settings.name = color_space
        image.pack()
        image.name = name
    return image


def mix(a, b, w):
    w = w[..., None]
    return np.asarray(a) * (1 - w) + np.asarray(b) * w


def albedo_maps(tag, bounds, count, snowline, treeline, seed, peaks):
    x, y = grid(bounds, count)
    z = height(x, y, bounds, seed, peaks)
    stepx, stepy = x[0, 1] - x[0, 0], y[1, 0] - y[0, 0]
    hy, hx = np.gradient(z, float(stepy), float(stepx))
    normal_z = 1 / np.sqrt(1 + hx * hx + hy * hy)
    large = noise(x * 0.017, y * 0.017, seed + 25)
    medium = noise(x * 0.039 + y * 0.018, y * 0.044, seed + 26)
    small = noise(x * 0.113, y * 0.111, seed + 27)
    exposed = smooth(0.55, 0.90, np.abs(0.86 * hx + 0.65 * hy) / np.sqrt(1 + hx * hx + hy * hy))
    seam = strata(x, y, z, seed)
    chutes = 1 - np.abs(noise(x * 0.032 + y * 0.008, y * 0.013, seed + 28))
    local_snowline = snowline + 38 * large + 18 * medium + 48 * exposed - 20 * chutes
    snow = smooth(local_snowline - 15, local_snowline + 21, z) * smooth(0.43, 0.79, normal_z)
    cover = 0.73 + 0.29 * medium + 0.19 * chutes - 0.34 * exposed + 0.12 * small
    snow *= smooth(0.24, 0.91, cover + 0.20 * smooth(snowline + 31, snowline + 124, z))
    rock = mix((0.059, 0.071, 0.088), (0.157, 0.153, 0.148),
               np.clip(0.52 + large * 0.37 + medium * 0.27 + seam * 0.28, 0, 1))
    snow_ice = smooth(0.23, 0.66, smooth(0.55, 0.92, chutes) * (1 - exposed))
    powder = mix((0.47, 0.58, 0.69), (0.79, 0.84, 0.88),
                 np.clip(0.64 + medium * 0.21 + small * 0.08 - 0.2 * snow_ice, 0, 1))
    colors = mix(rock, powder, snow)
    forest = (1 - smooth(treeline - 19, treeline + 27, z + 15 * large)) * smooth(0.55, 0.90, normal_z)
    pine = mix(srgb("363f37"), srgb("59654a"), np.clip(0.49 + large * 0.32 + medium * 0.27, 0, 1))
    colors = mix(colors, pine, 0.91 * forest)
    blur = (np.roll(z, 5, 0) + np.roll(z, -5, 0) + np.roll(z, 5, 1) + np.roll(z, -5, 1)) * 0.25
    cavity = np.clip(0.98 + (z - blur) * 0.012 + 0.06 * large, 0.83, 1.12)
    colors *= cavity[..., None]
    micro = (0.47 * small + 0.94 * medium + 0.76 * seam) * (1 - snow * 0.65)
    dy, dx = np.gradient(micro, float(stepy), float(stepx))
    scale = 1 / np.sqrt(1 + dx * dx + dy * dy)
    normals = np.stack((-dx * scale, -dy * scale, scale), axis=2) * 0.5 + 0.5
    rough = np.clip(0.84 - 0.31 * snow * snow_ice + 0.09 * small, 0.45, 0.96)
    srgb_pixels = np.where(colors <= 0.0031308, 12.92 * colors, 1.055 * np.maximum(colors, 0) ** (1 / 2.4) - 0.055)
    byte = lambda pixels: np.rint(np.clip(pixels, 0, 1) * 255).astype(np.uint8)
    return (png_image(f"Alpine {tag} color", byte(srgb_pixels), 'sRGB'),
            png_image(f"Alpine {tag} surface", byte(normals), 'Non-Color'),
            png_image(f"Alpine {tag} roughness", byte(np.repeat(rough[..., None], 3, axis=2)), 'Non-Color'))


def mountain_material(tag, images):
    mat = material("Alpine " + tag, "83888d", roughness=0.83)
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    for node in list(nodes):
        if node.type not in ('BSDF_PRINCIPLED', 'OUTPUT_MATERIAL'):
            nodes.remove(node)
    shader = next(n for n in nodes if n.type == 'BSDF_PRINCIPLED')
    shader.inputs["Specular IOR Level"].default_value = 0.23
    color, normal, rough = [nodes.new('ShaderNodeTexImage') for _ in range(3)]
    for node, image, location in zip((color, normal, rough), images, ((-540, 270), (-540, -30), (-540, -350))):
        node.image, node.location, node.extension = image, location, 'EXTEND'
    mapping = nodes.new('ShaderNodeNormalMap')
    mapping.location = (-250, -30)
    mapping.inputs['Strength'].default_value = 0.81
    split = nodes.new('ShaderNodeSeparateColor')
    split.location = (-250, -350)
    links.new(color.outputs['Color'], shader.inputs['Base Color'])
    links.new(normal.outputs['Color'], mapping.inputs['Color'])
    links.new(mapping.outputs['Normal'], shader.inputs['Normal'])
    links.new(rough.outputs['Color'], split.inputs['Color'])
    links.new(split.outputs['Green'], shader.inputs['Roughness'])
    return mat


def make_range(group, spec):
    tag, bounds, counts, texture_size, snowline, treeline, seed, peaks = spec
    x, y = grid(bounds, counts)
    z = height(x, y, bounds, seed, peaks)
    nx, ny = counts
    ids = np.arange(nx * ny).reshape((ny, nx))
    active = (z[:-1, :-1] + z[:-1, 1:] + z[1:, 1:] + z[1:, :-1]) / 4 > 1.45
    ids = ids[:-1, :-1][active]
    faces = np.stack((ids, ids + 1, ids + nx + 1, ids + nx), axis=1)
    vertices = np.stack((x.ravel(), y.ravel(), z.ravel() - 0.7), axis=1)
    name = "P2_mtn_" + tag
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices.tolist(), [], faces.tolist())
    mesh.update()
    mesh.polygons.foreach_set('use_smooth', np.ones(len(faces), dtype=np.bool_))
    images = albedo_maps(tag, bounds, texture_size, snowline, treeline, seed, peaks)
    mesh.materials.append(mountain_material(tag, images))
    uv = mesh.uv_layers.new(name="Mountain surface")
    x0, x1, y0, y1 = bounds
    texcoords = np.stack(((x.ravel() - x0) / (x1 - x0), (y.ravel() - y0) / (y1 - y0)), axis=1)
    index = np.empty(len(mesh.loops), dtype=np.int32)
    mesh.loops.foreach_get("vertex_index", index)
    uv.data.foreach_set("uv", texcoords[index].astype(np.float32).ravel())
    ob = bpy.data.objects.new(name, mesh)
    ob["alpine_range"] = True
    group.objects.link(ob)
    return ob


def conifer(variant):
    rng = random.Random(278 + variant)
    batch = Batch(f"Alpine fir {variant + 1}", None)
    leaves = [material(f"Alpine needles {i}", c) for i, c in enumerate(("3d4e42", "4b5c48", "596b53", "374737"))]
    batch.tube((0, 0, -0.13), (0.045, 0.008, 0.89), 0.046, 0.009, material("Alpine bark", "514939"), 4, True)
    for i in range(4):
        z = 0.33 + 0.175 * i
        size = 0.30 - i * 0.051
        crown(batch, (0.018 * i, rng.uniform(-0.063, 0.063), z),
              (size * rng.uniform(0.9, 1.18), size * rng.uniform(0.84, 1.08), 0.19 - 0.013 * i),
              rng, leaves[(i + variant) % len(leaves)], 6, 2)
    return batch.finish_colored(material("Alpine canopy", "ffffff", vertex=True), link=False)


def treeline(group, ground_objects):
    rng = random.Random(296473)
    templates = [conifer(i) for i in range(3)]
    trees = [
        BVHTree.FromPolygons([ob.matrix_world @ v.co for v in ob.data.vertices], [tuple(p.vertices) for p in ob.data.polygons])
        for ob in ground_objects if ob
    ]
    sectors = {}
    number = 0
    down = Vector((0, 0, -1))
    for i in range(200):
        for j in range(70):
            x = -905 + 9.05 * (i + rng.uniform(0.06, 0.95))
            y = 279 + 8.9 * (j + rng.uniform(0.06, 0.95))
            patch = clamp(0.71 + 0.87 * field(x, y, 0.031, 1.96) + 0.29 * field(x, y, 0.083, 2.64))
            overlap = clamp((y - 305) / 143 + max(0, abs(x) - 288) / 435)
            fade = (1 - clamp((abs(x) - 652) / 255)) * (1 - clamp((y - 716) / 170))
            if rng.random() > patch * overlap * fade:
                continue
            results = [tree.ray_cast(Vector((x, y, 620)), down) for tree in trees]
            surfaces = [(point, normal) for point, normal, _, _ in results if point is not None]
            if not surfaces:
                continue
            point, normal = max(surfaces, key=lambda hit: hit[0].z)
            if normal.z < 0.62 or point.z < -0.15 or point.z > 116 + 30 * field(x, y, 0.018, 3.11):
                continue
            sector = math.floor(x / 115), math.floor(y / 115)
            if sector not in sectors:
                parent = bpy.data.objects.new(f"Alpine forest sector {sector[0]}/{sector[1]}", None)
                group.objects.link(parent)
                parent.location = (sector[0] * 115, sector[1] * 115, 0)
                parent["foliage_sector"] = True
                sectors[sector] = parent
            parent = sectors[sector]
            tree = bpy.data.objects.new("Alpine tree", rng.choice(templates))
            group.objects.link(tree)
            tree.parent = parent
            tree.location = point - parent.location + Vector((0, 0, -0.18))
            tree.rotation_euler.z = rng.random() * math.tau
            size = rng.uniform(7.5, 15.8) * (1 - 0.31 * clamp((point.z - 55) / 70))
            tree.scale = (size * rng.uniform(0.83, 1.36), size * rng.uniform(0.83, 1.33), size)
            number += 1
    print("Alpine treeline instances:", number)


def build():
    from export_p2_scene import assign
    scene = bpy.context.scene
    scenery = bpy.data.collections["ARC_SCENERY"]
    for tag, *_ in RANGES:
        prior = bpy.data.objects.get("P2_mtn_" + tag)
        if prior:
            mesh = prior.data
            bpy.data.objects.remove(prior, do_unlink=True)
            if mesh.users == 0:
                bpy.data.meshes.remove(mesh)
    ranges = [make_range(scenery, spec) for spec in RANGES]
    previous = bpy.data.collections.get(FOREST)
    if previous:
        meshes = {ob.data for ob in previous.all_objects if ob.type == 'MESH'}
        for ob in list(previous.all_objects):
            bpy.data.objects.remove(ob, do_unlink=True)
        bpy.data.collections.remove(previous)
        for mesh in meshes:
            if mesh.users == 0:
                bpy.data.meshes.remove(mesh)
    forest = bpy.data.collections.new(FOREST)
    scene.collection.children.link(forest)
    bpy.context.view_layer.update()
    ground = [bpy.data.objects.get(name) for name in ("P2_mtn_foot", "Mountain foothill transition")]
    treeline(forest, [*ground, ranges[0]])
    temporary = bpy.data.collections.new("Alpine export selection")
    scene.collection.children.link(temporary)
    try:
        for name, unit in assign().items():
            if unit == "arc_far":
                temporary.objects.link(bpy.data.objects[name])
        export_glb(temporary, FAR)
    finally:
        bpy.data.collections.remove(temporary)
    export_glb(forest, TREES)
    bpy.ops.wm.save_as_mainfile(filepath=str(EDITABLE), copy=True, compress=True)
    return forest


def publish_alpine():
    return publish(FAR, "arc_far"), publish(TREES, KEY)


if __name__ == "__main__":
    build()
