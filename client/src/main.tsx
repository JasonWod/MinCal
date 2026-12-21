/// <reference types="vite/client" />
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { observeAppearance } from "./lib/workspace";
import "./index.css";
import "./styles/surfaces.css";
import "./styles/calendar.css";

const stopAppearance = observeAppearance();
if (import.meta.hot) import.meta.hot.dispose(stopAppearance);

createRoot(document.getElementById("root")!).render(<App />);
