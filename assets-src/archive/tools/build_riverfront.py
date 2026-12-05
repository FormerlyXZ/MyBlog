"""Build the approach to the city gate on the current city Blender scene."""

import bisect
import math
import os
import random
from pathlib import Path

import bpy
from mathutils import Vector

from build_hinterland import Batch, ROOT, blend, clamp, crown, export_glb, field, material, smooth, srgb
from build_hinterland import publish as publish_unit


KEY = "arc_riverfront"
NAME = "ARC_RIVERFRONT"
OUTPUT = ROOT / "glb" / "scene" / f"{KEY}_lod0.glb"
EDITABLE = ROOT / "city_riverfront.blend"
WATER_Z = -1.2
WHEEL = (-35.8, -18.25, 1.82)
RIVER = (
    (-1320, -218, 44), (-850, -125, 43), (-600, -174, 36), (-430, -117, 27),
    (-303, -111, 23), (-225, -64, 18), (-178, -33, 13.5), (-150, -24, 12.6),
    (150, -24, 12.6), (185, -25, 13), (221, -39, 15), (271, -68, 17),
    (336, -87, 20), (412, -83, 23), (520, -123, 23), (665, -194, 28),
    (820, -213, 29), (1020, -193, 34), (1330, -239, 43), (1610, -290, 54),
)
STATIONS = tuple(row[0] for row in RIVER)


def river_profile(x):
    if -150 <= x <= 150:
        return -24.0, 12.6
    i = min(max(0, bisect.bisect_right(STATIONS, x) - 1), len(RIVER) - 2)
    a, b = RIVER[i:i + 2]
    previous = RIVER[max(0, i - 1)]
    following = RIVER[min(len(RIVER) - 1, i + 2)]
    length = b[0] - a[0]
    t = clamp((x - a[0]) / length)
    u = t * t * (3 - 2 * t)
    result = []
    for n in (1, 2):
        left = 0 if a[0] == 150 else (b[n] - previous[n]) * length / (b[0] - previous[0])
        right = 0 if b[0] == -150 else (following[n] - a[n]) * length / (following[0] - a[0])
        result.append(a[n] * (1 - u) + b[n] * u + left * t * (1 - t) ** 2 - right * t * t * (1 - t))
    return result


def shore_y(x, side):
    center, half_width = river_profile(x)
    return center + side * half_width


def apron_height(x, y):
    edge = max(smooth(106, 132, abs(x)), 1 - smooth(-169, -143, y))
    rise = 1 - smooth(-325, -240, y)
    return -0.065 + 0.137 * edge + rise * max(0, 5.2 + 8.8 * field(x, y, 0.014, 2.19))


def bank_height(x, side, offset):
    y = shore_y(x, side) + side * offset
    edge = clamp((abs(x) - 146) / 23)
    foothills = (18 + 20 * field(x, y, 0.006, 6.92)) * clamp((offset - 23) / 98) * edge
    z = (0.035 + foothills + field(x, y, 0.032, 3.47) * 1.2 * min(1, offset / 18)) * edge
    if side == 1 and abs(x) < 455:
        z *= 1 - clamp((y - 1) / 14)
    return z - (0.09 if offset > 0 else 1.23)


def send_light(group, key, point, level):
    source = bpy.data.lights.new(key, 'POINT')
    source.color = (1.0, 0.49, 0.20)
    source.energy = level * 6.5
    source.shadow_soft_size = 0.15
    source.use_shadow = False
    lamp = bpy.data.objects.new(key, source)
    group.objects.link(lamp)
    lamp.location = point
    lamp["river_lamp"] = level
    return lamp


