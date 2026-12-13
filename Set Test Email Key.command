#!/bin/bash
set +x
set -euo pipefail
umask 077
cd "$(dirname "$0")"
if ! command -v node >/dev/null; then
  echo 'Run this shortcut in a terminal with Node 22.12 or later available.'
  exit 1
fi
if [ ! -f .env ] || [ -L .env ] || ! git check-ignore -q -- .env; then
  echo 'Set up the private .env file in this checkout first.'
  exit 1
fi
echo 'Use a dedicated test workspace only. The key stays in this checkout’s .env file.'
echo 'Paste the Primitive API key below and press Return. Input is hidden.'
IFS= read -rs test_mail_key
printf '\n'
printf '%s' "$test_mail_key" | node --input-type=module -e '
  import fs from "node:fs";
  import crypto from "node:crypto";
  import {parseEnv} from "node:util";
  const stop = (s) => { console.error(s); process.exit(1); };
  const key=fs.readFileSync(0,"utf8").trim();
  if(!/^prim_[A-Za-z0-9._~-]{12,256}$/.test(key))
    stop("Expected a Primitive API key beginning with prim_. Nothing changed.");
  const original=fs.readFileSync(".env","utf8");
  const env=parseEnv(original);
  if(env.PRIMITIVE_API_KEY)
    stop("A key is already set. Nothing changed.");
  if(!env.PRIMITIVE_WEBHOOK_SECRET || !/^[^@\s]+@[a-z0-9-]+\.primitive\.email$/i.test(env.PRIMITIVE_FROM||""))
    stop("Set the dedicated managed inbox and webhook signing secret first.");
  const line=/^[ \t]*(?:export[ \t]+)?PRIMITIVE_API_KEY[ \t]*=.*$/gm;
  const value="PRIMITIVE_API_KEY="+key;
  const count=original.match(line)?.length||0;
  if(count>1)stop("Multiple entries for the key. Nothing changed.");
  const next=count?original.replace(line,value):original+"\n"+value+"\n";
  if(parseEnv(next).PRIMITIVE_API_KEY!==key)
    stop("Could not prepare the key. Nothing changed.");
  const tmp=".env."+crypto.randomUUID()+".tmp";
  try{
    fs.writeFileSync(tmp,next,{mode:0o600,flag:"wx"});
    if(fs.readFileSync(".env","utf8")!==original) throw Error();
    fs.renameSync(tmp,".env");
  } catch{
    if(fs.existsSync(tmp))fs.unlinkSync(tmp);
    stop("Could not update .env. Close any editor saving it and try again.");
  }
  console.log("Key saved. Restart the app to use it. No mail was sent.");
  if(["1","true"].includes(env.PRIMITIVE_MOCK))
    console.log("PRIMITIVE_MOCK still selects local delivery.");
'
unset test_mail_key
