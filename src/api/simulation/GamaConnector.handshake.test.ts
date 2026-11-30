import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Controller from "../core/Controller.ts";
import GamaConnector from "./GamaConnector.ts";

// Shortened so the test doesn't wait 10 s
vi.mock("../core/Constants.ts", async (original) => ({
	...(await original<typeof import("../core/Constants.ts")>()),
	GAMA_HANDSHAKE_TIMEOUT_MS: 300,
}));

// Uses the REAL `ws` client (GamaConnector.test.ts fakes it) against a TCP server that accepts
// the connection and never answers the WebSocket upgrade, like a GAMA that hangs while starting.
// Without a handshake timeout the socket stayed CONNECTING for ever, and connectGama() skips
// while CONNECTING, so the platform never retried.
describe("GamaConnector against a GAMA that never completes the handshake", () => {
	const sockets = new Set<net.Socket>();
	let server: net.Server;

	afterEach(() => {
		vi.unstubAllEnvs();
		for (const socket of sockets) socket.destroy();
		server.close();
	});

	it("gives up and tries again", async () => {
		let upgrades = 0;
		server = net.createServer((socket) => {
			upgrades++;
			sockets.add(socket);
			socket.on("error", () => {});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		vi.stubEnv("GAMA_IP_ADDRESS", "127.0.0.1");
		vi.stubEnv("GAMA_WS_PORT", String((server.address() as net.AddressInfo).port));

		new GamaConnector({
			notifyMonitor: vi.fn(),
			cancelLaunchInterval: vi.fn(),
			player_manager: { disableAllPlayerInGame: vi.fn() },
		} as unknown as Controller);

		// handshake timeout, then 5 s before the retry
		await vi.waitFor(() => expect(upgrades).toBeGreaterThanOrEqual(2), { timeout: 9_000, interval: 100 });
	}, 12_000);
});
