"""Run Florence's benchmark CLI on the host with tools confined to Harbor's trial."""
import asyncio
import json
from pathlib import Path
import shlex

from harbor.agents.base import BaseAgent
from harbor.agents.capabilities import AgentCapabilities

ROOT = Path(__file__).resolve().parents[1]


class Florence(BaseAgent):
    capabilities = AgentCapabilities(mcp_servers=True)
    @staticmethod
    def name():
        return "florence"

    def version(self):
        return "3.0"

    async def setup(self, environment):
        await environment.upload_file(source_path=ROOT / "bench/doors.py", target_path="/tmp/doors.py")

    async def run(self, instruction, environment, context):
        async def bridge(command):
            result = await environment.exec(
                command="python /tmp/doors.py " + shlex.quote(json.dumps(command)), timeout_sec=110
            )
            if result.return_code:
                raise RuntimeError((result.stderr or "Tool failed")[-700:])
            return json.loads(result.stdout)

        initial = await bridge({"method": "start"})
        agent = await asyncio.create_subprocess_exec(
            "node", "--import", "tsx", "bench/cli.ts", cwd=ROOT,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, limit=512_000
        )
        data = {**initial, "instruction": instruction, "model": self.model_name}
        try:
            with (self.logs_dir / "steps.jsonl").open("w") as log:
                while True:
                    agent.stdin.write((json.dumps(data)+"\n").encode())
                    await agent.stdin.drain()
                    line = await agent.stdout.readline()
                    if not line:
                        break
                    request = json.loads(line)
                    log.write(json.dumps({"calling":request})+"\n")
                    log.flush()
                    data = await bridge(request)
                    log.write(json.dumps({"request": request, "result": data})+"\n")
                    log.flush()
            status = await agent.wait()
            errors=(await agent.stderr.read()).decode()
            usage=[json.loads(line) for line in errors.splitlines() if line.startswith('{"input":')]
            context.n_input_tokens=sum(item.get("input") or 0 for item in usage)
            context.n_output_tokens=sum(item.get("output") or 0 for item in usage)
            if status:
                raise RuntimeError("Florence CLI exited with status " + str(status))
        finally:
            if agent.returncode is None:
                agent.kill()
