"""Install or remove only the Team Monitor blocks, preserving unrelated layout edits."""

import argparse
from datetime import datetime
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import NamedTemporaryFile

NAME = "team-monitor"
OPEN_ACTION = "mod.open:" + NAME
CLONE = """herdr-app do layout.clone '{"name":"main","as":"my-layout"}'"""
SIDEBAR_BLOCK = dict(
    id=NAME,
    type="block",
    content=dict(mod=NAME),
    size=dict(px=146),
    min=146,
    resizable=False,
)
PANEL_BLOCK = dict(
    id="context", type="block", content=dict(mod=NAME, props=dict(place="panel"))
)
SOURCE = Path(__file__).resolve().parent / "mods" / NAME
TEAM = Path(__file__).resolve().parents[2] / "skills/team/scripts/team.ts"
NODE_VERSION = 24
FILES = (
    "mod.json",
    "main.js",
    "alerts.js",
    "environment.js",
    "flow.js",
    "quota.js",
    "ui.js",
    "collector.py",
    "environment.py",
    "flow.py",
    "metrics.py",
    "progress.py",
    "quota.py",
)
# 面板用這個檔案找 node 和 Team，安裝時才知道內容
LINK = "team.json"
# Herdr 會在每個 mod 目錄自動產生的檔案
GENERATED = ("jsconfig.json", "gpui-kit.d.ts")


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temp.write(data)
    Path(temp.name).replace(path)


def read(path):
    return json.loads(path.read_bytes()) if path.exists() else {}


def target_layout(home, name):
    """要裝的版面。Herdr 啟動時會還原內建的版面，所以只裝在使用者自己的。"""
    name = name or read(home / "shared.json").get("layout", "main")
    path = home / "layouts" / (name + ".json")
    if "layout:" + name in read(home / "installed.json"):
        raise ValueError(
            f"{name} 是 Herdr 內建的版面，重新啟動就會還原。先複製一份再重跑：\n{CLONE}"
        )
    if not path.exists():
        raise ValueError("找不到版面 " + name)
    if not find(find(read(path), "sidebar") or {}, "sidebar-lists"):
        raise ValueError(
            f"版面 {name} 沒有 sidebar-lists，放不下面板。可以改用內建的 main 複製一份：\n{CLONE}"
        )
    return path


def team_link():
    """Herdr 的 PATH 不一定找得到 node，所以記下完整路徑。"""
    node = shutil.which("node")
    if not node:
        raise ValueError(f"找不到 Node，面板要用 {NODE_VERSION} 以上的讀 Team 流程")
    question = "JSON.stringify([process.versions.node, process.execPath])"
    answer = subprocess.run([node, "-p", question], capture_output=True, text=True)
    try:
        version, real = json.loads(answer.stdout)
    except ValueError:
        raise ValueError(f"{node} 無法執行：{answer.stderr.strip()}") from None
    if int(version.split(".")[0]) < NODE_VERSION:
        raise ValueError(f"{node} 是 {version}，換成 {NODE_VERSION} 以上再重跑")
    # 先用剛檢查過的那個，因為 PATH 裡的可能依資料夾換版本。升級後它會不見，才用 PATH 裡的
    return dict(node=list(dict.fromkeys([real, node])), script=str(TEAM))


def removals(directory):
    targets = [directory / name for name in (*FILES, LINK, *GENERATED)]
    return {target: None for target in targets if target.exists()}


def find(node, identity):
    if node.get("id") == identity:
        return node
    found = (find(child, identity) for child in node.get("children", []))
    return next(filter(None, found), None)


def place(items, block, owned, remove):
    """已經裝過就在原位置更新，沒有就加在最後。"""
    ours = [i for i, item in enumerate(items) if owned(item)]
    kept = [item for i, item in enumerate(items) if i not in ours]
    if not remove:
        kept.insert(ours[0] if ours else len(kept), block)
    return kept


def update_sidebar(layout, remove):
    sidebar = find(layout, "sidebar")
    if sidebar and "children" in sidebar:
        owned = lambda item: item.get("id") == NAME
        sidebar["children"] = place(sidebar["children"], SIDEBAR_BLOCK, owned, remove)


def update_panel(layout, remove):
    """沒有右側面板，或 context 已經是別人的面板，就不動。"""
    stack = find(layout, "panel-body")
    if not stack or "children" not in stack:
        return
    mod = lambda item: (item.get("content") or {}).get("mod")
    owned = lambda item: item.get("id") == "context" and mod(item) == NAME
    items = stack["children"]
    if any(item.get("id") == "context" and not owned(item) for item in items):
        return
    stack["children"] = place(items, PANEL_BLOCK, owned, remove)
    if remove and stack.get("active") == "context" and stack["children"]:
        stack["active"] = stack["children"][0]["id"]


def remove_keys(path):
    """拿掉指向面板的快捷鍵。"""
    sections = read(path)
    kept = {
        name: (
            {key: action for key, action in keys.items() if action != OPEN_ACTION}
            if isinstance(keys, dict)
            else keys
        )
        for name, keys in sections.items()
    }
    return {path: encode(kept)} if kept != sections else {}


def encode(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()


def install(home, name=None, remove=False, dry_run=False):
    paths = (
        sorted((home / "layouts").glob("*.json"))
        if remove
        else [target_layout(home, name)]
    )
    destination = home / "mods" / NAME
    changes = {}
    if not remove:
        sources = {file: (SOURCE / file).read_bytes() for file in FILES}
        sources[LINK] = encode(team_link())
        for file, source in sources.items():
            target = destination / file
            if source != (target.read_bytes() if target.exists() else None):
                changes[target] = source
    originals = {path: path.read_bytes() for path in paths}
    for path, original in originals.items():
        layout = json.loads(original)
        update_sidebar(layout, remove)
        update_panel(layout, remove)
        if layout != json.loads(original):
            changes[path] = encode(layout)
    # 版面不再用面板之後才刪檔，Herdr 不會讀到缺檔的 mod
    if remove:
        changes.update(remove_keys(home / "keys.json"))
        changes.update(removals(destination))
    for target in (destination, *changes):
        if target.is_symlink():
            raise ValueError("請先確認符號連結 " + str(target))
    if not changes or dry_run:
        return list(changes)
    backup = (
        home / "backups" / (NAME + "-" + datetime.now().strftime("%Y%m%d-%H%M%S-%f"))
    )
    old = {p: p.read_bytes() if p.exists() else None for p in changes}
    for target, data in old.items():
        if data is not None:
            write(backup / target.relative_to(home), data)
    if any(path.read_bytes() != original for path, original in originals.items()):
        raise ValueError("版面已變更，請重試")
    applied = []
    try:
        for target, data in changes.items():
            if data is None:
                target.unlink()
            else:
                write(target, data)
            applied.append(target)
    except Exception:
        for target in reversed(applied):
            if old[target] is None:
                target.unlink(missing_ok=True)
            else:
                write(target, old[target])
        raise
    if remove and destination.exists() and not any(destination.iterdir()):
        destination.rmdir()
    return applied


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", type=Path, default=Path.home() / ".config/herdr-app")
    target = parser.add_mutually_exclusive_group()
    target.add_argument("--layout", help="要裝的版面，預設是 Herdr 目前用的")
    target.add_argument("--remove", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    try:
        changed = install(args.home, args.layout, args.remove, args.dry_run)
    except ValueError as error:
        sys.exit(str(error))
    print("\n".join(map(str, changed)) or "No changes")
