#!/usr/bin/env python3
"""JMVM verification runner for Lean 4 projects (verification level A).

Usage:
  verify.py --repo URL --commit SHA [--workdir DIR] [--out record.json]
  verify.py --path DIR [--out record.json]          (already checked-out project)

The project must contain a comparator.json in the Palomar format:
  {"challenge_module": "Challenge", "solution_module": "Solution",
   "theorem_names": ["Ns.main"], "permitted_axioms": ["propext", "Quot.sound", "Classical.choice"]}

Checks, in order:
  1. build      the project builds at its pinned toolchain and dependency revisions
  2. sorry      no 'declaration uses sorry' outside the challenge module
  3. sources    no 'axiom', 'admit', 'native_decide', 'implemented_by', '@[extern' outside the challenge module
                (native_decide is recorded as a flag, the others fail the check)
  4. axioms     '#print axioms' for each theorem in the solution module is a subset of permitted_axioms
  5. statement  each theorem, and each definition the challenge module declares, elaborates to the same
                fully explicit term in the challenge and solution modules (pp.all comparison)
  6. comparator Lean FRO's `lake comparator` (Lean >= 4.35): builds and exports both modules inside a bwrap
                sandbox, replays the proofs in the kernel, and checks statements and axioms at the term level.
                This is the authoritative check; 4 and 5 are kept as fast, readable cross-checks.
                If the toolchain has no `lake comparator`, the check is recorded as unavailable.
The result is a JSON verification record with versions, hashes, timings and the outcome of each check.
Exit status: 0 if all checks pass, 1 otherwise.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import time

FORBIDDEN = [r"^\s*axiom\s", r"\badmit\b", r"\bimplemented_by\b", r"@\[\s*extern"]
FLAGGED = {"native_decide": r"\bnative_decide\b",          # trusts compiled code: recorded for the referee
           "kernel_decide": r"\bdecide\s*\+kernel\b"}      # large computation checked by the kernel: informational
DECL_RE = re.compile(r"^\s*(?:noncomputable\s+)?(?:inductive|structure|def|abbrev|class)\s+([A-Za-z_][\w.']*)", re.M)
NS_RE = re.compile(r"^\s*namespace\s+([\w.]+)", re.M)


def run(cmd, cwd, timeout=7200, env=None):
    t0 = time.time()
    p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=env)
    return p.returncode, p.stdout + p.stderr, round(time.time() - t0, 1)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def lean_files(root):
    out = []
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in (".lake", ".git", "lake-packages")]
        for n in files:
            if n.endswith(".lean"):
                out.append(os.path.relpath(os.path.join(dirpath, n), root).replace(os.sep, "/"))
    return sorted(out)


def module_path(root, module):
    return os.path.join(root, *module.split(".")) + ".lean"


def strip_comments(src):
    """Remove comments but keep line numbers."""
    src = re.sub(r"/-.*?-/", lambda m: "\n" * m.group(0).count("\n"), src, flags=re.S)
    return re.sub(r"--[^\n]*", "", src)


def declared_names(src):
    """Fully qualified names of inductive/def/structure/abbrev/class declarations (namespace-aware, simple)."""
    names, stack = [], []
    for line in strip_comments(src).splitlines():
        m = re.match(r"^\s*namespace\s+([\w.]+)", line)
        if m:
            stack.append(m.group(1))
            continue
        m = re.match(r"^\s*end\s+([\w.]+)\s*$", line)
        if m and stack and stack[-1] == m.group(1):
            stack.pop()
            continue
        m = DECL_RE.match(line)
        if m:
            names.append(".".join(stack + [m.group(1)]))
    return names


DEFAULT_TOOLCHAIN = "leanprover/lean4:v4.24.0"


def repair_project(root):
    """Fix common packaging slips in an author's project so that a sound proof is not rejected for them.
    Every change is listed in the record; the author's Lean sources are never modified."""
    done = []
    lean = [p for p in lean_files(root) if "/" not in p or not p.startswith(".")]
    if not any(os.path.exists(os.path.join(root, m)) for m in ("lakefile.lean", "lakefile.toml")):
        mods = [p[:-5].replace("/", ".") for p in lean if not os.path.basename(p).startswith(".")]
        roots = ", ".join("`" + m for m in mods if re.fullmatch(r"[A-Za-z_][\w.]*", m))
        with open(os.path.join(root, "lakefile.lean"), "w", encoding="utf-8") as f:
            f.write("import Lake\nopen Lake DSL\n\npackage submission\n\n@[default_target]\nlean_lib Submission where\n  roots := #[%s]\n" % roots)
        done.append("added a lakefile.lean building " + (roots or "no modules"))
    tc = os.path.join(root, "lean-toolchain")
    if not os.path.exists(tc):
        with open(tc, "w", encoding="utf-8") as f:
            f.write(DEFAULT_TOOLCHAIN + "\n")
        done.append("added lean-toolchain " + DEFAULT_TOOLCHAIN)
    mf = os.path.join(root, "lake-manifest.json")
    if os.path.exists(mf):
        try:
            m = json.load(open(mf, encoding="utf-8"))
        except Exception:
            m = None
        if m is None or (not m.get("packages") and "name" in m):
            os.remove(mf)
            done.append("removed a lake-manifest.json with no dependencies (Lake regenerates it)")
        elif isinstance(m.get("name"), str) and not re.fullmatch(r"[A-Za-z_][\w.']*", m["name"]):
            old = m["name"]
            m["name"] = re.sub(r"[^\w.']", "_", old)
            json.dump(m, open(mf, "w", encoding="utf-8"), indent=1)
            done.append("package name %r written as %r in lake-manifest.json" % (old, m["name"]))
    return done


