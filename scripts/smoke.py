"""End-to-end smoke of a booted api + worker: SDK ingest (dedupe, rejections,
auth, limits), deploys, client events, a signed and a forged Stripe webhook
normalized by the worker, and, given an AWS endpoint, a ledger CSV imported
through the S3 notification (once, though delivered twice).

The api must run with ANGELA_APP__STRIPE_WEBHOOK_SECRET=whsec_smoke and
ANGELA_APP__WEBHOOK_SKIP_SIGNATURE=false. Needs psql on PATH; the ledger step
needs boto3.

usage: python scripts/smoke.py <api_url> <database_url> [aws_endpoint] [bucket]
"""
import hashlib, hmac, json, os, subprocess, sys, time, urllib.request, uuid

BASE, DB = sys.argv[1], sys.argv[2]
AWS = sys.argv[3] if len(sys.argv) > 3 else None
BUCKET = sys.argv[4] if len(sys.argv) > 4 else "angela-ledgers"
FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "fixtures")
WS = "00000000-0000-0000-0000-000000000001"
SECRET = "whsec_smoke"
run = uuid.uuid4().hex[:8]
SK = f"ag_sk_test_smoke{run}abcdefgh"
PK = f"ag_pk_test_smoke{run}abcdefgh"


def sql(q):
    return subprocess.run(["psql", DB, "-Atc", q],
                          capture_output=True, text=True, check=True).stdout.strip()


