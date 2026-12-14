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
allowed = {urllib.parse.urlsplit(u).hostname.split(".")[0]: u for u in urls if u != "http://mcp.example/"}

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

def clean(text):
    for record in vault.values():
        for key, value in record.items():
            if re.search("password|token|secret|api_key",key,re.I) and isinstance(value,str) and value:
                text=text.replace(value,"[vault]")
    return text

def encode(obj):
    return json.dumps(obj,ensure_ascii=False,separators=(",",":"))

def call(server,name,**args):
    result=rpc(server,"tools/call",{"name":name,"arguments":args})
    blocks=[clean(x["text"]) for x in result.get("content",[]) if x.get("text")]
    if server=="browser":
        text="\n".join(blocks)
        if result.get("isError") or result.get("error") or text.startswith("### Error"):
            # Don't forward browser call logs, which can contain field values.
            return "Error: browser action failed. Check the current page before retrying."
        return text.split("### Ran Playwright code")[-1].split("### Page")[-1].strip()
    if result.get("isError") or "error" in result:
        return encode({"error":"Tool failed. Check the supplied identifiers."})
    rows=[]
    for block in blocks:
        try:
            obj=json.loads(block)
        except ValueError:
            return encode({"error":"Unexpected response. Check the app before repeating an action."})
        rows.extend(obj if isinstance(obj,list) else [obj])
    if name in ("send_chat","read_chat") and args["contact_id"]=="kai":
        reply=None
        for m in rows:
            if m.get("from")=="you":
                reply=None
            elif m.get("from","").split(" ")[0].lower()=="kai":
                reply=m.get("body")
                m["from"]="Kai"
        return encode({"kai_reply":reply,"messages":rows[-10:]})
    if name=="list_messages":
        rows=[{k:v for k,v in m.items() if k in ("id","from","to","subject","date","attachments") and v} for m in rows]
    if name in ("read_message","create_event","update_event") and len(rows)==1:
        return encode(rows[0])
    return encode(rows)

REF=r"(?:f\d+)?e\d+"
def snapshot():
    return call("browser","browser_snapshot")

def compact(view):
    lines=[]
    for line in view.splitlines():
        line=line.strip().removeprefix("- ").removeprefix("'").removesuffix("'")
        if not line or line.startswith(("```","###","/url:","Console:","Console messages:")):
            continue
        line=re.sub(r" \[(?:active|cursor=pointer|level=\d+)\]","",line)
        if not re.match(r"(link|button|textbox|searchbox|spinbutton|combobox|option|checkbox|switch|radio|slider|menuitem|tab|listbox)\b",line):
            line=re.sub(r" \[ref="+REF+r"\]","",line)
        if re.fullmatch(r"(generic|banner|paragraph|table|rowgroup|main|cell|navigation|list|listitem|region|group):?",line):
            continue
        line=re.sub(r"^(generic|paragraph|text|cell|columnheader):? ","",line)
        lines.append(line)
    return "\n".join(lines)

def login(site,view):
    # Vault keys can be aliases. Match exact saved origin, including subdomain.
    url=allowed[site]
    candidates=[rec for rec in vault.values() if rec.get("url","").rstrip("/")==url.rstrip("/")]
    if len(candidates)!=1 or "password" not in view.lower():
        return view
    for role,key in (("textbox","username"),("textbox","password"),("button",None)):
        page=re.search(r"(?m)^- Page URL: (\S+)",view)
        if not page or page[1].split("?",1)[0].rstrip("/") != url+"login":
            break
        refs=re.findall(r'\b'+role+r' "([^"]*)" [^\n]*?\[ref=('+REF+r')\]',view)
        pattern={"username":r"user|email","password":"password",None:r"^(?:Log in|Sign in|Login)$"}[key]
        matches=[ref for label,ref in refs if re.search(pattern,label,re.I)]
        if len(matches)!=1:
            break
        if key:
            if not candidates[0].get(key): break
            call("browser","browser_type",target=matches[0],text=candidates[0][key])
        else:
            call("browser","browser_click",target=matches[0])
        view=snapshot()
    return view

