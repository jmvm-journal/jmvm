#!/usr/bin/env python3
"""Deploy the JMVM submission Worker to Cloudflare (D1 + KV + Worker + custom domain).

Reads the Cloudflare API token from F:\\onec\\cloudflareapi.txt (the token that can see the
informaze.org zone). Creates the editor key file F:\\onec\\jmvm_admin_key.txt if missing.
Prints no secrets.
"""
import json
import os
import re
import secrets
import sys
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
ONEC = sys.argv[1]
API = "https://api.cloudflare.com/client/v4"
ZONE_NAME = "informaze.org"
HOST = "jmvm-api.informaze.org"
SCRIPT = "jmvm-api"


def call(method, path, token, body=None, ctype="application/json", raw=False):
    data = body if raw else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(API + path, data=data, method=method,
                                 headers={"Authorization": "Bearer " + token, "Content-Type": ctype})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        return json.load(e)


def pick_token():
    text = open(os.path.join(ONEC, "cloudflareapi.txt"), encoding="utf-8").read()
    for t in re.findall(r"[A-Za-z0-9_-]{20,}", text):
        r = call("GET", "/zones?name=" + ZONE_NAME, t)
        if r.get("success") and r["result"]:
            return t, r["result"][0]
    sys.exit("no token can see " + ZONE_NAME)


def main():
    token, zone = pick_token()
    acct = zone["account"]["id"]
    print("zone ok, account", acct[:6])

    dbs = call("GET", "/accounts/%s/d1/database?name=jmvm" % acct, token)["result"]
    db = next((d for d in dbs if d["name"] == "jmvm"), None)
    if not db:
        db = call("POST", "/accounts/%s/d1/database" % acct, token, {"name": "jmvm"})["result"]
        print("created D1 database")
    dbid = db["uuid"]
    schema = open(os.path.join(HERE, "schema.sql"), encoding="utf-8").read()
    for stmt in [s.strip() for s in re.sub(r"--[^\n]*", "", schema).split(";") if s.strip()]:
        r = call("POST", "/accounts/%s/d1/database/%s/query" % (acct, dbid), token, {"sql": stmt})
        if not r.get("success"):
            sys.exit("schema failed: %s" % r.get("errors"))
    for name in sorted(os.listdir(HERE)):
        if name.startswith("migrations_") and name.endswith(".sql"):
            for stmt in [x.strip() for x in re.sub(r"--[^\n]*", "", open(os.path.join(HERE, name)).read()).split(";") if x.strip()]:
                r = call("POST", "/accounts/%s/d1/database/%s/query" % (acct, dbid), token, {"sql": stmt})
                if not r.get("success") and "duplicate column" not in json.dumps(r.get("errors")):
                    sys.exit("migration failed: %s" % r.get("errors"))
            print("migration applied:", name)
    print("D1 schema ok")

    kvs = call("GET", "/accounts/%s/storage/kv/namespaces?per_page=100" % acct, token)["result"]
    kv = next((k for k in kvs if k["title"] == "jmvm-files"), None)
    if not kv:
        kv = call("POST", "/accounts/%s/storage/kv/namespaces" % acct, token, {"title": "jmvm-files"})["result"]
        print("created KV namespace")
    print("KV ok")

    key_file = os.path.join(ONEC, "jmvm_admin_key.txt")
    if not os.path.exists(key_file):
        with open(key_file, "w", encoding="utf-8") as f:
            f.write(secrets.token_urlsafe(32) + "\n")
        print("created editor key file")
    admin_key = open(key_file, encoding="utf-8").read().strip()

    meta = {"main_module": "index.js", "compatibility_date": "2026-11-01",
            "bindings": [{"type": "d1", "name": "DB", "id": dbid},
                         {"type": "kv_namespace", "name": "FILES", "namespace_id": kv["id"]},
                         {"type": "plain_text", "name": "SITE_ORIGIN", "text": "https://jmvm.informaze.org"},
                         {"type": "plain_text", "name": "RUNNER_REPOSITORY", "text": "jmvm-journal/jmvm"},
                         {"type": "plain_text", "name": "ZENODO_MODE", "text": os.environ.get("JMVM_ZENODO_MODE", "publish")},
                         {"type": "secret_text", "name": "ADMIN_KEY", "text": admin_key}]}
    # optional keys: email (Resend, send-only key) and DOIs (Zenodo personal token)
    for name, rel in (("RESEND_KEY", os.path.join("vps-access", "resend-key.txt")), ("ZENODO_TOKEN", "zenodo_token.txt")):
        path = os.path.join(ONEC, rel)
        if os.path.exists(path):
            text = open(path, encoding="utf-8-sig").read()
            if name == "RESEND_KEY":
                m = re.search(r"^\s*RESEND_READ_KEY_(?:INFORMAZE|IMAZE)\s*[=:]\s*(re_[A-Za-z0-9_]+)", text, re.M)
                if not m:
                    sys.exit("RESEND_READ_KEY_INFORMAZE not found in resend-key.txt")
                text = m.group(1)
            meta["bindings"].append({"type": "secret_text", "name": name, "text": text.strip()})
            print("binding", name)
        else:
            print("no", rel, "- %s not set" % name)
    code = open(os.path.join(HERE, "index.js"), "rb").read()
    b = "----jmvm" + uuid.uuid4().hex
    body = (("--%s\r\nContent-Disposition: form-data; name=\"metadata\"; filename=\"metadata.json\"\r\n"
             "Content-Type: application/json\r\n\r\n" % b).encode() + json.dumps(meta).encode() +
            ("\r\n--%s\r\nContent-Disposition: form-data; name=\"index.js\"; filename=\"index.js\"\r\n"
             "Content-Type: application/javascript+module\r\n\r\n" % b).encode() + code + ("\r\n--%s--\r\n" % b).encode())
    r = call("PUT", "/accounts/%s/workers/scripts/%s" % (acct, SCRIPT), token, body, "multipart/form-data; boundary=" + b, raw=True)
    if not r.get("success"):
        sys.exit("upload failed: %s" % r.get("errors"))
    print("worker uploaded")

    r = call("PUT", "/accounts/%s/workers/domains" % acct, token,
             {"environment": "production", "hostname": HOST, "service": SCRIPT, "zone_id": zone["id"]})
    print("custom domain:", "ok" if r.get("success") else r.get("errors"))


if __name__ == "__main__":
    main()