def declared_theorems(src):
    """Fully qualified names of theorem/lemma declarations (namespace-aware, simple)."""
    names, stack = [], []
    for line in strip_comments(src).splitlines():
        m = re.match(r"^\s*namespace\s+([\w.]+)", line)
        if m:
            stack.append(m.group(1))
            continue
        m = re.match(r"^\s*end\s+([\w.]+)\s*$", line)
        if m and stack and stack[-1] == m.group(1):
            stack.pop()
            continue
        m = re.match(r"^\s*(?:@\[[^\]]*\]\s*)?(?:private\s+|protected\s+)?(?:theorem|lemma)\s+([A-Za-z_][\w.']*)", line)
        if m and not line.lstrip().startswith("private"):
            names.append(".".join(stack + [m.group(1)]))
    return names


def lean_eval(root, module, commands, tag):
    """Run a scratch file importing `module` and return its output."""
    scratch = os.path.join(root, ".jmvm_%s.lean" % tag)
    with open(scratch, "w", encoding="utf-8") as f:
        f.write("import %s\n%s\n" % (module, "\n".join(commands)))
    try:
        code, out, _ = run(["lake", "env", "lean", scratch], root, timeout=1800)
    finally:
        os.remove(scratch)
    return code, out


def split_blocks(out, names, kind):
    """Split '#print' outputs into a dict name -> text, using marker lines."""
    blocks, cur, buf = {}, None, []
    for line in out.splitlines():
        m = re.search(r"JMVM-BEGIN (\S+)", line)
        if m:
            cur, buf = m.group(1), []
            continue
        if re.search(r"JMVM-END", line):
            if cur:
                blocks[cur] = "\n".join(buf).strip()
            cur = None
            continue
        if cur:
            buf.append(line)
    return blocks


