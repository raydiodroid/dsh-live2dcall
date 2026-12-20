import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { PhoneError } from "./error.mjs";

// Named SSH hosts may be selected only by the Host owner. Clients never supply these fields.
export async function openTunnels(connections, signal) {
  const runtime = connections.map(connection => ({ ...connection }));
  const groups = new Map();
  for (const c of runtime)
    if (c.ssh) {
      const group = groups.get(c.ssh.host) || [];
      group.push(c);
      groups.set(c.ssh.host, group);
    }
  for (const [host, group] of groups) {
    signal.throwIfAborted();
    const dir = await mkdtemp(join(tmpdir(), "dsh-live2dcall-"));
    let child;
    try {
      signal.throwIfAborted();
      const args = [
        "-N",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ForwardX11=no",
        "-o",
        "PermitLocalCommand=no",
        "-o",
        "ControlPath=none",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ConnectTimeout=5",
        "-o",
        "ServerAliveInterval=25",
        "-o",
        "ServerAliveCountMax=2",
      ];
      for (const [i, c] of group.entries()) {
        c.socketPath = join(dir, String(i) + ".sock");
        args.push("-L", c.socketPath + ":127.0.0.1:" + c.ssh.port);
      }
      args.push("--", host);
      child = spawn("/usr/bin/ssh", args, { stdio: "ignore" });
      let ended = false;
      const stop = () => {
        if (!ended) child.kill();
      };
      const done = () => {
        ended = true;
        signal.removeEventListener("abort", stop);
        void rm(dir, { recursive: true, force: true }).catch(() => {});
      };
      child.once("error", done);
      child.once("exit", done);
      signal.addEventListener("abort", stop, { once: true });
      signal.throwIfAborted();
      const deadline = Date.now() + 6500;
      while (Date.now() < deadline && !ended) {
        signal.throwIfAborted();
        const ready = await Promise.all(
          group.map((c) =>
            stat(c.socketPath)
              .then((s) => s.isSocket())
              .catch(() => false),
          ),
        );
        if (ready.every(Boolean)) break;
        await delay(70, undefined, { signal });
      }
      if (
        ended ||
        !(
          await Promise.all(
            group.map((c) =>
              stat(c.socketPath)
                .then((s) => s.isSocket())
                .catch(() => false),
            ),
          )
        ).every(Boolean)
      )
        throw new PhoneError(503, "无法建立到自有语音服务的 SSH 通道");
    } catch (e) {
      child?.kill();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }
  return runtime;
}
