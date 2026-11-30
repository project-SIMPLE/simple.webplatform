import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { AdbManager } from "../../src/api/android/adb/AdbManager.ts";
import { ScrcpyServer } from "../../src/api/android/scrcpy/ScrcpyServer.ts";
import { freePort } from "../setup/free-port.ts";

// Limits and timeouts of the REAL video sockets (uWS) with real WebSocket viewers.
// 8 s is the shortest idle timeout uWS accepts; the real value is checked separately below.
const { TEST_IDLE_TIMEOUT_S } = vi.hoisted(() => ({ TEST_IDLE_TIMEOUT_S: 8 }));
vi.mock("../../src/api/core/Constants.ts", async (original) => ({
	...(await original<typeof import("../../src/api/core/Constants.ts")>()),
	VIEWER_IDLE_TIMEOUT_S: TEST_IDLE_TIMEOUT_S,
}));

const STREAM = "192.168.68.101";
const H264_ONLY = JSON.stringify({ type: "codecVideo", h264: true, h265: false, av1: false });

type Internals = {
	codecUpgradeDelayMs: number;
	activeStreams: Set<string>;
	codecReports: Map<unknown, unknown>;
	streamClients: Map<string, Set<unknown>>;
};

describe("ScrcpyServer socket limits (real viewers)", () => {
	let server: ScrcpyServer;
	let internals: Internals;
	let control: string;
	let stream: string;
	const viewers: WebSocket[] = [];

	async function open(url: string, options?: WebSocket.ClientOptions): Promise<WebSocket> {
		const socket = new WebSocket(url, options);
		viewers.push(socket);
		await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
		return socket;
	}
	const closeCode = (socket: WebSocket) => new Promise<number>((resolve) => socket.once("close", resolve));

	beforeAll(async () => {
		const port = await freePort();
		process.env.VIDEO_WS_PORT = String(port);
		process.env.WEB_APPLICATION_HOST = "127.0.0.1";
		server = new ScrcpyServer({ restartStreamingAll: vi.fn(async () => {}) } as unknown as AdbManager);
		internals = server as unknown as Internals;
		control = `ws://127.0.0.1:${port}`;
		stream = `${control}/stream/${STREAM}`;
	});

	beforeEach(() => {
		internals.activeStreams.add(STREAM); // a codec switch clears them
		internals.codecUpgradeDelayMs = 60_000; // no switch back during the tests
	});

	afterEach(() => {
		for (const socket of viewers.splice(0)) socket.terminate();
	});

	it("uses a real idle timeout that frees a vanished viewer within 32 s, in uWS's steps of 4 s", async () => {
		const actual = await vi.importActual<typeof import("../../src/api/core/Constants.ts")>(
			"../../src/api/core/Constants.ts",
		);
		expect(actual.VIEWER_IDLE_TIMEOUT_S).toBeLessThanOrEqual(32);
		expect(actual.VIEWER_IDLE_TIMEOUT_S % 4).toBe(0);
	});

	// An H.264-only viewer that left the WiFi kept every stream on H.264 for 100 s.
	it("forgets a viewer that stops answering pings, and keeps the ones that do", async () => {
		const healthy = [await open(control), await open(stream)];
		const dead = [await open(control, { autoPong: false }), await open(stream, { autoPong: false })];
		dead[0].send(H264_ONLY);
		await vi.waitFor(() => expect(internals.codecReports.size).toBe(1));

		await Promise.all(dead.map(closeCode));
		expect(internals.codecReports.size).toBe(0);
		await new Promise((resolve) => setTimeout(resolve, 2000)); // past the time the dead ones were given
		expect(healthy.map((socket) => socket.readyState)).toEqual([WebSocket.OPEN, WebSocket.OPEN]);
	}, 30_000);

	it.each(["control", "stream"])("closes a viewer sending more than 16 KiB on the %s socket", async (which) => {
		const viewer = await open(which === "control" ? control : stream);
		const closed = closeCode(viewer);
		viewer.send("x".repeat(17 * 1024));
		expect(await closed).toBe(1006);
	});

	// maxPayloadLength only limits what the server receives.
	it("still sends video frames far larger than what it accepts", async () => {
		const viewer = await open(stream);
		await vi.waitFor(() => expect(internals.streamClients.get(STREAM)?.size).toBe(1));
		const received = new Promise<number>((resolve) => viewer.once("message", (d) => resolve((d as Buffer).length)));
		server.broadcastToStream(STREAM, new Uint8Array(2 * 1024 * 1024), "keyframe");
		expect(await received).toBe(2 * 1024 * 1024);
	});

	it.each(["control", "stream"])("does not negotiate compression on the %s socket", async (which) => {
		const viewer = await open(which === "control" ? control : stream, { perMessageDeflate: true });
		expect(viewer.extensions).toBe("");
	});
});
