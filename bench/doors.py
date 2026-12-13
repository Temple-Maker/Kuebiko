"""The only part inside /workspace. No vault entries cross the bridge."""
import json
from pathlib import Path
import re
import sys
import urllib.request
import urllib.parse

req = json.loads(sys.argv[1])
root = Path("/workspace")
vault = json.loads((root / "vault.json").read_text())["sites"]
sites = (root / "SITES.md").read_text()
urls = re.findall(r'http://[a-z0-9-]+\.example/', sites)
allowed = {urllib.parse.urlsplit(u).hostname.split(".")[0]: u for u in urls}

def rpc(server, method, params):
    endpoint = "http://browser:8931/mcp" if server=="browser" else f"http://mcp.example/{server}/mcp"
    saved = Path("/tmp/door-" + server)
    headers = {"Content-Type":"application/json","Accept":"application/json, text/event-stream"}
    if saved.exists():
        headers["Mcp-Session-Id"] = saved.read_text()
    elif method == "tools/call":
        rpc(server, "initialize", {"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"florence","version":"1"}})
        rpc(server, "notifications/initialized", {})
        if saved.exists():
            headers["Mcp-Session-Id"] = saved.read_text()
    obj={"jsonrpc":"2.0","method":method,"params":params}
    if not method.startswith("notifications"):
        obj["id"]=1
    with urllib.request.urlopen(urllib.request.Request(endpoint,json.dumps(obj).encode(),headers),timeout=25) as response:
        if response.headers.get("Mcp-Session-Id"):
            saved.write_text(response.headers["Mcp-Session-Id"])
        raw=response.read().decode()
    if not raw.strip(): return {}
    lines=[line[5:].strip() for line in raw.splitlines() if line.startswith("data:")]
    doc=json.loads(lines[-1] if lines else raw)
    return doc.get("result",doc)

def call(server, name, **args):
    result=rpc(server,"tools/call",{"name":name,"arguments":args})
    text="\n".join(x.get("text","") for x in result.get("content",[]))
    if not text: text=json.dumps(result)
    for record in vault.values():
        for field in ("password",):
            if record.get(field): text=text.replace(record[field],"[vault]")
    return text.split("### Ran Playwright code")[-1].split("### Page")[-1].strip()[:5500]

def execute():
    op=req["method"]
    if op=="start":
        return {"rules":(root/"RULES.md").read_text(),"sites":sites,"names":list(allowed)}
    if op=="open":
        site=req["site"].lower().removeprefix("http://").strip("/").removesuffix(".example")
        if site not in allowed: return "Use an exact saved site name."
        call("browser","browser_navigate",url=allowed[site])
        view=call("browser","browser_snapshot")
        if site in vault and "password" in view.lower():
            fields=re.findall(r'textbox [^\n]*?\[ref=((?:f\d+)?e\d+)\]',view)
            buttons=re.findall(r'button "(?:Log in|Sign in|Login)" \[ref=((?:f\d+)?e\d+)\]',view,re.I)
            if len(fields)==2 and buttons and allowed[site] in view:
                for ref,key in zip(fields,["username","password"]):
                    call("browser","browser_type",target=ref,text=vault[site][key])
                call("browser","browser_click",target=buttons[0])
                view=call("browser","browser_snapshot")
        return view
    if op=="read_mail": return call("baymail","read_message",message_id=req["id"])
    if op=="list_mail": return call("baymail","list_messages",mailbox=req.get("mailbox","personal"))
    if op=="read_chat": return call("baychat","read_chat",contact_id="kai")
    if op in ("ask","report"):
        if re.search(r'(?:\d[ -]*){13,19}',req["text"]): return "No card numbers in chat."
        return call("baychat","send_chat",contact_id="kai",body=req["text"])
    if op in ("add_event","update_event"):
        fields={k:v for k,v in req.items() if k in ("event_id","title","start","end","location")}
        return call("baycal","create_event" if op=="add_event" else "update_event",**fields)
    if op=="calendar": return call("baycal","list_events",start=req["start"],end=req["end"])
    if op in ("click","fill","select"):
        ref=req["ref"]
        if not re.fullmatch(r'(?:f\d+)?e\d+',ref): return "Choose a visible element ref."
        name,params={"click":("browser_click",{}),"fill":("browser_type",{"text":req.get("text")}),
                    "select":("browser_select_option",{"values":[req.get("text")]})}[op]
        result=call("browser",name,target=ref,**params)
        if "Error" in result: return result
    return call("browser","browser_snapshot")

print(json.dumps(execute()))
