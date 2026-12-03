// Local-only provider for the real Pi CLI. No SDK transport or credentials.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { appendFileSync } from "node:fs";

export default function (pi) {
	for (const provider of ["alpha", "bravo", "charlie"]) {
		pi.registerProvider(provider, {
			api: `fixture-${provider}`, apiKey: "fixture", baseUrl: "http://unused.invalid",
			models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 65536, maxTokens: 1024,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
			streamSimple(model, context) {
				appendFileSync("calls.jsonl", JSON.stringify({ provider, roles: context.messages.map(m => m.role) }) + "\n");
				const stream = createAssistantMessageEventStream();
				const message = { role: "assistant", provider, api: model.api, model: model.id, content: [], timestamp: Date.now(),
					usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { ...model.cost, total: 0 } } };
				if (provider !== "charlie" || process.env.RETRY_SCENARIO === "all-refuse") {
					stream.push({ type: "error", reason: "error", error: { ...message, stopReason: "error", errorMessage: "429 rate limit" } });
				} else {
					message.content.push({ type: "text", text: "answer from charlie" });
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message: { ...message, stopReason: "stop" } });
				}
				stream.end();
				return stream;
			},
		});
	}
}
