"""Align a local audio file with timestamped lyrics. See scripts/lyrics/README.md."""
import json
import os
import re
import subprocess
import sys
import unicodedata

import imageio_ffmpeg
import numpy as np
import onnxruntime as ort
import pykakasi
import ToJyutping
from hangul_romanize import Transliter
from hangul_romanize.rule import academic
from pypinyin import lazy_pinyin


# Token order of Meta MMS_FA (blank at 0, optional wildcard at 28).
VOCAB = {c: i for i, c in enumerate("-aienoutsrmkldghybpwcvjzf'qx")}
KOREAN = Transliter(academic)
JAPANESE = pykakasi.kakasi()
ROLE = re.compile(r"^([^:：\n]+?)\s*[:：]\s*")
ROLE_NAMES = {"银临", "aki", "女", "男", "合", "miko", "yumi", "若", "文", "合唱", "男声", "女声"}
ARTIST_SEPARATOR = re.compile(r"\s*[、,，;；/&＆+＋]\s*")
CHUNKS = re.compile(r"[A-Za-z0-9]+(?:['’][A-Za-z]+)*|[一-鿿ぁ-ヿ]+|.")
NUMBERS = {"20": "twenty", "30": "thirty", "60": "sixty", "61": "sixtyone"}


def japanese(text):
    # Leave kanji with a shared reading together. Separate kana and their small modifiers.
    for word in JAPANESE.convert(text):
        original, reading = word["orig"], word["hira"]
        if re.search("[一-鿿]", original):
            while len(original) > 1 and len(reading) > 1 and original[-1] == reading[-1]:
                original, reading = original[:-1], reading[:-1]
            yield original, "".join(t["hepburn"] for t in JAPANESE.convert(reading))
            original = word["orig"][len(original):]
        for kana in re.findall(".[ぁぃぅぇぉゃゅょァィゥェォャュョ]?[っッ]?", original):
            yield kana, "".join(t["hepburn"] for t in JAPANESE.convert(kana.rstrip("っッ")))


def readings(text, language):
    for chunk in CHUNKS.findall(text):
        if re.match("[A-Za-z0-9]", chunk):
            yield chunk, NUMBERS.get(chunk, chunk.lower().replace("’", "'"))
        elif re.match("[가-힣]", chunk):
            yield chunk, KOREAN.translit(chunk)
        elif re.match("[一-鿿ぁ-ヿ]", chunk):
            if language == "ja":
                yield from japanese(chunk)
            elif language == "yue":
                yield from ((char, sound or "") for char, sound in ToJyutping.get_jyutping_list(chunk))
            else:
                yield from zip(chunk, lazy_pinyin(chunk, errors=list), strict=True)
        else:
            yield chunk, ""


def singer_prefix(text, artists):
    """Keep a singer label in the displayed text without asking CTC to sing it."""
    role = ROLE.match(text)
    if not role:
        return None if re.search("[:：]", text) else ""
    for name in ARTIST_SEPARATOR.split(role[1].casefold()):
        if not name or name in {"词", "曲", "编", "作词", "作曲", "编曲", "和声", "混音"}:
            return None
        # 合唱的角色可能用姓或名字的末字。只在演唱者中找，避免把乐器和制作人员当成歌词。
        if name in ROLE_NAMES or name in artists:
            continue
        if re.fullmatch("[一-鿿]{1,3}", name) and any(name in artist for artist in artists):
            continue
        return None
    return role[0]


def prepare(lines, language, artist=""):
    if language == "auto":
        language = "ja" if any(re.search("[ぁ-んァ-ン]", line["text"]) for line in lines) else "zh"
    artists = ARTIST_SEPARATOR.split(artist.strip().casefold())
    rows = []
    for line in lines:
        text = line["text"]
        if line["time"] is None or not text or " - " in text or "未经授权" in text:
            continue
        prefix = singer_prefix(text, artists)
        if prefix is None or len(prefix) == len(text):
            continue
        units = []
        for token, raw in readings(text[len(prefix):], language):
            sound = re.sub("[^a-z']", "", unicodedata.normalize("NFKD", raw.lower()))
            if sound:
                units.append([prefix + token, sound])
                prefix = ""
            elif units:
                units[-1][0] += token
            else:
                prefix += token
        if units and "".join(unit[0] for unit in units) == text:
            rows.append({"lrc": line["time"], "text": text, "units": units})
    if not rows:
        raise ValueError("没有可用于逐字对齐的带时间轴原文")
    return rows


def emissions(session, waveform, size, margin):
    """Keep context on both sides of every chunk, but emit each 20 ms frame once."""
    count = len(waveform) // 320
    frames = []
    for a in range(0, count, size):
        b = min(count, a + size)
        start, end = max(0, a - margin), min(count, b + margin)
        clip = waveform[start * 320:end * 320 + 80]
        if len(clip) < (end - start) * 320 + 80:
            clip = np.pad(clip, (0, 80))
        probs = session.run(None, {"waveform": clip[None, :]})[0]
        frames.append(probs[0, a - start:b - start, :28].copy())
    result = np.concatenate(frames)
    if len(result) != count or not np.isfinite(result).all():
        raise ValueError("音频分析结果无效")
    return result


