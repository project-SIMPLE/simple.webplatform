import { describe, expect, it } from "vitest";
import { parseJsonObject } from "./JsonMessage.ts";

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

describe("parseJsonObject", () => {
	it("returns the object of a JSON message", () => {
		expect(parseJsonObject(bytes('{"type":"ping","id":"é"}'))).toEqual({ type: "ping", id: "é" });
	});

	it.each(["", "not json", '{"type":', "null", "5", '"text"', "true", "[]"])("returns undefined for %j", (text) => {
		expect(parseJsonObject(bytes(text))).toBeUndefined();
	});
});