class Town:
    def __init__(self, group):
        self.group = group
        self.rng = random.Random(94813)
        self.surface = material("Riverfront masonry and timber", "ffffff", vertex=True)
        self.earth = material("Riverfront landscape", "ffffff", vertex=True)
        self.wood = material("Riverfront dark timber", "46362d")
        self.lumber = material("Riverfront oiled timber", "76543e")
        self.trim = material("Riverfront painted trim", "655045")
        self.shadow = material("Riverfront recess", "302c27")
        self.metal = material("Riverfront wrought iron", "414541")
        self.plaster = [material(f"Riverfront limewash {i}", c) for i, c in enumerate(
            ("c8c6b6", "d2c6ad", "b7b9ae", "dcd3bb", "c1b5a2", "a7a79a"))]
        self.stone = [material(f"Riverfront stone {i}", c) for i, c in enumerate(
            ("807969", "9a8e77", "8c8274", "a09783", "746e61", "a49a88"))]
        self.tiles = [material(f"Riverfront glazed tile {i}", c) for i, c in enumerate(
            ("434947", "383f42", "555b57", "4c5452", "55524a", "3e4549"))]
        self.pavers = [material(f"Riverfront worn flagstone {i}", c) for i, c in enumerate(
            ("69675d", "747166", "777367", "807a6b", "7c776d"))]
        self.cloth = [material(f"Riverfront cloth {i}", c) for i, c in enumerate(
            ("9f5341", "53746a", "baa274", "a78862", "d4c4a0", "826750"))]
        self.seasonal = [material(f"Riverfront produce {i}", c) for i, c in enumerate(
            ("a55c38", "bb8f4b", "63734c", "8c5546", "ceb878", "79834e"))]
        self.paper = [self.glowing(f"Window {i}", base, glow, level)
                      for i, (base, glow, level) in enumerate((
                          ("907858", "ffc279", 1.95), ("8b7e59", "ffdb9e", 1.22),
                          ("857060", "ffab64", 2.38), ("685e50", "ffd59e", 0.49)))]
        self.lantern = self.glowing("Lantern silk", "965138", "ff8f46", 2.45)
        self.font = None
        win_fonts = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
        for filename in ("simhei.ttf", "msyh.ttc", "simsun.ttc"):
            if (win_fonts / filename).is_file():
                try:
                    self.font = bpy.data.fonts.load(str(win_fonts / filename), check_existing=True)
                    break
                except RuntimeError:
                    continue

    @staticmethod
    def glowing(name, base, glow, level):
        mat = material("RF " + name, base, roughness=0.72)
        shader = next(n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
        shader.inputs["Emission Color"].default_value = (*srgb(glow), 1)
        shader.inputs["Emission Strength"].default_value = level
        mat["river_light"] = level
        return mat

    def water_surface(self):
        surface = Batch("TownRiverSurface", self.group)
        stations = sorted(set(range(-1320, 1611, 10)) | set(STATIONS) | set(range(-170, 171, 2)))
        length = 0.0
        distances = {}
        prev = (stations[0], river_profile(stations[0])[0])
        for x in stations:
            point = (x, river_profile(x)[0])
            length += math.dist(prev, point)
            distances[x] = length
            prev = point
        uv_coordinates = []
        material_water = material("River viewport preview", "405f5c", roughness=0.23)
        for x0, x1 in zip(stations, stations[1:]):
            a, aw = river_profile(x0)
            b, bw = river_profile(x1)
            if abs(x0) < 150 or abs(x1) < 150:
                aw += 1.2
                bw += 1.2
            surface.add([(x0, a - aw, WATER_Z), (x1, b - bw, WATER_Z),
                         (x1, b + bw, WATER_Z), (x0, a + aw, WATER_Z)],
                        [(0, 1, 2, 3)], material_water)
            s, t = distances[x0] / length, distances[x1] / length
            uv_coordinates.extend(((s, 0), (t, 0), (t, 1), (s, 1)))
        for x in (-34, 30):
            surface.add([(x - 1.67, -10.2, WATER_Z), (x + 1.67, -10.2, WATER_Z),
                         (x + 1.67, -1.6, WATER_Z), (x - 1.67, -1.6, WATER_Z)],
                        [(0, 1, 2, 3)], material_water)
            s = distances[x] / length
            uv_coordinates.extend(((s - 1.67 / length, 0.95), (s + 1.67 / length, 0.95),
                                   (s + 1.67 / length, 0.99), (s - 1.67 / length, 0.99)))
        water = surface.finish()
        water["river_surface"] = True
        water["river_length"] = length
        uv = water.data.uv_layers.new(name="River distance and bank width")
        for loop in water.data.loops:
            uv.data[loop.index].uv = uv_coordinates[loop.vertex_index]

    def land(self):
        self.water_surface()
        for side, label in ((1, "North"), (-1, "South")):
            for start, end in ((-1320, -500), (-500, -270), (-270, -146), (146, 272), (272, 505), (505, 900), (900, 1610)):
                bank = Batch(f"{label} bank {start:+}", self.group)
                colors = []
                steps = math.ceil((end - start) / (3 if -500 <= start <= 500 else 9))
                offsets = (0, 0.9, 2.4, 4, 7, 11, 16, 24, 34, 47, 64, 87, 121, 164, 226, 306, 428, 557)
                for i in range(steps + 1):
                    x = start + (end - start) * i / steps
                    y0 = shore_y(x, side)
                    for k, offset in enumerate(offsets):
                        y = y0 + side * offset
                        z = bank_height(x, side, offset)
                        ground = blend(srgb("566041"), srgb("7d7753"),
                                       clamp(0.54 + field(x, y, 0.059, 4.12) * 0.91))
                        silt = blend(srgb("625e4d"), srgb("92836a"), clamp(0.5 + field(x, y, 0.23, 4.8)))
                        colors.append(blend(silt, ground, clamp(offset / 13)))
                        bank.vertices.append((x, y, z))
                        if i > 0 and k > 0:
                            ix = len(bank.vertices) - 1
                            prev = ix - len(offsets)
                            face = (prev - 1, ix - 1, ix, prev)
                            bank.faces.append(face if side > 0 else face[::-1])
                            bank.face_materials.append(0)
                            bank.smooth.append(True)
                bank.materials.append(self.earth)
                bank.finish(colors)

        # A rolling apron replaces the exposed far end of the old rectangular field block.
        apron = Batch("Fields beyond the back lane", self.group)
        colors = []
        nx, ny = 81, 68
        for j in range(ny):
            for i in range(nx):
                x, y = -218 + i * 5.45, -77 - j * 6.9
                z = apron_height(x, y)
                apron.vertices.append((x, y, z))
                t = clamp(0.54 + field(x, y, 0.037, 1.51))
                natural = smooth(114, 176, abs(x)) * 0.6 + (1 - smooth(-229, -155, y)) * 0.4
                colors.append(blend(srgb("504c36"), blend(srgb("5f623e"), srgb("85805a"), t), natural))
                if i > 0 and j > 0:
                    a = j * nx + i
                    apron.faces.append((a, a - nx, a - nx - 1, a - 1))
                    apron.face_materials.append(0)
                    apron.smooth.append(True)
        apron.materials.append(self.earth)
        apron.finish(colors)

    def sign(self, label, x, y, z, angle=0, orientation=1):
        if not self.font:
            return
        curve = bpy.data.curves.new("Market sign " + label, 'FONT')
        curve.body = label
        curve.font = self.font
        curve.align_x = 'CENTER'
        curve.align_y = 'CENTER'
        curve.size = 0.29
        curve.extrude = 0.002
        curve.resolution_u = 4
        curve.materials.append(material("Sign paint", "d9c6a1"))
        obj = bpy.data.objects.new("Sign " + label, curve)
        self.group.objects.link(obj)
        obj.location = (x, y, z)
        obj.rotation_euler = (orientation * math.pi / 2, 0, angle + (math.pi if orientation > 0 else 0))
        bpy.context.view_layer.update()
        mesh = bpy.data.meshes.new_from_object(obj.evaluated_get(bpy.context.evaluated_depsgraph_get()))
        matrix = obj.matrix_world.copy()
        bpy.data.objects.remove(obj, do_unlink=True)
        bpy.data.curves.remove(curve)
        lettering = bpy.data.objects.new("Sign " + label, mesh)
        self.group.objects.link(lettering)
        lettering.matrix_world = matrix

    def roof(self, facade, local, width, depth, height, rise, fine):
        w, d = width / 2 + 0.44, depth / 2 + 0.43
        segments = 8 if fine else 4

        def point(x, i, side, lift=0):
            t = i / segments
            z = height + rise * (1 - t ** 0.76) + 0.29 * (abs(x) / w) ** 8 * t ** 3
            return local(x, side * d * t, z + lift)

        for side in (-1, 1):
            verts = [point(x, i, side) for i in range(segments + 1) for x in (-w, w)]
            faces = [(i, i + 1, i + 3, i + 2) for i in range(0, 2 * segments, 2)]
            facade.add(verts, faces if side > 0 else [f[::-1] for f in faces], self.rng.choice(self.tiles), True)
            count = max(4, round(2 * w / (0.23 if fine else 0.43)))
            for j in range(count + 1):
                x = -w + 2 * w * j / count
                tile = self.rng.choice(self.tiles)
                for i in range(segments):
                    facade.tube(point(x, i, side, 0.036), point(x, i + 1, side, 0.036),
                                0.041 if fine else 0.075, 0.040 if fine else 0.074, tile, 4, True)
                if fine and j % 2 == 0:
                    end = Vector(point(x, segments, side))
                    inside = Vector(point(x, segments - 1, side))
                    facade.tube(end, end + (inside - end).normalized() * 0.21, 0.064, 0.062, self.tiles[2], 7)
            for edge in (-w, w):
                for i in range(segments):
                    facade.tube(point(edge, i, side, 0.035), point(edge, i + 1, side, 0.035),
                                0.092, 0.093, self.tiles[0], 6)
        facade.tube(local(-w - 0.07, 0, height + rise + 0.08),
                    local(w + 0.07, 0, height + rise + 0.08), 0.122, 0.122, self.tiles[2], 8)
        for side in (-1, 1):
            facade.tube(local(side * (w - 0.39), 0, height + rise + 0.10),
                        local(side * (w + 0.13), 0, height + rise + 0.32), 0.105, 0.042, self.tiles[2], 7)

    def house(self, name, x, y, w, d, height, angle, kind, base=0.11, sign=None):
        rng = self.rng
        fine = abs(x) < 111
        facade = Batch(name, self.group)
        windows = Batch(name + " paper panes", self.group)
        cosine, sine = math.cos(angle), math.sin(angle)

        def local(a, b, h):
            return x + a * cosine - b * sine, y + a * sine + b * cosine, base + h

        def box(a, b, h, dx, dy, dz, mat):
            facade.box(*local(a, b, h), dx, dy, dz, mat, angle)

        plaster = rng.choice(self.plaster)
        h = height
        rise = max(0.86, 0.27 * d)
        box(0, 0, 0.13, w + 0.42, d + 0.4, 0.40, self.stone[2])
        box(0, 0, h / 2, w, d, h, plaster)
        box(0, 0, 0.40, w + 0.04, d + 0.04, 0.42, self.stone[0])
        box(0, 0, h - 0.07, w + 0.14, d + 0.13, 0.18, self.wood)
        self.roof(facade, local, w, d, h + 0.03, rise, fine)
        if kind in ("courtyard", "guild", "mill"):
            for side in (-1, 1):
                for rung, width_y in enumerate((d * 1.02, d * 0.72, d * 0.42)):
                    low = h - 0.38 if rung == 0 else h + (rung - 1) * rise * 0.52 + 0.13
                    top = h + (rung + 1) * rise * 0.36
                    box(side * w / 2, 0, (low + top) / 2, 0.26, width_y, top - low, plaster)
                    box(side * w / 2, 0, top + 0.035, 0.43, width_y + 0.18, 0.11, self.tiles[1])
        else:
            for side in (-1, 1):
                a = side * w / 2
                verts = [local(a, -d / 2, h), local(a, d / 2, h), local(a, 0, h + rise)]
                facade.add(verts, [(0, 1, 2) if side > 0 else (2, 1, 0)], plaster)

        def window(a, b, z, size, side, pane):
            box(a, b, z, size + 0.15, 0.08, size * 1.04 + 0.14, self.shadow)
            windows.box(*local(a, b + side * 0.047, z), size, 0.021, size * 1.02, pane, angle)
            for i in (-1, 0, 1):
                box(a + i * size * 0.46, b + side * 0.068, z, 0.069, 0.091, size * 1.08, self.wood)
                box(a, b + side * 0.074, z + i * size * 0.47, size + 0.10, 0.086, 0.063, self.trim)
            if fine:
                for i in (-1, 1):
                    box(a + i * size * 0.228, b + side * 0.08, z, 0.029, 0.053, size, self.trim)
            box(a, b + side * 0.08, z - size * 0.58, size + 0.25, 0.22, 0.10, self.stone[3])

        for side in (-1, 1):
            face = side * (d / 2 + 0.028)
            box(-w * 0.28, face, h / 2, 0.17, 0.13, h - 0.12, self.trim)
            box(w * 0.28, face, h / 2, 0.17, 0.13, h - 0.12, self.trim)
            shop = side == 1 and kind in ("shop", "guild", "mill")
            box(0, face, 1.13, 1.12 if not shop else 2.34, 0.12, 1.94, self.shadow)
            for seam in (-0.48, -0.23, 0.04, 0.34):
                box(seam, face + side * 0.07, 1.12, 0.26, 0.08, 1.80, self.wood if shop else self.trim)
            box(0, face + side * 0.52, 0.11, 2.12, 0.78, 0.20, self.stone[3])
            if shop:
                for n in (-1, 1):
                    box(n * 1.43, face + side * 0.96, 1.3, 0.16, 0.16, 2.55, self.lumber)
                awning = [local(-1.67, face, 2.62), local(1.67, face, 2.62),
                          local(1.67, face + side * 1.05, 2.26), local(-1.67, face + side * 1.05, 2.26)]
                facade.add(awning, [(0, 1, 2, 3)], self.tiles[1])
                for j in range(-7, 8):
                    a = j * 0.22
                    facade.tube(local(a, face, 2.665), local(a, face + side * 1.05, 2.31),
                                0.041, 0.04, self.tiles[2], 5)
            window(-w * 0.31, face, 1.43, 0.69, side, rng.choice(self.paper))
            window(w * 0.31, face, 1.43, 0.69, side, rng.choice(self.paper))
            if h > 3.9:
                box(0, face + side * 0.053, h * 0.53, w + 0.03, 0.16, 0.14, self.wood)
                for a in (-w * 0.32, 0, w * 0.32):
                    window(a, face, h * 0.76, 0.75 if kind != "guild" else 0.91, side, rng.choice(self.paper))
            if sign and side == 1:
                box(0, face + 0.166, 2.28, 1.28, 0.13, 0.41, self.wood)
                self.sign(sign, *local(0, face + 0.237, 2.28), angle)
        facade.finish_colored(self.surface)
        windows.finish()

    def buildings(self):
        rng = self.rng
        # Stagger the back lots around two connected market lanes, with gardens between blocks.
        blocks = (
            (-89, -56, 3), (-61, -57, 2), (-33, -57, 2), (-10, -58, 1),
            (4, -56, 1), (37, -56, 2), (65, -57, 3),
            (-85, -72, 3), (-54, -77, 2), (-22, -71, 2), (5, -75, 2), (36, -76, 2), (62, -72, 2),
            (-75, -91, 2), (-36, -92, 2), (-4, -94, 2), (31, -92, 2), (67, -94, 2),
            (-112, -47, 2), (91, -47, 3), (108, -69, 2), (-119, -67, 2),
            (-130, -5, 3), (-105, -6, 2), (91, -6, 3), (118, -6, 2),
        )
        named = {2: "茶", 4: "布", 6: "米", 8: "酒", 12: "食"}
        placed = []
        for i, (cx, cy, quantity) in enumerate(blocks):
            for j in range(quantity):
                x = cx + j * rng.uniform(6.3, 7.9)
                y = cy + rng.uniform(-1.65, 1.35)
                w = rng.uniform(4.5, 6.2)
                d = rng.uniform(4.4, 6.7)
                style = rng.choice(("courtyard", "house", "house", "shop"))
                label = named.get(i) if j == 0 else None
                if label:
                    style = "shop"
                h = rng.uniform(4.15, 5.55) if rng.random() < 0.68 else rng.uniform(2.75, 3.52)
                if cy > -15:
                    h = min(h, 4.6)
                self.house(f"Waterside house {i + 1:02}.{j + 1}", x, y, w, d, h,
                           rng.uniform(-0.13, 0.13) + (math.pi if cy > -15 else 0), style,
                           base=0.12, sign=label)
                placed.append((x, y, w, d))

        self.house("Market guildhall", 20.2, -68.7, 11.2, 7.9, 5.58, -0.08, "guild", sign="会馆")
        self.house("West mill building", -37.9, -3.56, 8.8, 4.75, 4.25, math.pi, "mill", sign="磨坊")
        placed += [(20.2, -68.7, 11.2, 7.9), (-37.9, -3.56, 8.8, 4.75)]
        for i, x in enumerate((-195, -184, -174, 174, 189, 203, 215, 299, 313, -299)):
            y = shore_y(x, -1) - (7.7 + i % 3 * 2)
            # The far hamlets are anchored on the raised edge of the new embankment.
            z = max(0.06, field(x, y, 0.032, 3.47) * 1.2 * min(1, (shore_y(x, -1) - y) / 18))
            self.house(f"River bend hamlet {i + 1:02}", x, y, rng.uniform(5.1, 7.55),
                       rng.uniform(4.2, 6.2), rng.uniform(2.8, 4.35), rng.uniform(-0.18, 0.18),
                       "courtyard" if i % 3 == 0 else "house", base=z + 0.11)
            placed.append((x, y, 6.8, 6.2))
        return placed

    def streets(self, placed):
        plots = Batch("Market flagstones and back lanes", self.group)
        masonry = Batch("Yard walls and water steps", self.group)
        rng = self.rng

        def covered(x, y):
            return any(abs(x - hx) < w / 2 + 0.26 and abs(y - hy) < d / 2 + 0.32 for hx, hy, w, d in placed)

        lines = (
            ((-104, -52.2), (-64, -51.6), (-36, -51.3), (-11, -52.1), (18, -53), (56, -51.9), (108, -51.1)),
            ((-102, -65), (-67, -64.5), (-45, -64), (-15, -64.8), (16, -63.4), (42, -65.2), (99, -64.3)),
            ((-94, -85), (-64, -83.5), (-39, -83), (-11, -85), (21, -82.7), (50, -85.4), (90, -82)),
            ((-16, -48.0), (-13, -59), (-13, -72), (-10, -88), (-8, -101)),
            ((23, -49), (22, -56), (19, -65), (20, -79), (17, -90)),
            ((-72, -49), (-68, -63), (-64, -79), (-56, -96)),
            ((58, -47), (58, -66), (53, -78), (52, -95)),
        )
        for n, points in enumerate(lines):
            size = 0.80 if n < 3 else 0.66
            for a, b in zip(points, points[1:]):
                dx, dy = b[0] - a[0], b[1] - a[1]
                length = math.hypot(dx, dy)
                ux, uy = dx / length, dy / length
                angle = math.atan2(dy, dx)
                for i in range(math.floor(length / size)):
                    x, y = a[0] + (i + 0.5) * size * ux, a[1] + (i + 0.5) * size * uy
                    for j in (-2, -1, 0, 1, 2):
                        ax, ay = x - j * 0.63 * uy, y + j * 0.63 * ux
                        if not covered(ax, ay):
                            plots.box(ax, ay, 0.093 + rng.uniform(-0.008, 0.008), size * 0.95,
                                      0.58, 0.035, rng.choice(self.pavers), angle + rng.uniform(-0.06, 0.06))
        for label, cx, cy, w, d in (("Tea court", -25, -62, 7, 4), ("Dye court", 12, -59.7, 8, 6),
                                     ("Guild square", 23.1, -57.8, 10, 8), ("Upper court", 44, -83, 7, 4),
                                     ("Gate forecourt", 0, -4.4, 15, 6)):
            for ix in range(round(w / 0.72)):
                for iy in range(round(d / 0.57)):
                    x, y = cx - w / 2 + ix * 0.73, cy - d / 2 + iy * 0.57
                    if not covered(x, y):
                        plots.box(x + 0.16 * (iy % 2), y, 0.093, 0.68, 0.54, 0.034, rng.choice(self.pavers))
        plots.finish_colored(self.surface)

        for j, (cx, cy, length, angle) in enumerate(((-57, -66, 6.6, -0.05), (-27, -81, 8.2, 0.02),
                                                     (34, -85, 7.6, 0.20), (68, -81, 5.8, 0.04),
                                                     (-91, -57, 6.7, -0.4), (41, -60, 6.5, 0.1))):
            for i in range(round(length / 0.62)):
                d = (i + 0.5) * 0.62 - length / 2
                x, y = cx + math.cos(angle) * d, cy + math.sin(angle) * d
                if covered(x, y):
                    continue
                masonry.box(x, y, 0.55, 0.61, 0.31, 1.06, self.plaster[j % len(self.plaster)], angle)
                masonry.box(x, y, 1.11, 0.61, 0.42, 0.13, self.tiles[j % len(self.tiles)], angle)
        for x, y, direction in ((-56.4, -13.1, -1), (54.5, -13.5, -1), (-13.5, -35.4, 1),
                                (23.8, -35.3, 1), (109.1, -35.4, 1), (165.5, -35.5, 1)):
            for i in range(7):
                z = -0.14 - 0.19 * i
                masonry.box(x, y + direction * 0.43 * i, z, 2.55 + i * 0.08, 0.56, 0.23,
                            self.stone[(i + 2) % len(self.stone)])
            for side in (-1, 1):
                a = (x + side * 1.41, y, -0.22)
                b = (x + side * 1.64, y + direction * 2.72, -1.13)
                masonry.tube(a, b, 0.17, 0.21, self.stone[0], 6)
                for i in range(3):
                    p = blend(a, b, i / 2)
                    masonry.box(p[0], p[1], p[2] + 0.17, 0.29, 0.26, 0.31, self.stone[2])
        masonry.finish_colored(self.surface)

    def lantern_at(self, props, glow, x, y, height, radius=0.19):
        for z, r in ((height - radius * 1.35, radius * 0.66), (height + radius * 1.35, radius * 0.66)):
            props.tube((x, y, z - 0.038), (x, y, z + 0.038), r, r, self.shadow, 8)
        for i in range(10):
            theta = math.tau * i / 10
            dx, dy = math.cos(theta), math.sin(theta)
            nodes = [(x + dx * radius * r, y + dy * radius * r, height + z * radius)
                     for r, z in ((0.64, -1.45), (0.93, -0.78), (1, 0), (0.93, 0.78), (0.64, 1.45))]
            if i == 0:
                rows = [[p] for p in nodes]
            else:
                for row, p in zip(rows, nodes):
                    row.append(p)
            if i % 2 == 0:
                for a, b in zip(nodes, nodes[1:]):
                    props.tube(a, b, 0.009, 0.009, self.lumber, 4)
        verts = [p for row in rows for p in row]
        faces = [(r * 10 + i, r * 10 + (i + 1) % 10, (r + 1) * 10 + (i + 1) % 10, (r + 1) * 10 + i)
                 for r in range(4) for i in range(10)]
        glow.add(verts, faces, self.lantern, True)
        props.tube((x, y, height - radius * 1.39), (x + 0.02, y, height - radius * 2.3),
                   0.024, 0.012, self.cloth[0], 5)

    def light_new_lanterns(self):
        for ob in list(self.group.objects):
            if ob.type != 'MESH' or self.lantern.name not in ob.data.materials:
                continue
            neighbors = [[] for _ in ob.data.vertices]
            for edge in ob.data.edges:
                a, b = edge.vertices
                neighbors[a].append(b)
                neighbors[b].append(a)
            visited = set()
            for vertex in ob.data.vertices:
                if vertex.index in visited:
                    continue
                stack, connected = [vertex.index], []
                visited.add(vertex.index)
                while stack:
                    index = stack.pop()
                    connected.append(ob.matrix_world @ ob.data.vertices[index].co)
                    for other in neighbors[index]:
                        if other not in visited:
                            visited.add(other)
                            stack.append(other)
                if len(connected) >= 20:
                    center = sum(connected, Vector()) / len(connected)
                    center.z -= 0.15
                    send_light(self.group, "Riverfront lantern light", center, 4.7)

    def relight_existing(self):
        lanterns = {
            "P2_LANTERN_GLOW": ("ffad64", 1.90, 4.8),
            "P2_LANTERN_SILK": ("ff8543", 1.65, 4.3),
            "P2_LANTERN_BOAT": ("ffaa61", 1.90, 3.8),
            "BO_LANTERN": ("ff9c58", 1.65, 6.5),
        }
        for name, (color, emission, level) in lanterns.items():
            mat = bpy.data.materials.get(name)
            if not mat or not mat.node_tree:
                continue
            shader = next(n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
            shader.inputs["Emission Color"].default_value = (*srgb(color), 1)
            shader.inputs["Emission Strength"].default_value = emission
            shown = []
            for ob in bpy.context.scene.objects:
                if ob.type != 'MESH' or ob.hide_render or mat.name not in ob.data.materials:
                    continue
                p = sum((ob.matrix_world @ Vector(v) for v in ob.bound_box), Vector()) / 8
                p.z -= 0.13
                shown.append((ob.name, p))
            for label, p in shown:
                send_light(self.group, label + " light", p, level)

    def market(self):
        rng = self.rng
        districts = (
            ("Mill quay", [(-39.0, -5.3), (-28.0, -3.0), (-27.5, -9.0), (-20.6, -9.45)]),
            ("East tea quay", [(20.9, -4.1), (24.6, -5.4), (39.5, -5.25), (46.9, -4.2), (53.7, -5.5)]),
            ("Guild market", [(10.8, -54.4), (15.5, -55.1), (24.6, -56.2), (28.5, -55.95), (30.9, -59.3), (17.5, -61.2)]),
            ("Tea alley", [(-49.3, -60.9), (-41.0, -62.5), (-27.5, -61.2), (-21.2, -64.3), (-15.8, -60.6)]),
            ("Dockhands' lane", [(82.0, -39.0), (113.0, -39.6), (115.1, -38.4), (-98.0, -39.9), (-105.6, -38.8)]),
        )
        for sector, (label, points) in enumerate(districts):
            props = Batch(label, self.group)
            glow = Batch(label + " hanging lanterns", self.group)
            for i, (x, y) in enumerate(points):
                a = rng.uniform(-0.18, 0.18)
                top = rng.uniform(2.08, 2.34)
                w = rng.uniform(1.68, 2.48)
                for s in (-1, 1):
                    for t in (-1, 1):
                        props.tube((x + s * w / 2, y + t * 0.57, 0.08), (x + s * w / 2, y + t * 0.57, top),
                                   0.056, 0.044, self.lumber, 5)
                    props.box(x, y + s * 0.56, top - 0.07, w + 0.11, 0.10, 0.11, self.wood, a)
                    props.box(x + s * 0.63, y + 0.1, 0.48, 0.12, 0.64, 0.85, self.wood, a)
                props.box(x, y + 0.15, 0.91, w - 0.27, 0.73, 0.10, self.lumber, a)
                for strip in range(8):
                    left = x - w / 2 + w * strip / 8
                    right = left + w / 8
                    verts = [(a, y + b, top + z) for b, z in ((-0.74, -0.14), (-0.31, 0.14), (0.26, 0.11), (0.72, -0.14))
                             for a in (left, right)]
                    cloth = self.cloth[(i + sector + (strip % 2 if i % 3 == 0 else 0)) % len(self.cloth)]
                    props.add(verts, [(0, 1, 3, 2), (2, 3, 5, 4), (4, 5, 7, 6)], cloth, True)
                    props.add([(left, y + 0.72, top - 0.14), (right, y + 0.72, top - 0.14),
                               (right, y + 0.72, top - 0.35), ((left + right) / 2, y + 0.75, top - 0.40),
                               (left, y + 0.72, top - 0.35)], [(0, 1, 2, 3, 4)], cloth)
                for tray in (-0.57, 0.0, 0.54):
                    props.box(x + tray, y + 0.17, 1.0, 0.44, 0.48, 0.07, self.lumber)
                    for p in range(8):
                        jx, jy = rng.uniform(-0.15, 0.15), rng.uniform(-0.17, 0.16)
                        r = rng.uniform(0.044, 0.077)
                        crown(props, (x + tray + jx, y + 0.18 + jy, 1.075), (r, r, r * 0.73),
                              rng, self.seasonal[(sector + i + p % 2) % len(self.seasonal)], 5, 2)
                self.lantern_at(props, glow, x + w * 0.36, y + 0.70, top - 0.45, 0.15)
                if i % 2 == 0:
                    self.crates(props, x + w * 0.64, y - 0.65, rng)
            props.finish_colored(self.surface)
            glow.finish()

    def crates(self, batch, x, y, rng):
        for j in range(rng.randrange(2, 5)):
            offset = (j % 2) * 0.65
            h = 0.21 + (j // 2) * 0.40
            angle = rng.uniform(-0.17, 0.17)
            batch.box(x + offset, y, h, 0.59, 0.53, 0.39, self.wood, angle)
            for z in (-0.16, 0, 0.16):
                batch.box(x + offset, y + 0.265, h + z, 0.60, 0.045, 0.077, self.lumber, angle)
            for dx in (-0.23, 0.23):
                batch.box(x + offset + dx, y + 0.273, h, 0.073, 0.066, 0.39, self.trim, angle)

    def cloth_yard(self):
        props = Batch("Dye vats and drying frames", self.group)
        rng = self.rng
        for row, (x, y) in enumerate(((-5, -66), (3.2, -68.1), (16.0, -79.3), (-39.0, -66.4), (39.0, -62.2))):
            w, h = rng.uniform(3.0, 4.35), rng.uniform(2.0, 2.48)
            for dx in (-w / 2, w / 2):
                props.tube((x + dx, y, 0.10), (x + dx, y, h + 0.15), 0.07, 0.035, self.lumber, 6)
            props.tube((x - w / 2 - 0.15, y, h), (x + w / 2 + 0.15, y, h), 0.036, 0.037, self.wood, 6)
            for panel in range(3):
                left = x - w * 0.41 + w * panel * 0.29
                width = w * 0.22
                length = rng.uniform(0.57, 1.28)
                verts = []
                for i in range(8):
                    u = i / 7
                    wave = math.sin(2.7 * math.pi * u + row) * 0.095
                    verts.extend(((left + width * u, y + wave * 0.17, h),
                                  (left + width * u, y + wave + 0.065, h - length * (0.94 + 0.05 * math.sin(u * 8)))))
                props.add(verts, [(i, i + 2, i + 3, i + 1) for i in range(0, 14, 2)],
                          self.cloth[(row + panel * 2) % len(self.cloth)], True)
            for i in range(2):
                cx, cy = x - 0.75 + i * 1.12, y + 0.8
                props.tube((cx, cy, 0.09), (cx, cy, 0.69), 0.43, 0.51, self.wood, 13)
                props.tube((cx, cy, 0.67), (cx, cy, 0.72), 0.485, 0.485, self.lumber, 15)
                props.tube((cx, cy, 0.721), (cx, cy, 0.736), 0.41, 0.41, self.cloth[(row + i) % len(self.cloth)], 14)
        props.finish_colored(self.surface)

    def street_lamps(self):
        poles = Batch("River walk lantern posts", self.group)
        glow = Batch("River walk lanterns", self.group)
        points = ((-98, -34.8), (-78, -35.7), (-51, -34.9), (-29, -35.7), (-14, -36.1),
                  (13.2, -36.15), (37, -35.65), (58, -35.2), (80, -35.6), (108, -36.7),
                  (-56, -59.2), (-19.6, -63.3), (21.6, -58), (39.9, -63.4),
                  (117.5, -11.2), (99, -11.5), (-89, -11.3), (-34.2, -11.15))
        for x, y in points:
            poles.box(x, y, 0.19, 0.31, 0.31, 0.39, self.stone[1])
            poles.tube((x, y, 0.33), (x, y, 2.8), 0.071, 0.054, self.wood, 7)
            poles.tube((x, y, 2.71), (x + 0.53, y, 2.71), 0.051, 0.047, self.lumber, 6)
            poles.tube((x, y, 2.37), (x + 0.38, y, 2.70), 0.031, 0.034, self.lumber, 5)
            poles.tube((x + 0.47, y, 2.68), (x + 0.47, y, 2.47), 0.018, 0.018, self.metal, 5)
            self.lantern_at(poles, glow, x + 0.47, y, 2.24, 0.205)
        poles.finish_colored(self.surface)
        glow.finish()

    def mill(self):
        x, y, z = WHEEL
        fixed = Batch("Mill race and axle supports", self.group)
        # The paddles occupy ±0.73 m along the axle. The inner edges of the race
        # start at ±0.97 m, and the bearings sit further out from the hub.
        for side in (-1, 1):
            cy = y + side * 1.15
            fixed.box(x + 0.17, cy, -1.20, 7.28, 0.35, 1.37, self.stone[2])
            fixed.box(x + 0.17, cy, -0.51, 7.41, 0.41, 0.15, self.stone[4])
            for i in range(10):
                fixed.box(x - 3.10 + i * 0.72, cy, -0.74, 0.68, 0.39, 0.27, self.stone[i % 5])
        for cy in (y - 1.50, y + 1.50, y + 4.82):
            for side in (-1, 1):
                fixed.box(x + side * 0.89, cy, -1.10, 0.54, 0.55, 1.35, self.stone[0])
                fixed.tube((x + side * 0.88, cy, -0.43), (x + side * 0.26, cy, 1.49),
                           0.16, 0.13, self.lumber, 5)
                fixed.tube((x + side * 0.33, cy, 1.48), (x + side * 0.32, cy, z + 0.16),
                           0.10, 0.09, self.wood, 6)
            fixed.box(x, cy, 1.46, 1.01, 0.45, 0.22, self.wood)
            rings = [(r * math.cos(i * math.tau / 18) + x, cy + dy, r * math.sin(i * math.tau / 18) + z)
                     for dy in (-0.19, 0.19) for r in (0.219, 0.32) for i in range(18)]
            faces = []
            for i in range(18):
                j = (i + 1) % 18
                faces.extend(((i, j, j + 36, i + 36), (i + 18, i + 54, j + 54, j + 18),
                              (i, i + 18, j + 18, j), (i + 36, j + 36, j + 54, i + 54)))
            fixed.add(rings, faces, self.metal)
        for side in (-1, 1):
            fixed.tube((x + 0.90 * side, y + 4.77, -0.05), (x + 0.26 * side, y + 4.77, 1.42),
                       0.12, 0.11, self.wood, 6)
        fixed.box(x - 0.37, y + 6.0, 0.61, 1.8, 4.2, 0.18, self.lumber)
        fixed.finish_colored(self.surface)

        rotor = Batch("TownWaterwheel", self.group)
        radius = 3.06
        rotor.tube((0, -1.94, 0), (0, 6.1, 0), 0.193, 0.193, self.lumber, 16, True)
        rotor.tube((0, -0.86, 0), (0, 0.86, 0), 0.45, 0.45, self.wood, 14, True)
        for flank in (-1, 1):
            wy = flank * 0.52
            for i in range(40):
                a, b = math.tau * i / 40, math.tau * (i + 1) / 40
                for r, h in ((2.99, 0.16), (2.73, 0.10)):
                    rotor.tube((r * math.cos(a), wy, r * math.sin(a)),
                               (r * math.cos(b), wy, r * math.sin(b)), h, h,
                               self.lumber if i % 4 else self.wood, 6)
            for i in range(12):
                theta = math.tau * i / 12
                dx, dz = math.cos(theta), math.sin(theta)
                rotor.tube((dx * 0.35, wy * 0.52, dz * 0.35), (dx * 2.93, wy, dz * 2.93),
                           0.13, 0.084, self.lumber, 7)
                r = 2.85
                rotor.tube((dx * r, wy - 0.15, dz * r), (dx * r, wy + 0.15, dz * r),
                           0.085, 0.085, self.metal, 8)
        for i in range(28):
            a = math.tau * i / 28
            r0, r1 = 2.62, radius + 0.17
            def vector(r, t, width):
                return (r * math.cos(a) - t * math.sin(a), width, r * math.sin(a) + t * math.cos(a))
            vertices = [vector(r, t, side) for t in (-0.069, 0.069)
                        for r, side in ((r0, -0.73), (r0, 0.73), (r1, 0.73), (r1, -0.73))]
            rotor.add(vertices, [(0, 1, 2, 3), (7, 6, 5, 4), (0, 4, 5, 1), (1, 5, 6, 2),
                                 (2, 6, 7, 3), (3, 7, 4, 0)], self.lumber if i % 3 else self.trim)
        wheel = rotor.finish_colored(self.surface)
        wheel.location = (x, y, z)
        wheel["river_wheel"] = True

    def wharves(self):
        props = Batch("Timber wharves, bollards and hanging fish traps", self.group)
        rng = self.rng
        for i, x in enumerate((-112, -78, -53, 61, 105, 131, 173, 193, 218, -179, -196)):
            side = -1 if i not in (1, 2, 3, 4) else 1
            y = shore_y(x, side)
            length = 3.7 if i % 3 else 5.25
            offset = -side
            for j in range(round(length / 0.27)):
                cy = y + offset * (0.12 + j * 0.27)
                props.box(x, cy, 0.05, 2.25 + rng.uniform(-0.08, 0.13), 0.25, 0.12,
                          self.lumber if j % 3 else self.wood)
            for dx in (-0.93, 0.93):
                for d in (0.22, length * 0.51, length - 0.26):
                    cy = y + offset * d
                    props.tube((x + dx, cy, -1.72), (x + dx, cy, 0.72), 0.11, 0.105, self.lumber, 8, True)
                    props.tube((x + dx, cy, 0.55), (x + dx, cy, 0.64), 0.125, 0.125, self.wood, 9)
                props.tube((x + dx, y + offset * 0.35, -0.25), (x + dx, y + offset * (length - 0.35), -0.25),
                           0.11, 0.11, self.wood, 6)
            self.crates(props, x - 1.46, y + side * 1.04, rng)
            for k in range(3):
                cx, cy = x + 1.6 + k * 0.44, y + side * (0.65 + k * 0.26)
                h = 0.48 + k * 0.15
                for j in range(4):
                    z = 0.10 + j * h / 4
                    r = 0.20 + 0.07 * math.sin(j * math.pi / 4)
                    props.tube((cx, cy, z), (cx, cy, z + 0.03), r, r, self.cloth[3], 9)
                for j in range(10):
                    a = math.tau * j / 10
                    px, py = math.cos(a), math.sin(a)
                    props.tube((cx + 0.19 * px, cy + 0.19 * py, 0.10),
                               (cx + 0.135 * px, cy + 0.135 * py, 0.10 + h),
                               0.016, 0.015, self.cloth[3], 4)
        props.finish_colored(self.surface)

        bridge = Batch("Downstream covered timber footbridge", self.group)
        windows = Batch("Downstream bridge lamps", self.group)
        x, low, high = 144, -38, -10.7

        def deck(y):
            t = clamp((y - low) / (high - low))
            return 0.34 + 2.27 * math.sin(math.pi * t) ** 0.95

        for i in range(round((high - low) / 0.29)):
            y = low + (i + 0.5) * 0.29
            bridge.box(x, y, deck(y), 3.65, 0.28, 0.15, self.lumber if i % 3 else self.trim)
            if i % 5 == 0:
                for s in (-1, 1):
                    a = (x + s * 1.63, y, deck(y))
                    b = (x + s * 1.63, y + 1.45, deck(y + 1.45))
                    bridge.tube(a, (a[0], a[1], a[2] + 0.95), 0.073, 0.060, self.wood, 6)
                    bridge.tube((a[0], a[1], a[2] + 0.84), (b[0], b[1], b[2] + 0.84), 0.052, 0.052, self.lumber, 6)
                    bridge.tube((a[0], a[1], a[2] - 0.16), (b[0], b[1], b[2] - 0.16), 0.17, 0.16, self.wood, 6)
        for y in (-32.2, -26.1, -19.3, -14.0):
            for side in (-1, 1):
                px = x + side * 1.30
                bridge.tube((px, y, -2.45), (px, y, deck(y) - 0.07), 0.23, 0.19, self.wood, 9)
                bridge.tube((x - side * 1.32, y - 0.95, -0.83), (px, y, deck(y) - 0.14),
                            0.13, 0.13, self.lumber, 6)
        for y in (-29.0, -24.7, -20.4):
            for s in (-1, 1):
                bridge.tube((x + s * 1.76, y, deck(y)), (x + s * 1.76, y, 5.10),
                            0.11, 0.10, self.wood, 7)
            self.lantern_at(bridge, windows, x - 1.65, y, 4.62, 0.20)
        self.roof(bridge, lambda u, v, z: (x - v, -24.7 + u, z), 10.6, 3.8, 5.16, 1.23, False)
        bridge.finish_colored(self.surface)
        windows.finish()

    def planted_land(self, placed):
        rng = self.rng
        trunks = material("Willow bark", "665845")
        leaves = [material(f"Willow {i}", c) for i, c in enumerate(("596746", "78865d", "697b55", "4c674e"))]
        for key, points in (
            ("Lane willows and courtyard trees",
             [(-104, -52), (-92, -66), (-79, -63), (-57, -83), (-41, -71), (-26, -89), (25, -84),
              (39, -67), (51, -59), (73, -64), (98, -56), (102, -79), (124, -54), (117, -7), (-117, -2)]),
            ("Orchards beyond the market",
             [(x + rng.uniform(-2, 2), y + rng.uniform(-2.2, 2.2)) for x in range(-84, 91, 13)
              for y in (-105, -118, -134) if rng.random() < 0.8]),
            ("Upstream willows", [(x, shore_y(x, rng.choice((-1, 1))) + 4)
                                  for x in range(-349, -146, 7) if rng.random() < 0.76]),
            ("Downstream willows", [(x, shore_y(x, 1 if x % 13 < 7 else -1) + (4 if x % 13 < 7 else -5))
                                    for x in range(163, 518, 8) if rng.random() < 0.80]),
        ):
            batch = Batch(key, self.group)
            for x, y in points:
                if any(abs(x - hx) < w / 2 + 1.1 and abs(y - hy) < d / 2 + 1.0 for hx, hy, w, d in placed):
                    continue
                min_y, max_y = shore_y(x, -1), shore_y(x, 1)
                if min_y + 0.2 < y < max_y - 0.2:
                    y = min_y - 3.2
                distance = min(abs(y - min_y), abs(y - max_y))
                z0 = 0.06 if abs(x) < 146 else max(-0.1, field(x, y, 0.032, 3.47) * 1.2 * min(1, distance / 18))
                height = rng.uniform(3.45, 6.85)
                if "Orchards" in key:
                    height *= 0.69
                lx, ly = rng.uniform(-0.62, 0.62), rng.uniform(-0.47, 0.47)
                batch.tube((x, y, z0 - 0.15), (x + lx, y + ly, z0 + height * 0.71),
                           0.25, 0.073, trunks, 7, True)
                branch_count = 8 if abs(x) < 210 else 5
                for j in range(branch_count):
                    angle = j * 2.39996 + rng.uniform(-0.24, 0.24)
                    r = rng.uniform(0.15, 0.29) * height
                    bx, by = x + lx + math.cos(angle) * r, y + ly + math.sin(angle) * r
                    bz = z0 + height * rng.uniform(0.66, 0.95)
                    batch.tube((x + lx * 0.52, y + ly * 0.52, z0 + height * 0.50),
                               (bx, by, bz), 0.057, 0.021, trunks, 5, True)
                    crown(batch, (bx, by, bz), (height * 0.125, height * 0.127, height * 0.150), rng,
                          rng.choice(leaves), 7, 3)
                    if j % 2 == 0:
                        crown(batch, (bx + math.cos(angle) * height * 0.09, by + math.sin(angle) * height * 0.08,
                                      bz - height * 0.19), (height * 0.091, height * 0.092, height * 0.225),
                              rng, rng.choice(leaves), 6, 3)
            batch.finish_colored(self.surface)

        edge = Batch("Reed beds beyond the stone quays", self.group)
        grass = [material(f"River grass {i}", c) for i, c in enumerate(("596847", "748057", "88865c", "667957"))]
        for _ in range(410):
            x = rng.choice((rng.uniform(-326, -145), rng.uniform(148, 490)))
            y = shore_y(x, rng.choice((-1, 1))) + rng.uniform(-0.68, 0.68)
            for _ in range(4):
                height = rng.uniform(0.34, 1.02)
                a = rng.random() * math.tau
                dx, dy = math.cos(a), math.sin(a)
                z = -0.47 + rng.uniform(-0.26, 0.29)
                start = (x + dx * 0.28, y + dy * 0.28, z)
                end = (x + dx * 0.51, y + dy * 0.47, z + height)
                edge.tube(start, end, 0.031, 0.006, rng.choice(grass), 3)
        edge.finish_colored(self.surface)

    def outer_land(self):
        rng = self.rng
        bankside = Batch("Outlying willow groves and trees at the bends", self.group)
        wood = material("Willow bark", "665845")
        canopy = [material(f"Outlying canopy {i}", c) for i, c in enumerate(("4a5a43", "607353", "697951", "7a8059"))]
        for ix in range(-68, 75):
            x = ix * 9.1 + rng.uniform(-3.8, 3.8)
            if abs(x) < 169:
                continue
            for row in range(12):
                side = 1 if row % 2 == 0 else -1
                offset = 22 + row * 6.2 + rng.uniform(-5.7, 5.7)
                y = shore_y(x, side) + side * offset
                density = clamp(0.47 + field(x, y, 0.038, 3.99) * 1.22) * (1 - smooth(422, 665, abs(x)))
                if rng.random() > density or (side > 0 and y > 7 and abs(x) < 472):
                    continue
                z = bank_height(x, side, offset)
                h = rng.uniform(3.9, 8.3)
                bankside.tube((x, y, z - 0.41), (x, y, z + h * 0.76), 0.11, 0.029, wood, 5)
                for i in range(3):
                    angle = i * 2.39996 + rng.uniform(-0.3, 0.3)
                    p = (x + math.cos(angle) * h * 0.14, y + math.sin(angle) * h * 0.13, z + h * (0.67 + 0.11 * i))
                    crown(bankside, p, (h * 0.25, h * 0.22, h * 0.23), rng, rng.choice(canopy), 6, 3)
        bankside.finish_colored(self.surface)

        rows = Batch("Allotments, field paths and woven boundaries", self.group)
        soils = [material(f"River field loam {i}", c) for i, c in enumerate(("645641", "746753", "807555", "6b6448"))]
        for i, (x, y, w, d, angle) in enumerate((
            (100, -106, 13, 10, -0.19), (118, -117, 13, 15, -0.03), (141, -106, 17, 13, 0.09),
            (113, -139, 14, 11, 0.08), (142, -135, 17, 15, 0.11), (161, -156, 14, 22, -0.17),
            (86, -157, 17, 14, 0.10), (47, -165, 19, 16, 0.07), (107, -167, 14, 17, -0.08),
            (-123, -105, 17, 16, 0.08), (-143, -127, 19, 18, 0.15), (-111, -151, 15, 16, -0.17),
            (-74, -167, 20, 11, -0.04), (-35, -158, 15, 15, 0.04))):
            base = max(0.05, apron_height(x, y))
            rows.box(x, y, base + 0.04, w, d, 0.1, soils[i % len(soils)], angle)
            c, s = math.cos(angle), math.sin(angle)
            for j in range(round(d / 1.2)):
                v = (j + 0.53) * 1.2 - d / 2
                u = rng.uniform(-0.37, 0.36)
                rows.box(x + u * c - v * s, y + u * s + v * c, base + 0.138, w * 0.93, 0.52, 0.12,
                         rng.choice(soils), angle)
                for k in range(round(w / 1.4)):
                    u = (k + 0.67) * 1.4 - w / 2
                    r = rng.uniform(0.13, 0.26)
                    rows.box(x + u * c - v * s, y + u * s + v * c, base + 0.22,
                             r * 2.2, 0.37, 0.16, self.seasonal[(i + k % 2 + 2) % len(self.seasonal)], angle)
            if i % 2 == 0:
                for j in range(round(w / 1.1)):
                    u = (j + 0.4) * 1.10 - w / 2
                    v = d / 2 + 0.12
                    pos = (x + u * c - v * s, y + u * s + v * c)
                    rows.tube((*pos, base), (*pos, base + 0.61), 0.045, 0.033, self.lumber, 5)
                    for h in (0.27, 0.49):
                        rows.tube((*pos, base + h), (pos[0] + 1.10 * c, pos[1] + 1.10 * s, base + h),
                                  0.031, 0.031, self.trim, 4)
        rows.finish_colored(self.surface)


def build():
    previous = bpy.data.collections.get(NAME)
    if previous is not None:
        data = {ob.data for ob in previous.all_objects if ob.type == 'MESH'}
        for ob in list(previous.all_objects):
            bpy.data.objects.remove(ob, do_unlink=True)
        bpy.data.collections.remove(previous)
        for mesh in data:
            if mesh.users == 0:
                bpy.data.meshes.remove(mesh)
    group = bpy.data.collections.new(NAME)
    bpy.context.scene.collection.children.link(group)
    town = Town(group)
    town.land()
    placed = town.buildings()
    town.streets(placed)
    town.market()
    town.cloth_yard()
    town.street_lamps()
    town.relight_existing()
    town.mill()
    town.wharves()
    town.planted_land(placed)
    town.outer_land()
    town.light_new_lanterns()
    old_water = bpy.data.objects.get("P2_water")
    if old_water:
        old_water.hide_set(True)
        old_water.hide_render = True
    bpy.context.view_layer.update()
    bpy.ops.wm.save_as_mainfile(filepath=str(EDITABLE), copy=True, compress=True)
    export_glb(group, OUTPUT, lights=True)
    return group


def refresh_effects():
    """Rebuild the wheel, water surface and lighting while retaining the edited town."""
    group = bpy.data.collections[NAME]
    for ob in list(group.objects):
        if ob.name in ("TownWaterwheel", "Mill race and axle supports", "TownRiverSurface") or ob.get("river_lamp"):
            data, kind = ob.data, ob.type
            bpy.data.objects.remove(ob, do_unlink=True)
            if data is not None and data.users == 0:
                if kind == 'MESH':
                    bpy.data.meshes.remove(data)
                elif kind == 'LIGHT':
                    bpy.data.lights.remove(data)
    town = Town(group)
    town.water_surface()
    town.mill()
    town.relight_existing()
    town.light_new_lanterns()
    bpy.context.view_layer.update()
    export_glb(group, OUTPUT, lights=True)
    return group


def publish():
    return publish_unit(OUTPUT, KEY)


if __name__ == "__main__":
    build()
