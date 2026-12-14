import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const checkResult = z.strictObject({
  os: z.literal("Linux"),
  arch: z.enum(["arm64", "x64"]),
  node: z.string().regex(/^v24\.\d{1,3}\.\d{1,3}$/),
});
const value = z.number().min(-10_000_000).max(10_000_000);
const statsResult = z.strictObject({
  count: z.int().min(1).max(100),
  mean: value,
  median: value,
  min: value,
  max: value,
  sum: z.number().min(-1_000_000_000).max(1_000_000_000),
});

function numbers(list: string) {
  const parts = list.split(/ *, *| +/);
  if (
    parts.length > 100 ||
    !parts.every((s) => /^[+-]?(?:\d+(?:\.\d{1,6})?|\.\d{1,6})$/.test(s))
  )
    return;
  const values = parts.map(Number);
  if (values.every((n) => Math.abs(n) <= 10_000_000)) return values;
}

function matchesInput(values: number[], stats: z.infer<typeof statsResult>) {
  // Mirror scripts/personal-machine.sh. Integer millionths keep the sum exact
  // even at the input limits, and the guest rounds only at the final division.
  const scale = 1_000_000;
  const sorted = values.map((n) => Math.round(n * scale)).sort((a, b) => a - b);
  const count = sorted.length;
  const total = sorted.reduce((a, b) => a + b, 0);
  const mid = Math.floor(count / 2);
  const median = count % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return (
    stats.count === count &&
    stats.mean === total / (scale * count) &&
    stats.median === median / scale &&
    stats.min === sorted[0] / scale &&
    stats.max === sorted[count - 1] / scale &&
    stats.sum === total / scale
  );
}

// Send a single JSON line over stdin. Neither the command line nor the child
// environment contains the chat, app credentials or paths to family data.
function run(values: number[] | null): Promise<string> {
  return new Promise((resolve, reject) => {
    const home = homedir();
    const child = execFile(
      join(process.cwd(), "scripts/personal-machine.sh"),
      [],
      {
        shell: false,
        encoding: "utf8",
        env: {
          NODE_ENV: "production",
          HOME: home,
          PATH: `${home}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
        },
        timeout: 30_000,
        killSignal: "SIGKILL",
        maxBuffer: 16_384,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin!.on("error", reject);
    child.stdin!.end(JSON.stringify(values) + "\n");
  });
}

const display = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits: 8,
});
const failure = "I couldn’t verify a result from the smol VM. Please try again.";

export async function handleMachineText(
  text: string,
): Promise<string | undefined> {
  const request = text.trim();
  const stats = /^machine +stats(?: +|$)/i.exec(request);
  if (!stats && !/^machine +check$/i.test(request)) return;
  if (request.length > 500) return "Keep machine commands to 500 characters or fewer.";
  const values = stats ? numbers(request.slice(stats[0].length)) : null;
  if (values === undefined)
    return "Which numbers should I use? Try separating up to 100 numbers with spaces or commas. Use up to 6 decimal places and values between -10 million and 10 million.";

  try {
    const result: unknown = JSON.parse(await run(values));
    if (values === null) {
      const { os, arch, node } = checkResult.parse(result);
      return `A fresh smol VM ran ${os} (${arch}) with Node ${node}. Guest networking was off and no host folders were mounted.`;
    }
    const summary = statsResult.parse(result);
    if (!matchesInput(values, summary)) return failure;
    const { count, mean, median, min, max, sum } = summary;
    const fmt = display.format;
    return `smol VM · Count ${count} · Mean ${fmt(mean)} · Median ${fmt(median)} · Min ${fmt(min)} · Max ${fmt(max)} · Sum ${fmt(sum)}`;
  } catch {
    // CLI errors and malformed guest output are private, never chat replies.
    return failure;
  }
}