def align(em, rows):
    """Viterbi on the CTC graph with a soft timing prior at each LRC line start."""
    labels = [0]
    bounds, anchors = [], []
    for row in rows:
        anchors.append((len(labels), row["lrc"] * 50))
        for _, sound in row["units"]:
            start = len(labels)
            for char in sound:
                labels.extend([VOCAB[char], 0])
            bounds.append((start, len(labels) - 2))

    labels = np.array(labels)
    frames, states = len(em), len(labels)
    starts = np.array([a[0] for a in anchors])
    times = np.array([a[1] for a in anchors])
    spaces = np.r_[starts - 1, states - 1]
    cost = np.zeros(states, dtype=np.float32)
    for a, b in bounds:
        cost[a:b + 1] = .115
    blocked = (labels[2:] == labels[:-2]) | (labels[2:] == 0)
    trace = np.empty((frames, states), dtype=np.uint8)
    last = np.full(states, -np.inf, dtype=np.float32)
    last[0] = 0
    work = np.full((3, states), -np.inf, dtype=np.float32)
    for t, probs in enumerate(em):
        work[0] = last
        work[1, 1:] = last[:-1]
        work[2, 2:] = np.where(blocked, -np.inf, last[:-2])
        gap = abs(t - times)
        work[1:, starts] -= np.maximum(gap - 19, 0) * .21 + np.maximum(gap - 40, 0) * 1.6
        trace[t] = work.argmax(axis=0)
        last = work.max(axis=0) - cost + probs[labels]
        # Instrumentals or untranscribed backing vocals may occur between lines.
        last[spaces] += max(0, probs.max() - .44 - probs[0])
    state = states - 2 + last[-2:].argmax()
    if not np.isfinite(last[state]):
        raise ValueError("歌词与音频长度不匹配")
    path = np.empty(frames, int)
    for t in reversed(range(frames)):
        path[t] = state
        state -= trace[t, state]
    result = []
    for a, b in bounds:
        p, q = int(path.searchsorted(a)), int(path.searchsorted(b + 1))
        voiced = [em[f, labels[path[f]]] for f in range(p, q) if path[f] % 2]
        result.append((p, q, float(np.exp(voiced).mean())))
    return result


def combine(rows, first, second):
    """Two window sizes provide a stability check. The final path uses both estimates."""
    delta = np.array([abs(a[0] - b[0]) * 20 for a, b in zip(align(first, rows), align(second, rows))])
    combo = np.logaddexp(first, second) - np.float32(np.log(2))
    path = align(combo, rows)
    index = 0
    for row in rows:
        base = index
        units = row["units"]
        for j, (text, _) in enumerate(units):
            p, q, score = path[index]
            nxt = path[index + 1][0] if index + 1 < len(path) else len(combo)
            end = nxt if j < len(units) - 1 and nxt - q <= 30 else min(q + 12, nxt)
            units[j] = [text, p / 50, end / 50, score, int(delta[index])]
            index += 1
        active = combo[path[base][0]:path[index - 1][1]].argmax(1)
        issues = []
        if np.count_nonzero(active) < len(units) * .65:
            issues.append("人声线索少")
        if np.max(delta[base:index]) > 400 or np.mean(delta[base:index] > 200) >= .25:
            issues.append("两次定位不一致")
        if abs(units[0][1] - row["lrc"]) > .75:
            issues.append("句首偏移较大")
        if any(u[2] - u[1] < .059 for u in units):
            issues.append("字词时长过短")
        if any(v[1] - u[2] > 1.6 for u, v in zip(units, units[1:])):
            issues.append("句中长停顿")
        row["issues"] = issues
    return {"lines": rows, "duration": len(combo) / 50}


def main(audio, model):
    request = json.load(sys.stdin)
    rows = prepare(request["lines"], request["language"], request.get("artist") or "")
    buf = subprocess.check_output([
        imageio_ffmpeg.get_ffmpeg_exe(), "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
        "-i", audio, "-ac", "1", "-ar", "16000", "-f", "f32le", "-",
    ])
    waveform = np.frombuffer(buf, "<f4")
    opts = ort.SessionOptions()
    cpus = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count()
    opts.intra_op_num_threads = min(8, cpus or 1)
    opts.inter_op_num_threads = 1
    session = ort.InferenceSession(model, sess_options=opts, providers=["CPUExecutionProvider"])
    result = combine(rows, emissions(session, waveform, 700, 100), emissions(session, waveform, 521, 70))
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main(*sys.argv[1:])
