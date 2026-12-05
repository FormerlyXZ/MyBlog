# -*- coding: utf-8 -*-
"""把 Blender 场景按"资产单元"合并导出成 GLB + manifest.json。

和 export_p2_boats.py 的差别：船是"一件道具带 pivot"，场景是"一大块世界"，
所以这里**不搬原点**（世界原点就在 (0,0,0)），three.js 里直接放在原点即可。

    import export_p2_scene as S
    S.export_all()                 # 全量
    S.export_one("arc_bridge")     # 单个（调试用）

产物：
    assets-src/archive/glb/scene/arc_<unit>_lod0.glb
    assets-src/archive/glb/scene/manifest.json

分配规则（v0.32 修正）：
    1. 先按**集合**整体归属——城楼的窗纸叫 W1_B_0_paper、地基叫 GATE_podium_*，
       靠名字前缀一定会漏；集合是权威的。
    2. 再在 ARC_SCENERY 里按前缀细分。
    3. 剩下的全部落到 arc_misc 并打印出来，**绝不静默丢弃**。
"""
import json
import os
import time

import bpy
import build_alpine
import build_gate_transition
import build_hinterland
import build_riverfront

OUT_DIR = r"E:/AI Program/MyBlog/assets-src/archive/glb/scene"

# 集合整体归属
COLLECTION_UNITS = [
    ("arc_tower", ("ARC_TOWER",)),
    ("arc_gate", ("ARC_GATE",)),
    ("arc_interior", ("ARC_CORRIDOR", "ARC_BAY_WINDOW", "ARC_BAY_SOLID", "ARC_BAY_SOLID_B",
                      "ARC_ENTRY", "ARC_END", "ARC_CARPET", "ARC_FLOOR",
                      "PROP_C01", "PROP_C02", "PROP_C03", "PROP_C04", "PROP_C05", "PROP_C06")),
]

# ARC_SCENERY 内部按前缀细分（按顺序匹配，第一个命中的生效）
PREFIX_UNITS = [
    ("arc_bridge", ("P2_bridge_",)),
    ("arc_ground", ("P2_plaza", "P2_tongue", "P2_revet", "P2_bank", "P2_riverbed")),
    ("arc_town", ("P2_life_h", "P2_life_gable", "P2_win_")),
    ("arc_trees", ("P2_life_tree_",)),
    ("arc_reeds", ("P2_life_reed",)),
    ("arc_props", ("P2_life_dk", "P2_life_post", "P2_life_lan", "P2_beacon", "P2_life_crate",
                   "P2_life_barrel", "P2_life_bench", "P2_life_stone", "P2_life_")),
    ("arc_far", ("P2_karst", "P2_ridge", "P2_rock", "P2_far", "P2_hill", "P2_mtn")),
]

ORDER = ([k for k, _ in COLLECTION_UNITS] + [k for k, _ in PREFIX_UNITS] + ["arc_misc"])

# 不进 GLB 的（three.js 自己画 / 预览地板 / 船单独导过）
SKIP_PREFIX = ("P2_boat_", "P2_water", "STAGE_", "GATE_leaf")


def _ok(ob):
    if ob.type != "MESH" or ob.hide_render:
        return False
    independent = (build_hinterland.NAME, build_riverfront.NAME, build_alpine.FOREST, build_gate_transition.NAME)
    if any(c.name in independent for c in ob.users_collection):
        return False
    return not ob.name.startswith(SKIP_PREFIX)


def assign():
    """返回 {物体名: 单元}，保证每个网格都有归属。"""
    taken = {}
    for key, colls in COLLECTION_UNITS:
        for cname in colls:
            coll = bpy.data.collections.get(cname)
            if coll is None:
                continue
            for ob in coll.objects:
                if _ok(ob) and ob.name not in taken:
                    taken[ob.name] = key

    coll = bpy.data.collections.get("ARC_SCENERY")
    if coll:
        for ob in coll.objects:
            if not _ok(ob) or ob.name in taken:
                continue
            for key, prefixes in PREFIX_UNITS:
                if any(ob.name.startswith(p) for p in prefixes):
                    taken[ob.name] = key
                    break

    # 兜底：任何还没归属的网格都进 arc_misc，并打印出来
    misc = []
    for ob in bpy.data.objects:
        if _ok(ob) and ob.name not in taken:
            taken[ob.name] = "arc_misc"
            misc.append(ob.name)
    if misc:
        print("[SCENE] arc_misc 兜底 %d 个：%s%s" % (len(misc), misc[:8], "…" if len(misc) > 8 else ""))
    return taken


def join_objects(objs, name):
    """复制一份再合并，绝不碰原始对象。"""
    bpy.ops.object.select_all(action="DESELECT")
    for ob in objs:
        ob.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.duplicate(linked=False)
    dup = [o for o in bpy.context.selected_objects]
    bpy.context.view_layer.objects.active = dup[0]
    if len(dup) > 1:
        bpy.ops.object.join()
    joined = bpy.context.view_layer.objects.active
    joined.name = name
    joined.data.name = name + "_mesh"
    return joined


def prep(ob):
    """三角化 + 清理：不用 ops（合并后的大网格走 edit-mode 会静默丢面）。"""
    import bmesh

    bpy.ops.object.select_all(action="DESELECT")
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    me = ob.data
    me.validate(verbose=False)
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.triangulate(bm, faces=bm.faces[:], quad_method="BEAUTY", ngon_method="BEAUTY")
    bm.to_mesh(me)
    bm.free()
    me.validate(verbose=False)
    me.update()
    me.calc_loop_triangles()
    return len(me.loop_triangles)


