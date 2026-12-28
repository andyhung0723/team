#!/bin/sh
set -eu
usage() {
  echo 'usage: sh scripts/team-hooks.sh print|plan|apply' >&2
  exit 1
}
mode=${1:-print}
case "$mode" in print | plan | apply) ;; *) usage ;; esac

here=$(CDPATH='' cd -P "$(dirname "$0")" && pwd)
hook=$(dirname "$here")/skills/team/scripts/claude-hook.ts
case "$hook" in
  *[\"\'\$\`\\]*) echo "路徑含有引號、\$ 或反斜線，無法寫進 hook：$hook" >&2; exit 1 ;;
esac
case "$hook" in "$HOME"/*) hook="\$HOME/${hook#"$HOME"/}" ;; esac
command="node \"$hook\""

if [ "$mode" = print ]; then
  node -e '
    const run = [{ type: "command", command: process.argv[1], timeout: 5 }];
    const hooks = {
      UserPromptSubmit: [{ hooks: run }],
      Stop: [{ hooks: run }],
      PreToolUse: [{ matcher: "^(Agent|Task)$", hooks: run }],
    };
    console.log(JSON.stringify({ hooks }, null, 2));
  ' "$command"
  exit 0
fi

manifest=$(realpath "${LOADOUT_MANIFEST:-$HOME/.config/agent-loadout/loadout.toml}")
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp "$(dirname "$manifest")"/*.toml "$stage/"
staged="$stage/$(basename "$manifest")"
cat > "$stage/team-hooks.block" <<BLOCK
[[hook]]
name = "team-claude"
events = ["UserPromptSubmit", "Stop"]
command = '$command'
timeout = 5
to = ["tool:claude"]

[[hook]]
name = "team-native-guard"
events = ["PreToolUse"]
matcher = "^(Agent|Task)$"
command = '$command'
timeout = 5
to = ["tool:claude"]
BLOCK

if grep -Eq '^name = "team-(claude|native-guard)"' "$manifest"; then
  tail -n "$(wc -l < "$stage/team-hooks.block")" "$manifest" | cmp -s - "$stage/team-hooks.block" || {
    echo '現有 Team Hook 與這份安裝不同，請先檢查 manifest，未覆寫。' >&2
    exit 1
  }
else
  { echo; cat "$stage/team-hooks.block"; } >> "$staged"
fi

set -- --only hook:team-claude --only hook:team-native-guard
loadout plan --manifest "$staged" "$@"
if [ "$mode" = apply ]; then
  cmp -s "$manifest" "$staged" || { echo; cat "$stage/team-hooks.block"; } >> "$manifest"
  loadout apply --manifest "$manifest" "$@"
  loadout plan --manifest "$manifest" "$@"
fi
