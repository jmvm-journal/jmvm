#!/usr/bin/env python3
"""Publish accepted submissions: fetch the queue from the API, build article pages, commit, report back.

Runs in GitHub Actions with an OIDC token in ID_TOKEN. Exit 0 even when the queue is empty.
"""
import json
import os
import subprocess
import sys
import urllib.request

API = "https://jmvm-api.informaze.org"
SITE = "https://jmvm.informaze.org"
TOKEN = os.environ["ID_TOKEN"]


def req(path, data=None, raw=False):
    r = urllib.request.Request(API + path, data=json.dumps(data).encode() if data is not None else None,
                               headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json", "User-Agent": "jmvm-runner/1.0"},
                               method="POST" if data is not None else "GET")
    with urllib.request.urlopen(r, timeout=120) as resp:
        return resp.read() if raw else json.load(resp)


def sh(*cmd, cwd=None):
    subprocess.run(cmd, cwd=cwd, check=True)


def main():
    items = req("/api/publish-queue")["items"]
    print("accepted and waiting:", len(items))
    done = []
    for sub in items:
        sid = sub["id"]
        os.makedirs("pub/" + sid, exist_ok=True)
        json.dump(sub, open("pub/%s/sub.json" % sid, "w"))
        open("pub/%s/paper.pdf" % sid, "wb").write(req("/api/runner/paper?id=" + sid, raw=True))
        args = [sys.executable, "tools/publish_article.py", "--submission", "pub/%s/sub.json" % sid, "--pdf", "pub/%s/paper.pdf" % sid]
        if sub.get("level") == "A" and sub.get("repo_url") and sub.get("commit_sha"):
            proj = "pub/%s/project" % sid
            tgz = "pub/%s/source.tar.gz" % sid
            try:
                # the archive saved at verification time is the authoritative copy of the verified commit
                open(tgz, "wb").write(req("/api/runner/source?id=%s&commit=%s" % (sid, sub["commit_sha"]), raw=True))
                os.makedirs(proj, exist_ok=True)
                sh("tar", "xzf", os.path.abspath(tgz), cwd=proj)
                print("using archived source for", sid)
            except Exception as e:
                print("no archived source (%s); cloning" % e)
                sh("git", "clone", "--quiet", sub["repo_url"], proj)
                sh("git", "checkout", "--quiet", sub["commit_sha"], cwd=proj)
                sh("git", "archive", "--format=tar.gz", "-o", os.path.abspath(tgz), sub["commit_sha"], cwd=proj)
            args += ["--project", proj, "--source-archive", tgz]
        path = subprocess.run(args, check=True, stdout=subprocess.PIPE, text=True).stdout.strip().splitlines()[-1]
        done.append((sid, SITE + "/" + path))
        print("built", sid, path)
    if not done:
        return
    sh("git", "add", "content", "static")
    sh("git", "-c", "user.name=jmvm-publisher", "-c", "user.email=publisher@jmvm.informaze.org",
       "commit", "-q", "-m", "Publish " + ", ".join(s for s, _ in done))
    sh("git", "push", "-q", "origin", "HEAD:main")
    for sid, url in done:
        req("/api/published", {"id": sid, "url": url})
        print("published", sid, url)
    open(os.environ.get("GITHUB_OUTPUT", "/dev/null"), "a").write("published=yes\n")


if __name__ == "__main__":
    main()
