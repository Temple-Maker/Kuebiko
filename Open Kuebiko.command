#!/bin/bash
set -e
cd "$(dirname "$0")"
node --env-file=.env --input-type=module -e '
  import { execFileSync } from "node:child_process";
  const url=new URL(process.env.APP_URL);
  if (process.env.APP_TOKEN) url.searchParams.set("token",process.env.APP_TOKEN);
  execFileSync("open",[url.href]);
'
