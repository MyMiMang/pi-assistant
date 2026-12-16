import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { OneAgentApp } from "./OneAgentApp";

const rootEl = document.getElementById("root");
if (rootEl) {
	createRoot(rootEl).render(
		<StrictMode>
			<OneAgentApp />
		</StrictMode>,
	);
}
