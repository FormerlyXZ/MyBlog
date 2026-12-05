"""Build the city extension in blockout.blend and export a separate world-space GLB.

Run build() inside Blender on blockout.blend. The original file is never saved.
After reviewing the export, run publish() to install the unit and update the manifests.
Blender +Y is away from the river. Blender +Z is elevation.
"""

import json
import math
import random
import shutil
import struct
import time
from collections import defaultdict
from pathlib import Path

import bpy
from mathutils import Matrix, Vector, noise
from mathutils.bvhtree import BVHTree


NAME = "ARC_HINTERLAND"
ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "glb" / "scene" / "arc_hinterland_lod0.glb"
EDITABLE = ROOT / "city_hinterland.blend"
WALLS = (
    ((-59.8, 1.88, 12.9), (-84, 2.4, 12.6), (-104, 15, 13.8),
     (-112, 38, 15.1), (-110, 66, 15.7), (-102, 91, 13.7)),
    ((59.8, 1.88, 12.9), (82, 3.6, 13.0), (103, 20, 15.0),
     (113, 45, 16.4), (108, 78, 17.1), (99, 101, 15.7)),
)
PATHS = (
    ((-20, 26), (-38, 43), (-57, 57), (-79, 63), (-93, 78), (-106, 91)),
    ((26, 18), (44, 20), (62, 25), (78, 37), (93, 48), (113, 58), (135, 67)),
)
CREEK = ((-133, 9), (-143, 27), (-137, 52), (-150, 76), (-146, 96),
         (-166, 115), (-160, 145), (-178, 176), (-176, 205))
HALLS = ((-21, 27, 22, 9, 0.0, 3.8), (-34, 18, 14, 6.2, 0.11, 3.1),
         (-44, 32, 13, 7, -0.23, 3.3), (-17, 42, 18, 7.4, 0.18, 3.7),
         (21, 21, 17, 7.8, -0.13, 3.6), (31, 35, 11, 6.4, -0.21, 3.1),
         (13.5, 34, 14, 8.8, 0.0, 3.4), (52, 30, 10, 6, -0.31, 2.8))


def clamp(value, low=0.0, high=1.0):
    return max(low, min(high, value))


def smooth(low, high, value):
    t = clamp((value - low) / (high - low))
    return t * t * (3 - 2 * t)


def srgb(hex_color):
    channels = (int(hex_color[i:i + 2], 16) / 255 for i in (0, 2, 4))
    return tuple(c / 12.92 if c < 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels)


def blend(a, b, t):
    return tuple(x + (y - x) * t for x, y in zip(a, b))


def material(name, hex_color, vertex=False, roughness=0.89):
    mat = bpy.data.materials.get("HC " + name) or bpy.data.materials.new("HC " + name)
    color = (*srgb(hex_color), 1)
    mat.diffuse_color = color
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    shader = next(n for n in nodes if n.type == 'BSDF_PRINCIPLED')
    shader.inputs["Base Color"].default_value = color
    shader.inputs["Roughness"].default_value = roughness
    if vertex:
        node = next((n for n in nodes if n.type == 'VERTEX_COLOR'), None)
        node = node or nodes.new('ShaderNodeVertexColor')
        node.layer_name = "Color"
        mat.node_tree.links.new(node.outputs["Color"], shader.inputs["Base Color"])
    return mat


def profile_distance(x, y, points):
    nearest = math.inf
    for p, q in zip(points, points[1:]):
        vx, vy = q[0] - p[0], q[1] - p[1]
        t = clamp(((x - p[0]) * vx + (y - p[1]) * vy) / (vx * vx + vy * vy))
        nearest = min(nearest, math.hypot(x - p[0] - t * vx, y - p[1] - t * vy))
    return nearest


def field(x, y, scale, seed):
    return noise.noise_vector(Vector((x * scale, y * scale, seed)))[0]


