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


def put_bytes(path, data):
    r = urllib.request.Request(API + path, data=data, method="POST",
                               headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/octet-stream", "User-Agent": "jmvm-runner/1.0"})
    with urllib.request.urlopen(r, timeout=300) as resp:
        return json.load(resp)


def sh(*cmd, cwd=None):
    subprocess.run(cmd, cwd=cwd, check=True)


def main():
    items = req("/api/publish-queue")["items"]
    if not items:
        try:  # retry Zenodo records left in error by an earlier run
            print("Zenodo:", json.dumps(req("/api/runner/zenodo-sync", {})))
        except Exception as e:
            print("Zenodo sync failed (%s)" % e)
    print("accepted and waiting:", len(items))
    done = []
    for sub in items:
        sid = sub["id"]
        os.makedirs("pub/" + sid, exist_ok=True)
        json.dump(sub, open("pub/%s/sub.json" % sid, "w"))
        open("pub/%s/paper.pdf" % sid, "wb").write(req("/api/runner/paper?id=" + sid, raw=True))
        args = [sys.executable, "tools/publish_article.py", "--submission", "pub/%s/sub.json" % sid, "--pdf", "pub/%s/paper.pdf" % sid]
        # number and address first, so the DOI can be reserved and printed on the page and the PDF cover
        plan = json.loads(subprocess.run(args + ["--plan"], check=True, stdout=subprocess.PIPE, text=True).stdout.strip().splitlines()[-1])
        try:
            doi = req("/api/runner/doi", {"id": sid, "number": plan["number"], "url": plan["url"]}).get("doi")
        except Exception as e:
            print("DOI reservation failed (%s); publishing without a DOI" % e)
            doi = None
        if doi:
            args += ["--doi", doi]
            print("DOI", doi)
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
                if sub["repo_url"] == "upload":
                    raise SystemExit("uploaded project archive missing for %s: %s" % (sid, e))
                print("no archived source (%s); cloning" % e)
                sh("git", "clone", "--quiet", sub["repo_url"], proj)
                sh("git", "checkout", "--quiet", sub["commit_sha"], cwd=proj)
                sh("git", "archive", "--format=tar.gz", "-o", os.path.abspath(tgz), sub["commit_sha"], cwd=proj)
            args += ["--project", proj, "--source-archive", tgz]
        path = subprocess.run(args, check=True, stdout=subprocess.PIPE, text=True).stdout.strip().splitlines()[-1]
        put_bytes("/api/runner/stamped?id=" + sid, open(os.path.join("static", "papers", plan["slug"] + ".pdf"), "rb").read())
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
    try:
        print("Zenodo:", json.dumps(req("/api/runner/zenodo-sync", {})))
    except Exception as e:
        print("Zenodo sync failed (%s); the next run retries" % e)
    open(os.environ.get("GITHUB_OUTPUT", "/dev/null"), "a").write("published=yes\n")


if __name__ == "__main__":
    main()
