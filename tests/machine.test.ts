import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { handleMachineText } from "@/lib/personal/machine";

const launch = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: launch }));

const script = join(process.cwd(), "scripts/personal-machine.sh");
const check = { os: "Linux", arch: "arm64", node: "v24.9.0" };
const summary = { count: 4, mean: 2, median: 1.5, min: -2, max: 7, sum: 8 };

beforeEach(() => {
  launch.mockReset();
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.stubEnv("APP_TOKEN", "private-test-value");
  vi.stubEnv("NODE_OPTIONS", "private-test-value");
  return () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    expect(network).not.toHaveBeenCalled();
  };
});

function reply(stdout: string, error: Error | null = null) {
  const input = vi.fn();
  launch.mockImplementationOnce((_path, _args, _options, done) => ({
    stdin: {
      on: vi.fn(),
      end(line: string) {
        input(line);
        done(error, stdout, "private-test-value");
      },
    },
  }));
  return input;
}

it("checks a fresh machine with bounded execution and a minimal environment", async () => {
  const input = reply(JSON.stringify(check) + "\n");
  expect(await handleMachineText("  MACHINE CHECK ")).toMatch(
    /smol VM.*Linux.*arm64.*Node v24\.9\.0/,
  );
  expect(input).toHaveBeenCalledWith("null\n");
  const [file, args, options] = launch.mock.calls[0];
  expect(file).toBe(script);
  expect(args).toEqual([]);
  expect(options).toMatchObject({
    shell: false,
    timeout: 30_000,
    maxBuffer: 16_384,
  });
  expect(Object.keys(options.env).sort()).toEqual(["HOME", "NODE_ENV", "PATH"]);
  expect(JSON.stringify(options)).not.toContain("private-test-value");
});

it("uses a fixed ephemeral guest command with no host mounts or network", () => {
  const shell = readFileSync(script, "utf8");
  const flags = shell.split("exec smolvm ")[1].split(" -- node -e '")[0];
  expect(flags.replace(/[\\\s]+/g, " ")).toBe(
    "machine run --image node:24-alpine --seed-digest-ttl 3600 " +
      "--no-workspace --unprivileged --user 1000:1000 " +
      "--cpus 1 --mem 512 --timeout 10s --interactive",
  );
  expect(shell).not.toMatch(/\$|\beval\b|\bsudo\b/);
});

it("passes only normalized numbers on stdin and formats the guest summary", async () => {
  const input = reply(JSON.stringify(summary));
  expect(await handleMachineText("Machine stats 7, -2  +2.5 , .5")).toBe(
    "smol VM · Count 4 · Mean 2 · Median 1.5 · Min -2 · Max 7 · Sum 8",
  );
  expect(input).toHaveBeenCalledWith("[7,-2,2.5,0.5]\n");
  expect(launch.mock.calls[0].slice(0, 2)).toEqual([script, []]);
});

it("accepts one value and preserves the smallest supported increment", async () => {
  const n = 0.000001;
  reply(JSON.stringify({ count: 1, mean: n, median: n, min: n, max: n, sum: n }));
  expect(await handleMachineText("machine stats 0.000001")).toContain(
    "Count 1 · Mean 0.000001 · Median 0.000001",
  );
});

it.each([
  { mean: 2.1 },
  { median: 1.6 },
  { min: -3 },
  { max: 8 },
  { sum: 9 },
  { mean: 2.25, sum: 9 },
])("rejects plausible guest statistics that disagree with the input %j", async (bad) => {
  reply(JSON.stringify({ ...summary, ...bad }));
  expect(await handleMachineText("machine stats 7 -2 2.5 .5")).toMatch(
    /couldn’t verify/,
  );
});

it("verifies decimals at guest precision before rounding them for display", async () => {
  reply(JSON.stringify({
    count: 4, mean: 0.27500025, median: 0.2500005,
    min: 0.1, max: 0.5, sum: 1.100001,
  }));
  expect(await handleMachineText("machine stats .300001 .1 .5 .2")).toContain(
    "Mean 0.27500025 · Median 0.2500005 · Min 0.1 · Max 0.5 · Sum 1.100001",
  );
  const tiny = {
    count: 3, mean: 1 / 3_000_000, median: 0.000001,
    min: -10_000_000, max: 10_000_000, sum: 0.000001,
  };
  const command = "machine stats 10000000 .000001 -10000000";
  reply(JSON.stringify(tiny));
  expect(await handleMachineText(command)).toContain("Mean 0.00000033 · Median 0.000001");
  reply(JSON.stringify({ ...tiny, mean: 0.00000033 }));
  expect(await handleMachineText(command)).toMatch(/couldn’t verify/);
});

it("declines unrelated requests and never starts a machine for malformed lists", async () => {
  for (const command of [
    "yes", "no", "help", "machine status", "machine check now",
    "send email", "book an appointment", "pay my bill", "draft email: machine check",
  ])
    expect(await handleMachineText(command)).toBeUndefined();
  for (const list of [
    "", ",1", "1,", "1, ,2", "NaN", "Infinity", "1e3", "0xF", "--2",
    "1.0000001", "10000001", "-10000001", "1\n2", "2; echo private-test-value",
    "$(whoami)", "1 + 2", "1".repeat(501), Array(101).fill(1).join(" "),
  ]) {
    const text = await handleMachineText("machine stats " + list);
    expect(text).toMatch(/Try|500 characters/);
    expect(text).not.toContain("private-test-value");
  }
  expect(launch).not.toHaveBeenCalled();
});

it("never reports unverified output or exposes launch errors", async () => {
  reply(JSON.stringify(check), Error("private-test-value"));
  expect(await handleMachineText("machine check")).toMatch(/couldn’t verify/);
  for (const result of [
    "private-test-value",
    JSON.stringify({ ...check, node: "private-test-value" }),
    JSON.stringify({ ...check, extra: "private-test-value" }),
  ]) {
    reply(result);
    const text = await handleMachineText("machine check");
    expect(text).toMatch(/couldn’t verify/);
    expect(text).not.toContain("private-test-value");
  }
  for (const bad of [{ count: 1 }, { mean: 42 }, { min: null }, { sum: "8" }]) {
    reply(JSON.stringify({ ...summary, ...bad }));
    expect(await handleMachineText("machine stats 7 -2 2.5 .5")).toMatch(
      /couldn’t verify/,
    );
  }
});
