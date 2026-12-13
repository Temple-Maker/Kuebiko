#!/bin/bash
set -e
cd "$(dirname "$0")"
node --env-file=.env --input-type=module -e '
  import { execFileSync } from "node:child_process";
  const code = process.env.PHOTON_PAIR_CODE;
  if (!code) { console.error("No pairing code configured."); process.exit(1) }
  execFileSync("pbcopy", [], {input:"pair " + code});
  console.log("Pairing text copied. Paste it into a direct iMessage to your assigned Photon number from the assigned test device. Send it once and wait for Florence to reply.");
'
