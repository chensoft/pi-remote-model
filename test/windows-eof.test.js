import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// A managed console process can have more than one handle to the stdout pipe.
// Close each of its writers so the supervisor receives real EOF while the ACP process sleeps.
const agentSource = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public class OutputFixture {
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernelbase.dll")]
    static extern bool CompareObjectHandles(IntPtr left, IntPtr right);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr process, int infoClass,
        [Out] uint[] handles, int bytes, out int written);

    public static void CloseOutput() {
        var stdout = GetStdHandle(-11);
        var handles = new uint[2048];
        int written;
        // ProcessHandleTable returns the current process's open handle values.
        if (NtQueryInformationProcess(new IntPtr(-1), 58, handles, handles.Length * 4, out written) != 0)
            throw new Exception("Could not read fixture handle table");
        for (int i = 0; i < written / 4; i++) {
            var handle = new IntPtr(handles[i]);
            if (handle != stdout && CompareObjectHandles(handle, stdout)) CloseHandle(handle);
        }
        CloseHandle(stdout);
    }
}
'@
$null = [Console]::ReadLine()
[Console]::WriteLine('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"mcpCapabilities":{"http":true}}}}')
$null = [Console]::ReadLine()
[Console]::WriteLine('{"jsonrpc":"2.0","id":2,"result":{"sessionId":"test"}}')
$null = [Console]::ReadLine()
[Console]::WriteLine('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"test","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Last chunk"}}}}')
[Console]::WriteLine('{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}')
[OutputFixture]::CloseOutput()
Start-Sleep -Seconds 30
`;

test(
  'Windows supervisor detects a live agent closing its native protocol output',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'pi-native-eof-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = path.join(root, 'fixture.ps1');
    await writeFile(source, agentSource);
    const child = spawn(process.execPath, [fileURLToPath(new URL('../lib/peer.cjs', import.meta.url))], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const done = once(child, 'exit');
    let diagnostics = '';
    child.stderr.on('data', (s) => {
      diagnostics += s;
    });
    const timer = setTimeout(() => child.kill(), 20000);
    t.after(async () => {
      clearTimeout(timer);
      child.stdin.end();
      await done;
    });
    const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => {
      const frame = await frames.next();
      assert.equal(frame.done, false, 'Peer closed before the expected frame. ' + diagnostics);
      return JSON.parse(frame.value);
    };
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    assert.equal((await next()).type, 'boot');
    send({
      type: 'open',
      profile: {
        driver: 'acp',
        command: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', source],
      },
      tools: [],
    });
    assert.equal((await next()).type, 'ready');
    send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: 'Close output' }] });
    assert.equal((await next()).text, 'Last chunk');
    assert.deepEqual(await next(), { type: 'done', reason: 'end_turn' });
    assert.deepEqual(await next(), { type: 'error', message: 'ACP protocol output closed.' });
    assert.equal((await done)[0], 1);
  },
);