def export_one(key, taken=None, dry_run=False):
    if taken is None:
        taken = assign()
    objs = [bpy.data.objects[n] for n, k in taken.items() if k == key and n in bpy.data.objects]
    if not objs:
        print("[SCENE] %-12s SKIP (0 objects)" % key)
        return None
    joined = join_objects(objs, key)
    tris = prep(joined)
    mats = len(joined.data.materials)
    path = os.path.join(OUT_DIR, key + "_lod0.glb")
    if not dry_run:
        bpy.ops.object.select_all(action="DESELECT")
        joined.select_set(True)
        bpy.context.view_layer.objects.active = joined
        bpy.ops.export_scene.gltf(
            filepath=path, export_format="GLB", use_selection=True,
            export_apply=True, export_yup=True, export_draco_mesh_compression_enable=True,
            export_draco_mesh_compression_level=6,
            export_image_format="JPEG", export_jpeg_quality=86,
            export_normals=True, export_tangents=False,
            export_texcoords=True, export_materials="EXPORT",
        )
        size = os.path.getsize(path)
        print("[SCENE] %-12s %6d objs %7d tris %2d mats %6.2f MB" % (
            key, len(objs), tris, mats, size / 1048576))
    else:
        print("[SCENE] %-12s %6d objs %7d tris (dry)" % (key, len(objs), tris))
        size = 0
    bpy.data.objects.remove(joined, do_unlink=True)
    return dict(key=key, tris=tris, mats=mats, bytes=size, objects=len(objs),
                file=key + "_lod0.glb")


def export_all(dry_run=False):
    os.makedirs(OUT_DIR, exist_ok=True)
    taken = assign()
    print("[SCENE] 网格总数 %d，已分配 %d" % (
        len([o for o in bpy.data.objects if _ok(o)]), len(taken)))
    units = []
    for key in ORDER:
        r = export_one(key, taken=taken, dry_run=dry_run)
        if r:
            units.append(r)
    if build_hinterland.OUTPUT.is_file():
        units.append(build_hinterland.manifest_entry())
    if build_riverfront.OUTPUT.is_file():
        units.append(build_hinterland.manifest_entry(build_riverfront.OUTPUT, build_riverfront.KEY))
    if build_alpine.TREES.is_file():
        units.append(build_hinterland.manifest_entry(build_alpine.TREES, build_alpine.KEY))
    total = sum(u["tris"] for u in units)
    print("[SCENE] TOTAL %d units, %d tris, %.2f MB" % (
        len(units), total, sum(u["bytes"] for u in units) / 1048576))
    man = dict(version=2, build=int(time.time()), units=units, total_tris=total,
               note="世界坐标；three.js 直接放原点。arc_misc 是兜底单元。")
    with open(os.path.join(OUT_DIR, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(man, f, ensure_ascii=False, indent=2)
    return man

# ---------------------------------------------------------------- 城门（可动）
def export_doors():
    """两扇门单独导出，pivot 放在各自的铰链竖轴上，运行时绕 Y 轴转即可开合。"""
    import mathutils

    out = []
    for name, hinge_x in (("GATE_leaf_L", None), ("GATE_leaf_R", None)):
        ob = bpy.data.objects.get(name)
        if ob is None:
            continue
        bpy.context.view_layer.update()          # 否则改过 location 后 bound_box 还是旧的
        pts = [ob.matrix_world @ mathutils.Vector(c) for c in ob.bound_box]
        lo = [min(p[i] for p in pts) for i in range(3)]
        hi = [max(p[i] for p in pts) for i in range(3)]
        hx = lo[0] if name.endswith("_L") else hi[0]
        pivot = mathutils.Vector((hx, (lo[1] + hi[1]) / 2, lo[2]))
        key = "arc_gate_door_%s" % name[-1]

        bpy.ops.object.select_all(action="DESELECT")
        ob.select_set(True)
        bpy.context.view_layer.objects.active = ob
        bpy.ops.object.duplicate(linked=False)
        dup = bpy.context.view_layer.objects.active
        dup.name = key
        dup.data.name = key + "_mesh"
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
        bpy.context.scene.cursor.location = pivot
        bpy.ops.object.origin_set(type="ORIGIN_CURSOR")
        prep(dup)
        path = os.path.join(OUT_DIR, key + "_lod0.glb")
        bpy.ops.object.select_all(action="DESELECT")
        dup.select_set(True)
        bpy.context.view_layer.objects.active = dup
        bpy.ops.export_scene.gltf(
            filepath=path, export_format="GLB", use_selection=True,
            export_apply=True, export_yup=True, export_draco_mesh_compression_enable=True,
            export_draco_mesh_compression_level=6,
            export_image_format="JPEG", export_jpeg_quality=86,
            export_normals=True, export_tangents=False,
            export_texcoords=True, export_materials="EXPORT",
        )
        size = os.path.getsize(path)
        print("[SCENE] %-18s %6.2f MB  pivot (%.2f, %.2f, %.2f)" % (key, size / 1048576, pivot.x, pivot.y, pivot.z))
        out.append(dict(key=key, bytes=size, file=key + "_lod0.glb",
                        pivot=[round(pivot.x, 3), round(pivot.y, 3), round(pivot.z, 3)]))
        bpy.data.objects.remove(dup, do_unlink=True)
    return out