class Terrain:
    def __init__(self):
        foot = bpy.data.objects.get("P2_mtn_foot")
        if not foot:
            raise RuntimeError("Open the formal city blockout.blend before running this script")
        mesh = foot.data
        self.foot = BVHTree.FromPolygons(
            [foot.matrix_world @ v.co for v in mesh.vertices],
            [tuple(p.vertices) for p in mesh.polygons],
        )

    def base(self, x, y):
        hit, _, _, _ = self.foot.ray_cast(Vector((x, y, 150)), Vector((0, 0, -1)))
        return max(0 if y <= 12 else -0.32, hit.z if hit else -1)

    def height(self, x, y):
        baseline = self.base(x, y)
        border = (1 - smooth(225, 507, abs(x))) * (1 - smooth(280, 620, y))
        land = smooth(8, 30, y)
        west = 25 * math.exp(-((x + 110 + 0.14 * y) / 53) ** 2 - ((y - 93) / 71) ** 2)
        east = 29 * math.exp(-((x - 111 - 0.12 * y) / 60) ** 2 - ((y - 109) / 83) ** 2)
        back = 24 * math.exp(-((x + 34) / 126) ** 2 - ((y - 183) / 83) ** 2)
        shoulder = 15 * math.exp(-((x - 87) / 155) ** 2 - ((y - 263) / 102) ** 2)
        outer = 12 * math.exp(-((x - 216) / 148) ** 2 - ((y - 225) / 147) ** 2)
        outer += 11 * math.exp(-((x + 173) / 161) ** 2 - ((y - 361) / 122) ** 2)
        slope = west + east + back + shoulder + outer
        ripple = (2.9 * field(x, y, 0.034, 2.6) + 0.56 * field(x, y, 0.16, 3.4))
        creek = 2.4 * math.exp(-(profile_distance(x, y, CREEK) / 5.8) ** 2)
        # Leave the gate and its first opening clear. Further uphill, the ground passes above the gallery.
        overlap = smooth(38, 80, abs(x)) + (1 - smooth(38, 80, abs(x))) * smooth(13, 41, y)
        court = (1 - smooth(39, 66, abs(x))) * (1 - smooth(35, 61, y))
        filled = baseline + (0.82 + slope + ripple - creek) * land * overlap
        filled = filled * (1 - court) + (0.22 + 0.033 * max(0, y - 12)) * court
        if y >= 32 and y <= 226:
            clearance = (1 - smooth(4, 19, abs(x))) * smooth(32, 51, y)
            filled += max(0, 6.5 - filled) * clearance
        return baseline + (filled - baseline) * border * smooth(7, 12, y) - 0.12

    def build(self, group):
        green = srgb("354634")
        bright = srgb("676b4a")
        stone = srgb("666553")
        dirt = srgb("867663")
        shore = srgb("57584a")
        mat = material("Forest floor", "ffffff", vertex=True)
        boundaries = (-510, -340, -220, -130, -54, -27, 0, 27, 54, 130, 220, 340, 510)
        for x0, x1 in zip(boundaries, boundaries[1:]):
            patch = Batch(f"Ground {x0:+}", group)
            nx = math.ceil((x1 - x0) / (4.1 if x1 <= -220 or x0 >= 220 else 2.3))
            ys = [7 + i * 2 for i in range(123)] + list(range(253, 391, 5)) + list(range(392, 629, 10))
            points, colors = [], []
            for y in ys:
                for i in range(nx + 1):
                    x = x0 + (x1 - x0) * i / nx
                    z = self.height(x, y)
                    d = min(profile_distance(x, y, line) for line in PATHS)
                    c = profile_distance(x, y, CREEK)
                    ground = blend(green, bright, clamp(0.55 + field(x, y, 0.17, 1.8) * 0.8))
                    stone_mask = smooth(0.31, 0.77, field(x, y, 0.048, 1.4) + 0.21 * field(x, y, 0.2, 5.3))
                    ground = blend(ground, stone, stone_mask * 0.88)
                    ground = blend(ground, shore, 1 - smooth(1, 6, c))
                    ground = blend(ground, dirt, (1 - smooth(0.5, 3.9, d)) * 0.8)
                    points.append((x, y, z))
                    colors.append(ground)
            faces = []
            for row in range(len(ys) - 1):
                for i in range(nx):
                    a = row * (nx + 1) + i
                    b = a + nx + 1
                    # The gatehouse roof and its courtyard screen this clearance from the air.
                    center = (points[a][0] + points[a + 1][0]) / 2
                    if abs(center) < 4.25 and 16 < ys[row] < 55:
                        continue
                    faces.append((a, a + 1, b + 1, b))
            patch.add(points, faces, mat, True)
            patch.finish(colors)

        # Bridge the low foothills to the much farther snow range with irregular ridge lines.
        ridge = Batch("Mountain foothill transition", group)
        points, colors, faces = [], [], []
        columns, rows = 137, 90
        for j in range(rows):
            y = 336 + j * 8
            for i in range(columns):
                x = -1224 + i * 18
                baseline = self.height(x, y)
                west = 63 * math.exp(-((x + 370) / 385) ** 2 - ((y - 611 + 0.15 * x) / 142) ** 2)
                east = 68 * math.exp(-((x - 393) / 361) ** 2 - ((y - 663 - 0.14 * x) / 154) ** 2)
                rear = 39 * math.exp(-((x - 31) / 580) ** 2 - ((y - 836) / 140) ** 2)
                incoming = smooth(366, 494, y) * (1 - smooth(875, 1040, y)) * (1 - smooth(880, 1210, abs(x)))
                weathering = 8 * field(x, y, 0.018, 1.41) + 2.8 * field(x, y, 0.05, 3.48)
                z = baseline - 0.26 + incoming * max(0, west + east + rear + weathering)
                shadow = clamp(0.56 + field(x, y, 0.017, 1.92) + 0.12 * field(x, y, 0.11, 4.19))
                color = blend(srgb("565e4b"), srgb("767b61"), shadow)
                colors.append(color)
                points.append((x, y, z))
                if i > 0 and j > 0:
                    k = len(points) - 1
                    faces.append((k - columns - 1, k - columns, k, k - 1))
        ridge.add(points, faces, mat, True)
        ridge.finish(colors)


