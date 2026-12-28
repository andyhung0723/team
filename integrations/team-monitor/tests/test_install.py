import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
INSTALL = BASE / "install.py"
sys.path.insert(0, str(BASE))
import install as installer


def block(identity, mod):
    return dict(id=identity, type="block", content=dict(mod=mod))


def layout(panel=("files", "changes")):
    return dict(
        id="root",
        type="row",
        children=[
            dict(
                id="sidebar",
                type="column",
                children=[dict(id="sidebar-lists", type="column", children=[])],
            ),
            dict(
                id="panel-body",
                type="stack",
                active="files",
                children=[block(name, name) for name in panel],
            ),
        ],
    )


class InstallTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.write("installed.json", {"layout:main": {}, "layout:terminals": {}})
        self.write("layouts/main.json", layout())
        self.write("layouts/terminals.json", dict(id="root", type="row", children=[]))
        self.write("layouts/mine.json", layout())
        self.write("layouts/other.json", layout())
        self.show("mine")

    def write(self, name, value):
        path = self.home / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value))

    def show(self, name):
        self.write("shared.json", dict(layout=name))

    def run_install(self, *options):
        return subprocess.run(
            [sys.executable, "-B", str(INSTALL), "--home", str(self.home), *options],
            capture_output=True,
            text=True,
        )

    def install(self, *options):
        result = self.run_install(*options)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def refuse(self, *options):
        before = self.files()
        result = self.run_install(*options)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(self.files(), before)
        return result.stderr

    def files(self):
        return {p: p.read_bytes() for p in self.home.rglob("*") if p.is_file()}

    def children(self, name, index):
        root = json.loads((self.home / f"layouts/{name}.json").read_text())
        return [child["id"] for child in root["children"][index]["children"]]

    def sidebar(self, name):
        return self.children(name, 0)

    def panel(self, name):
        return self.children(name, 1)

    def test_裝在目前用的版面(self):
        self.install()
        self.assertEqual(self.sidebar("mine"), ["sidebar-lists", "team-monitor"])
        self.assertEqual(self.panel("mine"), ["files", "changes", "context"])
        self.assertEqual(self.sidebar("other"), ["sidebar-lists"])
        self.assertTrue((self.home / "mods/team-monitor/main.js").exists())
        self.assertEqual(self.install(), "No changes\n")

    def test_重裝時留在原位置_改過的檔案換成新的(self):
        self.install()
        path = self.home / "layouts/mine.json"
        moved = json.loads(path.read_text())
        blocks = moved["children"][0]["children"]
        blocks.reverse()
        blocks[0]["size"] = dict(px=10)
        self.write("layouts/mine.json", moved)
        script = self.home / "mods/team-monitor/main.js"
        script.write_text("old")
        self.install()
        self.assertEqual(self.sidebar("mine"), ["team-monitor", "sidebar-lists"])
        self.assertNotEqual(script.read_text(), "old")
        self.assertEqual(self.install(), "No changes\n")

    def test_蓋掉的檔案會備份_預覽不寫入(self):
        before = self.files()
        self.assertIn("layouts/mine.json", self.install("--dry-run"))
        self.assertEqual(self.files(), before)
        self.install()
        (backup,) = self.home.glob("backups/*/layouts/mine.json")
        self.assertEqual(backup.read_bytes(), before[self.home / "layouts/mine.json"])

    def test_每個模組檔案都會安裝(self):
        files = {p.name for p in installer.SOURCE.glob("[!.]*.*") if p.is_file()}
        self.assertEqual(set(installer.FILES), files - set(installer.GENERATED))

    def test_可以指定別的版面(self):
        self.install("--layout", "other")
        self.assertEqual(self.sidebar("other"), ["sidebar-lists", "team-monitor"])
        self.assertEqual(self.sidebar("mine"), ["sidebar-lists"])

    def test_內建的版面會被還原_先請使用者複製一份(self):
        clone = """herdr-app do layout.clone '{"name":"main","as":"my-layout"}'"""
        self.show("main")
        self.assertIn(clone, self.refuse())
        self.show("terminals")
        self.assertIn(clone, self.refuse())
        (self.home / "shared.json").unlink()
        self.assertIn(clone, self.refuse("--dry-run"))

    def test_版面放不下或不存在時說是哪一個(self):
        self.write("layouts/bare.json", dict(id="root", type="row", children=[]))
        self.assertIn("bare", self.refuse("--layout", "bare"))
        self.assertIn("missing", self.refuse("--layout", "missing"))

    def test_右側的_context_是別的面板就不動(self):
        theirs = layout()
        theirs["children"][1]["children"].append(block("context", "someone-else"))
        self.write("layouts/mine.json", theirs)
        self.install()
        after = json.loads((self.home / "layouts/mine.json").read_text())
        self.assertEqual(after["children"][1], theirs["children"][1])
        self.assertEqual(self.sidebar("mine"), ["sidebar-lists", "team-monitor"])

    def test_移除時每個版面和快捷鍵都清掉(self):
        keys = {"global": {"alt-u": "mod.open:team-monitor", "alt-t": "tab.new"}}
        self.write("keys.json", keys)
        before = self.files()
        self.install()
        self.install("--layout", "other")
        self.show("main")
        self.install("--remove")
        for name in ("mine", "other"):
            self.assertEqual(self.sidebar(name), ["sidebar-lists"])
            self.assertEqual(self.panel(name), ["files", "changes"])
        self.assertFalse((self.home / "mods/team-monitor").exists())
        left = json.loads((self.home / "keys.json").read_text())
        self.assertEqual(left, {"global": {"alt-t": "tab.new"}})
        main = self.home / "layouts/main.json"
        self.assertEqual(main.read_bytes(), before[main])

    def test_移除時不刪別人放的檔案_正在看的面板換成第一個(self):
        self.install()
        path = self.home / "layouts/mine.json"
        showing = json.loads(path.read_text())
        showing["children"][1]["active"] = "context"
        self.write("layouts/mine.json", showing)
        self.write("mods/team-monitor/notes.txt", "mine")
        self.install("--remove")
        self.assertEqual(json.loads(path.read_text()), layout())
        left = [p.name for p in (self.home / "mods/team-monitor").iterdir()]
        self.assertEqual(left, ["notes.txt"])

    def test_移除時略過沒裝過的版面(self):
        plain = dict(
            id="root",
            children=[block("sidebar", "mine"), dict(id="panel-body", type="stack")],
        )
        self.write("layouts/plain.json", plain)
        self.install()
        self.install("--remove")
        after = json.loads((self.home / "layouts/plain.json").read_text())
        self.assertEqual(after, plain)

    def test_做到一半失敗就全部還原(self):
        self.install()
        before = self.files()
        broken = self.home / "mods/team-monitor" / installer.FILES[-1]
        real = Path.unlink

        def fail(path, *args, **kwargs):
            if path == broken:
                raise OSError("busy")
            real(path, *args, **kwargs)

        with patch.object(Path, "unlink", fail), self.assertRaises(OSError):
            installer.install(self.home, remove=True)
        after = {p: data for p, data in self.files().items() if p in before}
        self.assertEqual(after, before)


if __name__ == "__main__":
    unittest.main()