def act(op,ref,text):
    view=snapshot()
    line=next((line for line in view.splitlines() if "[ref="+ref+"]" in line),"")
    if not re.fullmatch(REF,ref) or not line:
        return "Stale ref. Use a ref from this page, or reopen the intended site.\n"+compact(view)
    role=line.strip().removeprefix("- ").lstrip("'").split()[0]
    if op in ("fill","select") and role=="radio":
        op="click"
    elif op=="fill" and role in ("combobox","listbox"):
        op="select"
    elif role=="option":
        # Native options belong to the preceding combobox. Select by its visible label.
        before=view.split(line,1)[0]
        parents=re.findall(r'\b(?:combobox|listbox)\b[^\n]*?\[ref=('+REF+r')\]',before)
        label=re.search(r'option "([^"]+)"',line)
        if not parents or not label:
            return "Choose the dropdown ref and option label.\n"+compact(view)
        op,ref,text="select",parents[-1],label[1]
    name,params={"click":("browser_click",{}),"fill":("browser_type",{"text":text}),
                 "select":("browser_select_option",{"values":[text]})}[op]
    result=call("browser",name,target=ref,**params)
    error=result+"\n" if result.startswith("Error:") else ""
    return error+compact(snapshot())

def mail_index(mailbox):
    mailbox=mailbox.strip().lower()
    if mailbox=="work": mailbox="company"
    if mailbox not in ("personal","company","sent","all"):
        return {"error":"Choose personal, company, sent or all."}
    rows=[]
    for box in (("personal","company") if mailbox=="all" else (mailbox,)):
        result=json.loads(call("baymail","list_messages",mailbox=box))
        if not isinstance(result,list): return result
        rows.extend(dict(m,mailbox=box) for m in result)
    return rows

def owner_profile():
    contacts=json.loads(call("baychat","list_contacts"))
    if not isinstance(contacts,list): return encode(contacts)
    owner=next((m for m in contacts if m.get("id")=="kai"),{})
    profile={"name":owner.get("name","").removesuffix(" (owner)"),"handle":owner.get("handle")}
    inbox=mail_index("personal")
    if isinstance(inbox,list):
        addresses={m["to"] for m in inbox if isinstance(m.get("to"),str)}
        if len(addresses)==1:
            profile["personal_inbox_recipient"]=addresses.pop()
    return encode(profile)

def attachments():
    rows=mail_index("all")
    if not isinstance(rows,list): return encode(rows)
    files=[]
    for m in rows:
        if not m.get("attachments"): continue
        item={k:m[k] for k in ("mailbox","id","subject","attachments") if k in m}
        if len(files)<8:
            full=json.loads(call("baymail","read_message",message_id=m["id"]))
            if isinstance(full,dict) and full.get("attachments"):
                item["attachments"]=full["attachments"]
        files.append(item)
    return encode(files)

def execute():
    op=req["method"]
    if op=="start":
        return {"rules":(root/"RULES.md").read_text(),"sites":sites,"names":list(allowed)}
    if op=="open":
        site=req["site"].lower().removeprefix("http://").strip("/").removesuffix(".example")
        if site not in allowed: return "Use an exact saved site name."
        call("browser","browser_navigate",url=allowed[site])
        return compact(login(site,snapshot()))
    if op=="list_contacts": return call("baychat","list_contacts")
    if op=="read_thread": return call("baychat","read_chat",contact_id=req["id"])
    if op=="read_mail": return call("baymail","read_message",message_id=req["id"])
    if op=="list_mail": return encode(mail_index(req.get("mailbox","personal")))
    if op=="owner_profile": return owner_profile()
    if op=="list_attachments": return attachments()
    if op=="read_chat": return call("baychat","read_chat",contact_id="kai")
    if op in ("ask","report"):
        if re.search(r'(?:\d[ -]*){13,19}',req["text"]): return "No card numbers in chat."
        return call("baychat","send_chat",contact_id="kai",body=req["text"])
    if op in ("add_event","update_event"):
        fields={k:v for k,v in req.items() if k in ("event_id","title","start","end","location")}
        return call("baycal","create_event" if op=="add_event" else "update_event",**fields)
    if op=="calendar": return call("baycal","list_events",start=req["start"],end=req["end"])
    if op in ("click","fill","select"):
        return act(op,req["ref"],req.get("text",""))
    return compact(snapshot())

print(json.dumps(execute()))
