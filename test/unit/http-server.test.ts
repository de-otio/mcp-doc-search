/**
 * Tests for the HTTP MCP transport and daemon lifecycle.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { request as httpRequest } from "node:http";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal stub for EngineDeps used across tests. */
function makeStubDeps(disposeImpl?: () => void) {
  const reindexResult = { indexed: 0, skipped: 0, failedFiles: 0, totalChunks: 0, durationMs: 0 };
  return {
    store: { query: vi.fn(), listFiles: vi.fn().mockResolvedValue([]) },
    indexer: { reindex: vi.fn().mockResolvedValue(reindexResult) },
    embedProvider: {
      embed: vi.fn().mockResolvedValue([[0.1, 0.2, 0.3]]),
      dispose: disposeImpl ?? vi.fn(),
    },
  };
}

/** Handle shape returned by startHttpServer (typed loosely for the dynamic import). */
type ServerHandle = { port: number; close: () => Promise<void> };

// ---------------------------------------------------------------------------
// GET /health
// ---------------------------------------------------------------------------

describe("GET /health", () => {
  let handle: ServerHandle;

  beforeEach(async () => {
    vi.resetModules(); // fresh module per test (fresh startTime)
    const { startHttpServer } = await import("../../src/mcp/http.js");
    const deps = makeStubDeps();
    // Port 0 → OS-assigned ephemeral port: avoids EADDRINUSE collisions when
    // test files run in parallel. Long idle timeout so dispose never fires.
    handle = await startHttpServer(deps, 0, 60_000);
  });

  afterEach(async () => {
    await handle?.close();
  });

  it("returns status ok and uptime >= 0", async () => {
    const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
    expect(res.ok).toBe(true);
    const body = (await res.json()) as { status: string; uptime: number };
    expect(body.status).toBe("ok");
    expect(typeof body.uptime).toBe("number");
    expect(body.uptime).toBeGreaterThanOrEqual(0);
  });
});

// ---------------------------------------------------------------------------
// POST /mcp — basic MCP protocol
// ---------------------------------------------------------------------------

describe("POST /mcp", () => {
  let handle: ServerHandle;

  beforeEach(async () => {
    vi.resetModules();
    const { startHttpServer } = await import("../../src/mcp/http.js");
    const deps = makeStubDeps();
    handle = await startHttpServer(deps, 0, 60_000);
  });

  afterEach(async () => {
    await handle?.close();
  });

  it("responds to MCP initialize request", async () => {
    const req = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    };

    const res = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(req),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    // MCP response should have jsonrpc and result or error
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(1);
  });

  it("returns 400 for invalid JSON body", async () => {
    const res = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: "{ not valid json",
    });
    expect(res.status).toBe(400);
  });

  it("answers an internal fault with a fixed message and logs the details", async () => {
    const { StreamableHTTPServerTransport } =
      await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
    const fault = vi
      .spyOn(StreamableHTTPServerTransport.prototype, "handleRequest")
      .mockRejectedValueOnce(new Error("secret-detail at /srv/private/x.md"));
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal error (details in the server log)" },
        id: null,
      });
      expect(log.mock.calls.map((c) => String(c[0])).join("")).toContain(
        "/mcp: secret-detail at /srv/private/x.md",
      );
    } finally {
      fault.mockRestore();
      log.mockRestore();
    }
  });

  it("returns 404 for unknown paths", async () => {
    const res = await fetch(`http://127.0.0.1:${handle.port}/unknown`);
    expect(res.status).toBe(404);
  });

  it("returns 405 for unsupported methods on /mcp", async () => {
    const res = await fetch(`http://127.0.0.1:${handle.port}/mcp`, { method: "PUT" });
    expect(res.status).toBe(405);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("Method not allowed");
  });
});

// ---------------------------------------------------------------------------
// M2: request body size cap (10 MB). Separate describe so we land on a
// distinct port range from the other POST /mcp tests, which leave their
// servers listening for the lifetime of the file.
// ---------------------------------------------------------------------------