class Batch:
    def __init__(self, name, collection):
        self.name = name
        self.collection = collection
        self.vertices = []
        self.faces = []
        self.materials = []
        self.face_materials = []
        self.smooth = []

    def add(self, vertices, faces, mat, smooth_faces=False):
        offset = len(self.vertices)
        self.vertices.extend(vertices)
        if mat not in self.materials:
            self.materials.append(mat)
        index = self.materials.index(mat)
        for face in faces:
            self.faces.append(tuple(offset + i for i in face))
            self.face_materials.append(index)
            self.smooth.append(smooth_faces)

    def box(self, x, y, z, sx, sy, sz, mat, angle=0):
        c, s = math.cos(angle), math.sin(angle)
        corners = [(-sx / 2, -sy / 2), (sx / 2, -sy / 2), (sx / 2, sy / 2), (-sx / 2, sy / 2)]
        vertices = [(x + u * c - v * s, y + u * s + v * c, z + h)
                    for h in (-sz / 2, sz / 2) for u, v in corners]
        self.add(vertices, ((0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
                            (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)), mat)

    def tube(self, start, end, bottom, top, mat, sides=6, smooth_faces=False):
        start, end = Vector(start), Vector(end)
        line = (end - start).normalized()
        u = line.cross(Vector((0, 1, 0)) if abs(line.y) < 0.9 else Vector((1, 0, 0))).normalized()
        v = line.cross(u)
        vertices = [center + radius * (u * math.cos(i * math.tau / sides) + v * math.sin(i * math.tau / sides))
                    for center, radius in ((start, bottom), (end, top)) for i in range(sides)]
        faces = [tuple(reversed(range(sides))), tuple(range(sides, 2 * sides))]
        faces.extend((i, (i + 1) % sides, (i + 1) % sides + sides, i + sides) for i in range(sides))
        self.add(vertices, faces, mat, smooth_faces)

    def finish(self, vertex_colors=None, link=True):
        mesh = bpy.data.meshes.new(self.name)
        mesh.from_pydata(self.vertices, [], self.faces)
        mesh.update()
        for mat in self.materials:
            mesh.materials.append(mat)
        mesh.polygons.foreach_set("material_index", self.face_materials)
        mesh.polygons.foreach_set("use_smooth", self.smooth)
        if vertex_colors:
            colors = mesh.color_attributes.new(name="Color", type='FLOAT_COLOR', domain='POINT')
            colors.data.foreach_set("color", [value for rgb in vertex_colors for value in (*rgb, 1.0)])
        if not link:
            return mesh
        obj = bpy.data.objects.new(self.name, mesh)
        self.collection.objects.link(obj)
        return obj

    def finish_colored(self, surface, link=True):
        colors = [(0.0, 0.0, 0.0)] * len(self.vertices)
        palette = [tuple(mat.diffuse_color[:3]) for mat in self.materials]
        for face, index in zip(self.faces, self.face_materials):
            for vertex in face:
                colors[vertex] = palette[index]
        self.materials = [surface]
        self.face_materials = [0] * len(self.faces)
        return self.finish(colors, link)


def stonework(terrain, group):
    rng = random.Random(631)
    mortar = material("Wall joints", "6c6151")
    masonry = [material("Wall stone " + str(i), color) for i, color in enumerate(
        ("6f6455", "746958", "7c6e5e", "76695b", "6d6254", "7f7362"))]
    edging = material("Dressed coping", "91816a")
    moss = [material("Wall moss", "626347"), material("Wall damp stone", "716c52")]
    surface = material("Stone and timber", "ffffff", vertex=True)
    for side, line in zip(("West", "East"), WALLS):
        for segment, (a, b) in enumerate(zip(line, line[1:])):
            batch = Batch(f"{side} wall section {segment + 1}", group)
            dx, dy = b[0] - a[0], b[1] - a[1]
            length = math.hypot(dx, dy)
            angle = math.atan2(dy, dx)
            ux, uy = dx / length, dy / length

            def block(u, v, z, su, sv, sz, mat):
                batch.box(a[0] + u * ux - v * uy, a[1] + u * uy + v * ux, z, su, sv, sz, mat, angle)

            top = (a[2] + b[2]) / 2 - (0.25 if segment == 0 else 0.0)
            foot = min(terrain.height(*a[:2]), terrain.height(*b[:2]), terrain.height((a[0] + b[0]) / 2, (a[1] + b[1]) / 2))
            bottom = min(top - 2.0, foot - 1.2)
            block(length / 2, 0, (top + bottom) / 2, length + 0.55, 4.0, top - bottom, mortar)
            block(length / 2, 0, top, length + 0.62, 4.48, 0.29, edging)
            block(length / 2, 0, top - 0.69, length + 0.64, 4.22, 0.18, masonry[2])
            for flank in (-1, 1):
                for post in range(1, round(length / 2)):
                    distance = post * length / round(length / 2)
                    block(distance, flank * 1.86, top + 0.52, 0.97, 0.72, 0.84, masonry[post % len(masonry)])
                    block(distance, flank * 1.86, top + 0.95, 1.12, 0.86, 0.10, edging)
                for row in range(max(1, round((top - bottom) / 0.65))):
                    z = top - 0.37 - row * 0.65
                    if z < bottom:
                        continue
                    left = 0
                    while left < length - 0.08:
                        right = min(length, left + rng.uniform(1.05, 2.36))
                        middle = (left + right) / 2
                        x, y = a[0] + middle * ux, a[1] + middle * uy
                        if z > terrain.height(x, y) - 0.8:
                            mats = moss if z < terrain.height(x, y) + 2 and rng.random() < 0.44 else masonry
                            block(middle, flank * 2.01, z, right - left - 0.045, rng.uniform(0.11, 0.22), rng.uniform(0.53, 0.61), rng.choice(mats))
                        left = right
            batch.finish_colored(surface)

        for point in ((line[2], line[3]) if side == "West" else (line[2],)):
            x, y, z = point
            ground = min(terrain.height(x, y), z - 3) - 0.8
            tower = Batch(f"{side} corner platform {x:g}", group)
            for i, (width, height, mat) in enumerate(((9.8, z - ground, masonry[2]), (10.4, 0.38, edging), (9.25, 0.64, masonry[1]))):
                middle = (ground + z) / 2 if i == 0 else z + (0.13 if i == 1 else 0.68)
                tower.box(x, y, middle, width, width, height, mat)
            for vx, vy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                for step in (-3.6, -1.8, 0, 1.8, 3.6):
                    tower.box(x + vx * 4.55 + vy * step, y + vy * 4.55 + vx * step,
                              z + 1.3, 0.86, 0.86, 1.0, edging)
            for course in range(math.ceil((z - ground) / 0.66)):
                for dx, dy, angle in ((0, -4.93, 0), (0, 4.93, 0), (-4.93, 0, math.pi / 2), (4.93, 0, math.pi / 2)):
                    for col in range(7):
                        along = -4.2 + col * 1.36 + (course % 2 - 0.5) * 0.27
                        tower.box(x + dx + math.cos(angle) * along, y + dy + math.sin(angle) * along,
                                  z - 0.29 - course * 0.66, 1.26, 0.20, 0.59, rng.choice(masonry), angle)
            tower.finish_colored(surface)


def architecture(terrain, group):
    rng = random.Random(37)
    tiles = [material("Roof tile " + str(i), c) for i, c in enumerate(("343b3b", "43494a", "505555", "393e43"))]
    plaster = material("Courtyard plaster", "c5bbaa")
    wood = material("Courtyard timber", "50433a")
    panel = material("Recessed timber", "302d29")
    stone = material("Courtyard plinth", "857967")
    surface = material("Stone and timber", "ffffff", vertex=True)
    for number, (cx, cy, w, d, angle, h) in enumerate(HALLS):
        batch = Batch(f"Courtyard hall {number + 1}", group)
        z = max(terrain.height(cx, cy) + 0.21, 0.42)
        c, s = math.cos(angle), math.sin(angle)

        def point(x, y, k):
            return (cx + x * c - y * s, cy + x * s + y * c, z + k)

        def box(x, y, k, sx, sy, sz, mat):
            batch.box(*point(x, y, k), sx, sy, sz, mat, angle)

        box(0, 0, -0.06, w + 0.8, d + 0.7, 0.44, stone)
        box(0, 0, h * 0.46, w, d, h * 0.95, plaster)
        box(0, 0, h - 0.27, w + 0.28, d + 0.28, 0.27, wood)
        box(0, 0, 0.45, w + 0.10, d + 0.10, 0.44, stone)
        for side in (-1, 1):
            for n in range(round(w / 2.7) + 1):
                x = (-0.49 + 0.98 * n / round(w / 2.7)) * w
                box(x, side * d / 2, h / 2, 0.16, 0.18, h - 0.27, wood)
                if n > 0:
                    box(x - 1.24, side * (d + 0.09) / 2, h * 0.55, 0.91, 0.05, h * 0.41, panel)
                    for lattice in (-0.24, 0, 0.24):
                        box(x - 1.24 + lattice, side * (d + 0.17) / 2, h * 0.55, 0.055, 0.05, h * 0.41, wood)
            for n in range(4):
                box(0, side * (d / 2 + 0.25 + 0.32 * n), 0.25 - 0.13 * n,
                    2.6 + n * 0.12, 0.48, 0.17, stone)

        half = d / 2 + 0.62
        span = w / 2 + 0.69
        sections = 7
        roof_height = d * 0.31
        for side in (-1, 1):
            def roof(x, tick):
                t = tick / sections
                curl = 0.21 * (abs(x) / span) ** 6 * t ** 3 + 0.11 * t ** 8
                return point(x, side * half * t, h + 0.25 + roof_height * (1 - t ** 0.78) + curl)

            def strip(x0, x1, lift, mat):
                v = [Vector(roof(x, n)) + Vector((0, 0, lift)) for n in range(sections + 1) for x in (x0, x1)]
                f = []
                for n in range(sections):
                    q = 2 * n
                    a = (q, q + 1, q + 3, q + 2)
                    f.append(a if side > 0 else a[::-1])
                batch.add(v, f, mat, True)

            strip(-span, span, 0, tiles[0])
            for n in range(round(2 * span / 0.29) + 1):
                x = -span + 2 * span * n / round(2 * span / 0.29)
                strip(x - 0.061, x + 0.061, 0.034, rng.choice(tiles[1:]))
            for n in range(0, sections):
                if n in (0, sections - 1):
                    batch.tube(roof(-span, n), roof(span, n), 0.092, 0.092, tiles[2])
            for edge in (-span, span):
                for n in range(sections):
                    batch.tube(roof(edge, n), roof(edge, n + 1), 0.11, 0.10, tiles[2], 5)
        box(0, 0, h + roof_height + 0.31, 2 * span + 0.32, 0.31, 0.25, tiles[2])
        for sign in (-1, 1):
            batch.tube(point(sign * (span - 0.7), 0, h + roof_height + 0.38),
                       point(sign * (span + 0.33), 0, h + roof_height + 0.65),
                       0.18, 0.07, tiles[2])
        batch.finish_colored(surface)

    yards = Batch("Flagstone courtyards and retaining walls", group)
    paving = [material("Flagstone " + str(i), c) for i, c in enumerate(("8e8371", "9e927f", "a29a85", "8b806c"))]
    for x0, x1, y0, y1 in ((-37, -8, 13, 37), (10, 36, 12, 31), (-22, -8, 36, 44)):
        for x in range(x0, x1):
            for y in range(y0, y1):
                if any(abs(x - hx) < w / 2 and abs(y - hy) < d / 2 for hx, hy, w, d, _, _ in HALLS):
                    continue
                yards.box(x + rng.uniform(-0.03, 0.03), y, terrain.height(x, y) + 0.095,
                          0.92, 0.94, 0.16, rng.choice(paving), rng.uniform(-0.045, 0.045))
        for x in range(x0, x1):
            z = terrain.height(x, y1)
            yards.box(x, y1, z + 0.54, 0.97, 0.57, 1.06, stone)
            yards.box(x, y1, z + 1.12, 0.98, 0.77, 0.16, paving[2])
    yards.finish_colored(surface)

    # A short external roof covers the first bay, with a reserved opening underneath.
    portal = Batch("Inner gate passage", group)
    for side in (-1, 1):
        portal.box(side * 3.18, 7.85, 2.62, 0.69, 7.92, 4.6, stone)
        portal.box(side * 3.29, 7.85, 5.38, 0.23, 8.18, 0.28, wood)
    portal.box(0, 7.85, 5.73, 7.4, 8.14, 0.28, wood)
    for side in (-1, 1):
        portal.add([(0, 3.74, 7.12), (0, 12.18, 7.12), (side * 4.1, 12.18, 5.82),
                    (side * 4.1, 3.74, 5.82)], [(0, 1, 2, 3) if side < 0 else (3, 2, 1, 0)], tiles[1])
        for i in range(27):
            y = 3.77 + i * 0.322
            portal.tube((0, y, 7.16), (side * 4.10, y, 5.87), 0.052, 0.042, tiles[i % len(tiles)], 5)
    portal.tube((0, 3.70, 7.14), (0, 12.26, 7.14), 0.15, 0.15, tiles[2])
    portal.finish_colored(surface)


def crown(batch, center, radii, rng, mat, sides=9, rings=4):
    cx, cy, cz = center
    rx, ry, rz = radii
    vertices = [(cx, cy, cz - rz)]
    for ring in range(1, rings):
        latitude = -math.pi / 2 + math.pi * ring / rings
        for side in range(sides):
            angle = math.tau * side / sides + ring * 0.19
            r = math.cos(latitude) * rng.uniform(0.81, 1.15)
            vertices.append((cx + rx * r * math.cos(angle), cy + ry * r * math.sin(angle),
                             cz + rz * math.sin(latitude) * rng.uniform(0.91, 1.09)))
    vertices.append((cx, cy, cz + rz))
    faces = []
    for side in range(sides):
        near = (side + 1) % sides
        faces.append((0, near + 1, side + 1))
        for ring in range(rings - 2):
            i = ring * sides + 1
            faces.append((i + side, i + near, i + sides + near, i + sides + side))
        i = 1 + (rings - 2) * sides
        faces.append((i + side, i + near, len(vertices) - 1))
    batch.add(vertices, faces, mat, True)


def tree_mesh(species, variant, detailed):
    rng = random.Random(180 + species * 100 + variant * 31)
    bark = material("Tree bark", "554538")
    palettes = (("354a34", "42563a", "506349", "496047"),
                ("2c4137", "344d3e", "405645", "495945"),
                ("43563f", "536747", "637451", "687752"))
    leaves = [material(f"Leaves {species + 1}.{i + 1}", color) for i, color in enumerate(palettes[species])]
    shape = ("Broadleaf", "Conifer", "Light broadleaf")[species]
    batch = Batch(f"{shape} {variant + 1} {'near' if detailed else 'distant'}", None)
    lean = (rng.uniform(-0.125, 0.12), rng.uniform(-0.09, 0.12))
    batch.tube((0, 0, -0.03), (*lean, 0.94 if species == 1 else 0.83), 0.031, 0.005, bark, 7 if detailed else 5, True)
    if species == 1:
        tiers = 8 if detailed else 4
        for i in range(tiers):
            t = i / (tiers - 1)
            z = 0.31 + 0.59 * t
            radius = (0.33 - 0.235 * t) * rng.uniform(0.86, 1.10)
            if detailed:
                for limb in range(5):
                    a = limb * math.tau / 5 + i * 0.83 + rng.uniform(-0.26, 0.26)
                    dx, dy = math.cos(a), math.sin(a)
                    batch.tube((lean[0] * z, lean[1] * z, z), (dx * radius, dy * radius, z - 0.041),
                               0.017 * (1 - 0.55 * t), 0.003, bark, 4, True)
                    crown(batch, (dx * radius * 0.72 + lean[0] * z, dy * radius * 0.72 + lean[1] * z, z + 0.02),
                          (radius * 0.59, radius * 0.59, 0.081 - 0.037 * t), rng, rng.choice(leaves), 6, 3)
            crown(batch, (lean[0] * z, lean[1] * z, z + 0.043),
                  (radius * (0.63 if detailed else 1.0), radius * (0.63 if detailed else 1.0), 0.112 - t * 0.048),
                  rng, leaves[(i + variant) % len(leaves)], 8 if detailed else 7, 3)
    else:
        count = 9 if detailed else 4
        for i in range(count):
            angle = i * 2.39996 + rng.uniform(-0.28, 0.28)
            z = 0.50 + 0.47 * (i / (count - 1)) + rng.uniform(-0.069, 0.052)
            radius = rng.uniform(0.14, 0.33) * (1 - 0.37 * i / count)
            cx, cy = math.cos(angle) * radius + lean[0] * z, math.sin(angle) * radius + lean[1] * z
            size = rng.uniform(0.12, 0.20)
            if detailed:
                batch.tube((lean[0] * z * 0.44, lean[1] * z * 0.44, z * 0.59), (cx, cy, z - 0.055),
                           0.013, 0.003, bark, 5, True)
                for tip in range(3):
                    a = angle + 2.094 * tip
                    crown(batch, (cx + math.cos(a) * size * 0.64, cy + math.sin(a) * size * 0.63, z + rng.uniform(-0.07, 0.08)),
                          (size * 0.75, size * 0.72, size * 0.54), rng, rng.choice(leaves), 7, 3)
            crown(batch, (cx, cy, z), (size, size * rng.uniform(0.83, 1.16), size * 0.82),
                  rng, leaves[(i + variant) % len(leaves)], 8 if detailed else 7, 4 if detailed else 3)
    return batch.finish_colored(material("Tree surface", "ffffff", vertex=True), link=False)


def remote_crown_mesh(variant):
    rng = random.Random(871 + variant)
    batch = Batch(f"Forest ridge canopy {variant + 1}", None)
    colors = [material(f"Ridge leaf {i}", value) for i, value in enumerate(("475543", "4d5f49", "59664d", "576345"))]
    batch.tube((0, 0, -0.25), (0, 0, 0.85), 0.036, 0.008, material("Tree bark", "554538"), 4, True)
    for i in range(3):
        angle = i * 2.39996
        crown(batch, (0.18 * math.cos(angle), 0.18 * math.sin(angle), 0.38 + i * 0.18),
              (0.39 - i * 0.075, 0.36 - i * 0.05, 0.31), rng, colors[(i + variant) % len(colors)], 7, 3)
    return batch.finish_colored(material("Tree surface", "ffffff", vertex=True), link=False)


def forest(terrain, group):
    rng = random.Random(180656)
    tiles = {}
    prototypes = {}

    def tile_parent(x, y):
        sector_size = 96
        key = (math.floor(x / sector_size), math.floor(y / sector_size))
        if key not in tiles:
            parent = bpy.data.objects.new(f"Forest sector {key[0]:+}/{key[1]:+}", None)
            group.objects.link(parent)
            parent.location = (key[0] * sector_size, key[1] * sector_size, 0)
            parent["foliage_sector"] = True
            tiles[key] = parent
        return tiles[key]

    def instance(mesh, x, y, height, width, kind="Tree"):
        parent = tile_parent(x, y)
        tree = bpy.data.objects.new(f"{kind} {mesh.name}", mesh)
        group.objects.link(tree)
        tree.parent = parent
        tree.location = (x - parent.location.x, y - parent.location.y, terrain.height(x, y) - 0.12)
        tree.rotation_euler.z = rng.uniform(-math.pi, math.pi)
        tree.scale = (height * width, height * width * rng.uniform(0.86, 1.16), height)

    def occupied(x, y):
        if 6 < y < 224 and abs(x) < 3.85:
            return True
        if abs(x) < 61 and y < 14:
            return True
        if any(profile_distance(x, y, line) < 3.6 for line in WALLS):
            return True
        if any(abs(x - hx) < w / 2 + 1.9 and abs(y - hy) < d / 2 + 1.7 for hx, hy, w, d, _, _ in HALLS):
            return True
        if y < 34 and (-38 < x < -9 or 10 < x < 35):
            return True
        return min(profile_distance(x, y, line) for line in PATHS) < 1.55 or profile_distance(x, y, CREEK) < 2.75

    tree_count = 0
    for row in range(62):
        for col in range(110):
            x = -295 + 5.4 * (col + rng.uniform(0.10, 0.94))
            y = 9 + 5.4 * (row + rng.uniform(0.10, 0.94))
            if occupied(x, y):
                continue
            edge = (1 - smooth(179, 287, abs(x))) * (1 - smooth(244, 330, y))
            canopy = field(x, y, 0.038, 7.8) + 0.33 * field(x, y, 0.084, 5.1)
            if rng.random() > edge * clamp(0.82 + 1.14 * canopy, 0.11, 0.99):
                continue
            distance = max(abs(x) * 0.83, y * 1.06)
            detailed = distance < 65 and y < 53
            conifer = clamp(0.23 + terrain.height(x, y) / 47 + canopy * 0.42, 0.18, 0.84)
            species = 1 if rng.random() < conifer else (0 if rng.random() < 0.69 else 2)
            variant = rng.randrange(2)
            key = (species, variant, detailed)
            if key not in prototypes:
                prototypes[key] = tree_mesh(*key)
            height = rng.uniform(4.7, 11.9) if detailed else rng.uniform(5.4, 13.2)
            height *= 0.86 + 0.24 * smooth(5, 30, y) + 0.12 * canopy
            if abs(x) < 32 and y < 58:
                height *= 0.73
            instance(prototypes[key], x, y, height, rng.uniform(0.88, 1.31))
            tree_count += 1
    print("Hinterland tree instances:", tree_count)

    ridge_crowns = [remote_crown_mesh(i) for i in range(3)]
    for col in range(103):
        for row in range(56):
            x = -482 + 9.4 * (col + rng.random())
            y = 27 + 9.7 * (row + rng.random())
            field_noise = field(x, y, 0.019, 1.52)
            beyond = max(smooth(145, 280, abs(x)), smooth(220, 320, y))
            edge = (1 - smooth(340, 482, abs(x))) * (1 - smooth(438, 559, y))
            along_river = smooth(26, 64 + abs(x) * 0.06, y)
            if rng.random() < beyond * edge * along_river * clamp(0.66 + 1.05 * field_noise):
                instance(rng.choice(ridge_crowns), x, y, rng.uniform(5.2, 14.0),
                         rng.uniform(0.78, 1.45), "Ridge canopy")

    library_specs = {
        "plants": {"Grass Bermuda 01": (820, 0.62), "Fern 02": (1350, 1.15),
                   "Tree Stump 01": (540, 1.18), "Single Root": (370, 1.48)},
        "nature": {"Rock Moss Set 01": (1800, 4.2), "Boulder 01": (630, 1.32)},
    }
    libraries = [Path(bpy.path.abspath(library.path)) for library in bpy.context.preferences.filepaths.asset_libraries]
    assets = {}
    for kind, specs in library_specs.items():
        filename = Path("Models") / f"polyhaven-all-{kind}.blend"
        path = next((library / filename for library in libraries if (library / filename).is_file()), None)
        if path is None:
            print(f"Optional asset collection unavailable: {filename}")
            continue
        with bpy.data.libraries.load(str(path), assets_only=True) as (source, target):
            target.objects = [name for name in specs if name in source.objects]
        for source in target.objects:
            face_target, width = specs[source.name]
            group.objects.link(source)
            modifier = source.modifiers.new("Web mesh reduction", 'DECIMATE')
            modifier.ratio = min(1.0, face_target / len(source.data.polygons))
            bpy.context.view_layer.update()
            evaluated = source.evaluated_get(bpy.context.evaluated_depsgraph_get())
            mesh = bpy.data.meshes.new_from_object(evaluated, preserve_all_data_layers=True,
                                                   depsgraph=bpy.context.evaluated_depsgraph_get())
            mesh.name = source.name
            transform = source.matrix_basis.to_3x3()
            coords = [transform @ v.co for v in mesh.vertices]
            low = [min(p[i] for p in coords) for i in range(3)]
            high = [max(p[i] for p in coords) for i in range(3)]
            scale = width / max(high[i] - low[i] for i in range(2))
            center = Vector(((low[0] + high[0]) / 2, (low[1] + high[1]) / 2, low[2]))
            offset = Matrix.Translation(-center)
            mesh.transform(Matrix.Scale(scale, 4) @ offset @ transform.to_4x4())
            assets[mesh.name] = mesh
            original = source.data
            bpy.data.objects.remove(source, do_unlink=True)
            if original.users == 0:
                bpy.data.meshes.remove(original)

    for label, count in (("Grass Bermuda 01", 540), ("Fern 02", 140), ("Tree Stump 01", 22),
                         ("Single Root", 31), ("Rock Moss Set 01", 29), ("Boulder 01", 81)):
        if label not in assets:
            continue
        for _ in range(count):
            x = rng.uniform(-154, 153)
            y = rng.uniform(10, 107)
            if occupied(x, y) or (abs(x) < 7 and y < 70):
                continue
            scale = rng.uniform(0.58, 1.42)
            instance(assets[label], x, y, scale, rng.uniform(0.84, 1.21), "Forest floor")


def water_and_paths(terrain, group):
    rng = random.Random(23)
    bed = material("Creek deep water", "5b6e65", roughness=0.29)
    shallows = material("Creek shallow water", "788074", roughness=0.41)
    trail = material("Dirt trail", "7e735d", vertex=True)
    rocks = material("Creek stones", "79766b")
    timber = material("Trail timber", "574635")
    batch = Batch("Forest creek", group)
    for a, b in zip(CREEK, CREEK[1:]):
        steps = math.ceil(math.dist(a, b) / 1.25)
        pts = []
        for i in range(steps + 1):
            k = i / steps
            x, y = blend(a, b, k)
            width = 1.25 + 0.37 * math.sin(y * 0.27) + 0.17 * math.sin(y * 0.81)
            z = terrain.height(x, y) + 0.20
            pts.extend(((x - width, y, z), (x - 0.39 * width, y, z + 0.09),
                        (x + 0.37 * width, y, z + 0.06), (x + width, y, z)))
        for row in range(steps):
            for lane in range(3):
                i = 4 * row + lane
                batch.add([pts[i], pts[i + 1], pts[i + 5], pts[i + 4]], [(0, 1, 2, 3)], bed if lane == 1 else shallows)
        for _ in range(7):
            x, y = blend(a, b, rng.random())
            x += rng.choice((-1, 1)) * rng.uniform(1.4, 3.65)
            width = rng.uniform(0.24, 0.89)
            crown(batch, (x, y, terrain.height(x, y) + width * 0.14),
                  (width, width * 0.72, width * 0.49), rng, rocks, 6, 3)
    batch.finish()

    for number, line in enumerate(PATHS):
        path = Batch(f"Woodland path {number + 1}", group)
        colors = []
        for start, end in zip(line, line[1:]):
            steps = math.ceil(math.dist(start, end) / 0.9)
            direction = Vector((end[0] - start[0], end[1] - start[1])).normalized()
            normal = Vector((-direction.y, direction.x))
            for index in range(steps + 1):
                x, y = blend(start, end, index / steps)
                width = 1.0 + 0.17 * math.sin(y * 0.41 + index) + rng.uniform(-0.20, 0.20)
                for s in (-1, 1):
                    px, py = x + s * normal.x * width, y + s * normal.y * width
                    path.vertices.append((px, py, terrain.height(px, py) + 0.065))
                    colors.append(blend(srgb("716654"), srgb("99866e"), rng.uniform(0.12, 0.91)))
                if index == 0:
                    continue
                n = len(path.vertices)
                path.faces.append((n - 4, n - 2, n - 1, n - 3))
                path.face_materials.append(0)
                path.smooth.append(True)
        path.materials.append(trail)
        path.finish(colors)

        details = Batch(f"Trail markers {number + 1}", group)
        for x, y in line[1:-1]:
            z = terrain.height(x + 1.45, y)
            details.box(x + 1.45, y, z + 0.28, 0.34, 0.33, 0.65, rocks)
            details.box(x + 1.45, y, z + 0.62, 0.24, 0.23, 0.16, timber, 0.37)
        details.finish()


def build(save=True, export=True):
    """Rebuild the extension in memory. Save and export to independent paths."""
    previous = bpy.data.collections.get(NAME)
    if previous is not None:
        old_meshes = {o.data for o in previous.all_objects if o.type == 'MESH'}
        for obj in list(previous.all_objects):
            bpy.data.objects.remove(obj, do_unlink=True)
        bpy.data.collections.remove(previous)
        for mesh in old_meshes:
            if mesh.users == 0:
                bpy.data.meshes.remove(mesh)
    group = bpy.data.collections.new(NAME)
    bpy.context.scene.collection.children.link(group)
    terrain = Terrain()
    terrain.build(group)
    stonework(terrain, group)
    architecture(terrain, group)
    water_and_paths(terrain, group)
    forest(terrain, group)
    bpy.context.view_layer.update()
    if save:
        bpy.ops.wm.save_as_mainfile(filepath=str(EDITABLE), copy=True, compress=True)
    if export:
        export_glb(group)
    return group


def export_glb(group, output=OUTPUT, lights=False):
    output.parent.mkdir(parents=True, exist_ok=True)
    selected = list(bpy.context.selected_objects)
    active = bpy.context.view_layer.objects.active
    bpy.ops.object.select_all(action='DESELECT')
    try:
        for obj in group.all_objects:
            obj.select_set(True)
        bpy.ops.export_scene.gltf(
            filepath=str(output), use_selection=True, export_format='GLB',
            export_gpu_instances=True, export_vertex_color='ACTIVE', export_image_format='WEBP',
            export_image_quality=80, export_draco_mesh_compression_enable=True, export_draco_texcoord_quantization=16,
            export_extras=True, export_lights=lights, export_yup=True,
        )
    finally:
        bpy.ops.object.select_all(action='DESELECT')
        for obj in selected:
            obj.select_set(True)
        bpy.context.view_layer.objects.active = active


def manifest_entry(output=OUTPUT, key="arc_hinterland"):
    with output.open("rb") as exported:
        magic, version, _, size, tag = struct.unpack("<4sIII4s", exported.read(20))
        if (magic, version, tag) != (b"glTF", 2, b"JSON"):
            raise ValueError(f"Invalid glTF asset: {output}")
        data = json.loads(exported.read(size))
    triangles, objects = 0, 0
    accessors = data["accessors"]
    for node in data["nodes"]:
        if "mesh" not in node:
            continue
        attributes = node.get("extensions", {}).get("EXT_mesh_gpu_instancing", {}).get("attributes", {})
        count = accessors[next(iter(attributes.values()))]["count"] if attributes else 1
        mesh = data["meshes"][node["mesh"]]
        triangles += count * sum(accessors[p["indices"]]["count"] // 3 for p in mesh["primitives"])
        objects += count
    return dict(key=key, tris=triangles, mats=len(data["materials"]), bytes=output.stat().st_size,
                objects=objects, file=output.name)


def publish(output=OUTPUT, key="arc_hinterland"):
    target = ROOT.parents[1] / "public" / "models" / "archive" / "scene"
    unit = manifest_entry(output, key)
    manifests = {}
    build_id = int(time.time())
    for directory in (output.parent, target):
        path = directory / "manifest.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        data["build"] = build_id
        data["units"] = [u for u in data["units"] if u["key"] != unit["key"]] + [unit]
        data["total_tris"] = sum(u["tris"] for u in data["units"])
        manifests[path] = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    shutil.copyfile(output, target / output.name)
    for path, content in manifests.items():
        path.write_text(content, encoding="utf-8")
    return unit


if __name__ == "__main__":
    build()
