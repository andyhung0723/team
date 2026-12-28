"""Install or remove only the Team Monitor blocks, preserving unrelated layout edits."""

import argparse
from contextlib import closing
from datetime import datetime
import json
from pathlib import Path
import sqlite3
from tempfile import NamedTemporaryFile

NAME = "team-monitor"
LEGACY_NAME = "session-usage"
LEGACY_CACHE = "herdr-usage"
DATABASE = "usage-v1.sqlite"
OLD_PANEL = "enhanced-agent-context"
OLD_ACTION = "mod.open:" + OLD_PANEL
NEW_ACTION = "mod.open:" + NAME
SIDEBAR_BLOCK = dict(
    id=NAME,
    type="block",
    content=dict(mod=NAME),
    size=dict(px=146),
    min=146,
    resizable=False,
)
# 沿用舊 Agent 面板的 id，右側按鈕和每個 Workspace 記住的選擇才接得上
PANEL_BLOCK = dict(
    id="context", type="block", content=dict(mod=NAME, props=dict(place="panel"))
)
SOURCE = Path(__file__).resolve().parent / "mods" / NAME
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
    "quota.py",
)
# Herdr 會在每個 mod 目錄自動產生的檔案
GENERATED = ("jsconfig.json", "gpui-kit.d.ts")
REPLACED = {
    LEGACY_NAME: FILES + GENERATED,
    OLD_PANEL: GENERATED
    + (
        "mod.json",
        "main.js",
        "collector.js",
        "collector.py",
        "corner-down-right.svg",
        "refresh.svg",
        "target.svg",
        "x.svg",
    ),
}


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temp.write(data)
    Path(temp.name).replace(path)


def removals(directory, names=FILES + GENERATED):
    if directory.is_symlink():
        raise ValueError("請先確認符號連結 " + str(directory))
    targets = [directory / name for name in names]
    return {target: None for target in targets if target.exists()}


def find(node, identity):
    if node.get("id") == identity:
        return node
    found = (find(child, identity) for child in node.get("children", []))
    return next(filter(None, found), None)


def place(items, block, owned, remove):
    """換掉原位置上的舊面板，沒有就加在最後。"""
    ours = [i for i, item in enumerate(items) if owned(item)]
    kept = [item for i, item in enumerate(items) if i not in ours]
    if not remove:
        kept.insert(ours[0] if ours else len(kept), block)
    return kept


def update_sidebar(layout, remove):
    sidebar = find(layout, "sidebar")
    if not sidebar or not find(sidebar, "sidebar-lists"):
        raise ValueError("main-popup 缺少 sidebar-lists")
    owned = lambda item: item.get("id") in (NAME, LEGACY_NAME)
    sidebar["children"] = place(sidebar["children"], SIDEBAR_BLOCK, owned, remove)


def update_panel(layout, remove):
    """沒有右側面板，或 context 已經是別人的面板，就不動。"""
    stack = find(layout, "panel-body")
    if not stack:
        return
    mod = lambda item: (item.get("content") or {}).get("mod")
    ours = (NAME,) if remove else (NAME, OLD_PANEL)
    owned = lambda item: item.get("id") == "context" and mod(item) in ours
    items = stack["children"]
    if any(item.get("id") == "context" and not owned(item) for item in items):
        return
    stack["children"] = place(items, PANEL_BLOCK, owned, remove)
    if remove and stack.get("active") == "context" and stack["children"]:
        stack["active"] = stack["children"][0]["id"]


def update_keys(path, remove):
    """快捷鍵跟著換到新面板，移除時一起拿掉。"""
    if not path.exists():
        return {}
    original = path.read_bytes()
    sections = json.loads(original)
    for keys in sections.values():
        if not isinstance(keys, dict):
            continue
        for key, action in list(keys.items()):
            if remove and action == NEW_ACTION:
                del keys[key]
            elif not remove and action == OLD_ACTION:
                keys[key] = NEW_ACTION
    if sections == json.loads(original):
        return {}
    if path.is_symlink():
        raise ValueError("請先確認符號連結 " + str(path))
    return {path: encode(sections)}


def encode(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()


def install(home, remove=False, dry_run=False):
    path = home / "layouts/main-popup.json"
    original = path.read_bytes()
    layout = json.loads(original)
    update_sidebar(layout, remove)
    update_panel(layout, remove)
    destination = home / "mods" / NAME
    changes = {}
    if remove:
        changes.update(removals(destination))
    else:
        for name in FILES:
            target = destination / name
            source = (SOURCE / name).read_bytes()
            if target.is_symlink() or destination.is_symlink() or path.is_symlink():
                raise ValueError("請先確認符號連結 " + str(target))
            if source != (target.read_bytes() if target.exists() else None):
                changes[target] = source
    if layout != json.loads(original):
        changes[path] = encode(layout)
    changes.update(update_keys(home / "keys.json", remove))
    # 版面改用新面板之後才刪舊檔，Herdr 不會讀到缺檔的 mod
    for name, files in REPLACED.items():
        if name == LEGACY_NAME or not remove:
            changes.update(removals(home / "mods" / name, files))
    if not changes or dry_run:
        return list(changes)
    backup = (
        home / "backups" / (NAME + "-" + datetime.now().strftime("%Y%m%d-%H%M%S-%f"))
    )
    old = {p: p.read_bytes() if p.exists() else None for p in changes}
    for target, data in old.items():
        if data is not None:
            write(backup / target.relative_to(home), data)
    if original != path.read_bytes():
        raise RuntimeError("版面已變更，請重試")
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
    for directory in (destination, *(home / "mods" / name for name in REPLACED)):
        if directory.exists() and not any(directory.iterdir()):
            directory.rmdir()
    return applied


def copy_bindings(cache):
    """沿用舊面板的手動綁定與統計。舊檔保留，移除與否由使用者決定。"""
    old = cache / LEGACY_CACHE / DATABASE
    new = cache / NAME / DATABASE
    if new.exists() or not old.exists():
        return
    new.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temp = new.with_suffix(".tmp")
    temp.unlink(missing_ok=True)
    temp.touch(mode=0o600)
    with (
        closing(sqlite3.connect(old)) as source,
        closing(sqlite3.connect(temp)) as target,
    ):
        source.backup(target)
    temp.replace(new)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", type=Path, default=Path.home() / ".config/herdr-app")
    parser.add_argument("--remove", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if not args.remove and not args.dry_run:
        copy_bindings(Path.home() / ".cache")
    changed = install(args.home, args.remove, args.dry_run)
    print("\n".join(map(str, changed)) or "No changes")
