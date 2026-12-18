import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function createSocketPair(): Promise<[net.Socket, net.Socket]> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer();
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        rejectPromise(new Error("could not get loopback port"));
        return;
      }
      const client = net.createConnection({ host: "127.0.0.1", port: address.port });
      client.once("error", rejectPromise);
      server.once("connection", (serverSocket) => {
        server.close();
        resolvePromise([serverSocket, client]);
      });
    });
  });
}

export async function makeTempDir(prefix = "clopsie-link-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function removeDir(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true }).catch(() => {});
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}
