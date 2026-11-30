/**
 * Parses a WebSocket message expected to be a JSON object, or returns undefined.
 *
 * uWS lets an exception thrown by a `message` handler through as an uncaughtException, which
 * stops the server: anything received from the network must go through here, not JSON.parse.
 */
export function parseJsonObject<T extends object>(message: ArrayBuffer): T | undefined {
	try {
		const parsed: unknown = JSON.parse(Buffer.from(message).toString());
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as T) : undefined;
	} catch {
		return undefined;
	}
}
