import unittest

from align import prepare


class SingerTests(unittest.TestCase):
    def test_singer_labels_are_visible_but_not_sung(self):
        artist = "古巨基、刘涛、周杰、黄晓明、黄奕、马伊琍"
        labels = ["古：", "刘:", "周：", "马：", "奕：", "明：", "合：", "刘涛：", "古 / 刘： "]
        lines = [{"text": label + "星空", "time": i} for i, label in enumerate(labels)]
        rows = prepare(lines, "auto", artist)
        self.assertEqual(len(rows), len(labels))
        for label, row in zip(labels, rows):
            self.assertEqual(row["units"], [[label + "星", "xing"], ["空", "kong"]])

    def test_skip_credits_and_empty_labels(self):
        lines = [{"text": text, "time": i} for i, text in enumerate([
            "词：刘涛", "作曲：古巨基", "鼓：刘涛", "刘：", "合：", "OP: Studio", "刘：星空",
        ])]
        self.assertEqual([r["text"] for r in prepare(lines, "auto", "刘涛;古巨基")], ["刘：星空"])


if __name__ == "__main__":
    unittest.main()
