import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { ErrorBoundary } from "./components/layout/ErrorBoundary.tsx";
import "./index.css";

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <React.StrictMode>
      <ErrorBoundary fallbackTitle="应用启动遇到问题">
        <App />
      </ErrorBoundary>
    </React.StrictMode>,
  );
}