def post(path, body, headers=None):
    data = body if isinstance(body, bytes) else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method="POST",
                                 headers={"content-type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, r.headers, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read().decode()


failures = []


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -- {detail}"))
    if not cond:
        failures.append(name)


for key, kind in [(SK, "secret"), (PK, "publishable")]:
    sql(f"insert into api_keys (workspace_id, environment, key_prefix, key_hash, masked_display, kind, env_slug) "
        f"values ('{WS}', 'test', '{key[:18]}', '{hashlib.sha256(key.encode()).hexdigest()}', 'smoke', '{kind}', 'staging')")

auth = {"authorization": f"Bearer {SK}", "x-request-id": f"smoke-{run}"}
ref = f"ch_smoke_{run}"
batch = {"events": [
    {"event_id": f"e1{run}", "side": "processor", "event_type": "payment", "reference": ref,
     "amount": {"minor": 2000, "currency": "USD"}, "occurred_at": "2026-07-01T10:00:00Z", "environment": f"smoke{run}"},
    {"event_id": f"e2{run}", "side": "ledger", "event_type": "payment", "reference": ref,
     "amount": {"minor": 2000, "currency": "usd"}},
    {"event_id": f"e3{run}", "side": "processor", "event_type": "dispute", "reference": f"dp_{run}",
     "amount": {"minor": 500, "currency": "usd"}, "status": "exploded"},
    {"event_id": f"e4{run}", "side": "processor", "event_type": "payment", "reference": f"bad_{run}"},
]}
status, headers, body = post("/v1/events", batch, auth)
out = json.loads(body)
check("batch with rejections answers 207", status == 207, f"{status} {body}")
check("x-request-id echoes the caller's", headers.get("x-request-id") == f"smoke-{run}", headers.get("x-request-id"))
check("two accepted, two rejected", (out.get("accepted"), out.get("rejected")) == (2, 2), body)
codes = [r.get("code") for r in out.get("results", [])]
check("unknown status is invalid_enum_value", codes[2] == "invalid_enum_value", codes)
check("missing amount is a validation code", codes[3] not in (None, "invalid_enum_value"), codes)
check("financial event written under its own environment",
      sql(f"select environment from financial_events where external_id='{ref}'") == f"smoke{run}")
check("ledger entry written under the key's env_slug",
      sql(f"select environment||'/'||source_filename from ledger_entries where external_ref='{ref}'") == "staging/sdk")
check("rejected event left no dedupe marker",
      sql(f"select count(*) from raw_events where stripe_event_id like '%dp_{run}%' or payload->>'event_id'='e3{run}'") == "0")
check("environment auto-registered",
      sql(f"select count(*) from workspace_environments where slug='smoke{run}'") == "1")

status, _, body = post("/v1/events", {"events": batch["events"][:2]}, auth)
out = json.loads(body)
check("replay is 200 with dedup hits", status == 200 and all(r["dedup"] for r in out["results"]), body)

status, _, body = post("/v1/events", batch, {"authorization": "Bearer ag_sk_nope"})
check("bad key is 401 with error body", status == 401 and json.loads(body)["code"] == "invalid_api_key", f"{status} {body}")
status, _, body = post("/v1/events", b"{not json", auth)
check("invalid JSON is 400", status == 400 and json.loads(body)["code"] == "invalid_json", f"{status} {body}")
status, _, body = post("/v1/events", {"events": [{}] * 1001}, auth)
check("oversized batch is 413", status == 413 and json.loads(body)["code"] == "batch_too_large", f"{status} {body}")

status, _, body = post("/v1/deploys", {"release": f"v{run}", "environment": "production"}, auth)
check("deploy recorded", status == 200 and "id" in json.loads(body), f"{status} {body}")
status, _, body = post("/v1/deploys", {"release": ""}, auth)
check("empty release refused", status == 400 and json.loads(body)["code"] == "invalid_release", f"{status} {body}")

pk = {"authorization": f"Bearer {PK}"}
status, _, body = post("/v1/client-events", {"events": [{"trace_id": f"t{run}", "name": "checkout"}, {"name": "no trace"}]}, pk)
check("client events accepted, malformed dropped", status == 200 and json.loads(body) == {"accepted": 1}, f"{status} {body}")
status, _, body = post("/v1/client-events", {"events": [{"trace_id": "t", "name": "x"}]}, auth)
check("secret key refused on client events", status == 401, f"{status} {body}")

fixture = json.load(open(f"{FIXTURES}/stripe-charge-succeeded.json", encoding="utf-8"))
fixture["id"] = f"evt_smoke_{run}"
fixture["data"]["object"]["id"] = f"ch_hook_{run}"
payload = json.dumps(fixture).encode()
t = int(time.time())
sig = hmac.new(SECRET.encode(), f"{t}.".encode() + payload, hashlib.sha256).hexdigest()
status, _, body = post("/webhooks/stripe", payload, {"stripe-signature": f"t={t},v1={sig}"})
check("signed webhook accepted", status == 200 and json.loads(body) == {"received": True}, f"{status} {body}")
status, _, body = post("/webhooks/stripe", payload, {"stripe-signature": f"t={t},v1={'0' * 64}"})
check("forged webhook is 400", status == 400 and body.startswith("Signature check failed"), f"{status} {body}")
check("raw event persisted", sql(f"select count(*) from raw_events where stripe_event_id='evt_smoke_{run}'") == "1")
time.sleep(2)
check("normalize job left the outbox", sql("select count(*) from nestrs_outbox") == "0",
      sql("select count(*) from nestrs_outbox"))


def eventually(q, want, secs=20):
    got = None
    for _ in range(secs * 2):
        got = sql(q)
        if got == want:
            return True, got
        time.sleep(0.5)
    return False, got


ok, got = eventually(f"select count(*) from financial_events where external_id='ch_hook_{run}'", "1")
check("worker normalized the webhook", ok, got)

if AWS:
    import boto3
    s3 = boto3.client("s3", endpoint_url=AWS, region_name="us-east-1",
                      aws_access_key_id="test", aws_secret_access_key="test")
    name = f"smoke-{run}.csv"
    body = open(os.path.join(FIXTURES, "ledger-sample.csv"), "rb").read()
    for _ in range(2):
        s3.put_object(Bucket=BUCKET, Key=f"uploads/{name}", Body=body,
                      Metadata={"environment": f"ledger{run}"})
    want = str(len(body.decode().strip().splitlines()) - 1)
    ok, got = eventually(f"select count(*) from ledger_entries where source_filename='{name}'", want)
    check("ledger CSV imported from the S3 notification", ok, f"{got} rows, want {want}")
    time.sleep(3)
    check("the second notification imported nothing more",
          sql(f"select count(*) from ledger_entries where source_filename='{name}'") == want)

print(f"\n{len(failures)} failure(s)")
sys.exit(1 if failures else 0)
