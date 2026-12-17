"""Install the existing Knot master key on the named Worker once."""
import json
import os
import urllib.request
from release import account, api

path = f"accounts/{account()}/workers/scripts/squishy-distribution/secrets"
if any(item["name"] == "KNOT_MASTER_KEY" for item in api(path)):
    raise SystemExit("Knot master already configured")
body = json.dumps({"name":"KNOT_MASTER_KEY","type":"secret_text","text":os.environ["KNOT_MASTER_KEY"]}).encode()
req = urllib.request.Request("https://api.cloudflare.com/client/v4/" + path, body, method="PUT",
    headers={"Authorization":"Bearer " + os.environ["CLOUDFLARE_API_TOKEN"],"Content-Type":"application/json"})
with urllib.request.urlopen(req, timeout=30) as res:
    if not json.load(res)["success"]:
        raise SystemExit("Key provisioning failed")
print("Installed existing Knot master")