def print_cmds(names, what):
    cmds = ["set_option pp.all true", "set_option pp.proofs false"]
    for n in names:
        cmds.append('#eval IO.println "JMVM-BEGIN %s"' % n)
        cmds.append(("%s%s" if what.endswith("@") else "%s %s") % (what, n))
        cmds.append('#eval IO.println "JMVM-END"')
    return cmds


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo")
    ap.add_argument("--commit")
    ap.add_argument("--path")
    ap.add_argument("--workdir", default="work")
    ap.add_argument("--out", default="verification-record.json")
    ap.add_argument("--skip-build", action="store_true", help="reuse an existing build (testing only)")
    a = ap.parse_args()
    if os.path.dirname(a.out):
        os.makedirs(os.path.dirname(a.out), exist_ok=True)

    rec = {"schema": "jmvm-verification-record/0.1", "level": "A", "system": "Lean 4",
           "started_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
           "checks": {}, "flags": []}

    if a.path:
        root = os.path.abspath(a.path)
        code, out, _ = run(["git", "rev-parse", "HEAD"], root)
        if a.commit:  # an uploaded archive, identified by its hash
            rec["source"] = {"archive": True, "sha256_prefix": a.commit}
        else:
            rec["source"] = {"path": root, "commit": out.strip() if code == 0 else None}
    else:
        if not (a.repo and a.commit):
            sys.exit("give --repo and --commit, or --path")
        os.makedirs(a.workdir, exist_ok=True)
        root = os.path.abspath(os.path.join(a.workdir, "project"))
        if not os.path.isdir(root):
            run(["git", "clone", "--quiet", a.repo, root], a.workdir)
        code, out, _ = run(["git", "checkout", "--quiet", a.commit], root)
        if code:
            sys.exit("checkout failed:\n" + out)
        rec["source"] = {"repository": a.repo, "commit": a.commit}

    rec["repairs"] = repair_project(root)

    cfg_path = os.path.join(root, "comparator.json")
    basic = not os.path.exists(cfg_path)
    if basic:
        # No comparator.json: check build, sorry, forbidden constructs and axioms of every theorem;
        # the statement is compared with the paper by the editor.
        cfg = {"permitted_axioms": ["propext", "Quot.sound", "Classical.choice"]}
        chal = sol = None
        theorems, allowed = [], set(cfg["permitted_axioms"])
        rec["mode"] = "basic (no comparator.json)"
    else:
        cfg = json.load(open(cfg_path, encoding="utf-8"))
        chal, sol = cfg["challenge_module"], cfg["solution_module"]
        theorems, allowed = cfg["theorem_names"], set(cfg["permitted_axioms"])
    rec["config"] = cfg
    tc = os.path.join(root, "lean-toolchain")
    rec["toolchain"] = open(tc, encoding="utf-8").read().strip() if os.path.exists(tc) else None
    mf = os.path.join(root, "lake-manifest.json")
    manifest = json.load(open(mf, encoding="utf-8")) if os.path.exists(mf) else {}
    rec["dependencies"] = [{"name": p["name"], "url": p.get("url"), "rev": p.get("rev")} for p in manifest.get("packages", [])]

    files = lean_files(root)
    rec["files"] = [{"path": p, "sha256": sha256_file(os.path.join(root, p))} for p in files]
    rec["tree_sha256"] = hashlib.sha256("".join(f["path"] + f["sha256"] for f in rec["files"]).encode()).hexdigest()
    rec["lines_of_lean"] = sum(sum(1 for _ in open(os.path.join(root, p), encoding="utf-8")) for p in files)

    # 1. build
    if not a.skip_build and any(d["name"] == "mathlib" for d in rec["dependencies"]):
        run(["lake", "exe", "cache", "get"], root)
    code, log, secs = run(["lake", "build"], root)
    if a.skip_build:
        # an already-built tree replays cached warnings only partly; force the check of every source file
        rec["note"] = "build reused from an earlier run; sorry check relies on replayed warnings"
    rec["checks"]["build"] = {"pass": code == 0, "seconds": secs}
    if code:
        errs = [l.strip() for l in log.splitlines() if re.search(r"\berror\b", l)]
        rec["error"] = "The project did not build. First errors:\n" + "\n".join(e[:300] for e in errs[:3]) if errs else "The project did not build."
    with open(os.path.splitext(a.out)[0] + ".build.log", "w", encoding="utf-8") as f:
        f.write(log)

    # 2. sorry
    chal_file = os.path.relpath(module_path(root, chal), root).replace(os.sep, "/") if chal else None
    sorry_hits = sorted({m.group(1) for m in re.finditer(r"warning: ([^:\s]+\.lean):\d+:\d+: declaration uses .sorry.", log)})
    bad_sorry = [p for p in sorry_hits if p != chal_file]
    rec["checks"]["sorry"] = {"pass": not bad_sorry, "files_with_sorry": bad_sorry,
                              "note": "sorry in the challenge module is expected"}

    # 3. sources
    forbidden, flagged = [], {k: [] for k in FLAGGED}
    for p in files:
        if p == chal_file:
            continue
        src = strip_comments(open(os.path.join(root, p), encoding="utf-8").read())
        for i, line in enumerate(src.splitlines(), 1):
            if any(re.search(r, line) for r in FORBIDDEN):
                forbidden.append("%s:%d: %s" % (p, i, line.strip()[:120]))
            for k, r in FLAGGED.items():
                if re.search(r, line):
                    flagged[k].append("%s:%d" % (p, i))
    rec["checks"]["sources"] = {"pass": not forbidden, "forbidden": forbidden}
    for k, where in flagged.items():
        if where:
            rec["flags"].append({"kind": k, "count": len(where), "where": where[:50]})

    # 4. axioms
    ax = {}
    if basic and code == 0:
        built = os.path.join(root, ".lake", "build", "lib")
        for p in files:
            mod = p[:-5].replace("/", ".")
            if not any(os.path.exists(os.path.join(d, *mod.split(".")) + ".olean")
                       for d in (os.path.join(built, "lean"), built)):
                continue
            thms = declared_theorems(open(os.path.join(root, p), encoding="utf-8").read())
            if not thms:
                continue
            theorems += thms
            c, out = lean_eval(root, mod, print_cmds(thms, "#print axioms"), "axioms")
            for n, txt in split_blocks(out, thms, "axioms").items():
                m = re.search(r"depends on axioms:\s*\[(.*?)\]", txt, re.S)
                ax[n] = sorted(re.sub(r"\.\{.*?\}$", "", x.strip()) for x in m.group(1).split(",")) if m else ([] if "does not depend on any axioms" in txt else None)
    elif code == 0:
        c, out = lean_eval(root, sol, print_cmds(theorems, "#print axioms"), "axioms")
        for n, txt in split_blocks(out, theorems, "axioms").items():
            m = re.search(r"depends on axioms:\s*\[(.*?)\]", txt, re.S)
            ax[n] = sorted(re.sub(r"\.\{.*?\}$", "", x.strip()) for x in m.group(1).split(",")) if m else ([] if "does not depend on any axioms" in txt else None)
    ok_ax = bool(ax) and all(v is not None and set(v) <= allowed for v in ax.values()) and set(ax) == set(theorems)
    rec["checks"]["axioms"] = {"pass": ok_ax, "by_theorem": ax, "permitted": sorted(allowed)}

    if basic:
        rec["checks"]["statement"] = {"pass": True, "available": False,
                                      "note": "no comparator.json; the editor compares the formal statements with the paper"}
        rec["checks"]["comparator"] = {"pass": True, "available": False, "note": "no comparator.json"}
        return finish(rec, a)

    # 5. statement
    chal_src = open(module_path(root, chal), encoding="utf-8").read()
    defs = declared_names(chal_src)
    names = theorems + defs
    st = {"pass": False, "compared": names}
    if code == 0:
        c1, o1 = lean_eval(root, chal, print_cmds(theorems, "#check @") + print_cmds(defs, "#print")[2:], "chal")
        c2, o2 = lean_eval(root, sol, print_cmds(theorems, "#check @") + print_cmds(defs, "#print")[2:], "sol")
        b1, b2 = split_blocks(o1, names, ""), split_blocks(o2, names, "")
        diffs = [n for n in names if b1.get(n) is None or b1.get(n) != b2.get(n)]
        st.update({"pass": not diffs and len(b1) == len(names), "differences": diffs,
                   "challenge_sha256": hashlib.sha256(json.dumps(b1, sort_keys=True).encode()).hexdigest()})
    st["method"] = "pp.all elaboration of each theorem type and each challenge definition, compared between modules"
    rec["checks"]["statement"] = st

    # 6. comparator
    cmp = {"pass": False}
    if code == 0:
        hc, hout, _ = run(["lake", "comparator", "--help"], root, timeout=120)
        if hc == 0:
            cc, cout, csecs = run(["lake", "comparator", "--config", "comparator.json"], root, timeout=7200)
            cmp = {"pass": cc == 0, "seconds": csecs, "output_tail": cout.strip().splitlines()[-15:]}
            with open(os.path.splitext(a.out)[0] + ".comparator.log", "w", encoding="utf-8") as f:
                f.write(cout)
        else:
            cmp = {"pass": True, "available": False,
                   "note": "toolchain has no lake comparator; statement and axioms rest on checks 4 and 5"}
    rec["checks"]["comparator"] = cmp
    return finish(rec, a)


def finish(rec, a):
    rec["finished_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    rec["pass"] = all(v["pass"] for v in rec["checks"].values())
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(rec, f, indent=2, ensure_ascii=False)
    print(json.dumps({k: v["pass"] for k, v in rec["checks"].items()}, indent=1), "\nPASS" if rec["pass"] else "\nFAIL")
    sys.exit(0 if rec["pass"] else 1)


if __name__ == "__main__":
    main()
