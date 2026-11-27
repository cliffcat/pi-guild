#!/usr/bin/env python3
"""按角色名后缀补 index.json 的 roleTools。

用法：python3 scripts/gen-roletools.py

规则见 references/schema.md。注意对命中的 key 是无条件覆盖——
手工改过的白名单会被抹回，要保留例外请在本脚本里加排除名单。
"""
import glob
import json
import os
import re
import tempfile

AGENT_DIR = os.environ.get("PI_CODING_AGENT_DIR") or os.path.expanduser("~/.pi/agent")
AGENTS = os.path.join(AGENT_DIR, "agents")
INDEX = os.path.join(AGENTS, "index.json")

LEAD = "read, grep, find, ls, bash, subagent, subagent_list"
READ = "read, grep, find, ls, bash"

# 手工例外：key -> 工具串。脚本不会覆盖这里列出的 key。
EXCEPTIONS = {
    # "my-team/sql-analyst": "read, grep, find, ls, bash, write",
}

lead_re = re.compile(r"-lead$")
review_re = re.compile(r"(reviewer|auditor|audit|investigator|analyst|officer)")


def main() -> int:
    if not os.path.exists(INDEX):
        print(f"找不到索引: {INDEX}")
        return 1

    d = json.load(open(INDEX, encoding="utf-8"))
    tools = d.setdefault("roleTools", {})
    before = len(tools)
    hit = 0

    for f in sorted(glob.glob(os.path.join(AGENTS, "*", "*.md"))):
        txt = open(f, encoding="utf-8").read()
        m = re.search(r"^name:\s*(\S+)", txt, re.M)  # 必须读 frontmatter 的 name
        if not m:
            print(f"跳过（无 name）: {f}")
            continue
        name = m.group(1).strip("\"'")
        team = os.path.basename(os.path.dirname(f))
        key = f"{team}/{name}"
        if key in EXCEPTIONS:
            continue
        if lead_re.search(name):
            tools[key] = LEAD
        elif review_re.search(name):
            tools[key] = READ
        else:
            continue  # 实现类：不配 = 全能力
        hit += 1

    fd, tmp = tempfile.mkstemp(dir=AGENTS, prefix=".index.", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(d, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp, INDEX)  # 原子替换：pi 随时可能在读

    print(f"匹配 {hit} 个角色，roleTools {before} → {len(tools)} 条")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
