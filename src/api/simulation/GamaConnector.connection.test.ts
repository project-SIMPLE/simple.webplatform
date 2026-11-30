import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import type Controller from "../core/Controller.ts";
import GamaConnector from "./GamaConnector.ts";

// Uses the REAL `ws` client (GamaConnector.test.ts fakes it) against a real server standing in
// for GAMA. Delays are shortened so the tests don't wait 10 s + 5 s.
const { HANDSHAKE_MS, RECONNECT_MS } = vi.hoisted(() => ({ HANDSHAKE_MS: 300, RECONNECT_MS: 150 }));
vi.mock("../core/Constants.ts", async (original) => ({
	...(await original<typeof import("../core/Constants.ts")>()),
	GAMA_HANDSHAKE_TIMEOUT_MS: HANDSHAKE_MS,
	GAMA_RECONNECT_DELAY_MS: RECONNECT_MS,
}));

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("GamaConnector connection to GAMA (real sockets)", () => {
	let gama: GamaConnector;
	let controller: Controller;
	const cleanups: (() => void)[] = [];

	function connectTo(port: number) {
		vi.stubEnv("GAMA_IP_ADDRESS", "127.0.0.1");
		vi.stubEnv("GAMA_WS_PORT", String(port));
		controller = {
			notifyMonitor: vi.fn(),
			cancelLaunchInterval: vi.fn(),
			player_manager: { disableAllPlayerInGame: vi.fn() },
		} as unknown as Controller;
		gama = new GamaConnector(controller);
		return gama;
	}

	afterEach(() => {
		gama.close(); // no reconnection may outlive a test
		for (const cleanup of cleanups.splice(0)) cleanup();
		vi.unstubAllEnvs();
	});

	describe("with a GAMA that answers", () => {
		let server: WebSocketServer;
		let port: number;
		let connections: WebSocket[];
		let offeredExtensions: (string | undefined)[];

		async function startGama(onPort = 0) {
			server = new WebSocketServer({ host: "127.0.0.1", port: onPort, perMessageDeflate: true });
			server.on("connection", (socket, request) => {
				connections.push(socket);
				offeredExtensions.push(request.headers["sec-websocket-extensions"]);
			});
			await new Promise<void>((resolve) => server.once("listening", resolve));
			port = (server.address() as net.AddressInfo).port;
		}

		function stopGama() {
			for (const socket of server.clients) socket.terminate();
			server.close();
		}

		const connected = () => vi.waitFor(() => expect(gama.getJsonGama().connected).toBe(true), { timeout: 3000 });
		const tcp = (socket: WebSocket) => (socket as unknown as { _socket: net.Socket })._socket;

		beforeEach(async () => {
			connections = [];
			offeredExtensions = [];
			await startGama();
			cleanups.push(stopGama);
			connectTo(port);
			await connected();
		});

		// What a real GAMA 2025.6.4 does on SIGTERM and on SIGKILL: the TCP connection ends without
		// a WebSocket close frame. `ws` then emits `close` (1006) and no `error`, and only `error`
		// used to schedule a reconnection: the platform had to be restarted along with GAMA.
		it.each([
			["ends the TCP connection (GAMA stopped or killed)", (s: WebSocket) => tcp(s).end()],
			["resets the TCP connection (GAMA crashed)", (s: WebSocket) => tcp(s).resetAndDestroy()],
			["closes the WebSocket cleanly (GAMA server shut down)", (s: WebSocket) => s.close(1001)],
		])("reconnects when GAMA %s", async (_name, drop) => {
			drop(connections[0]);
			await vi.waitFor(() => expect(connections).toHaveLength(2), { timeout: 3000 });
			await connected();
		});

		it("reports the loss before it reconnects", async () => {
			tcp(connections[0]).end();
			await vi.waitFor(() => expect(gama.getJsonGama().connected).toBe(false), { interval: 5 });
			expect(controller.cancelLaunchInterval).toHaveBeenCalled();
			expect(controller.player_manager.disableAllPlayerInGame).toHaveBeenCalled();
			await connected();
		});

		it("keeps trying until GAMA is back, then holds a single connection", async () => {
			stopGama();
			await pause(RECONNECT_MS * 4); // several refused attempts
			expect(gama.getJsonGama().connected).toBe(false);

			connections = [];
			await startGama(port);
			await connected();
			await pause(RECONNECT_MS * 4); // a duplicated retry would open a second one
			expect(connections).toHaveLength(1);
		});

		it("does not reconnect after the platform closed the connection itself", async () => {
			gama.close();
			await pause(RECONNECT_MS * 4);
			expect(connections).toHaveLength(1);
		});

		// Controller.restart() closes the connector and creates another one: a retry left pending
		// would bring the old one back as a second client of GAMA.
		it("does not reconnect when closed while a retry is pending", async () => {
			tcp(connections[0]).end();
			await vi.waitFor(() => expect(gama.getJsonGama().connected).toBe(false), { interval: 5 });
			gama.close();
			await pause(RECONNECT_MS * 4);
			expect(connections).toHaveLength(1);
		});

		// A refused attempt emits `error` then `close`: two retries would leave one out of close()'s reach.
		it("does not reconnect when closed after a refused attempt", async () => {
			stopGama();
			await pause(RECONNECT_MS * 1.5); // the first retry was just refused, the next one is pending
			gama.close();

			connections = [];
			await startGama(port);
			await pause(RECONNECT_MS * 4);
			expect(connections).toHaveLength(0);
		});

		it("does not offer compression to GAMA", () => {
			expect(offeredExtensions).toEqual([undefined]);
		});
	});

	// A GAMA that hangs while starting. Without a handshake timeout the socket stayed CONNECTING
	// for ever, and connectGama() skips while CONNECTING, so the platform never retried.
	it("gives up on a GAMA that never completes the handshake, and tries again", async () => {
		let attempts = 0;
		const sockets = new Set<net.Socket>();
		const silent = net.createServer((socket) => {
			attempts++;
			sockets.add(socket);
			socket.on("error", () => {});
		});
		await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => {
			for (const socket of sockets) socket.destroy();
			silent.close();
		});

		connectTo((silent.address() as net.AddressInfo).port);
		await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2), { timeout: 3000 });
	});
});
