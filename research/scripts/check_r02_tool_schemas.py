import json,sys
from jsonschema import Draft202012Validator as V
d=json.load(open(sys.argv[1]))
defs=d["$defs"]; n=0
def wrap(s): return {"$schema":"https://json-schema.org/draft/2020-12/schema","$defs":defs,**s}
V.check_schema(wrap({}))
for k,v in defs.items(): V.check_schema(wrap(v)); n+=1
for name,t in d["tools"].items():
    for key in("inputSchema","outputSchema"): V.check_schema(wrap(t[key])); n+=1
    assert t["inputSchema"]["type"]=="object" and t["outputSchema"]["type"]=="object", name
    bad=[e for e in t["errors"] if e not in d["error_codes"]]; assert not bad,(name,bad)
for p,h in d["http"].items():
    for k in ("requestSchema",):
        if k in h: V.check_schema(wrap(h[k])); n+=1
    for c,s in h.get("responses",{}).items():
        if isinstance(s,dict): V.check_schema(wrap(s)); n+=1
assert sorted(d["tools"])==sorted("search_restaurants get_menu add_to_cart view_cart preview_order place_order track_order cancel_order".split())
for ex in d["examples"]:
    s=d
    for p in ex["schema"]: s=s[p]
    errs=list(V(wrap(s)).iter_errors(ex["value"]))
    print(("OK  " if not errs else "FAIL"),ex["name"],[e.message for e in errs][:2])
    assert not errs
print(f"{n} schemas valid against 2020-12 metaschema; {len(d['examples'])} examples validate; 8 mandated tools present")
