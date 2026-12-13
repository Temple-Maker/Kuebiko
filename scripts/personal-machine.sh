#!/bin/sh
set -eu

# Foreground machine run discards the VM on exit. The host may fetch the
# image, but the guest has no network, forwarded variables or host mounts.
exec smolvm machine run --image node:24-alpine \
  --seed-digest-ttl 3600 --no-workspace --unprivileged --user 1000:1000 \
  --cpus 1 --mem 512 --timeout 10s --interactive -- node -e '
    const input = require("node:readline").createInterface({ input: process.stdin });
    input.once("line", line => {
      input.close();
      const values = JSON.parse(line);
      if (values === null) {
        const os = require("node:os");
        console.log(JSON.stringify({ os: os.type(), arch: os.arch(), node: process.version }));
        return;
      }

      // Six decimal places and at most 100 values of magnitude 10 million
      // keep even the largest scaled sum inside the safe integer range.
      const scale = 1_000_000;
      const a = values.map(n => Math.round(n * scale)).sort((x, y) => x - y);
      const count = a.length;
      const total = a.reduce((x, y) => x + y, 0);
      const mid = Math.floor(count / 2);
      const median = count % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
      console.log(JSON.stringify({
        count, mean: total / (scale * count), median: median / scale,
        min: a[0] / scale, max: a[count - 1] / scale, sum: total / scale
      }));
    });
  '