describe("POST /mcp body size cap", () => {
  let handle: ServerHandle;

  beforeEach(async () => {
    vi.resetModules();
    const { startHttpServer } = await import("../../src/mcp/http.js");
    const deps = makeStubDeps();
    handle = await startHttpServer(deps, 0, 60_000);
  });

  afterEach(async () => {
    await handle?.close();
  });

  it("rejects an oversized body with 413 (M2)", async () => {
    // 11 MB POST — one byte over the cap.
    const oversize = "x".repeat(11 * 1024 * 1024);
    // The server sends 413 then destroys the request stream to stop the upload.
    // That's an inherent race: the client may read the 413 first, OR its
    // in-flight write may hit the reset and fetch rejects (EPIPE/ECONNRESET).
    // Both outcomes prove the cap fired; assert whichever we observe.
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: oversize,
      });
      expect(res.status).toBe(413);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/too large/i);
    } catch (err) {
      // Connection cut mid-upload — the cap was enforced before we finished.
      expect(String(err)).toMatch(/EPIPE|ECONNRESET|terminated|fetch failed|socket/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Sec 2.2: Host / Origin validation (DNS-rebinding protection)
// ---------------------------------------------------------------------------

describe("Host / Origin validation", () => {
  let handle: ServerHandle;

  beforeEach(async () => {
    vi.resetModules();
    const { startHttpServer } = await import("../../src/mcp/http.js");
    const deps = makeStubDeps();
    handle = await startHttpServer(deps, 0, 60_000);
  });

  afterEach(async () => {
    await handle?.close();
  });

  const initBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    },
  });

  const baseHeaders = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };

  /**
   * Raw request over node:http. `fetch` (undici) silently drops a caller-set
   * `Host` header, so it cannot impersonate a rebinding page; http.request
   * sends exactly the headers given.
   */
  function rawRequest(opts: {
    path: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: handle.port,
          path: opts.path,
          method: opts.method ?? "GET",
          headers: opts.headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
          );
        },
      );
      req.on("error", reject);
      req.end(opts.body);
    });
  }

  it("rejects a foreign Host header with 403 (DNS rebinding)", async () => {
    // A rebinding page resolves attacker.example to 127.0.0.1; the browser
    // still sends the attacker's name as Host.
    const res = await rawRequest({
      path: "/mcp",
      method: "POST",
      headers: { ...baseHeaders, Host: `attacker.example:${handle.port}` },
      body: initBody,
    });
    expect(res.status).toBe(403);
    expect(res.body).toMatch(/host/i);
  });

  it("rejects a loopback Host whose port does not match the bound port", async () => {
    const res = await rawRequest({
      path: "/mcp",
      method: "POST",
      headers: { ...baseHeaders, Host: `127.0.0.1:${handle.port + 1}` },
      body: initBody,
    });
    expect(res.status).toBe(403);
  });

  it("rejects a foreign Host on /health too — the gate runs before routing", async () => {
    const res = await rawRequest({
      path: "/health",
      headers: { Host: "attacker.example" },
    });
    expect(res.status).toBe(403);
  });

  it("rejects any request carrying an Origin header with 403", async () => {
    // Even a same-host Origin is refused: CLI/IDE MCP clients never send one,
    // so its presence means a browser context is calling.
    const res = await rawRequest({
      path: "/mcp",
      method: "POST",
      headers: {
        ...baseHeaders,
        Host: `127.0.0.1:${handle.port}`,
        Origin: `http://127.0.0.1:${handle.port}`,
      },
      body: initBody,
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body).error).toMatch(/cross-origin/i);
  });

  it("rejects an Origin sent by fetch as well", async () => {
    const res = await fetch(`http://127.0.0.1:${handle.port}/health`, {
      headers: { Origin: "http://evil.example" },
    });
    expect(res.status).toBe(403);
  });

  it("leaves a normal loopback request unchanged (127.0.0.1 and localhost)", async () => {
    for (const host of ["127.0.0.1", "localhost"]) {
      const res = await rawRequest({
        path: "/mcp",
        method: "POST",
        headers: { ...baseHeaders, Host: `${host}:${handle.port}` },
        body: initBody,
      });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { jsonrpc: string; id: number };
      expect(body.jsonrpc).toBe("2.0");
      expect(body.id).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------
// Concurrent requests
// ---------------------------------------------------------------------------

describe("Concurrent MCP requests", () => {
  let handle: ServerHandle;

  beforeEach(async () => {
    vi.resetModules();
    const { startHttpServer } = await import("../../src/mcp/http.js");
    const deps = makeStubDeps();
    handle = await startHttpServer(deps, 0, 60_000);
  });

  afterEach(async () => {
    await handle?.close();
  });

  it("handles multiple concurrent initialize requests without interference", async () => {
    const makeRequest = (id: number) =>
      fetch(`http://127.0.0.1:${handle.port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: `client-${id}`, version: "1.0.0" },
          },
        }),
      });

    const responses = await Promise.all([makeRequest(10), makeRequest(20), makeRequest(30)]);

    for (const res of responses) {
      expect(res.status).toBe(200);
    }

    const bodies = (await Promise.all(responses.map((r) => r.json()))) as any[];
    const ids = bodies.map((b: any) => b.id);
    expect(ids).toContain(10);
    expect(ids).toContain(20);
    expect(ids).toContain(30);
  });
});

// ---------------------------------------------------------------------------
// Idle model disposal
// ---------------------------------------------------------------------------

describe("Idle model disposal", () => {
  let handle: ServerHandle;

  // Fake ONLY setTimeout/clearTimeout — the idle-dispose timer uses these,
  // while leaving setImmediate/queueMicrotask/process.nextTick/Date real so the
  // real fetch round-trip still completes. Faking *all* timers (the default)
  // stalls undici's I/O callbacks and hangs the request (the old flake).
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  // Always restore real timers + close the server, even if a test throws, so
  // fake timers / a listening socket never leak into later describe blocks.
  afterEach(async () => {
    await handle?.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const makeReq = (port: number, name: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name, version: "1.0.0" },
        },
      }),
    });

  it("calls dispose() on the embed provider after the idle timeout", async () => {
    const { startHttpServer } = await import("../../src/mcp/http.js");
    const disposeFn = vi.fn();
    const deps = makeStubDeps(disposeFn);

    handle = await startHttpServer(deps, 0, 100); // 100 ms idle for test

    await makeReq(handle.port, "idle-test"); // starts the idle timer
    expect(disposeFn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(200); // past the idle timeout
    await Promise.resolve(); // flush microtasks
    expect(disposeFn).toHaveBeenCalledTimes(1);
  });

  it("resets idle timer on each request", async () => {
    const { startHttpServer } = await import("../../src/mcp/http.js");
    const disposeFn = vi.fn();
    const deps = makeStubDeps(disposeFn);

    handle = await startHttpServer(deps, 0, 300); // 300 ms idle

    await makeReq(handle.port, "test");
    vi.advanceTimersByTime(200); // not yet expired
    await makeReq(handle.port, "test"); // resets the timer
    vi.advanceTimersByTime(200); // still not expired (reset from last request)
    expect(disposeFn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(200); // now expired
    await Promise.resolve();
    expect(disposeFn).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// daemon.ts — PID file lifecycle
// ---------------------------------------------------------------------------

describe("Daemon PID file", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  // Guarantee a clean global state for every daemon test: restore any spy
  // (e.g. a leaked process.kill mock that would make a dead PID look alive)
  // and any fake timers a preceding describe block failed to tear down.
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("writePidFile writes PID, readPidFile reads it back, removePidFile cleans up", async () => {
    const { writePidFile, readPidFile, removePidFile } = await import("../../src/mcp/daemon.js");

    const testPid = 99999;
    writePidFile(testPid);

    const read = readPidFile();
    expect(read).toBe(testPid);

    removePidFile();
    expect(readPidFile()).toBeNull();
  });

  it("readPidFile returns null when no PID file exists", async () => {
    const { readPidFile, removePidFile } = await import("../../src/mcp/daemon.js");
    removePidFile(); // ensure it's gone
    expect(readPidFile()).toBeNull();
  });

  it("stopDaemon prints 'no daemon running' when PID file is absent", async () => {
    const { removePidFile, stopDaemon } = await import("../../src/mcp/daemon.js");
    removePidFile();

    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((msg: any) => {
      written.push(String(msg));
      return true;
    });

    await stopDaemon();

    spy.mockRestore();
    expect(written.join("")).toContain("no daemon running");
  });

  it("stopDaemon removes stale PID file when process is not running", async () => {
    const { writePidFile, readPidFile, stopDaemon } = await import("../../src/mcp/daemon.js");
    writePidFile(99999);

    // process.kill on a nonexistent PID throws ESRCH
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      const err = new Error("ESRCH") as NodeJS.ErrnoException;
      err.code = "ESRCH";
      throw err;
    });
    const written: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((msg: any) => {
      written.push(String(msg));
      return true;
    });

    await stopDaemon();

    killSpy.mockRestore();
    stdoutSpy.mockRestore();
    expect(readPidFile()).toBeNull();
    expect(written.join("")).toContain("no daemon running");
  });

  it("stopDaemon sends SIGTERM, waits, then removes the PID file", async () => {
    const { writePidFile, readPidFile, stopDaemon } = await import("../../src/mcp/daemon.js");
    writePidFile(88888);

    let alive = true;
    let sigtermReceived = false;
    const killSpy = vi.spyOn(process, "kill").mockImplementation((_pid: number, sig?: any) => {
      if (sig === 0) {
        if (!alive) {
          const err = new Error("ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
        return true as any;
      }
      if (sig === "SIGTERM") {
        sigtermReceived = true;
        // Simulate the process exiting shortly after SIGTERM
        setTimeout(() => {
          alive = false;
        }, 50);
        return true as any;
      }
      return true as any;
    });
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await stopDaemon();

    killSpy.mockRestore();
    stdoutSpy.mockRestore();
    expect(sigtermReceived).toBe(true);
    expect(readPidFile()).toBeNull();
  });

  // -------------------------------------------------------------------------
  // L3: O_EXCL pidfile creation + ESRCH-tolerant stop
  // -------------------------------------------------------------------------

  it("writePidFile refuses to clobber a live daemon's pidfile (L3)", async () => {
    const { writePidFile, removePidFile, DaemonAlreadyRunningError } =
      await import("../../src/mcp/daemon.js");
    removePidFile();

    // Use our own PID — it's definitely live — to simulate "another daemon" holding the file.
    writePidFile(process.pid);

    // Second writer (different PID) must throw, not overwrite.
    expect(() => writePidFile(process.pid + 1)).toThrow(DaemonAlreadyRunningError);

    removePidFile();
  });

  it("writePidFile overwrites a stale pidfile from a dead process (L3)", async () => {
    const { writePidFile, readPidFile, removePidFile } = await import("../../src/mcp/daemon.js");
    removePidFile();

    // PID 99999 is almost certainly not running on the test host.
    writePidFile(99999);
    expect(readPidFile()).toBe(99999);

    // Writing again should succeed because the recorded PID is dead.
    writePidFile(88888);
    expect(readPidFile()).toBe(88888);

    removePidFile();
  });

  it("stopDaemon survives a race where the process dies between liveness check and kill (L3)", async () => {
    const { writePidFile, readPidFile, stopDaemon } = await import("../../src/mcp/daemon.js");
    writePidFile(77777);

    // First kill(pid, 0) reports alive; then kill(pid, SIGTERM) raises ESRCH
    // (process exited between checks).
    let probeCount = 0;
    const killSpy = vi.spyOn(process, "kill").mockImplementation((_pid: number, sig?: any) => {
      if (sig === 0) {
        probeCount += 1;
        if (probeCount === 1) return true as any; // alive on first probe
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      }
      if (sig === "SIGTERM") {
        const err = new Error("ESRCH") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      }
      return true as any;
    });
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    // Should not throw — ESRCH means the daemon is already gone.
    await expect(stopDaemon()).resolves.toBeUndefined();

    killSpy.mockRestore();
    stdoutSpy.mockRestore();
    expect(readPidFile()).toBeNull();
  });
});
